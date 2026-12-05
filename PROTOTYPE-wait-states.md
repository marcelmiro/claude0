# PROTOTYPE — portkey wait states (branch `prototype/wait-states`, throwaway)

Question: what should portkey say while it waits on the network, and where?

Run: `CLAUDE0_BRIDGE_FIXTURES=1 CLAUDE0_BRIDGE_HOST=127.0.0.5 CLAUDE0_BRIDGE_PORT=8484 bun run bin/claude0.ts bridge`.
The ◐ tab (left edge) switches variant (0 = production, A, B), simulates the network
(ok / slow 4s / slow 10s / down — `src/bridge/proto-net.ts`, real client code paths:
requests held, stream frames held, sends echo 1.5s after the bridge accepts them),
reloads, and runs a foreground resume (`resync()`).

## Inventory (iPhone/iPad wait-trace data, 2026-11-30)

| State | Production today | Measured | A and B (shared rule) |
|---|---|---|---|
| Thread unconfirmed (open, resume) | peach "⦿ syncing…" pill from 0.4s, pulsing | ok p50 0.1–0.6s; worst 34s | nothing < 1.5s → "syncing" (muted) → "offline · as of HH:MM" once a request dies or the stream is down 12s |
| Uncached open | "loading" + animated dots | first paint p90 1s | static "loading" → "not loaded — no connection" |
| Launch | cached list, no state (band only if the server's payload is >30s old) | iPhone 10–13s | same rule on Home |
| Send, not acked | bubble at 50% from 0s, "sending…" from 5s; 30s → back in the box + flash | ack p50 0.4s | 50% bubble, "sending" from 1.5s, ticking "sending · 0:14" from 12s; failure unchanged |
| Send, acked, not landed | still 50% "pending" | landed p50 0.8s | full opacity — it reached the Mac |
| Connection | bottom red banner: "no response (network)" / "reconnecting…" from the first stream error | outage 13 min | banner gone; offline lives in the variant's slot |

Offline needs evidence (a request with no response, or the stream down 12s), never
elapsed time: a slow link that still answers stays "syncing".

## Variants

- **A — title**: the word sits in the title row. Session: the dock's title row, one word
  only ("syncing" / "offline"; the context % steps aside; at 390px there's no room for
  the time). Home: beside "portkey", with "· as of HH:MM".
- **B — where you act**: session: the composer's placeholder ("syncing…" /
  "offline · as of HH:MM"), gone when you type. Home: one line pinned to the bottom edge.

Colours: muted = waiting, white = offline (a fact, not your failure), red stays for an
action of yours that failed, mint for Claude running, peach for needs-you.

## Verdict (guided session on the iPhone, 2026-12-05)

- Stale thread: neither A nor B — both too quiet. Unconfirmed thread stays loud, like production.
- Sending (1.5s "sending", counter from 12s): enough. Faded → full strength on ack: read as delivered.
- Late delivery of a send the phone gave up on: fine as it is.
- Static "loading" with no dots: alive enough.
- Home: status beside the "portkey" title (A), not a bottom line.
