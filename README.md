# luvus-tg-bridge

Zero-dependency Node.js Telegram bridge for [**Luvus**](https://luvus.dev/) and **Antigravity (`agy`)** — chat with live terminal agents from your phone without a VPN, receive proactive completion/question alerts, manage `luvus automation` schedules, and exchange files/artifacts bidirectionally.

## Features

* **Fail-Closed Single-User Security:** Strictly accepts updates where both `from.id` and `chat.id` match your configured Telegram IDs. Never uses shell interpolation (`execFile` / `spawn` argument arrays only).
* **Natural Chat Mode (`agy` + Luvus):**
  * Plain text prompts react with `👀` and trigger Telegram `typing...` while the agent works, then deliver clean Markdown replies as normal chat bubbles.
  * Multi-line/copyable fenced blocks (` ```text `, code snippets) are automatically split into dedicated `<pre>` messages for 1-tap copying with all characters preserved.
  * **Stale-Session Recovery:** Automatically resolves the active `~/.gemini/antigravity-cli/brain/<id>/transcript.jsonl` via prompt matching and screen fingerprinting even if Luvus's `session` UUID is stale or `null`.
* **Interactive `ask_question` Support:** Detects active `ask_question` tool calls while an agent is working and sends inline option buttons (`1..N`, multi-select `Space` + `Submit`, `Other` custom input, `Esc`) straight to Telegram — automatically deleting the question card once answered.
* **Swipe-to-Reply Routing & Quoting:** Swipe-reply any Telegram bubble to automatically quote that message to the agent and route it back to the originating pane (even if another pane is currently active).
* **Bidirectional Attachments:**
  * **Telegram → Agent:** Send photos, screenshots, PDFs, documents, voice notes, or videos (up to 20 MB); files are saved to `/tmp/luvus-tg-uploads/` (never cluttering git repos) and forwarded to the active or `=target` pane.
  * **Agent → Telegram:** Freshly generated artifacts (`.pdf`, `.png`, `.html`, `.csv`, `.zip`, etc. linked as `file://...` within 10 minutes), explicit `[[send_file: /path/to/file]]` markers, CLI `luvus-tg-bridge send <path> [caption]`, or manual `/get <path>` pull straight into Telegram (sensitive files like `.env`, SSH keys, and `state.json` are always blocked from auto-push).
* **Full Lifecycle & Scheduler:** Spawn (`/new <dir>`), resume (`/sessions`, `/resume`), rename (`/name`), close (`/close`), inspect quota (`/usage`), browse/run skills (`/skill`), forward TUI slash commands (`/context`, `/model`, `/mode`, `/mcp`, `/agy`), and schedule jobs (`/auto`).
* **Reboot & Network Resilience:** Client-side `fetch` timeouts prevent sleep/wake socket hangs, startup `getMe` retries with exponential backoff until Wi-Fi is online, a bounded persistent outbox in `state.json` queues and resumes undelivered replies/files across drops without duplicates, and Luvus daemon crashes auto-heal via `ensureServer()`.
* **Reboot-Ready:** Automatically runs `luvus server start` on startup if the Luvus daemon isn't running yet.

## Requirements

* **Node.js** `>= 22` (tested on Node 24; zero npm dependencies)
* **Luvus** (`luvus` installed in `~/.local/bin` or `PATH`)
* **Antigravity CLI** (`agy`, optional for `/usage` & `ONLY_AGY=true` filtering)

## Installation

### Option 1: Install as a Luvus Module (Recommended)
```bash
luvus module install lutv/luvus-telegram
```
Then configure your **Bot Token** and **Allowed User ID** directly in Luvus under **Settings → Modules → Telegram Bridge** (or via `~/.config/luvus-tg-bridge/.env`), and manage it anytime via:
```bash
luvus module run lutv.luvus-telegram start
luvus module run lutv.luvus-telegram status
luvus module run lutv.luvus-telegram check
```

### Option 2: Install via npm directly from GitHub
```bash
npm install -g github:lutv/luvus-telegram
luvus-tg-bridge init
```

### Option 3: From source
```bash
git clone https://github.com/lutv/luvus-telegram.git
cd luvus-telegram
node ./bin/luvus-tg-bridge.mjs init
```

## Setup (3 Steps)

1. **Create a Telegram Bot & get your User ID**
   * Message `@BotFather` → `/newbot` → copy `TELEGRAM_BOT_TOKEN`.
   * Message `@userinfobot` → copy your numeric user ID (`TELEGRAM_ALLOWED_USER_ID`).
2. **Configure `~/.config/luvus-tg-bridge/.env`**
   ```bash
   nano ~/.config/luvus-tg-bridge/.env
   ```
   Fill in `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ALLOWED_USER_ID`.
3. **Verify & Run**
   ```bash
   luvus-tg-bridge check
   luvus-tg-bridge
   ```

### Running in Background & Auto-Start Across Reboots

* **With Luvus Module (`Linux` & `macOS`):** When installed via `luvus module install lutv/luvus-telegram`, the bridge auto-starts detached whenever Luvus / `luvus server` starts (`start_with_luvus = true`) and keeps running after you close the Luvus TUI.
* **Boot before opening Luvus (`OS Background Service`):**
  * **Linux (`systemd --user`):**
    ```bash
    luvus-tg-bridge install-service   # or ./scripts/install-service.sh
    sudo loginctl enable-linger "$USER"
    systemctl --user enable --now luvus-tg-bridge
    journalctl --user -u luvus-tg-bridge -f
    ```
  * **macOS (`launchd` LaunchAgent):**
    ```bash
    luvus-tg-bridge install-service   # or ./scripts/install-launchd.sh
    launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.lutv.luvus-tg-bridge.plist
    tail -f ~/.config/luvus-tg-bridge/logs/stdout.log ~/.config/luvus-tg-bridge/logs/stderr.log
    ```
  * **Windows:** Run inside **WSL2** using the Linux (`systemd --user`) setup above.

## Telegram Commands

| Command | Description |
| :--- | :--- |
| `/agents` | List live panes with topic previews and tap-to-switch buttons |
| `/use <target>` | Switch active target by pane ID, alias, or workspace |
| `/new <dir\|ws> [alias]` | Open directory/workspace and spawn a new `agy` pane |
| `/sessions` · `/resume <id> [dir]` | List and resume previous Antigravity conversations |
| `/close [target]` | Close a pane (with inline confirmation) |
| *Plain text* | Send prompt directly to the active target |
| `=<target> <message>` | Send one-off prompt to another pane without switching target |
| `/read [target]` · `/history [target]` · `/raw [target]` | Read clean latest reply, recent turns, or raw terminal |
| `/name [target] <alias\|--clear>` | Set or clear a pane alias |
| `/diff [target]` · `/keys [target] <keys...>` | Check git status/diff stat or send control keys |
| `/get <path>` | Download a local/workspace file into Telegram |
| `/usage` · `/skill [name prompt]` | Check `agy` quota or list/run Antigravity skills |
| `/context` · `/model` · `/mode` · `/mcp` · `/agy <cmd>` | Forward `agy` TUI slash commands with arrow/Enter controls |
| `/auto` · `/mute` · `/unmute` · `/status` | Manage `luvus automation` schedules and proactive alerts |

## Configuration Reference

| Variable | Default | Description |
| :--- | :--- | :--- |
| `TELEGRAM_BOT_TOKEN` | *(required)* | Bot token from `@BotFather` |
| `TELEGRAM_ALLOWED_USER_ID` | *(required)* | Numeric Telegram user ID |
| `TELEGRAM_ALLOWED_CHAT_ID` | `TELEGRAM_ALLOWED_USER_ID` | Allowed chat ID (for private 1-on-1 DM) |
| `LUVUS_BIN` | `~/.local/bin/luvus` or `luvus` | Path to `luvus` binary |
| `LUVUS_SESSION` | *(empty = default)* | Optional named Luvus server session |
| `AGY_BIN` | `~/.local/bin/agy` or `agy` | Path to `agy` binary |
| `ONLY_AGY` | `true` | Filter `/agents` strictly to `antigravity` (`false` to show all Luvus agents) |
| `PROJECTS_DIR` | `~/Projects` | Base directory used for shorthand `/new <name>` |
| `TIMEZONE` | System timezone | IANA timezone for `/usage` & `/auto` schedules |
| `POLL_INTERVAL_MS` | `4000` | Reconciliation polling interval (ms) |
| `WORKING_IDLE_MIN_MS` | `10000` | Minimum working duration before `working -> idle` alert |
| `STATE_FILE` | `~/.config/luvus-tg-bridge/state.json` | Persistent state file |
| `UPLOAD_DIR` | `/tmp/luvus-tg-uploads` | Directory where Telegram uploads are stored |
| `AUTO_PUSH_ARTIFACTS` | `true` | Auto-push fresh artifact `file://` links & `[[send_file: ...]]` to Telegram |

## License

MIT
