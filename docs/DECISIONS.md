
# Architecture Decision Records

## ADR-001: PostgreSQL is the source of truth

Status: Accepted

### Context
Conversation text and AI-generated summaries are not reliable transactional storage for task status.

### Decision
Store canonical task state, decisions, relationships, and activity events in PostgreSQL.

### Consequences
Task state persists independently of a chat session. All interfaces must use the backend to read or mutate canonical state.

## ADR-002: Conversations are explicit entities

Status: Accepted

### Context
Tasks may originate in one conversation and be discussed in another.

### Decision
Give each ChatLedger conversation an internal ID and use a relationship table to link tasks to multiple conversations.

### Consequences
Cross-chat work can share a canonical task without duplicating it. External ChatGPT IDs remain optional.

## ADR-003: Important changes are auditable

Status: Accepted

### Context
Overwriting a status without preserving its history makes progress difficult to verify.

### Decision
Record important mutations as append-only activity events. Write each event in the same database transaction as its associated state change.

### Consequences
The system can explain what changed and when. Event history requires explicit access controls and retention policies.

## ADR-004: Integrations are adapters

Status: Accepted

### Context
ChatGPT integration capabilities and permissions may vary.

### Decision
Keep integration-specific logic separate from the domain and persistence layers.

### Consequences
The dashboard and backend remain usable independently of ChatGPT integration availability.



# Architecture Decision Records

## ADR-001: PostgreSQL is the source of truth
Status: Accepted
Store canonical task state, project structure, decisions, relationships, and activity events in PostgreSQL.

## ADR-002: Conversations are explicit entities
Status: Accepted
Give each ChatLedger conversation an internal ID and link conversations to projects, tasks, nodes, and decisions without assuming automatic visibility into all ChatGPT chats.

## ADR-003: Important changes are auditable
Status: Accepted
Record meaningful mutations as append-only `activity_events` within the same database transaction as the state change.

## ADR-004: Integrations are adapters
Status: Accepted
Keep transport and integration adapters separate from domain and repository logic.

## ADR-005: Logical filesystem tree is distinct from physical files
Status: Accepted
Represent project structure in `project_nodes` with explicit `node_type` (`folder`, `subsystem`, `file`, `specification`, `artifact`) and `lifecycle_state` (`planned`, `present`, `modified`, `missing`, `archived`). A logical path is a reference, not proof of physical file existence.

## ADR-006: Single root node per project and archival name reuse
Status: Accepted
Every project has exactly one root folder (`parent_id IS NULL`, enforced via partial unique index `uq_project_nodes_single_root` and created atomically in `createProject`). Active sibling names are unique per parent via `uq_project_nodes_active_sibling_name`, excluding `archived` nodes so archived names can be cleanly reused.

## ADR-007: Database-enforced hierarchy cycles and nullable project scope
Status: Accepted
Use PostgreSQL composite foreign keys combined with transaction-locked (`pg_advisory_xact_lock`) `BEFORE INSERT OR UPDATE` triggers to prevent ancestor cycles in `project_nodes` and `tasks`, and to guarantee that parent tasks and subtasks share the exact same `project_id` even when `project_id IS NULL`.

## ADR-008: Runner-owned migration transactions
Status: Accepted
`services/api/src/run-migration.ts` is the sole transaction owner for schema migrations, serializing runs via a PostgreSQL advisory lock and rolling back the entire migration file if any statement fails.


## ADR-009: Operational Schema Readiness Validation
Status: Accepted (CL-DEC03-01)
`GET /framer/v1/readiness` (`services/api/src/schema-readiness.ts`) validates not only `schema_migrations` ledger entries (`001`–`009`), but also operational columns/types, unique indexes, partial unique index `task_status_receipt_by_scope`, trigger `trg_tasks_hierarchy_and_scope_guard`, column `DEFAULT` expressions (`pg_attrdef`), canonical `CHECK` constraint predicates (`pg_get_expr`), cascading foreign keys, and configured local owner existence without mutating or creating the owner.

## ADR-010: Per-Project Graph Serialization for Atomic Managed Evidence Publication
Status: Accepted & Implemented (Locally tested — CL-DEC03-02)
Serialize all `readProjectGraph`-affecting writers (`nodes-repository.ts`, `tasks-repository.ts`, `scoped-task-status.ts`, `graph-checkpoints.ts`) and first-time `managed-local-verified` evidence publication (`task-run-evidence.ts`) using `pg_advisory_xact_lock(hashtext('chatledger:project_graph'), hashtext(projectId))` acquired in strict order: idempotency/run-evidence lock -> sorted `project_graph` lock(s) (by `hashtext` key) -> trigger/dependency locks -> `FOR UPDATE` row locks, under `READ COMMITTED` with `SET LOCAL lock_timeout = '1500ms'`. Exact `runId` replays return the saved receipt (`200`) even after subsequent graph edits; stale first-time managed submissions return `409 STALE_GRAPH_CHECKPOINT` without writing evidence or audit rows; partial projections or out-of-projection tasks fail closed with `409 GRAPH_PROJECTION_PARTIAL`; lock timeouts (`55P03`) and deadlocks (`40P01`) roll back cleanly and return retryable `503`. Direct privileged SQL writes outside the API remain outside the cooperative advisory-lock boundary.

## ADR-011: Persistent Execution Lineage (Migration 013)
Status: Accepted by owner 2026-12-07; Implemented & Locally tested (disposable PostgreSQL 18) on branch `adr-011-execution-lineage`. Not applied to the owner DB. Framer adoption pending.

**Amendment (2026-12-07): what was built.** Where this amendment and the original proposal below differ, the amendment wins. It follows Framer's runtime contract (`framer/docs/ai/CHATLEDGER_012_JOINT_CUTOVER.md`, "ADR-011 proposed execution lineage contract") because Framer produces the identifiers.
- **Migration** `013_execution_lineage.sql`: `execution_attempts`, `execution_attempt_transitions` (immutable, replayable transition receipts) and `execution_attempt_dependencies`. Every foreign key is a composite same-scope key with `ON DELETE CASCADE` from `tasks`. No user-cleanup trigger change is needed.
- **Identity**: the caller supplies `attemptId` (a UUID). A `project-worker` attempt can only be `verified` when a `managed-local-verified` `task_run_evidence` row exists in the same scope with `run_id = attempt_id`. A server-assigned ID could not satisfy that equality. The `Idempotency-Key` is stored as `admission_key`, unique per owner/project.
- **Scope**: user/project/task plus `repositoryId`, which must have a `repository_graph_observations` row in the project, the same way task-repository links validate it. `workflowId` and `workflowTaskId` are optional and must come as a pair.
- **Numbering**: per chain root. A root attempt is number 1 and is its own chain root. A retry inherits the chain root and gets the predecessor's number + 1. A predecessor can have only one successor, enforced by `UNIQUE` plus a `FOR UPDATE` lock on the parent row. A retry requires the predecessor to be `failed` or `cancelled` and to have the same repository and workflow.
- **Admission inputs**: `sourceRevision`, `profileSha256`, `protectedInputsSha256`, `approvalSha256` (all 64-hex). Roles: `project-worker` and `checkpoint-handoff`. A `checkpoint-handoff` is verified with a caller-supplied `evidenceSha256` and needs no managed receipt.
- **Transitions**: `running -> verified | failed | cleanup-required | cancelled`; `cleanup-required -> failed | cancelled`. Terminal states are final, so a late `verified` is fenced. `expectedVersion` provides optimistic concurrency.
- **Evidence fence**: new `managed-local-verified` evidence whose `runId` matches a recorded attempt in `cleanup-required`, `failed` or `cancelled` is rejected with `409 ATTEMPT_NOT_RUNNING`. The check reads the attempt with `FOR SHARE` against the transition's `FOR UPDATE`. Evidence for run IDs that have no recorded attempt is accepted as before.
- **Prerequisites**: set only at admission. Each must already exist in the same project and be `verified`. Edges are only ever added to the new attempt, so a cycle cannot form, and no cycle check is needed.
- **Freshness**: no `full-v2` or review-context check at admission. Attempts are volatile runtime facts and are excluded from both digests (tested).
- **Lock order**: operation-key advisory lock, then the parent/attempt row lock. The project graph lock is never taken.
- **Invariants**: an exact replay returns the original receipt before any other check. Attempts never change `tasks.status` or `tasks.version`. Nothing is backfilled from legacy `task_run_evidence`.
- **Routes**: under `/framer/v1/projects/:id/tasks/:taskId/execution-attempts`: `POST /`, `GET /` (keyset cursor), `GET /:attemptId`, `POST /:attemptId/transitions`. Capability flag: `features.executionAttempts`. The task context adds `recentAttempts` (up to 5) and `omissions.attemptsTruncated`.
- **Deferred to a separate migration 014 approval**: structured test runs/results and artifact references (sections 2–3 below). No Framer payload produces them yet.
- **Deployment sequencing**: `npm run db:migrate` applies every file in `services/api/migrations/`. Merge this branch only after the owner's 010–012 cutover is complete.

*Original proposal (kept for history):*
Incorporates Framer's runtime execution contract and Gate 2 product intelligence requirements into incremental migration `013_execution_and_test_intelligence.sql` (schema NOT yet created or applied; pinned `001`–`012` deployment refuses unapproved `013+`):
- **1. Execution Attempts (`execution_attempts`)**:
  - Scoped by `(user_id, project_id, task_id)` with stable caller idempotency key (`caller_operation_id`) producing server-assigned `attempt_id` (aligned with `run_id`), nullable `workflow_id` (nullable uniqueness enforced via `UNIQUE NULLS NOT DISTINCT (user_id, project_id, task_id, workflow_id, attempt_number)`), same-scope nullable `retry_of_attempt_id`, server-assigned monotonic `attempt_number` under per-task lock, `agent_role IN ('project-worker', 'checkpoint-handoff')`, `assignment_reason` / `assigned_by` provenance (`<= 160` chars), `state IN ('running', 'cleanup-required', 'verified', 'failed', 'cancelled')`, optimistic `version` (`>= 1`) + immutable transition audit receipts, optional `failure_code`, `checkpoint_revision`, `review_context_revision`, `review_context_algorithm`, `source_sha256`, `candidate_sha256`, `test_sha256`, `artifact_sha256`.
  - **Predecessor DAG (`execution_attempt_dependencies`)**: typed predecessor edges scoped to the same `(user_id, project_id)` (allowing cross-task workflow dependencies where required) via composite FKs, with cycle rejection (`409`).
  - **Lifecycle, Fencing & Reconciliation Guarantees**:
    - Authorized exact replay (`200`) precedes freshness checks; any payload divergence returns `409`.
    - Starting `running` requires fresh `full-v2` + `review-context:v2` under `lockProjectGraph` (stale first publication rejected `409`).
    - Transition matrix: `running -> verified | failed | cleanup-required | cancelled`; `cleanup-required -> failed | cancelled`. Late `verified` after `cancelled`/`failed` is fenced (`409`). Transitioning to `verified` **atomically requires** a matching accepted `managed-local-verified` row in `task_run_evidence` for the same `(user_id, project_id, task_id, attempt_id/run_id)` — never asserted by caller alone.
    - Retries (`retry_of_attempt_id`) require a terminal `failed | cancelled` predecessor (orphaned/stale `running` attempts must first reconcile to `cleanup-required` -> `failed | cancelled`).
    - Preserves `task_run_evidence`, enforces zero auto-`Done` mutations on `tasks`, and performs zero synthetic historical backfill for pre-`013` legacy receipts.
- **2. Structured Test Intelligence (`execution_test_runs` & `execution_test_results`)**:
  - `execution_test_runs`: `(id, user_id, project_id, task_id, attempt_id, suite_name, runner, provenance, overall_status, duration_ms, created_at)` linked via composite FK to `(execution_attempts)` and `task_run_evidence`.
  - `execution_test_results`: `(id, test_run_id, case_name, outcome IN ('passed', 'failed', 'skipped', 'not_run', 'errored'), criterion_ref, message_excerpt, duration_ms)` explicitly distinguishing `skipped` and `not_run` from `passed`, with acceptance-criterion links where evidence exists and provenance tracking.
- **3. Artifact References (`execution_artifacts`)**:
  - `(id, user_id, project_id, task_id, attempt_id, artifact_role, sha256, media_type, byte_size, availability IN ('local-only', 'inline-bounded', 'expired', 'purged'), retention_policy, created_at)`: Framer owns physical files; ChatLedger stores content-addressed digests, media/type, bounded byte metadata, and availability/retention status without arbitrary local path/URL fetching, duplicate binary storage, or secret leakage.

## ADR-012: Unrestricted Project Freshness Authority (Option A — Full Deterministic Digest)
Status: Accepted & Implemented (Locally tested)
`readFullProjectRevision` (`services/api/src/project-graph.ts`) computes an authoritative `chatledger:project-graph:v2` SHA-256 digest in PostgreSQL over all active `project_nodes`, all `tasks`, and all `task_dependencies` in deterministic `id` order using `jsonb_build_array(...)::text` encoding under `chatledger:project_graph` advisory lock and `SET LOCAL statement_timeout = '1500ms'`. Option B (`projects.graph_generation`) remains deferred.

## ADR-013: Bounded Task Resumption Context & Read-Only Reconciliation (DEC04 / DEC05)
Status: Accepted & Implemented (Locally tested)
Added `GET /framer/v1/projects/:id/tasks/:taskId/context` (`services/api/src/task-context.ts`, `REPEATABLE READ READ ONLY`, <= 16 KiB UTF-8 JSON with deterministic trimming and `omissions` metadata) and `GET /framer/v1/projects/:id/repositories/:repositoryId/reconciliation` (`services/api/src/repository-reconciliation.ts`).

## ADR-014: Complete Framer Integration v1 Surface & Visibility
Status: Accepted & Implemented (Locally tested)
Closed ChatLedger-owned integration gaps without duplicating Framer's runtime scheduler; updated by ADR-016, ADR-017, and ADR-018.

## ADR-015: Automatic Live Canonical Graph, Decisions, Conversations & Evidence Synchronization
Status: Accepted & Implemented (Locally tested)
Extended `refreshActivity()` in `services/api/public/graph.js` with bounded multi-page cursor bridging (up to 4 extra pages / 60 events with explicit omission notice), manual refresh queueing (`pendingManualRefresh`), live canonical graph, decisions (with lifecycle badges & subsystem links), untrusted conversations, and active task context/evidence sync while preserving viewport, `collapsedIds`, filters, and XSS-safe `textContent` rendering.

## ADR-016: Conversation Intelligence & Provenance (Migration 011 — Gate 2)
Status: Implemented & Locally Tested on Disposable PostgreSQL 18 (Owner DB Upgrade Pending Approval)
Implemented incremental migration `011_conversation_intelligence.sql`, `services/api/src/conversations-repository.ts`, and `services/api/src/conversations-router.ts`:
- Duplicate preflight aborts transaction cleanly without deleting/merging rows if `(user_id, source, external_ref)` duplicates exist.
- Adds `summary` (`<= 2000` chars), `summary_origin` (`'unknown' | 'none' | 'human-authored' | 'ai-generated'`), `content_excerpt` (`<= 4000` chars), `excerpt_sha256` (server-verified UTF-8 SHA-256 of excerpt — never claimed to verify full external transcripts), `provenance` (`'unknown'` for pre-011 legacy rows; `'user-supplied' | 'framer-supplied'` required on API writes), and `uq_conversations_owner_source_external_ref`.
- Bounded retrieval in `task-context.ts` keeps total context `<= 16 KiB` UTF-8, labels items `trustLevel: "untrusted_data"` with explicit `omissions.conversationsTruncated`, and excludes untrusted text from `review-context:v2`.

## ADR-017: Architectural Decision Lifecycle & Supersession (Migration 012 — Gate 3)
Status: Implemented & Locally Tested on Disposable PostgreSQL 18 (Owner DB Upgrade Pending Approval)
Implemented incremental migration `012_decision_lifecycle.sql`, upgraded `services/api/src/decisions-repository.ts` and `decisions-router.ts`:
- Adds `status` (`'unknown'` legacy default, `'proposed'`, `'accepted'`, `'superseded'`), `superseded_by_decision_id` with scoped composite FK (`uq_decisions_id_project_user` + `fk_decisions_superseded_by_scope`), `decision_nodes` table with scoped composite FKs, and user-cleanup trigger update (`fn_users_before_delete_cleanup`).
- Enforces `lockProjectGraph`, same-project scope, target active status (`proposed`/`accepted`), self-link rejection, recursive cycle prevention, preserved rationale/history, `review-context:v2` participation for applicable project/subsystem/task decisions, and atomic audit events.

## ADR-018: Complete Task Creation Idempotency (`CL-FIX-001`) & Atomic Review-Context Freshness (`CL-FIX-002`, Migration 010 — Gate 1)
Status: Implemented & Locally Tested on Disposable PostgreSQL 18 (Owner DB Upgrade & Codex/Owner Activation Pending Approval)
- **`CL-FIX-001`**: `createTaskIdempotent` (`tasks-repository.ts` + `tasks-router.ts`) runs inside one transaction under `task-create:<owner>:<project>:<key>` + `lockProjectGraph`, returning `200` exact original receipt even after subsequent edits and failing closed (`409`) on payload conflict or incomplete legacy receipts.
- **`CL-FIX-002` (`Migration 010` + `review-context:v2`)**: Adds nullable `review_context_revision` and `review_context_algorithm` on `task_run_evidence`. Historical exact replays (including pre-010 `NULL` 8-field payloads) run before freshness checks (`200` without inventing historical proofs). New `managed-local-verified` publications require both `checkpointRevision` (`full-v2`) and `reviewContextRevision` + `reviewContextAlgorithm: "review-context:v2"` validated atomically under `lockProjectGraph` (`400 REVIEW_CONTEXT_REQUIRED`, `409 UNSUPPORTED_REVIEW_CONTEXT_ALGORITHM`, `409 STALE_GRAPH_CHECKPOINT`, `409 STALE_REVIEW_CONTEXT`). Advertises `reviewContextAlgorithm: "review-context:v2"` in `GET /framer/v1/capabilities`.

## 001–012 integration decision

_Recorded on `main` 2026-12-05 (PR #1). Since then migration 013 (ADR-011) and 014 (folders and chat notes) have been implemented._

The numbered SQL files and v1 OpenAPI contract supersede the proposed migration numbers above. Migration 010 adds atomic review-context freshness, 011 adds scoped conversations and provenance, and 012 adds decision lifecycle. Task-creation and conversation replay bind the original payload under the scoped idempotency contract. Conversation excerpts are untrusted and excluded from the authoritative review digest. Migration 013 is deferred. Local integration requires separate approval from owner migration, service cutover and publication.

## ADR-019: Obsidian-Inspired Engineering Workspace Shell & Graph Rendering Architecture (Checkpoint 1 Proposal)
Status: Proposed — Isolated Preview Verified Pending Owner Visual Approval (Existing `/framer/graph` Preserved)
- **Live Blank-Graph Diagnosis (Non-Mutating)**:
  1. `127.0.0.1:3002` (`PID 39540`, Node `v22.23.2`, started `2026-12-03`) runs an older pre-token build that returns `401 Unauthorized` against `.env`'s current `CHATLEDGER_LOCAL_TOKEN`.
  2. `127.0.0.1:3003` (`PID 39556`, Node `v24.11.1`, started `2026-12-04T03:33Z`) runs pre-`010` API routes in memory (`deferred: ["ADR-011 run lineage (migration 010)", "ADR-012 Option B generation counter"]`) while Express `sendFile` serves the current `services/api/public/graph.html`.
  3. Opening `/framer/graph` renders an empty `42rem` `#map-2d` canvas behind an unsubmitted 9-control `#load` form (zero auto-connect, zero welcome state), rejects `localhost` with `403`, rejects port `3002` with `401`, and even when authenticated against owner project `09b85d4d-7df8-4991-9938-c1849d33db65` ("ChatLedger Development") only returns 3 nodes (`project`, root `folder`, 1 `Open` task) with zero decisions, conversations, or evidence.
- **UI & Graph Architecture Choice (Verified by Isolated Library Spike)**:
  - **Host Surface**: Serve directly under ChatLedger API static routes (`/framer/*`) rather than reviving `apps/web` (Next.js `16.4.3` legacy starter), preserving zero extra build/server processes, direct `127.0.0.1` loopback enforcement, strict `script-src 'self'` CSP, and XSS-safe DOM creation.
  - **Visualization Stack & Measured Benchmark (`scratch/lib-spike`, Headless Chromium)**: Benchmarked `cytoscape.min.js` (`432.4 KB`, `cose` layout) and `graphology.umd.min.js + sigma.min.js` (`456.5 KB`, WebGL) against our refined custom Canvas 2D + SVG engine (`~8.5 KB` core renderer):
    - `131` nodes / `169` edges: `custom-canvas` (`initMs: 26`, warm `frameMs: 0.4`, `8.5 KB`) vs `cytoscape` (`initMs: 722.8`, `frameMs: 8.6`, `432.4 KB`) vs `sigma` (`initMs: 1964.0`, `frameMs: 5.5`, `456.5 KB`).
    - `500` nodes stress test: `custom-canvas` (`initMs: 58.3`, warm `frameMs: 0.4`) vs `cytoscape` CoSE (`initMs: 9806.1 ms`, `frameMs: 23.9`) vs `sigma` (`initMs: 900.8`, `frameMs: 9.5`, lacks built-in physics/compound cluster hulls/curved multi-edges).
    - **Decision**: Retain the custom High-DPI Canvas 2D Force Engine (with sector-seeded subsystem cohesion centroids, translucent cluster halos, curved multi-edge routing, edge relation badges, and multi-line focus pills), XMind-style SVG Mind Map (branch colors, wrapped 256px cards, explicit `visual group` distinction, cross-link arcs), and Stratified 3D Architectural Explorer (3 perspective tier planes, elevation drop-stems, radial spherical nodes, yaw/pitch HUD & pixel picking). Zero external npm dependencies added.
- **Checkpoint Boundary**: Isolated preview lives at `/framer/preview` (`services/api/public/preview/*`) driven by `tests/run-obsidian-preview.ts` against a disposable PostgreSQL 18 cluster (`DEMO`-badged vaults). Production `/framer/graph` remains untouched pending explicit owner approval.

## ADR-020: Verification Checks and Artifact References (Migration 014)
Status: **Paused (2026-12-07)**: owner chose standalone ChatLedger first (`docs/STANDALONE_DEFINITION_OF_DONE.md`); revisit when Framer work resumes. No schema or route written. Full text: `docs/proposals/ADR-020-verification-checks-and-artifact-references.md`.
Records Framer's actual per-attempt checks (phase, outcome `passed | failed | not-run`, revision, diagnostic codes) and content-addressed artifact references (sha256, size, role, optional media type) on the terminal attempt transition. Defers per-test-case results until a Framer runner produces them.

## CL-CLAUDE-001 | Read-only integration scope

Use the existing Framer stdio MCP transport and ChatLedger GET contracts with a saved workspace association and a project pin. Claude Code remains a replaceable client. The operator explicitly opts into sending that project's bounded context to the configured provider. Maintain a separate bearer for ChatLedger. Retain the existing publication, provenance and canonical-status approval gates. This checkpoint introduces no server endpoints or migrations.
