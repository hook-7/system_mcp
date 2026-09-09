# Proposed project structure

This directory is a non-live preview. The currently deployed service still runs from the original `windows-computer-control` directory.

## Layout

- `src/` - HTTP MCP entrypoint and core Node.js implementation.
- `src/core/` - desktop, process, queue, logging, and Chrome proxy modules.
- `src/paths.mjs` - centralized project/runtime path definitions.
- `runtime/` - supervisor, command runner, Windows desktop worker, job guard, and hidden launcher.
- `ops/` - installation, deployment, tunnel configuration, and maintenance scripts.
- `ops/validation/` - live/deployed validation helpers.
- `skills/` - MCP skills/resources.
- `fixtures/` - automated test and validation fixtures.
- `test/` - Node test suite.

## Planned cutover

1. Preserve the current working deployment and its scheduled task.
2. Copy this validated layout into the real project directory in one controlled change.
3. Update the scheduled task with `ops/install-autostart.ps1`.
4. Start the service and verify `/healthz` plus MCP `run_command`.
5. Run automated tests and validation.
6. Keep a rollback snapshot until the new layout has been stable.
