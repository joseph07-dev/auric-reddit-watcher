# Reddit support ticket - ready to paste

**Where to file:** use the "file a ticket below" link on the network-security block page itself.
If the form offers a choice, the API form is `ticket_form_id=14868593862164` and the account form
is `ticket_form_id=360000600232`. If a dropdown asks what type of issue this is and no option
fits, pick "Other" and paste the body below.

**Status of the facts:** all observed live between 9 and 13 Dec 2026. Only the `[ ]` fields are
guesses - fill them in before sending.

---

## Subject

JSON endpoints return a 403 network-security block on every IP; HTML pages load normally

## Body

Hello,

We are getting a "blocked by network security" response on Reddit's JSON endpoints while normal
HTML pages load without any problem. The condition has persisted for four days across multiple IP
addresses, so it does not look like an IP-scoped or time-limited block.

Observed between 10 and 13 December 2026:

    GET https://www.reddit.com/r/programming/new.json?limit=2&raw_json=1  ->  403 text/html (block page, 189,908 bytes)
    GET https://www.reddit.com/api/me.json                                ->  403 (both www and old front-ends, with a valid logged-in session)
    GET https://old.reddit.com/r/programming/                             ->  200 text/html (339,617 bytes)
    GET https://www.reddit.com/                                           ->  200 text/html

Tested from three different public IP addresses (152.57.177.170, 103.102.86.3, 49.205.117.133),
plus the original address where the block was first noticed on 9 December 2026 at about 20:40 UTC.

Headers on the 403 response:

    Retry-After: 0
    (no x-ratelimit-* headers present)
    (no WWW-Authenticate header present)
    server-timing: reddit-ct;desc="dn=FT,p=HYD,cs=MISS"

The block page body reads: "You've been blocked by network security. If you think you've been
blocked by mistake, file a ticket below..."

What this rules out on our side:

  - Rate limiting: there are no rate-limit headers and Retry-After says 0
  - An OAuth challenge: there is no WWW-Authenticate header
  - An IP cooldown: unchanged for four days across three separate addresses
  - An account-level action: anonymous requests fail in exactly the same way

Our request volume is deliberately low: one read-only listing request at a time, spaced 20 or more
seconds apart, from an ordinary browser user agent, and we stop the whole pass on the first
rejection rather than retrying.

Questions:

  1. Have the *.json endpoints begun requiring an approved OAuth client for all callers?
  2. If so, is there any path for a small read-only use case, or should we treat JSON access as
     unavailable after March 2027?
  3. If this is a mistaken block against our client, could you review and reinstate it?

Details:

    Reddit username:        [ ]
    First noticed:          9 Dec 2026, approx 20:40 UTC
    User-Agent:             Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36
    Sample request:         GET /r/programming/new.json?limit=2&raw_json=1
    IPs tested:             152.57.177.170, 103.102.86.3, 49.205.117.133
    Approximate volume:     well under 1 request per minute

Thank you for your time.

[Your name]