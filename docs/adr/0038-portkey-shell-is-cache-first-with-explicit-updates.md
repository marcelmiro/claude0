# 38. Portkey's shell is cache-first, with explicit updates

Date: 2026-12-06
Status: accepted (reverses ADR 21's network-first shell; its fetch timeouts and resync burst stand); amended 2027-01-02 (the bridge's heartbeat names the build it serves too, so an app left on screen, and a page with no worker, get the banner)

## Context

ADR 21 gave the network 3.5s on every launch before the cached shell answered. The
`boot` wait trace measures that cost, since `sinceForegroundMs` is stamped when `net.js`
loads: from navigation start to the app's code running, the 81 cold launches of
2026-11-30 → 12-06 (5 more over 20s set aside) took p50 1.45s, p75 2.9s, p90 5.5s, and
18 of them 3.5s or more. Until then the screen is blank. At home the phone and Mac sit
behind a 4G router, and the tunnel black-holes traffic right after a wake, so that cost
is paid on most cold launches.

ADR 21 rejected cache-first because it would break refresh-serves-fresh in the browser
dev loop. That loop never has a worker: portkey registers one only as an installed
home-screen app (`initPush`, push.js), and a dev bridge serves one that removes itself.

Network-first also left the running version invisible: a launch that lost the race ran
the previous deploy with no sign of it, and the shell cache's version was bumped by hand.

## Decision

The worker serves the shell from its own installed build and never waits on the network.
Each build is its own cache, installed only when every file downloads with the same build
id, and a page always runs one build. The bridge derives that id from the shell files and
stamps it into `sw.js`, so every shell change makes the browser install a new worker. The
page compares its build with the active worker's and offers "Portkey updated · tap to
reload"; the reload paints the new build from the cache, tunnel or not. Mechanism:
[docs/portkey.md § App shell and updates](../portkey.md#app-shell-and-updates).

## Consequences

- A launch paints from the cache in the time the worker takes to start, regardless of
  the network.
- After a deploy, the phone runs the previous build until the update installs and you tap
  the banner: one extra tap per deploy that reaches the phone.
- A page is always one build: no mixed versions, and no hand-bumped cache name.
- The update needs a reachable bridge once, in the background; offline launches keep
  the last complete build.
- Every uncommitted edit to `public/` is a new build, so a phone with the app open
  sees the banner while someone works on portkey.

## Rejected

- **Keep network-first and add only the update banner**: launches would still wait up
  to 3.5s on a dead tunnel; the measured cost above is the reason for this ADR.
- **Activate a new build on the next launch without a banner**: a page iOS keeps in
  memory can run for days without a launch, so it would never learn of the update.
