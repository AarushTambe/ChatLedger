# ChatLedger ↔ Framer Integration Contract (Release Candidate v1)
Date: 2026-12-03 | Machine-readable contract: `docs/openapi.v1.json` | Consumer smoke suite: `tests/framer-consumer-smoke.ts`

## 1. Transport, Security & Discovery
- **Origin**: Direct IPv4 loopback only (`http://127.0.0.1:<port>`). Requests with `Host: localhost:<port>` or non-`127.0.0.1` sockets are rejected with `403`.
- **Authentication**: `Authorization: Bearer <CHATLEDGER_LOCAL_TOKEN>` (43–128 chars `[A-Za-z0-9_-]`). Missing/invalid token returns `401`.
- **Caching**: All `/framer/v1/*` responses emit `Cache-Control: no-store`.
- **Readiness**: `GET /framer/v1/readiness` → `200 { schemaVersion: 1, ready: true, missingMigrations: [] }` or `503` (`MIGRATIONS_MISSING | SCHEMA_MISMATCH | OWNER_MISSING | UNAVAILABLE`).
- **Capabilities Discovery**: `GET /framer/v1/capabilities` → returns `apiVersion: "v1"`, `revisionAlgorithm: "full-v2"`, `features`, `limits`, and `deferred` capabilities.

## 2. Responsibility & Capability Matrix

| Responsibility | ChatLedger Provides | Framer Supplies / Owns |
| --- | --- | --- |
| **Discovery & Readiness** | `/framer/v1/readiness`, `/framer/v1/capabilities` | Startup polling, token injection from env |
| **Projects** | `GET/POST /projects`, `GET/PATCH /projects/:id` (`Idempotency-Key` on create) | Project selection & explicit creation intent |
| **Hierarchy** | `GET /projects/:id/tree`, `POST/GET/PATCH /nodes`, `move`, `archive` | Logical tree proposals & versioned updates |
| **Tasks & Dependencies** | `GET/POST /tasks`, `GET /tasks/:taskId`, `PATCH /status`, `POST /dependencies`, `POST/DELETE /nodes` | Explicit task mutations & owner-approved completion |
| **Decisions** | `GET/POST /projects/:id/decisions` (`title`, `rationale`, `details`, `taskId`) *(Note: `001` schema has no `status`/`superseded_by` column)* | Explicit decision proposals (no auto-ingestion from markdown) |
| **Repository Intelligence** | `POST/GET /observations`, `POST/GET /task-links`, `GET /reconciliation`, `GET /control/.../projection` | Repository indexing, file scanning & observation capture |
| **Context & Continuity** | `GET /projects/:id/context`, `GET /tasks/:taskId/context` (`<= 16 KiB` UTF-8 with `omissions`, `blockers`, `recentEvidence`) | Execution orchestration, worker leases, budgets & recovery policy |
| **Graph & Checkpoints** | `GET /graph` (`80/40/160` bounded + `full-v2` revision), `GET /graph/path`, `POST/GET /checkpoints` | Pre-run checkpoint capture & scope reassessment |
| **Evidence & Activity** | `POST/GET /run-evidence`, `GET /activity` (keyset cursor), `POST /tasks/:taskId/milestones` (`Idempotency-Key`) | Verification execution, SHA-256 digests & retry backoff |

## 3. Authoritative Revision (`full-v2`) & Evidence Publication
- `POST /framer/v1/projects/:id/checkpoints` acquires `chatledger:project_graph` lock, computes `readFullProjectRevision` (`chatledger:project-graph:v2` SHA-256 over all active `project_nodes`, all `tasks`, and all `task_dependencies`), and stores the checkpoint.
- `POST /framer/v1/projects/:id/tasks/:taskId/run-evidence`:
  - **Exact replay** of committed `(userId, projectId, taskId, runId)` returns `200` with saved receipt even after graph edits (0 duplicate audits).
  - **Conflicting `runId` / mixed mode** returns `409`.
  - **Stale first-time `managed-local-verified`** (including legacy `v1` checkpoint hashes) returns `409 { error, code: "STALE_GRAPH_CHECKPOINT" }`. Framer must preserve artifact, refresh context/checkpoint, reassess, and re-verify before generating a new `runId`.
  - **Transient `503`** (`55P03` lock timeout, `40P01` deadlock, `57014` statement timeout): retry with bounded backoff using identical `runId` and payload.
  - **Canonical invariant**: Evidence and milestone writes never alter `tasks.status` or `tasks.version`.

## 4. Exact Windows PowerShell Launch & Readiness Commands
```powershell
# 1. Configure .env with DATABASE_URL, CHATLEDGER_OWNER_EMAIL, CHATLEDGER_OWNER_NAME, CHATLEDGER_LOCAL_TOKEN
# 2. Verify/apply pending migrations (owner DB already at 001-009; inspect readiness first)
npm run db:migrate
# 3. Start local API server (binds 127.0.0.1 only)
npm run dev:api
# 4. Verify readiness (in another shell using $env:CHATLEDGER_LOCAL_TOKEN)
Invoke-RestMethod -Uri "http://127.0.0.1:4000/framer/v1/readiness" -Headers @{ Authorization = "Bearer $env:CHATLEDGER_LOCAL_TOKEN" }
# 5. Stop gracefully with Ctrl+C in the server shell
```
