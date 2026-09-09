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
- The MCP Skills extension automatically discovers bundled skills. The current set is `browser-cdp-first`, `software-engineering`, and `planning`; each skill and bundled resource is exposed with a SHA-256 digest.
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

The profile is named `windows-computer-control`, targets `http://127.0.0.1:8765/mcp`, and exposes the tunnel-client operator UI on loopback port `8766`.

## Install login autostart

Run this only after the tunnel profile and runtime key pass `doctor`:

```powershell
.\ops\install-autostart.ps1
```

The scheduled task runs only for the logged-in user through Windows Script Host, so login does not create or depend on a terminal window. It starts the HTTP MCP, verifies its PID through `/healthz`, then starts `tunnel-client`; either process exiting causes the pair to restart. Windows Job Objects own service and command descendants so exits do not leave orphan helpers. Desktop actions share a hidden persistent PowerShell worker; each command has an independent bounded runner.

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

The server exposes 24 built-in tools (13 Windows-control tools plus 11 coding/job tools) plus every tool dynamically advertised by `chrome-devtools-mcp`:

- Read: `desktop_state`, `screenshot`, `list_windows`
- Desktop input: `focus_window`, `move_mouse`, `click_mouse`, `drag_mouse`, `scroll_mouse`, `type_text`, `press_keys`
- Launching: `launch_application`, `open_url`
- Command line: `run_command`
- Browser: every upstream tool is exposed as `chrome_devtools_<upstream name>` to avoid collisions; descriptions, JSON Schemas, annotations, results, and errors are otherwise forwarded unchanged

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

Pushes to `main` run `.github/workflows/deploy-local.yml` on the dedicated `system-mcp` self-hosted Windows runner. The workflow tests the checkout, then deploys the exact commit to `C:\Users\war7n\Documents\ChatGPT\system_mcp` and verifies the MCP service and tunnel after restart.
