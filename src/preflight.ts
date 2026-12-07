import { config } from "./config";
import { pingDb } from "./db";
import { probeWebhook, notifySystem } from "./discord";

function log(message: string): void {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

interface Check {
  name: string;
  run: () => Promise<{ ok: boolean; detail: string }>;
}

async function probeGateway(): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await fetch(`${config.llm.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${config.llm.token}` },
      signal: AbortSignal.timeout(10000),
    });
    // Any HTTP answer means the gateway is up and reachable. A 404 is a route
    // this gateway does not serve, not a dead service — only auth and server
    // errors say the classifier path is actually broken.
    if (res.status === 401 || res.status === 403) {
      return { ok: false, detail: `HTTP ${res.status} — LLM_TOKEN rejected` };
    }
    if (res.status >= 500) {
      return { ok: false, detail: `HTTP ${res.status}` };
    }
    return { ok: true, detail: `HTTP ${res.status} from ${config.llm.baseUrl}` };
  } catch (err) {
    return { ok: false, detail: (err as Error).message };
  }
}

const CHECKS: Check[] = [
  {
    name: "Postgres",
    run: async () => {
      try {
        await pingDb();
        return { ok: true, detail: "SELECT 1 ok" };
      } catch (err) {
        return { ok: false, detail: (err as Error).message };
      }
    },
  },
  { name: "Discord", run: probeWebhook },
  { name: "llm-gateway", run: probeGateway },
];

// Report the state of every external dependency up front, so "it stopped
// working" is answerable from the first 10 lines of a log instead of needing
// a bisect. Non-fatal by design: the poll loop keeps running and its own
// retry/alerting takes over, because restarting cannot fix a dead webhook.
//
// Postgres is the one hard failure — without it nothing can be stored or
// deduped, so there is no point entering the loop. That throws, and Docker's
// restart policy gets a chance to recover a transient outage.
export async function preflight(): Promise<void> {
  log("Preflight:");
  const failures: string[] = [];

  for (const check of CHECKS) {
    const { ok, detail } = await check.run();
    log(`  ${ok ? "PASS" : "FAIL"}  ${check.name.padEnd(13)} ${detail}`);
    if (!ok) failures.push(`${check.name}: ${detail}`);
  }

  if (failures.length === 0) return;

  const summary = `dependency check failed — ${failures.join("; ")}`;
  log(`Preflight FAILED: ${summary}`);

  if (failures.some((f) => f.startsWith("Postgres"))) {
    // Still alert first: the webhook may be the only working channel, and this
    // is exactly the moment someone needs to know.
    await notifySystem(`Startup aborted — ${summary}`);
    throw new Error(`Preflight failed — ${summary}`);
  }

  // Gateway or webhook down: keep polling. Transient gateway failover is the
  // normal case, and a bad webhook must not stop lead collection.
  await notifySystem(`Running degraded — ${summary}`);
}
