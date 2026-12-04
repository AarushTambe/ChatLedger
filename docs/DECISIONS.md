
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

## ADR-011: Persistent Continuity & Managed Failure Evidence (Migration 010)
Status: Proposed (Deferred — Pending Architect/Owner Approval)
Add `parent_run_id`, `attempt_number`, `agent_role`, and `failure_code` to `task_run_evidence` via incremental migration `010_run_evidence_continuity.sql`, and allow `managed-local-verified` runs with `failed`/`cancelled` outcomes when `source_sha256` and `failure_code` are recorded, preserving no-auto-`Done` semantics.

## ADR-012: Unrestricted Project Freshness Authority (Option A — Full Deterministic Digest)
Status: Accepted & Implemented (Locally tested — Gate A)
`readFullProjectRevision` (`services/api/src/project-graph.ts`) computes an authoritative `chatledger:project-graph:v2` SHA-256 digest in PostgreSQL over all active `project_nodes`, all `tasks`, and all `task_dependencies` in deterministic `id` order using `jsonb_build_array(...)::text` encoding under `chatledger:project_graph` advisory lock and `SET LOCAL statement_timeout = '1500ms'`. `readProjectGraph` keeps bounded UI/transport arrays (`80/40/160`, `partial` flag) while returning `revision` (`full-v2`) and `revisionAlgorithm: "full-v2"` from a consistent `REPEATABLE READ READ ONLY` snapshot. Historical `v1` receipts continue to replay (`200`); new `managed-local-verified` publications require a current `full-v2` checkpoint (`409 STALE_GRAPH_CHECKPOINT` otherwise). Option B (`projects.graph_generation`) remains deferred.

## ADR-013: Bounded Task Resumption Context & Read-Only Reconciliation (DEC04 / DEC05)
Status: Accepted & Implemented (Locally tested)
Added `GET /framer/v1/projects/:id/tasks/:taskId/context` (`services/api/src/task-context.ts`, `REPEATABLE READ READ ONLY`, <= 16 KiB UTF-8 JSON with deterministic trimming and `omissions` metadata) and `GET /framer/v1/projects/:id/repositories/:repositoryId/reconciliation` (`services/api/src/repository-reconciliation.ts`, bounded paginated comparison of `project_nodes` vs `repository_graph_observations` classifying `observed_match`, `planned_missing`, `unobserved`, `ambiguous`). Preserves canonical vs observed provenance, no owner creation, `Cache-Control: no-store`, and no automatic task completion.

## ADR-014: Complete Framer Integration v1 Surface & Visibility
Status: Accepted & Implemented (Locally tested)
Closed ChatLedger-owned integration gaps without modifying applied migrations (`001`–`009`) or duplicating Framer's runtime scheduler:
- Added `GET /framer/v1/capabilities` manifest, scoped `projects` (`GET/POST/PATCH`, optional `Idempotency-Key`), `nodes` (`GET /tree`, `POST/GET/PATCH/move/archive`), `tasks` (`GET/POST`, `GET /:taskId`, `POST /dependencies`, `POST/DELETE /nodes`), `decisions` (`GET/POST` with atomic `decision.created` events), and `activity` (`GET /activity` keyset cursor + `POST /tasks/:taskId/milestones` idempotent milestones).
- Updated `services/api/public/graph.html` and `graph.js` to expose persisted decisions, task context/blockers/dependencies, repository links, and durable activity with bounded polling (`5s`) and last-refreshed status.
- Published machine-readable `docs/openapi.v1.json` and runnable consumer smoke suite `tests/framer-consumer-smoke.ts`.
- Known schema boundary: `decisions` in `001_initial_schema.sql` has no `status`/`superseded_by` column; historical/superseded decision lifecycle remains deferred unless a future migration is approved.

## ADR-015: Automatic Live Canonical Graph, Decisions & Evidence Synchronization
Status: Accepted & Implemented (Locally tested — Checkpoint 1)
Extended `refreshActivity()` in `services/api/public/graph.js` so `Auto-poll (5s)` and `Refresh activity` synchronize durable activity (with cursor-gap bridging across pages and ID deduplication), live canonical graph (`GET /framer/v1/projects/:id/graph` when not viewing a historical checkpoint or repository observation), persisted decisions, and active task context/evidence. Unchanged `revision` skips DOM/SVG/Canvas redraws; changed revisions preserve `collapsedIds`, 2D pan/zoom, 3D camera, filters, and selection; delayed responses after project switch or polling disable are discarded.

## ADR-016: Conversation Intelligence & Provenance (Checkpoint 2)
Status: Proposed (Pending Architect/Owner Approval — Migration 010)
Existing `conversations` (`001_initial_schema.sql`) stores only `id, user_id, title, source, external_ref, started_at` and lacks `summary`, `content_excerpt`, `content_sha256`, `provenance`, and a uniqueness constraint on `(user_id, source, external_ref)`. Propose incremental migration `010_conversation_intelligence.sql` adding bounded `summary` (`<= 2000` chars), `content_excerpt` (`<= 4000` chars), `content_sha256` (`^[0-9a-f]{64}$`), `provenance` (`'user-supplied' | 'framer-supplied'`), and `UNIQUE (user_id, source, external_ref) WHERE external_ref IS NOT NULL`, plus `/framer/v1/projects/:id/conversations` and bounded `task-context.ts` inclusion kept strictly untrusted and separate from canonical tasks/decisions.

## ADR-017: Architectural Decision Lifecycle & Supersession (Checkpoint 3)
Status: Proposed (Pending Architect/Owner Approval — Migration 011)
Existing `decisions` (`001_initial_schema.sql`) lacks `status` (`proposed | accepted | superseded`), `superseded_by_decision_id`, and `decision_nodes` links. Propose incremental migration adding lifecycle status, cycle/scope-guarded supersession, and `decision_nodes` so superseded rationale remains traceable while context retrieval prioritizes accepted decisions.

## 001–012 integration decision

The numbered SQL files and v1 OpenAPI contract supersede the proposed migration numbers above. Migration 010 adds atomic review-context freshness, 011 adds scoped conversations and provenance, and 012 adds decision lifecycle. Task-creation and conversation replay bind the original payload under the scoped idempotency contract. Conversation excerpts are untrusted and excluded from the authoritative review digest. Migration 013 is deferred. Local integration requires separate approval from owner migration, service cutover and publication.
