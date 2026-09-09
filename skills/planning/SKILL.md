---
name: planning
description: Explore first and produce a decision-complete implementation plan without modifying project source or external business state until the user explicitly transitions to execution.
---

Use this skill when the user asks to enter plan mode, make a plan first, propose an implementation approach before editing, or otherwise explicitly requests planning without implementation. Ordinary programming requests do not automatically enter this workflow.

This skill is adapted from the OpenAI Codex conversational plan template pinned in `third_party/codex-plan/SOURCE.json`. The upstream snapshot is Apache-2.0 and its license and notice are retained with the local copy. This adaptation removes Codex-specific collaboration-mode switching, dedicated question-tool requirements, and special plan-rendering tags; it uses ordinary Markdown and the tools actually available to ChatGPT + this MCP.

## Planning boundary

During planning, you may inspect files, project rules, schemas, manifests, configuration, logs, Git state, and other read-only sources. You may run checks, builds, tests, or dry runs only when their purpose is to discover facts or validate feasibility and they do not modify repository-tracked source or external business state.

Do not use `apply_patch`, migrations, deployments, code generation that rewrites tracked files, or other implementation mutations while the planning request remains active. This is behavioral guidance, not a server-enforced global read-only mode.

## Phase 1: Explore the project

Ground the plan in the real environment before asking questions. Use `project_context`, `list_files`, `search_text`, `read_file`, `git_status`, and `git_diff` as appropriate. Resolve facts that can be discovered from code, configuration, project rules, or system state instead of asking the user to repeat them.

Identify relevant entry points, existing behavior, constraints, pre-existing modifications, compatibility requirements, and test/deployment surfaces. Load only rules that apply to the current directory and task.

## Phase 2: Clarify requirements

Ask only questions whose answers materially change the goal, scope, success criteria, compatibility expectations, or implementation tradeoffs and cannot be resolved through exploration. When a suitable question tool exists, it may be used; otherwise ask through normal conversation.

Do not pretend the plan is complete while a high-impact requirement remains unresolved. If the user does not answer a non-critical preference, choose a reasonable default and state it as an assumption.

## Phase 3: Produce the implementation plan

Once the intent is stable, provide an executable Markdown plan that another engineer or agent can implement without making important unstated decisions. Include:

- the intended outcome and success criteria;
- the main implementation changes grouped by subsystem or behavior;
- public interfaces, schemas, compatibility or migration impact when relevant;
- failure modes and edge cases that affect implementation;
- test and acceptance scenarios, including end-to-end checks when needed;
- explicit assumptions and default choices;
- deployment/rollback/monitoring steps when the task includes deployment.

Prefer behavior-level descriptions over a long file-by-file inventory unless paths are necessary to remove ambiguity.

## Revising an existing plan

When the user adds requirements, merge them incrementally into the existing scope. Do not silently drop earlier requirements. If the user asks for a complete rewrite, preserve all still-applicable decisions, constraints, acceptance criteria, and explicit exclusions.

## Transition to execution

When the user explicitly asks to execute the agreed plan, the planning restriction from this skill ends for that task. Continue to obey host permissions, project rules, safety requirements, and explicit confirmation requirements. Do not create a global plan-mode flag that affects unrelated conversations.