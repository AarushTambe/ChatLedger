# ChatLedger — Implementation Handoff & Architectural Review Package

## 001–012 integration candidate

The candidate pairs API v1, graph algorithm `full-v2` and `review-context:v2` with the Framer assisted client. It contains migrations 010–012, scoped conversation delivery and retrieval, freshness-bound evidence, transactional idempotency and the graph UI. It uses the current default branch as its base. Staged cutover copies, private owner data and deployment configuration remain outside this source candidate.

The disposable harness exercises the populated 009 → 012 upgrade, duplicate preflight, concurrent evidence and task idempotency, and API compatibility. Live owner migration and publication remain separately approved operations. Migration 013 stays deferred.

API TypeScript checking and graph JavaScript syntax checking passed. Disposable verification passed the incremental upgrade, consumer contract, scoped observations and links, and evidence concurrency. The combined suite exposed a graph asset 404 from an installation inside a hidden directory. The route now serves the two fixed filenames from their explicit public root. The targeted disposable rerun passed live graph and context, workspace API, backup and restoration, and all readiness cases.

The exact paired Framer build initialized and linked a fresh repository. Disposable PostgreSQL returned one scoped conversation after exact replay, denied an unauthenticated read, and served the stored excerpt to a separate authenticated MCP process. The verified scope ends at disposable operation.

Date: 2026-12-03 | Branch: `main` (`antigravity-dev` at same commit) | Base Commit: `f0c4282` (`feat:node updates, moves, bounded tree queries, task dependencies`)

---

## 1. Baseline & Preserved State

- **Git Branch / Base**: `antigravity-dev` at `f0c4282`.
- **Preserved Dirty / Untracked Files**:
  - Tracked modified at baseline: `package.json`, `services/api/src/local-owner.ts`, `services/api/src/server.ts`, `services/api/src/tasks-repository.ts`.
  - Baseline SHA-256 hashes recorded prior to edits (private backup stored in conversation scratch):
    - `2D57890029B98180193FC93892E9C91EE3EB2D101080D48360B0392C9AB8CD42  package.json`
    - `9C95DA1E7FD47DC4A819D2C9BEC527FF4C9808ECF3655FC4132540013B7B6C05  services/api/src/local-owner.ts`
    - `06E09AFC3CE3BEE33B252B09C4713FCFEB4EC034F2AAA9657371DBE2454886F8  services/api/src/server.ts`
    - `E593F4BD54BD745B51117E3F1A109CBABF6954DCB9411434B631A14598C7835F  services/api/src/tasks-repository.ts`
  - Untracked files preserved intact: `ANTIGRAVITY_CHATLEDGER_COMPLETION_ORDER.md`, `repomix-output.xml`, `repomix/`, `services/api/migrations/004`–`009`, `services/api/public/`, new `services/api/src/*` modules, and `tests/*`.
- **Owner Database**: Untouched. Zero tests or mutations were executed against `DATABASE_URL` in `.env`. All verification used `tests/verify-disposable.cjs` with an isolated temporary PostgreSQL 18 cluster in `os.tmpdir()`.

---

## 2. Checkpoint Status Summary

| Checkpoint | Description | Status | Notes |
| --- | --- | --- | --- |
| **CL-DEC03-01** | Finish readiness and regression verification | **Locally tested** | Fixed `services/api/src/schema-readiness.ts` so `GET /framer/v1/readiness` verifies column defaults, exact canonical check constraint predicates, and cascading FKs. All 10/10 readiness subtests and full `verify-disposable.cjs` suite pass. |
| **CL-DEC03-02** | Atomic managed evidence publication (ADR-010) | **Locally tested** | Implemented `lockProjectGraph` (`chatledger:project_graph`) + `readProjectGraph(..., client)` across `project-graph.ts`, `graph-checkpoints.ts`, `nodes-repository.ts`, `tasks-repository.ts`, `scoped-task-status.ts`, `task-run-evidence.ts`, and `task-run-evidence-router.ts`. Verified with deterministic 2-connection PostgreSQL concurrency tests in `tests/test-task-run-evidence.ts` (3/3 pass). |
| **Section 4** | Compatible evidence/continuity improvements | **Verified (No defects found)** | Inspected `task-run-evidence.ts`, `task-run-evidence-format.ts`, `task-run-evidence-router.ts`, `control-router.ts`, `control-page.ts`, `linked-projection.ts`, `public/control.js`, `public/graph.js`. Bounded reads, scope, keyset ordering, replay, and mode labels are sound. |
| **Section 5 (DEC04/05)** | Practical persistent project intelligence design package | **Planned (Awaiting Architect/Owner Approval)** | Concrete designs for A (Bounded Context), B (Repository Sync), C (Multi-Agent Continuity), D (Dashboard), and E (Integration Acceptance) in Section 4 below. |

### CL-DEC03-01 Changes & Verification Evidence
- **Changed file**: `services/api/src/schema-readiness.ts`
  - Added `requiredDefaults` check against `pg_catalog.pg_attrdef` (`task_run_evidence.created_at`, `task_repository_links.id`, `activity_events.id`, `activity_events.occurred_at`, `project_graph_checkpoints.created_at`, `repository_graph_observations.stored_at`, `task_repository_links.created_at`).
  - Replaced substring `strpos(...)` check-constraint inspection with exact `pg_catalog.pg_get_expr(c.conbin, c.conrelid)` predicate matching for `project_graph_checkpoints_revision_check`, `task_run_evidence_artifact_sha256_check`, `task_run_evidence_mode_check`, `task_run_evidence_outcome_check`, and `task_run_evidence_managed_metadata_check`.
  - Added `requiredForeignKeys` check against `pg_catalog.pg_constraint` (`contype = 'f'`, `convalidated`, `confdeltype = 'c'`) for `task_run_evidence -> tasks`, `task_run_evidence -> project_graph_checkpoints`, and `project_graph_checkpoints -> projects`.
- **Verification**:
  - `node tests/verify-disposable.cjs` (exit code `0`):
    - Migrations `001`–`009` applied cleanly.
    - `test-projects.ts`, `test-tasks.ts`, `test-phase1-hierarchy.ts`, `test-phase2-operations.ts`: PASS.
    - `test-repository-observations.ts`: 2/2 pass.
    - `test-task-repository-links.ts`: 2/2 pass.
    - `test-task-run-evidence.ts`: 2/2 pass.
    - `test-control-pages.ts`: 2/2 pass.
    - `test-live-context.ts`: 1/1 pass (loopback graph median 7.2 ms, max 7.8 ms).
    - `test-schema-readiness.ts`: 10/10 pass.
  - Note: `FRAMER_TEST_REPO_ROOT`, `FRAMER_MANAGED_PILOT_SCRIPT`, and `CHATLEDGER_TEST_PLAYWRIGHT` were not set in the environment, so those optional integration blocks inside `test-task-run-evidence.ts` did not execute.

---

## 3. Architectural Review Package: CL-DEC03-02 — Atomic Managed Evidence Publication

### 3.1 Root Cause & Graph Writer Inventory
`readProjectGraph(ownerId, projectId)` (`services/api/src/project-graph.ts`) computes `revision` (SHA-256 of `{ schemaVersion, partial, nodes, edges }`) from four tables:
1. `projects` (`user_id`, `id`, `name`, `updated_at`)
2. `project_nodes` (`user_id`, `project_id`, `id`, `parent_id`, `name`, `node_type`, `lifecycle_state <> 'archived'`, `updated_at`, limit 80)
3. `tasks` (`user_id`, `project_id`, `id`, `parent_task_id`, `title`, `status`, `version`, `updated_at`, limit 40)
4. `task_dependencies` (`task_id`, `depends_on_task_id`, `created_at` between `visible_tasks`, limit 160)

**Writers that affect `readProjectGraph` revision**:
- `projects-repository.ts`: `createProject` (new project + root node).
- `nodes-repository.ts`: `createNode`, `updateNode`, `moveNode`, `archiveNode`.
- `tasks-repository.ts`: `createTask` (when `projectId !== null`), `updateTaskStatus` / `changeTaskStatus` (when `task.project_id !== null`), `addTaskDependency` (when either/both tasks have non-null `project_id`).
- `scoped-task-status.ts`: `updateScopedTaskStatus` (calls `changeTaskStatus`).
- Direct SQL deletions/cascades: `DELETE FROM projects` (`trg_projects_before_delete_cleanup`), `DELETE FROM users` (`trg_users_before_delete_cleanup`).

**Writes that do NOT affect `readProjectGraph` revision**:
- `repository-observations.ts` (`repository_graph_observations`)
- `task-repository-links.ts` (`task_repository_links`)
- `task-run-evidence.ts` (`task_run_evidence`)
- `graph-checkpoints.ts` (`project_graph_checkpoints` — reads graph, inserts snapshot)
- `tasks-repository.ts`: `linkTaskToNode`, `unlinkTaskFromNode` (`task_nodes` is not queried by `readProjectGraph`).
- `activity_events`, `conversations`, `decisions`, and unscoped tasks (`project_id IS NULL`).

**Boundary Note**: PostgreSQL advisory locks are cooperative at the API/repository layer. Direct privileged SQL writes (e.g., manual `psql` mutations outside the API) bypass advisory locks unless enforced by triggers; this contract guarantees atomicity across all ChatLedger API/repository writers and managed evidence publication.

### 3.2 Common Serialization Protocol & Strict Lock Ordering
Use a per-project transaction-scoped advisory lock:
`SELECT pg_advisory_xact_lock(hashtext('chatledger:project_graph'), hashtext($1::text))`

To eliminate deadlocks with existing `003_hierarchy_and_deletion_triggers.sql` locks and `FOR UPDATE` row locks, every writer and managed publisher MUST acquire locks in this strict total order:
1. **Level 1 (Idempotency key lock, if any)**:
   - `task-status:${ownerId}:${projectId}:${idempotencyKey}` (in `updateScopedTaskStatus`)
   - `run-evidence:${ownerId}:${projectId}:${taskId}:${runId}` (in `recordRunEvidence`)
   *(Disjoint key spaces; never nested.)*
2. **Level 2 (Project graph lock(s))**:
   - `pg_advisory_xact_lock(hashtext('chatledger:project_graph'), hashtext(projectId))`
   - For multi-project operations (`addTaskDependency`), first perform a lock-free `SELECT id, project_id FROM tasks WHERE user_id = $1 AND id IN ($2, $3)`, collect distinct non-null `project_id`s, sort ascending lexicographically, and acquire `project_graph` locks in sorted order.
   - For `nodeId`-keyed operations (`updateNode`, `moveNode`, `archiveNode`) and `taskId`-keyed `updateTaskStatus`, first perform a lock-free `SELECT project_id FROM ... WHERE id = $1 AND user_id = $2`, acquire `project_graph` lock if `project_id` is non-null, and **then** execute `SELECT ... FOR UPDATE`.
3. **Level 3 (Existing repository/trigger locks)**:
   - `task_dependencies` user lock (`addTaskDependency`)
   - `tasks_tree` trigger lock (`fn_tasks_hierarchy_and_scope_guard`)
   - `project_nodes_tree` trigger lock (`fn_project_nodes_hierarchy_guard`)
4. **Level 4 (Row locks `FOR UPDATE`)**:
   - `tasks` / `project_nodes` row locks.

**Isolation & Snapshot Visibility**:
- Transactions run in PostgreSQL `READ COMMITTED` with `SET LOCAL lock_timeout = '1500ms'`.
- Because `pg_advisory_xact_lock` executes *before* any `SELECT ... FOR UPDATE` or `readProjectGraph(..., client)`, every subsequent statement in `READ COMMITTED` obtains a fresh snapshot reflecting all committed mutations from prior lock holders.
- On `55P03` (`lock_not_available`), roll back cleanly and return `503` (`{ error: "Project graph is busy; retry shortly." }`).

### 3.3 Managed Publication & Exact Replay Semantics
In `recordRunEvidence(ownerId, projectId, taskId, input)`:
1. `BEGIN` + `SET LOCAL lock_timeout = '1500ms'`.
2. Acquire Level 1 lock: `pg_advisory_xact_lock(hashtextextended('run-evidence:' || ownerId || ':' || projectId || ':' || taskId || ':' || input.runId, 0))`.
3. **Replay check before graph freshness**:
   - Query `task_run_evidence` for `(ownerId, projectId, taskId, input.runId)`.
   - If found:
     - If all fields (`mode`, `outcome`, `checkpoint_revision`, `artifact_sha256`, `source_sha256`, `candidate_sha256`, `test_sha256`) match: `COMMIT` and return `{ state: "saved", receipt }` (**200 OK**, even if the project graph changed later; zero duplicate audit events).
     - Otherwise: `ROLLBACK` and return `{ state: "conflict" }` (**409 Conflict**).
4. **First submission**:
   - If `input.mode === "managed-local-verified"`:
     - Acquire Level 2 lock: `pg_advisory_xact_lock(hashtext('chatledger:project_graph'), hashtext(projectId))`.
     - Verify `tasks` row `(ownerId, projectId, taskId)` and `project_graph_checkpoints` row `(ownerId, projectId, input.checkpointRevision)` exist; if not, `ROLLBACK` and return `{ state: "missing" }` (**404 Not Found**).
     - Call `readProjectGraph(ownerId, projectId, client)` on the **same `PoolClient`**.
     - If `!currentGraph || currentGraph.revision !== input.checkpointRevision`: `ROLLBACK` and return `{ state: "stale", currentRevision: currentGraph?.revision }` (**409 Conflict**, `{ error: "Project graph has changed since checkpoint.", code: "STALE_GRAPH_CHECKPOINT" }`).
   - Atomically `INSERT INTO task_run_evidence ...` and `INSERT INTO activity_events ...` (preserving existing `fixture` / `assisted-user-reported` behavior when not managed).
   - `COMMIT` and return `{ state: "saved", receipt }` (**200 OK**).
   - Canonical `tasks.status` and `tasks.version` are never modified.

### 3.4 File-by-File Contract & Migration Need
- **Migration needed?**: **No new migration required** for advisory-lock serialization (`001`–`009` schema already supports all constraints and tables).
- **Files to update upon approval**:
  1. `services/api/src/project-graph.ts`: accept optional `client?: PoolClient` in `readProjectGraph(ownerId, projectId, client?)`; add shared helper `lockProjectGraph(client, ...projectIds)` (sorts distinct non-null UUIDs and acquires `pg_advisory_xact_lock` with `SET LOCAL lock_timeout = '1500ms'`).
  2. `services/api/src/projects-repository.ts`: acquire `lockProjectGraph` in `createProject` (after `projects` insert? No—`createProject` creates a brand-new `project.id`, so no concurrent writer can know `project.id` before commit; still safe to lock after `INSERT INTO projects` or omit).
  3. `services/api/src/nodes-repository.ts`: `createNode`, `updateNode`, `moveNode`, `archiveNode` acquire `lockProjectGraph(client, projectId)` before `FOR UPDATE`.
  4. `services/api/src/tasks-repository.ts`: `createTask`, `changeTaskStatus`, `addTaskDependency` acquire `lockProjectGraph` before `FOR UPDATE` / `task_dependencies` lock.
  5. `services/api/src/task-run-evidence.ts` & `task-run-evidence-router.ts`: implement two-level lock + replay-first + `readProjectGraph(..., client)` freshness check + `409 STALE_GRAPH_CHECKPOINT` / `503` lock timeout mapping.
- **Framer Cross-Repository Contract**:
  - Framer must treat `409` with `code: "STALE_GRAPH_CHECKPOINT"` as a stale first-publication rejection (re-read graph, create fresh checkpoint, re-verify before re-submitting with a new `runId`), while retrying exact `runId` + payload on transient `503` / network failures.

### 3.5 Required Concurrent Acceptance Tests (Post-Approval)
Wire into `tests/test-task-run-evidence.ts` (executed by `tests/verify-disposable.cjs`) using **two independent PostgreSQL connections** and deterministic synchronization (e.g., an open transaction holding `project_graph` lock or `tasks` update):
1. Writer-first: Writer updates task status (uncommitted), publisher starts managed `POST /run-evidence` against old checkpoint, writer commits -> publisher must reject `409 STALE_GRAPH_CHECKPOINT` with 0 evidence rows and 0 audit events.
2. Publication-first: Publisher holds `project_graph` lock or completes first -> writer waits cleanly and either commits after publication (valid serialized outcome) or publisher succeeds on current revision.
3. Concurrent identical managed replays -> both `200`, identical receipt, exactly 1 audit event.
4. Graph edit *after* successful managed publication followed by exact replay -> `200` returning saved receipt, 1 audit event.
5. Conflicting same `runId` (different payload or mixed mode) -> `409`, original evidence preserved.
6. Unauthorized cross-owner/project/task/checkpoint -> `404` before disclosing state.
7. Audit trigger failure -> full transaction rollback (0 evidence rows).
8. Lock timeout (`55P03`) -> bounded `503`, no leaked connection or open transaction.

---

## 4. DEC04/05 Design Package — Practical Persistent Project Intelligence

### A. Bounded Context (`GET /framer/v1/projects/:id/tasks/:taskId/context`)
- **Existing**: `live-context.ts` (`readProjectContext` returns project + top 20 tasks), `project-context-snapshot.ts`, `project-graph.ts`, `graph-checkpoints.ts`.
- **Missing**: Task-scoped bounded context for real-project resumption (target task, parent/subtask titles & statuses, `task_dependencies` prerequisites, `task_repository_links` + latest observation revision, recent `task_run_evidence` receipts, and relevant `decisions` for the project).
- **Proposed Contract**: New read-only route `GET /framer/v1/projects/:id/tasks/:taskId/context` (16 KB response cap, `schemaVersion: 1`, explicit `partial` / truncation flags, current `graphRevision`, `Cache-Control: no-store`, `404` on cross-owner/project mismatch). No new migration required.

### B. Repository Synchronization
- **Existing**: `repository-observations.ts`, `task-repository-links.ts`, `task-repository-link-format.ts`, `linked-projection.ts`.
- **Missing**: Distinguishing *observed* physical file revision (`repository_graph_observations.source_revision`) from *verified/integrated* revision (`task_run_evidence.source_sha256` / `candidate_sha256`), and reconciling planned `project_nodes` (`lifecycle_state`) with observed files without mutating disk or auto-promoting planned nodes.
- **Proposed Contract**: Add optional `linkedNodeId` / `observedRevision` metadata or a bounded reconciliation read endpoint `GET /framer/v1/projects/:id/repositories/:repositoryId/reconciliation` comparing `project_nodes.relative_path` against latest `repository_graph_observations` (`present`, `missing`, `untracked`, `stale`). No automatic disk writes.

### C. Development Continuity & Multi-Agent Evidence
- **Existing**: `task_run_evidence` stores `(user_id, project_id, task_id, run_id, mode, outcome, checkpoint_revision, artifact_sha256, source_sha256, candidate_sha256, test_sha256)`.
- **Missing**: Recording `parent_run_id` (retry/resume lineage), `attempt_number`, `agent_role` (e.g. `planner`, `implementer`, `verifier`), and `failure_reason_code` for interrupted/failed managed runs (currently `task_run_evidence_managed_metadata_check` forces `outcome = 'completed'` for `managed-local-verified`).
- **Proposed Contract (Migration `010_run_evidence_continuity.sql` — Pending Approval)**:
  - Add nullable `parent_run_id UUID`, `attempt_number INT CHECK (attempt_number >= 1)`, `agent_role TEXT`, `failure_code TEXT` to `task_run_evidence`, plus allow `managed-local-verified` with `outcome IN ('failed', 'cancelled')` when `source_sha256` is present and `failure_code` is recorded.
  - Preserve no-auto-`Done` rule: Framer owns leases/orchestration; ChatLedger stores durable attempt receipts only.

### D. Dashboard (`apps/web` & `services/api/public/`)
- **Existing**: `control.html`/`control.js` and `graph.html`/`graph.js` render projects, tasks, run evidence (`mode`, `outcome`, `runId`, `checkpointRevision`, `artifactSha256`), and linked projections.
- **Proposed Minimal Enhancements**:
  - Include `sourceSha256`, `candidateSha256`, `testSha256` in `control-router.ts` `/runs` response for `managed-local-verified` items and display them in `control.js` / `graph.js` alongside failure/prior-attempt badges once Section C is approved.
  - Require Playwright/browser verification on any UI change.

### E. Integration Acceptance
- Disposable end-to-end contract suite (`tests/verify-disposable.cjs` with `FRAMER_TEST_REPO_ROOT` / `FRAMER_MANAGED_PILOT_SCRIPT` explicitly labeled fixture vs real Framer CLI):
  - Readiness -> task-scoped context -> checkpoint binding -> managed verified publication -> exact replay -> stale first publication (`409`) -> cross-scope `404` -> evidence rendering -> verify `tasks.status` unchanged -> next-run retrieval.
- **Owner Acceptance**: Separate from Antigravity disposable tests; owner runs live Framer qualification against existing project `09b85d4d-7df8-4991-9938-c1849d33db65` and task `03747fa9-5b7a-41fe-997d-1177ed408e3a` only after CL-DEC03-02 is approved and implemented.

---

## 5. Exact Next Checkpoint & Owner Action Required

1. **Architect / Owner Acceptance of CL-DEC03-02**:
   - Review implemented `CL-DEC03-02` source, concurrency test evidence, and fresh `repomix-output.xml`.
   - Note: `ADR-011` (`010_run_evidence_continuity.sql`) remains deferred until Framer contract alignment.
2. **Next Checkpoint (after DEC03 acceptance)**:
   - Implement bounded project/task context (`GET /framer/v1/projects/:id/tasks/:taskId/context`) and read-only repository reconciliation (`GET /framer/v1/projects/:id/repositories/:repositoryId/reconciliation`).

---

## 6. Local Launch Assignment Progress (Gates 1–4)

| Gate | Scope | Status | Notes |
| --- | --- | --- | --- |
| **Gate 1 (DEC03 Closure)** | Concurrency, cascade, scope & boundary coverage | **Locally tested** (External Framer/Playwright skipped) | Added task creation race, cross-task/project unauthorized replay, out-of-projection target task (`409 GRAPH_PROJECTION_PARTIAL`), and project deletion cascade tests in `tests/test-task-run-evidence.ts`. `FRAMER_TEST_REPO_ROOT`, `FRAMER_MANAGED_PILOT_SCRIPT`, and `CHATLEDGER_TEST_PLAYWRIGHT` were not configured (launch remains blocked on external integration). |
| **Gate 2 (DEC04)** | Task context & read-only reconciliation | **Locally tested** | Implemented `GET /framer/v1/projects/:id/tasks/:taskId/context` (`task-context.ts`) and `GET /framer/v1/projects/:id/repositories/:repositoryId/reconciliation` (`repository-reconciliation.ts`). Verified in `tests/test-dec04-intelligence.ts`. |
| **Gate 2 (Freshness Gate)** | Unrestricted project freshness design | **Planned (Awaiting Architect/Owner Approval)** | `ADR-012` in `docs/DECISIONS.md` compares Full Digest vs `projects.graph_generation`. Fail-closed `409 GRAPH_PROJECTION_PARTIAL` preserved. |
| **Gate 3 (DEC05)** | Continuity reconstruction | **Locally tested** (`ADR-011` deferred) | `task-context.ts` surfaces historical `task_run_evidence`, mode labels, `activity_events`, `blockers`, and canonical `tasks.status`/`version` without inventing lineage or auto-completing tasks. |
| **Gate 4 (Launch Readiness)** | Control/Graph UI & operational runbook | **Locally tested (Blocked on Framer/Owner live gate)** | Surfaced `sourceSha256`/`candidateSha256`/`testSha256` for `managed-local-verified` runs in `control-router.ts`, `control.js`, and `graph.js`. |

### Operational Runbook (Local-Only)
- **Startup / Binding**: `npm run dev:api` binds `127.0.0.1` only; `/framer/v1/*` requires `CHATLEDGER_LOCAL_TOKEN` (43–128 `[A-Za-z0-9_-]`) and direct IPv4 loopback `Host: 127.0.0.1:<port>`.
- **Credentials**: Configure `DATABASE_URL`, `CHATLEDGER_OWNER_EMAIL`, `CHATLEDGER_OWNER_NAME`, and `CHATLEDGER_LOCAL_TOKEN` in `.env` (never commit or log values).
- **Safe Migrations**: Run `npm run db:migrate` (`services/api/src/run-migration.ts`); acquires `pg_advisory_lock(hashtext('chatledger:migrations'))`, refuses untracked existing schema, and applies pending migrations transactionally.
- **Readiness Gate**: Poll `GET /framer/v1/readiness` (returns `200` `ready: true` or `503` with `MIGRATIONS_MISSING` / `SCHEMA_MISMATCH` / `OWNER_MISSING` / `UNAVAILABLE`).
- **Backup / Recovery**: Take a `pg_dump` before applying new migrations on the owner DB; never reset or edit applied migration files (`001`–`009`).

---

## 7. Final Local Launch Assignment Status (Gates A–D)

- **Gate A (`ADR-012` Option A)**: **Locally tested**. Implemented `readFullProjectRevision` (`chatledger:project-graph:v2`) in `services/api/src/project-graph.ts`; removed partial-project block in `task-run-evidence.ts` and `task-run-evidence-router.ts`; verified hidden/out-of-limit task mutation invalidation (`409 STALE_GRAPH_CHECKPOINT`) and exact replay (`200`) on a large project (`86` nodes, `45` tasks, `>160` deps).
- **Gate B (Evidence & Operational Fixes)**: **Locally tested**. Fixed `fixture_reject_audit` cleanup in `tests/test-live-context.ts` (`try/finally`), removed `pg@9.0` concurrent-query deprecation warning in `task-context.ts`.
- **Gate C (Cross-Repository Contract)**: **Documented** in `docs/FRAMER_INTEGRATION_CONTRACT.md` for Codex. External `FRAMER_TEST_REPO_ROOT`, `FRAMER_MANAGED_PILOT_SCRIPT`, and `CHATLEDGER_TEST_PLAYWRIGHT` remain unconfigured in this environment (blocker recorded; Framer repo untouched).
- **Gate D (Local Launch Qualification)**: **Locally tested (Blocked on Framer & Owner Live Gate)**. Verified service restart & retained state in `tests/test-dec04-intelligence.ts`. Exact local commands:
  1. `npm run db:migrate`
  2. `npm run dev:api`
  3. Poll `GET http://127.0.0.1:<port>/framer/v1/readiness` with `Authorization: Bearer <CHATLEDGER_LOCAL_TOKEN>`
  4. Stop with `Ctrl+C` (graceful shutdown).

---

## 8. Final Release Qualification & Integration Package (Gates A–E)

- **Status**: **ChatLedger Server Release Candidate (Integration-Ready, Locally Tested)** — **End-to-End & Owner Live Release Blocked on External Framer / Owner Gates**.
- **Deliverables**:
  - Machine-readable OpenAPI contract: `docs/openapi.v1.json`
  - Human-readable contract & launch guide: `docs/FRAMER_INTEGRATION_CONTRACT.md`
  - Runnable consumer smoke & conformance test: `tests/framer-consumer-smoke.ts` (wired into `tests/verify-disposable.cjs`)
  - New/updated API modules: `services/api/src/projects-repository.ts`, `projects-router.ts`, `nodes-router.ts`, `tasks-router.ts`, `decisions-repository.ts`, `decisions-router.ts`, `activity-router.ts`, `server.ts`, `services/api/public/graph.html`, `services/api/public/graph.js`.

### Open Ends & Release Blocker Register

| Item | Owner | Dependency | Severity | Release Impact |
| --- | --- | --- | --- | --- |
| Live Framer native pilot (`FRAMER_TEST_REPO_ROOT`, `FRAMER_MANAGED_PILOT_SCRIPT`) | Codex + Owner | Compatible Framer checkout & env config | **High** | Blocks end-to-end release claim (ChatLedger side conforms & passes smoke test) |
| Owner live DB read-only readiness & UI check | Owner | Live owner `.env`, `npm run dev:api`, `GET /framer/v1/readiness` | **High** | Blocks local production launch |
| `decisions` superseded/lifecycle status column | ChatLedger Architect | Incremental migration (not in `001`–`009`) | **Low** | Deferred; `decisions` currently stores active records without status enum |
| `ADR-011` run-lineage (`010_run_evidence_continuity.sql`) & `ADR-012` Option B | Chief Architect + Codex | Joint lineage/attempt contract agreement | **Low** | Deferred; retrieval-based continuity works with existing `task_run_evidence` |

---

## 9. Frontend Usability & Release Qualification

- **Changed Frontend Files**: `services/api/public/graph.html`, `services/api/public/graph.js`, `services/api/public/control.js`.
- **Capabilities Implemented & Browser-Tested (Chrome `158.0.8127.37` on isolated disposable PostgreSQL 18)**:
  - **2D Expandable Mind Map (Default)**: Deterministic `O(N)` SVG tree layout (`compute2DLayout`), `+`/`-` branch collapse/expand, `Expand all` / `Collapse branches`, pan/zoom/`Fit view`, keyboard arrows & `+`/`-`, and clickable breadcrumb trail.
  - **Opt-in 3D Explorer**: Toggleable `2D Mind Map` ↔ `3D Explorer` with preserved selection, no forced auto-rotation, and 2D fallback if canvas context is unavailable.
  - **Search, Filters & On-Demand Inspector**: Project selector (`GET /framer/v1/projects`), search across nodes/tasks/decisions, filters by kind/task status/relationship/trace, `Reset filters`, and automatic on-demand loading of bounded task context, blockers, dependencies, decisions, repository links, and evidence receipts (`managed-local-verified` vs `fixture` vs `assisted-user-reported`) without resetting viewport or collapsed state.
  - **Live Activity & Reconnect**: Incremental deduplicated activity feed (`seenActivityIds`), overlap guard (`activityInFlight`), `Auto-poll (5s)` toggle, `Last refreshed` timestamp, `Disconnected / stale` indicator, and `Reconnect` recovery.
  - **Large Project & Safety**: Explicit `partial-badge` + `Load full tree (up to 200 nodes)` on projects `> 80 nodes / 40 tasks / 160 deps` (`90.1 ms` bounded load, `88.6 ms` full tree load, `0` uncaught exceptions, XSS `<img`/`<script>` payloads rendered safely via `textContent`, canonical task `status`/`version` unchanged).
- **Remaining Gates**: Owner live UI inspection and live Framer native pilot remain separate release gates.

---

## 10. Post-Release Roadmap: Checkpoint 1 Closure & Checkpoint 2 Proposal

### Checkpoint 1 — Operational Closure (`Locally tested` / Auth Pending Owner `.env` Token)
- **Implemented**: Automatic canonical graph, decisions, task context/evidence, and cursor-gap-safe activity polling in `services/api/public/graph.js` (`applyGraphUpdatePreservingView`, `refreshActivity`). Preserves `collapsedIds`, 2D pan/zoom, 3D camera, filters, and selection across updates; skips redraws on unchanged `revision`; handles disconnect/reconnect and disabled polling cleanly.
- **Verification**: `node tests/verify-disposable.cjs --frontend-only` passed `1/1` (`2884.2 ms`, exit code `0`) in headless Chrome against disposable PostgreSQL 18.
- **Operational Inventory (Non-Destructive)**:
  - `PID 39540`: pre-existing `node` process listening on `127.0.0.1:3002` since `2026-12-03 18:45:04` (left untouched).
  - Active release-candidate server: `127.0.0.1:3003` (`/health` `200`, owner DB readiness `{"schemaVersion":1,"ready":true,"missingMigrations":[]}`).
  - Auth gap: `.env` has `DATABASE_URL`, `CHATLEDGER_OWNER_EMAIL`, and `CHATLEDGER_OWNER_NAME`, but `CHATLEDGER_LOCAL_TOKEN` is **not set in `.env`** (owner action required to configure a 43–128 char token and consolidate onto one canonical port).

### Checkpoint 2 — Conversation Intelligence (`Planned — Awaiting Schema Approval`)
- **Existing Schema Inspected**: `conversations`, `projects_conversations`, and `task_conversations` exist in `001_initial_schema.sql`, and `project_nodes.source_conversation_id` / `decisions.conversation_id` / `activity_events.conversation_id` exist, with zero repository/API callers yet.
- **Schema Gap**: `conversations` cannot currently store bounded untrusted `summary` / `content_excerpt`, `content_sha256`, `provenance`, or enforce deduplication on `(user_id, source, external_ref)`.
- **Next Action**: Upon owner approval of `ADR-016` (`010_conversation_intelligence.sql`) + `CHATLEDGER_LOCAL_TOKEN` configuration, implement `conversations-repository.ts`, `/framer/v1/projects/:id/conversations`, `task-context.ts` integration, and disposable tests, then proceed to Checkpoint 3 (`ADR-017`).
