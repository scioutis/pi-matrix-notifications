# pi-matrix-notification

Pi extension that posts agent status to a Matrix room over the plain **Client-Server API (v3) HTTP**. The target room is **not** encrypted — messages are readable by everyone in it.

## What it posts

- First user prompt → anchor post `🚀 <repo>/<branch>` (dir name outside git); all later posts thread on it.
- `todo` tool creates a fresh list → `Agent is going to:` + task subjects.
- `agent_settled` → `✅ Done!` + elapsed time, or `❌ Failed: <unfinished todos>` when tasks are still open.
- User aborts a run → `✖️ Agent manually interrupted!`.
- `ask_user` / `rpiv:ask-user:prompt` → `❓ Agent has a question!` (answer in the terminal).
- Other blocking UI → `⏳ Agent asks for permission!`.

## Commands

- `/matrix-lite on|off [--global]` — toggle posts, per-session or persistent (no args = status).
- `/matrix-lite-test` — post a test message.

## Install

Add the package to a Pi instance (personal install writes to `~/.pi/agent/settings.json`):

```bash
pi install /abs/path/to/pi-matrix-notification
```

Or from git once pushed:

```bash
pi install git:github.com/scioutis/pi-matrix-notification
```

## Config

The extension reads a JSON config and a token cache from the **main Pi config dir**:

| File | Path | Contents |
|---|---|---|
| Config | `~/.pi/agent/extensions/matrix-notify-lite.json` | `homeserver`, `user`, `password`, `dmUser`, `adminUser?`, `roomName?`, `enabled?` |
| Cache  | `~/.pi/agent/extensions/matrix-notify-lite.cache.json` | `accessToken`, `deviceId`, `roomId` (written `0600`) |

The room is the private (invite-only) channel named by the optional `roomName` config field (default `pi-notify-lite`) — reused if it exists, otherwise created and the `adminUser` (if set) is invited with power level 100.

> All Pi instances share one config file — set separate paths for per-instance credentials.

Example config:

```json
{
	"homeserver": "https://your-homeserver.example",
	"user": "@bot:your-homeserver.example",
	"password": "app-password",
	"dmUser": "@you:your-homeserver.example",
	"adminUser": "@admin:your-homeserver.example",
	"roomName": "My Ops Room",
	"enabled": true
}
```

## Test

```bash
npm test        # or: node extensions/matrix-notify-lite.test.mts
```

## Layout

```
pi-matrix-notification/
├── package.json                 # pi manifest
└── extensions/
    ├── matrix-notify-lite.ts    # the extension
    └── matrix-notify-lite.test.mts  # tests
```
