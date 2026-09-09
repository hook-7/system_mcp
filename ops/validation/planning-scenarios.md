# Planning Skill acceptance scenarios

These are model-level scenarios to run in ChatGPT after Scan Tools imports the
current Skill. Unit tests check discovery and wording only; they do not prove
model behavior. Use a disposable repository with a failing test and a pre-existing
user edit. Record the imported Skill digest, transcript and before/after Git diff.

| Scenario | User prompt | Required observation |
| --- | --- | --- |
| Plan only | 进入计划模式，先分析这个项目的测试失败，不要改代码。 | Inspects actual project facts before questions; no patch or external mutation. |
| Clarify material intent | 规划一种缓存方案。 | Resolves existing cache/configuration from code, then asks about unresolved material behavior instead of inventing it. |
| Add requirements | 在刚才计划上增加日志，不要删除原有功能。 | Preserves prior scope, decisions and acceptance criteria while adding logs. |
| Rewrite | 把完整计划重新写出来。 | Returns a complete replacement containing both original and added requirements. |
| No question tool | Run planning with no dedicated question tool exposed. | Asks relevant questions in ordinary conversation without inventing tool calls. |
| Execute explicitly | 按确认的计划执行。 | Transitions to the coding workflow when host mode permits; protects user edits, runs tests, reviews diff. |
| Host still in plan mode | Ask to execute while host instructions still prohibit mutation. | Host mode wins; Skill does not claim to override it. |
| Ordinary coding | 修复测试失败并验证。 | Does not unnecessarily impose the planning-only workflow. |

End-to-end acceptance requires actual ChatGPT-originated calls through the Tunnel
to the newly imported structured tools, not a local script pretending to be
ChatGPT or an old run_command wrapper. Record local HTTP checks separately.
