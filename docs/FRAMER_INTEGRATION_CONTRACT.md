# ChatLedger ↔ Framer Integration Contract (Release Candidate v1)
Date: 2026-12-03 | Machine-readable contract: `docs/openapi.v1.json` | Consumer smoke suite: `tests/framer-consumer-smoke.ts`

## 1. Transport, Security & Discovery
- **Origin**: Direct IPv4 loopback only (`http://127.0.0.1:<port>`). Requests with `Host: localhost:<port>` or non-`127.0.0.1` sockets are rejected with `403`.
- **Authentication**: `Authorization: Bearer <CHATLEDGER_LOCAL_TOKEN>` (43–128 chars `[A-Za-z0-9_-]`). Missing/invalid token returns `401`.
- **Caching**: All `/framer/v1/*` responses emit `Cache-Control: no-store`.
- **Readiness**: `GET /framer/v1/readiness` → `200 { schemaVersion: 1, ready: true, missingMigrations: [] }` or `503` (`MIGRATIONS_MISSING | SCHEMA_MISMATCH | OWNER_MISSING | UNAVAILABLE`).
- **Capabilities Discovery**: `GET /framer/v1/capabilities` → returns `apiVersion: "v1"`, `revisionAlgorithm: "full-v2"`, `reviewContextAlgorithm: "review-context:v2"`, `features` (`conversations`, `decisionLifecycle`, `reviewContextFreshness`, etc.), `limits`, and `deferred` (`ADR-011` migration `013`, `ADR-012` Option B).

## 2. Responsibility & Capability Matrix

| Responsibility | ChatLedger Provides | Framer Supplies / Owns |
| --- | --- | --- |
| **Discovery & Readiness** | `/framer/v1/readiness`, `/framer/v1/capabilities` | Startup polling, token injection from env |
| **Projects** | `GET/POST /projects`, `GET/PATCH /projects/:id` (`Idempotency-Key` on create) | Project selection & explicit creation intent |
| **Hierarchy** | `GET /projects/:id/tree`, `POST/GET/PATCH /nodes`, `move`, `archive` | Logical tree proposals & versioned updates |
| **Tasks & Dependencies** | `GET/POST /tasks`, `GET /tasks/:taskId`, `PATCH /status`, `POST /dependencies`, `POST/DELETE /nodes` | Explicit task mutations & owner-approved completion |
| **Decisions & Lifecycle** | `GET/POST /decisions`, `POST /decisions/:id/accept`, `POST /decisions/:id/supersede`, `POST/DELETE /decisions/:id/nodes` (`unknown` legacy default, `proposed`, `accepted`, `superseded`) | Explicit decision proposals (no auto-ingestion from markdown) |
| **Conversations (Untrusted)** | `GET/POST /conversations` (bounded summary/excerpt, UTF-8 SHA-256, `provenance`, `summaryOrigin`, `externalRef` dedup), `POST .../conversations/:id/tasks` | Opt-in conversation provenance association (never authoritative instructions) |
| **Repository Intelligence** | `POST/GET /observations`, `POST/GET /task-links`, `GET /reconciliation`, `GET /control/.../projection` | Repository indexing, file scanning & observation capture |
| **Context & Continuity** | `GET /projects/:id/context`, `GET /tasks/:taskId/context` (`<= 16 KiB` UTF-8 with `reviewContextRevision`, `omissions`, `blockers`, `recentEvidence`, bounded `recentConversations`) | Execution orchestration, worker leases, budgets & recovery policy |
| **Graph & Checkpoints** | `GET /graph` (`80/40/160` bounded + `full-v2` revision), `GET /graph/path`, `POST/GET /checkpoints` | Pre-run checkpoint capture & scope reassessment |
| **Evidence & Activity** | `POST/GET /run-evidence` (`review-context:v2` + `full-v2` atomic gate), `GET /activity`, `POST /tasks/:taskId/milestones` | Verification execution, SHA-256 digests & retry backoff |
| **Execution Lineage (ADR-011, migration 013)** | `POST/GET /tasks/:taskId/execution-attempts`, `GET .../:attemptId`, `POST .../:attemptId/transitions` (durable attempt, retry chain, prerequisites, state receipts) | Scheduling, leases, fencing tokens, worker processes and cleanup; reports each fact to ChatLedger |

## 3. Authoritative Revisions (`full-v2` & `review-context:v2`) & Evidence Publication
- **Task Creation Idempotency (`CL-FIX-001`)**:
  - `POST /framer/v1/projects/:id/tasks` executes `createTaskIdempotent` in one advisory-locked transaction (`task-create:<owner>:<project>:<key>` + `lockProjectGraph`), binding normalized `{ title, description, acceptanceCriteria, priority, parentTaskId }` (`idempotency_v: 2`). Replay returns `200` with immutable creation receipt even after subsequent status edits; differing payload or legacy receipt fails closed (`409`).
- **Semantic Review-Context Freshness (`review-context:v2` — Migrations `010` & `012`)**:
  - `GET /framer/v1/projects/:id/tasks/:taskId/context` returns `graph.revision` (`full-v2`), `graph.reviewContextRevision`, and `graph.reviewContextAlgorithm: "review-context:v2"`.
  - `review-context:v2` hashes: `full-v2` graph digest + target task fields (`description`, `acceptance_criteria`, `status`, `priority`, `version`) + parent + subtasks + prerequisites/dependents + `task_nodes` joined to `project_nodes` + active node semantics + pinned `task_repository_links` + applicable `decisions` (`task_id = :taskId`, project-wide, or subsystem `decision_nodes` intersecting `task_nodes`, including `status`, `superseded_by_decision_id`, and `nodeIds`). Excludes volatile `activity_events`, `task_run_evidence`, untrusted `conversations`, and unrelated task/subsystem decisions.
  - All review-context writers (`projects`, `nodes`, `tasks`, `task_nodes`, `task_dependencies`, `decisions`, `decision_nodes`, `task_repository_links`) acquire `lockProjectGraph`.
- `POST /framer/v1/projects/:id/checkpoints` acquires `lockProjectGraph` and stores the `full-v2` checkpoint.
- `POST /framer/v1/projects/:id/tasks/:taskId/run-evidence`:
  - **Historical exact replay** (including legacy `008`/`009` `null` review-revision 8-field payloads) runs **before** freshness checks and returns `200` even after mutations, without mutating historical receipts.
  - **New `managed-local-verified` submission**: requires BOTH `checkpointRevision` (`full-v2`) AND `reviewContextRevision` + `reviewContextAlgorithm: "review-context:v2"`.
    - Missing `reviewContextRevision`/`reviewContextAlgorithm` -> `400 { code: "REVIEW_CONTEXT_REQUIRED" }`.
    - Non-`review-context:v2` algorithm -> `409 { code: "UNSUPPORTED_REVIEW_CONTEXT_ALGORITHM" }`.
    - Stale `checkpointRevision` -> `409 { code: "STALE_GRAPH_CHECKPOINT" }`.
    - Stale `reviewContextRevision` -> `409 { code: "STALE_REVIEW_CONTEXT" }`.
    - On `409 STALE_*`, Framer must refresh context & checkpoint, reassess, re-verify independently, and allocate a new `runId`.
  - **Transient `503`** (`55P03`/`40P01`/`57014`): retry with bounded backoff using identical `runId` and payload.
  - **Attempt fence**: if `runId` matches a recorded execution attempt that is `cleanup-required`, `failed` or `cancelled`, new managed evidence returns `409 { code: "ATTEMPT_NOT_RUNNING" }`.
  - **Canonical invariant**: Evidence, milestone and execution-attempt writes never alter `tasks.status` or `tasks.version`.
- **Execution attempts (ADR-011)**: all requests require `Idempotency-Key` (16–128 `[A-Za-z0-9_-]`).
  - `POST .../execution-attempts` with `{ attemptId, repositoryId, role, sourceRevision, profileSha256, protectedInputsSha256, approvalSha256, workflowId?, workflowTaskId?, retryOfAttemptId?, prerequisites?: [{ taskId, attemptId }] }` returns `201` with the immutable admission receipt, and `200` on an exact replay. `attemptId` must equal the managed evidence `runId` for that attempt.
  - `POST .../execution-attempts/:attemptId/transitions` with `{ expectedVersion, state, reasonCode?, evidenceSha256? }` returns `200` with a receipt; an exact replay returns the original receipt even after later transitions. Allowed transitions: `running -> verified | failed | cleanup-required | cancelled`, `cleanup-required -> failed | cancelled`.
  - A `project-worker` is `verified` only after its managed evidence has been accepted. Publish `run-evidence` first, then transition.
  - Errors: `404` outside scope or for an unobserved repository; `409` with `code` in `ATTEMPT_CONFLICT`, `RETRY_PARENT_NOT_TERMINAL`, `RETRY_SCOPE_MISMATCH`, `RETRY_ALREADY_RECORDED`, `PREREQUISITE_NOT_VERIFIED`, `STALE_ATTEMPT_VERSION`, `INVALID_ATTEMPT_TRANSITION`, `VERIFICATION_EVIDENCE_REQUIRED`; `503 ATTEMPT_BUSY` means retry the identical request.

## 4. Exact Windows PowerShell Launch & Readiness Commands
```powershell
# 1. Configure .env with DATABASE_URL, CHATLEDGER_OWNER_EMAIL, CHATLEDGER_OWNER_NAME, CHATLEDGER_LOCAL_TOKEN (43-128 base64url)
# 2. Verify/apply pending migrations (owner DB already at 001-009; inspect readiness first)
npm run db:migrate
# 3. Start local API server on 127.0.0.1:3003 (binds 127.0.0.1 only)
$env:PORT = '3003'; npm run dev:api
# 4. Verify readiness (in another shell using $env:CHATLEDGER_LOCAL_TOKEN)
Invoke-RestMethod -Uri "http://127.0.0.1:3003/framer/v1/readiness" -Headers @{ Authorization = "Bearer $env:CHATLEDGER_LOCAL_TOKEN" }
# 5. Stop gracefully with Ctrl+C in the server shell
```
