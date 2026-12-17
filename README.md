# Windows Computer Control — HTTP MCP

A loopback-only Streamable HTTP MCP server that gives ChatGPT an authorized Windows development environment: desktop control, Chrome DevTools, conflict-safe project file editing, Git/project inspection, bounded commands, and reconnectable build/test jobs.

The server is HTTP-only. It does not contain a Codex stdio configuration or a local Codex plugin.

## Security boundary

- MCP listens only on `127.0.0.1:8765`; startup fails if a non-loopback host is configured.
- No router, Windows Firewall, LAN, or public inbound port is required.
- `tunnel-client` makes the outbound connection to OpenAI over HTTPS.
- Desktop actions require an unlocked interactive Windows session. `run_command` remains available when the desktop is unavailable.
- Desktop calls remain serialized. Command calls use bounded concurrency with 3 independent execution slots; up to 32 additional commands may wait and queued command calls expire after 10 seconds. Execution deadlines start after dequeueing. Cancellation removes queued work; interrupted actions are never replayed automatically.
- Browser tools are discovered from and forwarded to the official `chrome-devtools-mcp` child process.
- The MCP Skills extension automatically discovers bundled skills. The current set is `browser-cdp-first`, `vnc-visual-control`, `software-engineering`, and `planning`; each skill and bundled resource is exposed with a SHA-256 digest.
- Audit events are written to `%LOCALAPPDATA%\OpenAI\windows-computer-control\audit.jsonl`.
- Command bodies and typed text are stored only as length and SHA-256. Invalid arguments and unknown-tool arguments are not logged. Raw child stderr and exception messages are not persisted.
- Proxied browser arguments are audited only as argument-key names; values are not copied into the audit log.
- The MCP server adds no approval gate. ChatGPT may still enforce product-level confirmations.

## Requirements

- Windows 10/11 with an interactive user session
- Node.js 22 or newer
- OpenAI Platform access to Tunnels Read + Use, plus Manage when creating the tunnel
- ChatGPT developer-mode access
- `tunnel-client` installed at `%LOCALAPPDATA%\OpenAI\tunnel-client\tunnel-client.exe`

## Install and test

```powershell
npm install
npm test
npm start
```

Endpoints:

- MCP: `http://127.0.0.1:8765/mcp`
- Health: `http://127.0.0.1:8765/healthz`

The port can be changed through `WINDOWS_COMPUTER_HTTP_PORT`. The host is intentionally fixed to `127.0.0.1`.

When a trusted loopback proxy such as Tailscale Serve forwards requests with a tailnet Host header, set
`WINDOWS_COMPUTER_HTTP_ALLOWED_HOSTS` to a comma-separated allowlist of exact hostnames or IP addresses.
This extends Host-header validation without changing the loopback-only listener. These example addresses must be replaced with your own exact hosts. Host allowlisting is not authentication: only expose the service through a trusted, access-controlled proxy or tunnel. For example:

```powershell
[Environment]::SetEnvironmentVariable('WINDOWS_COMPUTER_HTTP_ALLOWED_HOSTS', '192.0.2.10,mcp-host.example.invalid', 'User')
tailscale serve --bg --yes --tcp=8765 tcp://127.0.0.1:8765
```

## Configure OpenAI Secure MCP Tunnel

Create a tunnel in [OpenAI Platform tunnel settings](https://platform.openai.com/settings/organization/tunnels) and create a separate runtime API key with Tunnels Read + Use.

Save the runtime key as a current-user environment variable without placing it on the command line:

```powershell
.\ops\set-runtime-api-key.ps1
```

Initialize the HTTP profile and run the official diagnostics:

```powershell
.\ops\setup-tunnel.ps1 -TunnelId tunnel_0123456789abcdef0123456789abcdef
```

The first profile is named `windows-computer-control`, targets `http://127.0.0.1:8765/mcp`, and exposes the tunnel-client operator UI on loopback port `8766`. Every enabled tunnel connects to the same MCP service; desktop, browser, jobs, permissions and concurrency limits are shared.

Add a second tunnel using the existing key:

```powershell
.\ops\setup-tunnel.ps1 -Profile windows-computer-control-2 -TunnelId tunnel_abcdef0123456789abcdef0123456789
```

For a separate runtime key or organization:

```powershell
.\ops\set-runtime-api-key.ps1 -ApiKeyEnv SECOND_TUNNEL_API_KEY
.\ops\setup-tunnel.ps1 -Profile windows-computer-control-2 -TunnelId tunnel_abcdef0123456789abcdef0123456789 -ApiKeyEnv SECOND_TUNNEL_API_KEY -OrganizationId org-example
```

The setup script stages the official profile, runs `doctor` using that tunnel's selected credentials, then saves it and updates `%LOCALAPPDATA%\OpenAI\windows-computer-control\tunnels.json`. A failed diagnostic leaves the previous profile and list intact. Updates retain an existing entry's port and credentials unless explicitly supplied. New ports are allocated from `8766`, excluding registered ports and the MCP port; an occupied new port is rejected (choose another with `-HealthPort`). The first addition preserves an existing legacy profile.

Example configuration (runtime keys are environment references, never inline values):

```json
{
  "version": 1,
  "tunnels": [
    { "profile": "windows-computer-control", "healthPort": 8766, "apiKeyEnv": "CONTROL_PLANE_API_KEY", "enabled": true },
    { "profile": "windows-computer-control-2", "healthPort": 8767, "apiKeyEnv": "SECOND_TUNNEL_API_KEY", "organizationId": "org-example", "enabled": true }
  ]
}
```

Profiles hold the tunnel IDs in the official profile directory (normally `%APPDATA%\tunnel-client` on Windows; `TUNNEL_CLIENT_PROFILE_DIR` overrides it). The list controls the selected credential variable, organization, health port and enabled state. `apiKeyEnv` defaults to `CONTROL_PLANE_API_KEY`; `enabled` defaults to `true`. Omitted `organizationId` uses the selected key's default organization; pass `-OrganizationId ''` to clear an existing value. Profile names contain letters, numbers, `_` or `-`, starting with a letter or number. Names are unique case-insensitively, and all listed health ports must be distinct and differ from the MCP port.

Set `WINDOWS_COMPUTER_TUNNELS_CONFIG` to choose another list, or pass `-ConfigPath` during setup and configure the same path for the supervisor. Setup can create an explicitly selected new file. At runtime, an explicitly selected missing, unreadable or invalid file fails startup. With no default list, the existing `WINDOWS_COMPUTER_TUNNEL_PROFILE` (default `windows-computer-control`), key and port `8766` remain supported. An empty list, or all entries disabled, runs only MCP.

Enable, disable or remove an entry atomically with the management script. Removal only updates the local list; it does not delete the Platform tunnel or its official local profile.

```powershell
.\ops\manage-tunnel.ps1 -Profile windows-computer-control-2 -Action Disable
.\ops\manage-tunnel.ps1 -Profile windows-computer-control-2 -Action Enable
.\ops\manage-tunnel.ps1 -Profile windows-computer-control-2 -Action Remove
```

Enabling first runs the official `doctor` command with the entry's selected credentials. A failure preserves the previous list. Configuration and credentials are read once at supervisor startup; current-user credential values take precedence over inherited process values. After adding, modifying, enabling, disabling or removing entries, restart the installed service:

```powershell
.\ops\restart-service.ps1
node ops/validation/doctor-tunnels.mjs
node ops/validation/check-tunnels.mjs
```

`check-tunnels` reports every entry in `tunnels[]` and succeeds only when the MCP process and every enabled tunnel match the checkout, supervisor, executable and profile, and pass liveness, readiness and a successful control-plane poll. It requires Windows process-inspection permissions. These checks establish local runtime health; verify actual ChatGPT calls through each configured connection separately.

Service logs identify failures by profile. `RUNTIME_KEY_MISSING` affects only the named tunnel; set its configured key and restart. `TUNNEL_PORT_IN_USE` requires a free port. `TUNNEL_PROCESS_MISMATCH` means a listener is absent or belongs to a different process/profile. `PROCESS_INSPECTION_FAILED` means the checker could not read Windows process state. Fix invalid configuration before restarting; the service never silently falls back from an invalid list.

## Install login autostart

Run this only after the tunnel profile and runtime key pass `doctor`:

```powershell
.\ops\install-autostart.ps1
```

The scheduled task runs only for the logged-in user through Windows Script Host, so login does not create or depend on a terminal window. It starts the HTTP MCP, verifies its PID through `/healthz`, waits for the existing Chrome discovery grace period, then starts all enabled tunnel clients. A tunnel failure retries that profile after five seconds while MCP and other tunnels keep running. MCP exit stops the tunnel group and restarts the service after five seconds. Shutdown cancels all retries. Windows Job Objects own service and command descendants so service exits do not leave orphan helpers. Desktop actions share a hidden persistent PowerShell worker; each command has an independent bounded runner.

Service logs are stored at `%LOCALAPPDATA%\OpenAI\windows-computer-control\service.log`. Both service and audit logs rotate at 10 MiB and retain five historical files. Audit events include queue and execution durations. New actions fail with `AUDIT_UNAVAILABLE` if their start cannot be recorded.

Remove the login task with:

```powershell
.\ops\uninstall-autostart.ps1
```

## Connect ChatGPT

In ChatGPT, enable developer mode, open Plugins, create an app, choose **Tunnel** as the connection type, and select the tunnel associated with the target ChatGPT workspace.

Secure MCP Tunnel is for private/developer-mode access. It is not a public plugin publishing endpoint.

## Connect Chrome without taking foreground focus

After HTTP startup, this server connects the following child MCP in the background and exposes its tools through the same endpoint:

```json
{
  "command": "npx",
  "args": [
    "-y",
    "chrome-devtools-mcp@latest",
    "--autoConnect"
  ]
}
```

`-y` prevents `npx` from displaying an interactive installation prompt when the service starts. Omitting `--channel` makes the official child MCP target the currently installed stable Chrome channel.

Chrome MCP intentionally stays on `latest`. Connection failure leaves native tools operational. Connection attempts time out after 30 seconds and retry after 1, 2, 4, 8, 16, then at most 30 seconds. Tool discovery follows pagination and refreshes after reconnects and upstream list-change notifications. Successful Chrome tool definitions are cached under `%LOCALAPPDATA%\OpenAI\windows-computer-control\chrome-tools.json`, so MCP restarts keep advertising the last-known `chrome_devtools_*` schemas while Chrome reconnects. On a first run with no cache, the supervisor gives Chrome a short discovery grace period before exposing the tunnel; if Chrome remains unavailable, native Windows tools still come online. During an outage, known Chrome definitions remain advertised and calls return `CHROME_UNAVAILABLE`; previously sent actions are not replayed.

`/healthz` keeps the legacy `chrome`, `desktop_worker`, `queues`, and `audit_healthy` fields and also reports `components` plus `degraded_components`. Components identify audit, Chrome, on-demand desktop, and command health independently; an idle desktop worker is healthy, while a recorded desktop failure is `faulted` until the worker starts successfully again. `degraded: true` describes partial availability, while `ok` describes critical native service/audit availability. Tunnel health remains an external deployment/operations check rather than an MCP-internal component.

After deploying any tool schema or file under `skills/`, run **Scan Tools** in the ChatGPT plugin editor. Imported MCP tools/skills are client-side snapshots, so changing the live server alone does not refresh an existing plugin draft.

For Chrome 144 or newer, the preferred way to control the currently running Chrome profile is:

1. Open `chrome://inspect/#remote-debugging` in Chrome.
2. Enable **Remote Debugging** for that browser instance.
3. Approve Chrome's connection prompt when a proxied browser tool first connects.

The configured channel is the installed stable Chrome. Override the child process only for diagnostics or tests with `WINDOWS_COMPUTER_CHROME_DEVTOOLS_COMMAND` and a JSON string array in `WINDOWS_COMPUTER_CHROME_DEVTOOLS_ARGS`.

With the HTTP MCP running, verify tool exposure and a read-only `list_pages` call without printing tab metadata:

```powershell
npm run check:chrome
```

Remote debugging grants broad access to the selected Chrome profile, including signed-in pages. Disable it when it is no longer needed.

## Tools

### Remote browser over SSH

`ops/install-cdp-tunnel.ps1` installs a hidden, reconnecting login task that forwards
`127.0.0.1:16003` through the existing SSH alias `browser-host.example.invalid` to the remote browser's
`127.0.0.1:16003`. Supply your own SSH alias with `-SshHost` (or `WINDOWS_COMPUTER_SSH_HOST`); the example hostname is not a live host. It uses existing SSH credentials and requires a known host key.
The remote SSH policy must allow this destination; the reviewed helper
`ops/enable-remote-cdp-forwarding.sh` requires remote sudo, backs up the inspected
configuration, validates it, and reloads SSH with rollback on failure. Pass the authorized remote login as its sole argument (for example, `sudo sh ops/enable-remote-cdp-forwarding.sh remote-user`). Review the SSH configuration before running it.

Set the current-user `WINDOWS_COMPUTER_CHROME_DEVTOOLS_ARGS` to
`["-y","chrome-devtools-mcp@latest","--browserUrl=http://127.0.0.1:16003"]`
and run `ops/restart-service.ps1`. The supervisor reads the current-user browser
command/arguments at startup, so this works without signing out of Windows.
`chrome_devtools_*` then controls the remote browser; desktop input and `open_url`
still operate on the local Windows host. The SSH listener is loopback-only.
The tunnel task is named `OpenAI Browser CDP Tunnel`; stop/disable that task when
remote access is no longer needed. Restore `--autoConnect` in the browser args
and restart the service to return to local Chrome.

For the remote KasmVNC desktop, also permit `127.0.0.1:16000` in the remote
remote SSH user's `PermitOpen` list. The sudo helper
`ops/enable-remote-vnc-forwarding.sh` extends the exact CDP-only configuration
with backup, validation, and rollback. Pass the same authorized login as its sole argument. Then run:

```powershell
.\ops\install-cdp-tunnel.ps1 -SshHost browser-host.example.invalid -LocalPort 16000 -RemotePort 16000 -TaskName 'OpenAI Browser VNC Tunnel'
```

Open `http://127.0.0.1:16000/vnc.html` locally for a human VNC web viewer.
MCP clients can instead use `vnc_*` directly, without Codex or a foreground
browser window. The Windows desktop tools still target local Windows.
The VNC task has the same reconnect/login behavior as the CDP task and can be
stopped/disabled independently. Its listener is also loopback-only.

The server exposes 33 built-in tools (13 Windows-control tools, 11 coding/job tools, and 9 remote VNC tools) plus every tool dynamically advertised by `chrome-devtools-mcp`:

- Read: `desktop_state`, `screenshot`, `list_windows`
- Desktop input: `focus_window`, `move_mouse`, `click_mouse`, `drag_mouse`, `scroll_mouse`, `type_text`, `press_keys`
- Launching: `launch_application`, `open_url`
- Command line: `run_command`
- Browser: every upstream tool is exposed as `chrome_devtools_<upstream name>` to avoid collisions; descriptions, JSON Schemas, annotations, results, and errors are otherwise forwarded unchanged

### Remote VNC tools

The VNC client uses `playwright-core` with an installed local Chrome in an
independent headless context. No browser download, user Chrome profile, Codex
browser API, or foreground desktop focus is needed. The configured remote
desktop is shared with human viewers; actions from different viewers can still
interfere. The background client never requests a remote resolution change.

| Tool | Input / result |
| --- | --- |
| `vnc_status` | Configuration, state, dimensions and last error; does not launch Chrome. |
| `vnc_screenshot` | On-demand connection; remote desktop PNG, native pixel width/height, `screenshot_id`. |
| `vnc_move_mouse` | `screenshot_id`, `x`, `y`. |
| `vnc_click` | Same coordinates plus `button` and `clicks`. |
| `vnc_drag` | Screenshot ID, `from_x/from_y`, `to_x/to_y`, `button`, `duration_ms`. |
| `vnc_scroll` | Screenshot ID and coordinates, `delta_x/delta_y`; positive means right/down. |
| `vnc_type_text` | Unicode `text`; replaces remote clipboard and pastes into focused control, without Enter. |
| `vnc_press_keys` | `keys`, e.g. `["CTRL","L"]` or `["ENTER"]`; optional bounded `repeat`. |
| `vnc_disconnect` | Closes project VNC client; leaves the remote browser and SSH task running. |

Input calls return a new screenshot by default; set `return_screenshot=false`
to omit it. Observe the returned image before choosing the next action. Inputs
are not replayed after timeouts, cancellation or reconnects. Old connection or
resized-desktop screenshot IDs are refused; request `vnc_screenshot` again.
Images are compositor captures of the remote framebuffer, excluding viewer
controls. They are returned inline, not written to the audit log or disk.
Text auditing stores only length/SHA-256, and key auditing only counts/repeat.

Operator settings (read at service startup, including current-user settings):

- `WINDOWS_COMPUTER_VNC_URL`: default `http://127.0.0.1:16000/vnc.html`. Tools cannot supply a different URL.
- `WINDOWS_COMPUTER_VNC_BROWSER_PATH`: optional installed Chrome executable path. Missing Chrome returns `VNC_BROWSER_NOT_FOUND`; no automatic installation.

VNC connections have a 15-second initialization deadline and a separate serial
queue. `/healthz.components.vnc` is healthy while idle; VNC failures degrade only
that component. Read `skills/vnc-visual-control/SKILL.md` for model-facing usage.
After deployment run **Scan Tools** in each existing ChatGPT plugin connection
to refresh imported schemas/skills. Local HTTP discovery and live VNC validation
do not prove that an existing client snapshot has been refreshed.

Run `node ops/validation/validate-vnc.mjs` against the deployed MCP for a
disposable isolated-page test of real VNC screenshot, Unicode paste, keys,
click, scroll, drag, reconnect and stale-coordinate refusal. It verifies outcomes
through CDP, cleans up the temporary page/client, and saves its report and PNG
evidence under ignored `.validation/vnc-live/`. The test replaces the remote
clipboard with generated test text and uses the shared remote pointer/focus.

### Coding files and long-running jobs

`read_file` returns line ranges plus UTF-8/BOM/newline metadata and a SHA-256 file version. `apply_patch` requires that version for updates/deletes and refuses conflicts instead of overwriting newer content. File listing/search support glob/ignore rules and cursor pagination. Binary files are excluded from text editing; large reads are streamed and returned by line range.

`start_job` is for non-interactive builds/tests that may exceed a single HTTP request. It returns a persistent job ID immediately and uses the same three command execution slots as `run_command`. HTTP disconnects do not cancel jobs. `read_job` resumes persisted logs by cursor; `cancel_job` kills the managed process tree. Job records/logs live under `%LOCALAPPDATA%\OpenAI\windows-computer-control\jobs`; logs are capacity-bounded and report truncation. A service shutdown terminates active jobs; unfinished records observed after restart are marked `interrupted` and are never replayed automatically.

Each long job has its own Windows Job Object, so cancellation also stops descendants when process-tree enumeration is unavailable. Output applies disk backpressure, and log write failures are reported as `JOB_LOG_UNAVAILABLE`. `read_job.max_bytes` is a soft page target: one complete JSON event (up to 64 KiB extra) may be returned to keep cursors on event boundaries. Keep the returned cursor unchanged for the next read. Finished history retains up to 500 jobs; logs default to 20 MiB each.

Concurrent MCP patch calls are serialized and revalidate file versions before writing. Duplicate paths in one patch are rejected. This prevents competing MCP edits from accepting the same old version; it is not a filesystem lock against external editors. Git status preserves literal Unicode and spaced paths, including rename sources.

`project_context` reports the Git root/status, only the `AGENTS.md` files applicable from project root to the requested working directory, and discovered build/test entry points with their source files. `git_diff` is read-only and paginated.

### Planning and software-engineering skills

`software-engineering` guides an inspect → preserve existing changes → edit → validate → diff loop and does not default to commit/push/deploy. `planning` is activated by explicit planning intent; it permits non-mutating exploration, asks only material questions, and produces an implementation-ready Markdown plan. It is behavioral guidance rather than a server-side global read-only switch.

The planning skill is adapted from the OpenAI Codex conversational plan template pinned in `third_party/codex-plan/SOURCE.json`. The exact upstream snapshot, source commit/path, SHA-256, Apache-2.0 license, and NOTICE are retained locally; runtime does not fetch the template from the network.

To review a newer upstream snapshot without changing the repository, run `./ops/sync-codex-plan.ps1 -Commit <40-char-sha>`. The script downloads that exact commit and shows a `git diff --no-index`; re-run with `-Apply` only after review. Applying also runs `test/skills.test.mjs` and still requires review of the adapted planning Skill before commit.

`run_command` closes stdin and is not suitable for TUI applications, prompts, REPLs, or indefinite services. Use non-interactive forms such as `codex exec`; `codex.exe --version` is covered by the automated tests.

Command stdout and stderr are drained incrementally and independently retain at most `max_output_chars`, with truncation flags. Output beyond that limit is discarded without accumulating the full output in memory. An HTTP disconnect before response completion cancels the request. Command cancellation terminates its owned process tree; partial external effects cannot be undone.

### Screenshots and RDP

`screenshot` keeps full-desktop PNG as its default. Optional capture targets are mutually exclusive: `handle`, zero-based `monitor_index` (matching `desktop_state.monitors`), or `region: {x, y, width, height}`. Regions are intersected with desktop bounds; empty intersections fail. Optional `max_width` and `max_height` preserve aspect ratio and never enlarge the image.

The text result contains the physical-pixel `region`, output `width`/`height`, and `scale_x`/`scale_y`. Convert image coordinates back to desktop coordinates with `desktop_x = region.x + image_x / scale_x` and the corresponding Y expression. Negative monitor origins are supported.

An unlocked desktop can have no foreground window; `desktop_state` remains available in that case. Typing and shortcuts require a focused window. A suspended RDP display can prevent capture even while the session is connected; the tool returns `DESKTOP_CAPTURE_UNAVAILABLE` instead of treating this as a plugin startup failure. Keep the RDP window visible for live input/capture validation.

### Validation

`npm test` covers HTTP cancellation, bounded queues/output, process descendants, worker reuse, Chrome recovery/pagination/list changes, audit recovery and log rotation. Tests needing unavailable display capture or a missing Codex executable explicitly skip those checks.

For a dedicated interactive validation run, execute `node ops/validation/validate-live.mjs` in the logged-in desktop. It starts an isolated service on port 18767 and briefly opens a dedicated test window, then restores prior focus/cursor and cleans up. Results are written under ignored `.validation/`. Set `VALIDATION_EXISTING=1` and `VALIDATION_PORT=8765` to validate a deployed instance. A report distinguishes `core_ok`, desktop input, browser read-only access and overall `ok`; it does not claim an end-to-end ChatGPT tunnel call.

Run `node ops/validation/validate-coding.mjs --long` for a real 310-second command, client disconnect/reconnect, patch/test/diff loop and preservation of an existing user edit. It creates a disposable repository and retains its report under `.validation/`. Set `VALIDATION_EXISTING=1` to exercise the deployed service instead of an isolated server. Run `node ops/validation/validate-discovery.mjs` to compare deployed tools and every Skill resource with disk and check tunnel liveness. Both are **local HTTP** validation, not proof of ChatGPT-originated calls. Model-level planning scenarios are in `ops/validation/planning-scenarios.md` and require the refreshed ChatGPT plugin.

## Later phases

Phase 2 retains persistent terminals/stdin/Windows ConPTY, Git worktrees and task isolation, and queryable task summaries with validation records. Phase 3 retains artifact previews/delivery and Windows UI Automation. These are roadmap items, not capabilities claimed by the first release. The MCP does not control ChatGPT's context compaction or run autonomous reasoning after the conversation ends.

## Automatic local deployment

The public repository does not run deployment jobs on a self-hosted runner. Use a separate private deployment repository with a dedicated Windows runner labelled `system-mcp`; only its `main` branch may run `.github/workflows/deploy-local.yml`. Do not register a personal workstation runner with a public repository. Configure Node.js on the runner PATH (or set the runner-local `SYSTEM_MCP_NODE_DIR` environment variable). The deploy script uses the installed service task's working directory unless `-Destination` is explicitly supplied. Review the exact commit before deployment. Keep hostnames, credentials, tunnel profiles and runtime/validation output outside Git. A deployment verifies MCP and all enabled tunnels after restart; failure triggers rollback.

## Linux and WSL deployment

Linux (including WSL2 with systemd) is supported alongside Windows:

- **Runtime environment**: Use `nvm` (`.nvmrc` pins Node.js `22`) and `uv` (if invoking Python tools via `run_command`/`start_job`). The Linux scripts in `ops/linux/` automatically resolve Node.js through `nvm` and include `uv` on the systemd service `PATH`.
- **Default data/log directory**: `$XDG_DATA_HOME/openai/windows-computer-control` (default `~/.local/share/openai/windows-computer-control`), containing `audit.jsonl`, `service.log`, `jobs/`, `chrome-tools.json`, `tunnels.json`, and mode-`600` `env`.
- **Shells**: `run_command` and `start_job` default to `bash` on Linux (`bash`, `sh`, and `powershell` via `pwsh` are supported).
- **Desktop worker**: `runtime/control-linux.mjs` handles `launch_application`, `open_url`, and X11 desktop actions when `DISPLAY` and X11 tools (`xdotool`, `xrandr`, `wmctrl`, `maim`/`scrot`/`import`) are available; on headless Linux/WSL without X11 tools, GUI actions fail with `INTERACTIVE_SESSION_UNAVAILABLE` / `DESKTOP_CAPTURE_UNAVAILABLE` while all coding, job, Git, Chrome DevTools, VNC, and tunnel capabilities remain healthy.

Install, manage, and verify on Linux/WSL:

```bash
nvm use
npm ci
npm test

# Install and start the systemd --user supervisor service
./ops/linux/install-service.sh

# Optional: configure OpenAI Secure MCP Tunnel
./ops/linux/set-runtime-api-key.sh
./ops/linux/setup-tunnel.sh --tunnel-id tunnel_0123456789abcdef0123456789abcdef
./ops/linux/restart-service.sh

# Inspect status and logs
systemctl --user status system-mcp.service
tail -n 50 ~/.local/share/openai/windows-computer-control/service.log
```

### Public HTTPS exposure for Gemini Enterprise (OAuth 2.0 + Bearer)

To connect from **Gemini Enterprise** (Custom MCP Server over Streamable HTTP) via your own reverse proxy (Nginx / Caddy + `frp` or SSH reverse tunnel):

1. Enable built-in OAuth 2.0 (Authorization Code + PKCE `S256` + persistent `refresh_token`) and Bearer authentication:
   ```bash
   ./ops/linux/setup-gemini-oauth.sh --public-url https://mcp.example.com
   ```
   The server enforces fail-closed authentication whenever `WINDOWS_COMPUTER_PUBLIC_URL` is configured: unauthenticated requests to `/mcp` receive `401 Unauthorized` with RFC 9728 `WWW-Authenticate` metadata.
2. Expose only `/mcp`, `/.well-known/`, and `/oauth/` over HTTPS with a publicly trusted CA certificate (keep `/healthz` private). Reference templates are provided under `ops/linux/templates/`:
   - `ops/linux/templates/nginx-mcp.conf.example`
   - `ops/linux/templates/caddy-mcp.Caddyfile.example`
   - `ops/linux/templates/frpc-mcp.toml.example`
3. In Google Cloud Console (**Gemini Enterprise → Data stores → Create data store → Custom MCP Server**), paste the printed **MCP Server URL**, **Authorization URL**, **Token URL**, **Client ID**, **Client Secret**, and scopes (`mcp offline_access`). During the OAuth popup, enter the generated **Operator Passphrase** to approve access.
