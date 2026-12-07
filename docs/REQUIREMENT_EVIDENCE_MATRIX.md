# ChatLedger requirement-to-evidence matrix

Date: 2026-12-07 · Branch `adr-011-execution-lineage` at `c916b4b` · Source: `MASTER_VISION.md` §§3, 4, 6, 7, 9–11, checked against `CHATLEDGER_DEFINITIVE_PRODUCT_ACCEPTANCE.md`.

> **2026-12-07:** the owner chose to finish ChatLedger standalone first. Current target: `docs/STANDALONE_DEFINITION_OF_DONE.md`. This matrix remains the record for the combined ChatLedger + Framer product.

**Verdict (combined product): INCOMPLETE.** Failing gates: 2 (test results and artifacts are digests only), 4 (dashboard unusable with a token; UI not re-qualified), 5 (no native joint run with Framer), 6 (owner cutover not done). Gate 1 is partly met; Gate 3 is largely met.

## Status levels

| Level | Meaning |
|---|---|
| Implemented | Code and schema exist at the cited paths. |
| Locally tested | Covered by a suite in `npm run test:all` (disposable PostgreSQL). Last run 2026-12-07: exit 0, 52 TAP tests pass, 0 fail, 1 skipped, plus 4 script suites that report by exit code. |
| Independently verified | Checked by someone other than the implementer. **No row has this yet.** |
| Live qualified | Proven on the owner's database and real Framer. **No row has this yet**; the owner database is reportedly on 001–009. |
| Partial | Some of the requirement is implemented or tested; the gap is named. |
| Missing | Not implemented. |
| Framer | Owned by Framer under §7; ChatLedger only stores the outcome. |

Test evidence is cited by suite file and test name. The assertions inside the older suites were not re-read for this matrix; that re-read is part of independent verification.

## §3 Persistent project intelligence

| Requirement | Status | Evidence |
|---|---|---|
| Projects and hierarchical structure | Locally tested | `projects-repository.ts`, `nodes-repository.ts`, migrations 001–003. `test-phase1-hierarchy.ts`: "atomic createProject and root node invariants", "node hierarchy, sibling uniqueness, archival reuse, and cycle guard", "bounded getProjectTree and getSubtree queries". |
| Folders, subsystems, files, specifications, artifacts | Locally tested | `NodeType` in `nodes-repository.ts` has all five. `framer-consumer-smoke.ts` step 3 (create, tree, update, move, archive). |
| Tasks and subtasks | Locally tested | `tasks-repository.ts`, `tasks-router.ts`. `test-tasks.ts`; `test-phase1-hierarchy.ts` "task hierarchy … and cycle guard"; `test-task-idempotency.ts` "CL-FIX-001 complete atomic task creation idempotency". |
| Task dependencies and execution relationships | Locally tested | `tasks-router.ts` `/dependencies`. `test-phase2-operations.ts` "subtasks, node-task reverse lookup, and dependency cycle guard"; ADR-011 attempt DAG in `execution-attempts.ts`, `test-execution-attempts.ts`. |
| Architectural decisions and history | Locally tested | `decisions-repository.ts` (accept, supersede, circular-chain guard), migration 012. `test-migrations-010-012.ts`. |
| Conversations and their relation to project work | Locally tested | `conversations-repository.ts`, migration 011, links to tasks, nodes and decisions. `test-migrations-010-012.ts`; `test-mcp-e2e.ts` note write and replay. |
| Implementation status and activity history | Locally tested | `activity_events`, `activity-router.ts`, receipts (migration 004). `test-phase2-operations.ts` "activity_events audit history for all Phase 2 mutations"; `test-tasks.ts` "status update and activity history". |
| Agent assignments and execution evidence | **Partial** | Execution attempts (migration 013) record a `role` (`project-worker`, `checkpoint-handoff`) but no agent identity or assignment provenance. `test-execution-attempts.ts`. |
| Test results and verification artifacts | **Partial** | Run evidence (008, 009) stores outcome plus `artifact_sha256`/`test_sha256` digests only. No run/suite/result rows, no skipped/not-run, no criterion links, no artifact media type, availability or retention. Gate 2 requires these. `test-task-run-evidence.ts`. |
| Cross-references between entities | Locally tested | `task_nodes`, `decision_nodes`, conversation links, task repository links (007). `test-phase1-hierarchy.ts` "task_nodes association integrity"; `test-task-repository-links.ts`. |
| Hierarchy and graph kept distinct | Locally tested | Hierarchy in `project_nodes`; graph computed in `project-graph.ts` with checkpoints (005). `framer-consumer-smoke.ts` step 6. |
| Conversations are not the only record of truth | Implemented | Search marks conversations `untrusted_data` (`project-search.ts`); task context separates provenance (`task-context.ts`). No dedicated prompt-injection test. |

## §4 Multi-agent development (ChatLedger's share)

| Requirement | Status | Evidence |
|---|---|---|
| Retrieve current project state and constraints | Locally tested | `/context`, `/tasks/:id/context` (16 KiB), `/search`. `test-live-context.ts`, `test-dec04-intelligence.ts`, `test-mcp-e2e.ts` "read tools against seeded data". |
| Bounded context per agent | Locally tested | 16 KiB context and search caps; MCP `--project` pin. `test-mcp-e2e.ts` "--project pinning refuses other projects". |
| Agents never share contradictory assumptions (stale-write protection) | Locally tested | `expectedVersion` on status and node updates. `test-tasks.ts` "stale update rejected"; `test-mcp-e2e.ts` "stale expected_version…". |
| Agent execution state distinct from durable state | Locally tested | Attempts never touch task status. `test-execution-attempts.ts` "…never touch canonical task state". |
| Persist actual implementation and verification outcomes | **Partial** | Same gap as test results above. |
| Planning, scheduling, agent assignment, integration | Framer | Not a ChatLedger responsibility (§7). |

## §6 Engineering reliability

| Requirement | Status | Evidence |
|---|---|---|
| Incremental migrations, never reset | Locally tested | `run-migration.ts` advisory lock and per-migration ledger. `test-phase1-hierarchy.ts` "migration runner idempotency", "migration failure rollback"; `test-migrations-010-012.ts` "incremental 001-009 upgrade". |
| Parameterized SQL | Implemented | All queries use `$n` placeholders; no automated check. |
| Project and user ownership | Locally tested | `test-projects.ts` "another user cannot see project"; `test-read-only-routes.ts`; `test-mcp-e2e.ts` "foreign project or task returns 404 with no writes". |
| Relationship validation and cycle prevention | Locally tested | Node, task, dependency and decision-supersession cycle guards (tests above). |
| Transactions for related mutations | Locally tested | `test-task-run-evidence.ts` "…audited atomically", "atomic managed evidence publication serializes with graph mutations". |
| Protect against stale updates | Locally tested | `test-phase2-operations.ts` "version-aware updateNode and conflict rejection", "version-aware moveNode". |
| Preserve activity history and provenance | Locally tested | See activity history row. |
| Test actual behaviour | Locally tested | All suites run against real disposable PostgreSQL via `verify-disposable.cjs`. |
| Record failures and unresolved issues | Partial | This matrix and `docs/IMPLEMENTATION_HANDOFF.md`; the handoff predates ADR-011 and the MCP server. |

## §7 Architectural boundaries

| Requirement | Status | Evidence |
|---|---|---|
| ChatLedger owns state, retrieval, hierarchy/graph, decisions, tasks, evidence | Implemented | `services/api`. No orchestration code in ChatLedger. |
| Reuse Framer retrieval; do not duplicate it | Implemented | Search is bounded PostgreSQL full-text only; no source retrieval inside ChatLedger. |

## §9 Framer integration

| Requirement | Status | Evidence |
|---|---|---|
| Reusable, provider-neutral interface | Locally tested | `/framer/v1` (`docs/openapi.v1.json`, `docs/FRAMER_INTEGRATION_CONTRACT.md`) and the MCP server (`services/mcp`). `framer-consumer-smoke.ts`; `test-mcp-e2e.ts`. |
| Stable contracts | Locally tested, not live | Framer smoke passes against the in-repo client simulation. Native joint run with the real Framer CLI not done (Gate 5). |
| No premature distributed infrastructure | Implemented | Single Express process plus PostgreSQL. |

## §10 Governance and §11 success (ChatLedger's share)

| Requirement | Status | Evidence |
|---|---|---|
| Resume without reconstructing history | Locally tested, not live | `framer-consumer-smoke.ts` step 7 "Post-Restart Continuity Retrieval"; `test-dec04-intelligence.ts`; `test-mcp-e2e.ts` second-launch `task_context`. No real-project, second-session run yet. |
| Start a project and establish its architecture | Locally tested | Project and node creation; MCP `create_project`. |
| Persist → Resume step of the governance loop | Partial | Works via MCP instructions and notes; depends on agents following them. |
| Demonstrate the full workflow | Missing | Needs Gate 5 native run. |
| Usable workspace UI (Gate 4) | **Partial** | `public/graph.js` has 2D and 3D; `test-frontend-qualification.ts`, `test-control-pages.ts`. Defect: `apps/web` sends no bearer token, so every `/api` call returns 401 once `CHATLEDGER_LOCAL_TOKEN` is set. Not re-qualified with screenshots. |

## Gate summary

| Gate | Status | Blocking items |
|---|---|---|
| 1 Baseline | Partial | No release manifest or source hashes for the current tree; Framer contract diffs not re-sent. |
| 2 Execution and verification intelligence | **Fail** | Structured test results, skipped/not-run, criterion links, artifact metadata; agent identity on attempts. |
| 3 Project intelligence and retrieval | Largely met | Realistic-query search evaluation and prompt-injection tests not recorded. |
| 4 Workspace | **Fail** | Dashboard 401 with token; no screenshot regression for 2D/3D. |
| 5 Native end-to-end with Framer | **Fail (external)** | Needs real Framer build; owned jointly with Codex. |
| 6 Owner cutover | **Fail (approval)** | Owner database on 001–009; needs backup, restore rehearsal and approval. Do not run `db:migrate` on it before then. |

## Next ChatLedger-owned work, in dependency order

1. Gate 2: design structured test-result and artifact records (schema proposal for approval; no implementation before it).
2. Gate 4: send the bearer token from the dashboard (or proxy it server-side), then screenshot-qualify 2D/3D.
3. Gate 1: release manifest with source hashes for the current tree.
4. Gate 3: realistic search evaluation and an injection test for conversation text.
5. Gates 5–6: prepare the owner approval package; run the native joint pilot when Framer is ready.
