# Project structure and migration status

The live project root is the working directory of the installed `OpenAI Windows Computer Control` scheduled task. Keep the machine-specific path in local configuration, not the repository.

The earlier preview/original `windows-computer-control` and `windows-computer-control-restructured` directories were retired after validation. Do not use them as deployment targets.

## Current layout

- `src/` - Streamable HTTP MCP entrypoint and Node.js implementation.
- `src/core/` - desktop/process/queue/logging, Chrome proxy, coding file tools, reconnectable jobs, project/Git context, and Skill registry.
- `src/paths.mjs` - centralized project/runtime paths.
- `runtime/` - supervisor, command runner, Windows desktop worker, job guard, and hidden launcher.
- `ops/` - installation, deployment, tunnel configuration, maintenance, and validation scripts.
- `skills/` - MCP skills/resources discovered dynamically by the Skill registry.
- `third_party/codex-plan/` - pinned upstream Codex planning-template snapshot plus source metadata, Apache-2.0 license, and NOTICE.
- `fixtures/` - automated test/validation fixtures.
- `test/` - Node test suite.

## Current deployment model

Deployment jobs are permitted only in a private deployment repository on `main`, using a dedicated Windows runner labelled `system-mcp`. Do not register a personal runner with a public repository. The workflow:

1. checks out full Git history;
2. installs dependencies and runs the complete test suite;
3. invokes `ops/deploy-local.ps1` with the exact GitHub SHA;
4. stops the live service tree, resets the live repository to that SHA, runs `npm ci`, and restarts the scheduled task;
5. verifies the expected runtime version, MCP health, tunnel health/parentage, executable paths, and a real MCP `run_command` smoke test;
6. rolls back to the previous commit if cutover verification fails.

The deploy script refuses to overwrite tracked local modifications in the live repository.

## Plugin refresh

Tool and Skill discovery in a ChatGPT plugin is a client-side snapshot. After deploying changed tool schemas or files under `skills/`, run **Scan Tools** in the plugin editor and verify the imported tool/Skill set. Server-side deployment alone does not rewrite an existing plugin draft.