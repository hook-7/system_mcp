# Validation record

## 2026-09-09 — coding environment and planning Skills, 1.2.1

The first-phase implementation was already committed as 1.2.0 when this run
started (working-tree base `4aec730`). This run audited that implementation,
fixed acceptance gaps, and reloaded the existing local service to **1.2.1**.
Changes in this run remain in the working tree; no remote push was performed.

### Completed checks

- `npm test`: **45 tests, 43 passed, 2 skipped, 0 failed**. Full output is retained
  in `.validation/first-phase-tests.txt` (ignored runtime evidence).
- The two skips are a Codex executable unavailable to the test process and
  desktop capture unavailable in the current RDP/display context.
- Regressions cover competing file versions, literal replacement characters,
  duplicate patch paths, Unicode/spaced Git paths and rename sources, small-page
  JSON log boundaries, output backpressure, log write failure, timeout, and
  descendants that actually exist before cancellation.
- Long jobs now have a dedicated Windows Job Object. The initial stronger
  cancellation test reproduced surviving descendants; the new runner passed it.
- Existing Windows/Chrome proxy, HTTP cancellation, audit and queue tests pass.
- Live discovery verifies **24 built-in tools + 29 Chrome tools**, three Skills
  (`browser-cdp-first`, `planning`, `software-engineering`), and every advertised
  Skill resource against the current local digest/content. The live service is
  1.2.1 and tunnel liveness responds `live`. Evidence:
  `.validation/discovery-report.json`.
- An isolated local HTTP run completed a real 310-second job after disconnect
  and reconnect, with patch/test/diff, artifact discovery, and a pre-existing
  user edit preserved: `.validation/coding-FpeWnR/report.json`.
- On the live **1.2.1** service, job
  `6eabb39c-3c89-4b04-9359-c054972a5f8e` completed successfully in **311,088 ms**,
  after disconnect/reconnect, with `tests-ok` and the requested artifact. Its
  subsequent Git diff check failed because the sandbox-created fixture was
  owned by another account. The unsuccessful overall report is retained intact:
  `.validation/coding-LyQLIL/report.json`.
- The deployed fixture setup now creates the repository through the service
  account; no global Git trust configuration is changed. A follow-up live
  patch/test/artifact/diff loop passed and preserved the user edit:
  `.validation/coding-6PGLsu/report.json`. This follow-up uses a short job;
  the long-duration result above is reported separately.

### Explicit remaining acceptance boundaries

- ChatGPT **Scan Tools and actual imported-tool calls are not verified**. The
  connector available to this conversation returned `Unknown tool` for its
  old `windows_computer_control.run_command` name. Browser control setup failed
  before connecting (`failed to write kernel assets`, OS error 3).
- Planning content/registration tests pass, but **model behavior is not proven
  by those tests**. Run `ops/validation/planning-scenarios.md` after refreshing
  the ChatGPT plugin; record the imported digest and conversation evidence.
- `npm run check:chrome` timed out on the live read-only browser call. Tool
  discovery and fake-child recovery tests do not substitute for that check.
- Local HTTP and tunnel liveness do not establish a ChatGPT-originated end-to-end
  Tunnel flow. This remains open until the refreshed client completes it.
- Phase 2 (interactive terminals, worktrees, task-history recovery) and Phase 3
  (artifact previews, Windows UI Automation) remain the agreed roadmap.

## Historical record — 2026-09-06 optimization

Validated on 2026-09-06, Windows/RDP, Node.js 24.12.0.

## Deployed result

- Version **1.1.1** runs from this workspace under the existing `OpenAI Windows Computer Control` scheduled task.
- Production MCP remains on `127.0.0.1:8765`; tunnel liveness remains on `127.0.0.1:8766`.
- Production health and command smoke tests passed. No rollback was required.
- Chrome MCP intentionally remains `npx -y chrome-devtools-mcp@latest --autoConnect`, as requested. No pinned Chrome dependency was retained.
- Chrome exposed 29 tools; a real read-only `list_pages` call passed after the user accepted Chrome's remote-debugging prompt.
- `tunnel-client doctor --profile windows-computer-control --health.listen-addr 127.0.0.1:0 --json` exited 0 with all 14 checks passing. This verifies configuration and local reachability, not a ChatGPT-originated round trip.
- The temporary `OpenAI Windows Control Validation` scheduled task was removed.

## Automated and interactive checks

The final automated run contained **23 tests: 21 passed, 2 skipped, 0 failed**. The skipped checks required a Codex executable visible to the test environment and Windows display capture available to that test process. A prior unrestricted run also passed the Codex version check.

Coverage includes Chrome initial failure/reconnect, paginated tool discovery and list changes, no replay after a browser crash, HTTP/native availability during Chrome failure, queue overflow/expiry/cancellation, HTTP disconnect cancellation, command output bounds and Unicode, descendant termination, persistent worker reuse/recovery, argument validation, audit redaction/failure/recovery, and log rotation.

A separate interactive task on port 18767 passed:

- Window focus, mouse click, text entry/replacement, Ctrl+A receipt and modifier release.
- Negative, positive and zero wheel input, verified by the dedicated test window's event state.
- Window capture scaled from 520×360 to 260×180.
- Monitor capture scaled from 1920×1080 to 320×180.
- Region capture scaled from 100×80 to 50×40, with coordinate mapping metadata.

Production independently passed screenshot capture (1920×1080 to 1280×720), command execution and 20 desktop-state reads using one persistent worker PID.

## Measured latency

Twenty desktop-state calls per run on the same machine:

| Run | Median | P95 |
|---|---:|---:|
| Original production service | 580.8 ms | 639.2 ms |
| Optimized production service | 19.0 ms | 38.5 ms |

The production median fell about 96.7%. Separate isolated runs were faster, but the table uses production measurements. RDP visibility and foreground state changed during testing, so these measurements are observations rather than a fixed performance guarantee.

## Remaining client and hardware checks

- Run **Scan Tools** in the ChatGPT plugin editor to import the updated screenshot arguments and tool definitions. That client-side scan and a ChatGPT-originated tunnel call were not verified in this run.
- Only a single 1920×1080 display was available. Negative monitor origins and mixed-DPI multi-monitor behavior have implementation support but were not validated on live multi-monitor hardware.
- A connected RDP session can still have suspended display capture. Desktop state no longer incorrectly requires a foreground window; capture reports `DESKTOP_CAPTURE_UNAVAILABLE` when Windows returns an invalid display handle. Typing still requires a focused window.

Local reports live in ignored `.validation/`. The pre-change snapshot is `../tmp/optimization-baseline`; the original task action snapshot and timing file are next to it. No runtime key was copied into these artifacts.
