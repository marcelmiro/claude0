# Claude0 Bridge — mobile access

A thin `Bun.serve` HTTP/SSE server (`server.ts`) that exposes the headless
`core/` API + a no-build web page (`public/`) so you can drive Claude sessions
from an iPhone over Tailscale. Launched with `claude0 bridge`.

## Connect from your phone

On a Linux host, `claude0 setup` installs the `claude0-bridge` systemd user unit (bound
to loopback) and serves it tailnet-only with `tailscale serve --https=8473 8473`. Open
`https://<host>.<tailnet>.ts.net:8473/` on the phone and add it to the home screen.

There is no token or login. The bridge admits two kinds of caller: anything addressing its
bind address (loopback tools, `claude0 doctor`) and the node owner's tailnet identity
arriving through Tailscale Serve, browser requests same-origin only
(`request-guard.ts`, [ADR 33](../../docs/adr/0033-bridge-access-is-identity-not-a-token.md)).
It refuses to start bound to a non-loopback / non-tailnet address.

## Using it

Home is the inbox ([docs/inbox.md](../../docs/inbox.md)); a session opens as a thread of prompts
and reports. How each screen works: [docs/portkey.md](../../docs/portkey.md). Sending, approving
and answering need the session's live tmux pane on the host.

## Local development & testing

From a claude0 worktree on the Linux host, run `c0 dev up` for deterministic fixture data;
[Which mode](../../docs/portkey-design-loop.md#which-mode) covers the others, all side by side. Use the printed local URL for
API checks and the HTTPS URL on your phone. See [the design loop](../../docs/portkey-design-loop.md#the-loop).

On a Mac, where `c0 dev` doesn't run, start a fixture bridge with
`CLAUDE0_BRIDGE_FIXTURES=1 CLAUDE0_BRIDGE_PORT=0 bun run bin/claude0.ts bridge`.
Fixture routes use canned data. Missing fixtures return 404.

**Screenshots** — `bun run shoot` boots the bridge in fixtures mode, drives headless
Chrome over the DevTools Protocol, and writes `list.png` / `detail.png` and the other
screens (iPhone viewport) so you can visually verify changes without a device:

```sh
bun run shoot --out /tmp/c0-shots      # needs Google Chrome (or set CHROME=/path/to/chrome)
```

It navigates and captures each screen; `--keep` leaves the bridge + Chrome up for poking around. Flags: `--port`,
`--cdp-port`, `--out`.

## Config

| Env var                   | Default     | Notes                                                                                                                                                                                                               |
| ------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLAUDE0_BRIDGE_HOST`     | `127.0.0.1` | Loopback only (`127.0.0.0/8`, `::1`), fail-closed: the tailnet reaches it through `tailscale serve`, which strips forged identity headers ([ADR 33](../../docs/adr/0033-bridge-access-is-identity-not-a-token.md)). |
| `CLAUDE0_BRIDGE_PORT`     | `8473`      |                                                                                                                                                                                                                     |
| `CLAUDE0_BRIDGE_OWNER`    | derived     | The tailnet login allowed in. Unset: the node's user, or on a tagged node the one person whose devices are its peers. Set it (in `bridge.env`) when a tagged node has several.                                      |
| `CLAUDE0_BRIDGE_FIXTURES` | —           | Dev/test only: serve canned data (`fixtures.ts`) instead of `core/`. See [Local development & testing](#local-development--testing).                                                                                |

## Notes

- Portkey keeps an explicit port; the bare `:443` URL is left free for other host
  services ([ADR 32](../../docs/adr/0032-portkey-serves-on-its-own-port.md)).
