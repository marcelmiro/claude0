# Claude0: inbox zero for coding agents

Running several Claude Code sessions is easy. Noticing which one has stopped to ask you
something is not. Claude0 puts them all in one inbox: what needs you, what is running, and what
can wait. You answer one, go to the next, and you're done when nothing needs you.

![Portkey on a Mac and an iPhone, with made-up sessions](docs/images/portkey.webp)

**Portkey** is its app for iPhone, iPad and Mac. Read what Claude did, answer its questions,
approve commands, send or dictate messages, and start new sessions. It notifies the device you
used last, and your iPhone if you don't respond.

**In the terminal**, the same inbox is a sidebar in tmux.

## Set it up

There are two ways to run it:

- **On a Linux server that stays on**, with Portkey on your devices. Your sessions keep going
  when your laptop sleeps.
- **On your Mac alone**, with the terminal sidebar. Portkey needs the server.

### On a Linux server

You need Ubuntu 24.04, a Claude account, and a free [Tailscale](https://tailscale.com) account,
which keeps Portkey private to your own devices.

1. Install. It asks for your password once and sets up everything else.

   ```sh
   sudo apt update && sudo apt install -y git unzip curl
   curl -fsSL https://bun.sh/install | bash && source ~/.bashrc
   git clone https://github.com/marcelmiro/claude0 && cd claude0
   bun run setup
   ```

2. Log out of the server and back in, then log in to all three:

   ```sh
   claude
   gh auth login
   sudo tailscale up
   ```

3. Run setup again, now that Tailscale is connected, then restart the server.

   ```sh
   cd claude0 && bun run setup
   sudo reboot
   ```

4. Once it is back, `c0 doctor` checks everything, and `tailscale serve status` shows
   Portkey's address: `https://<your-server>.ts.net:8473`.

### Portkey on your devices

Install Tailscale on the device and log in with the same account. Then open Portkey's address
and add it as an app:

- **iPhone or iPad:** in Safari, Share → Add to Home Screen.
- **Mac:** in Safari, File → Add to Dock. In Chrome, ⋮ → Cast, save and share → Install page as
  app.

Open it from its new icon and press **Turn on** under the list to get notifications.

To dictate, save an OpenAI API key in `~/.config/claude0/openai-key` on the server.

### On your Mac alone

```sh
brew install tmux git oven-sh/bun/bun
brew install --cask claude-code
git clone https://github.com/marcelmiro/claude0 && cd claude0
bun run setup
```

Then start tmux and run `claude` in it.

## In the terminal

| Press              | To                                    |
| ------------------ | ------------------------------------- |
| `Ctrl+B`, then `A` | go to the next session that needs you |
| `Option+S`         | go to the sidebar; `?` lists its keys |
| `Option+Shift+S`   | show or hide the sidebar              |

To use the server's sessions from your Mac's terminal, install Claude0 on the Mac too, run
`c0 setup --role client` and open them with `c0 terminal`.

## Update

In the `claude0` folder:

```sh
git pull && bun run setup
systemctl --user restart claude0-bridge claude0-daemon   # on the server
```

Portkey then offers to reload. `c0 config` prints where your settings are, and `c0 --help` lists
every command.

## Change the code

Point your coding agent at `CLAUDE.md`. It and everything in `docs/` are written for agents.
`bun run check` runs every check.
