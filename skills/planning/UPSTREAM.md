# Upstream reference

This planning skill is adapted from OpenAI Codex `codex-rs/collaboration-mode-templates/templates/plan.md` at commit `6bfc58a688a73c287da51797d99c3345caecbae8`.

The exact upstream snapshot, SHA-256 digest, Apache-2.0 license, and NOTICE are stored under `third_party/codex-plan/`.

Adaptation changes:

- removes Codex collaboration-mode developer-message switching;
- removes the dedicated `request_user_input` requirement;
- removes `update_plan`/special plan-card coupling and `<proposed_plan>` rendering tags;
- keeps the three-phase explore, clarify, decision-complete plan workflow;
- scopes non-mutating exploration to ChatGPT + this MCP and explicitly avoids a global planning-mode state.