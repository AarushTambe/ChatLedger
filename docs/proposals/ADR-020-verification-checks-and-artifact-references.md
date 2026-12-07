# ADR-020 (proposed): verification checks and artifact references (next free migration; 014 is now folders and chat notes)

Status: **Paused (2026-12-07).** The owner chose to finish ChatLedger as a standalone memory layer first (`docs/STANDALONE_DEFINITION_OF_DONE.md`). These records only matter when Framer publishes attempts; revisit then. No schema or route written.
Closes: acceptance Gate 2 "structured test intelligence" and "artifact references"; matrix rows "Test results and verification artifacts" and "Persist actual implementation and verification outcomes".
Supersedes: sections 2–3 of the original ADR-011 proposal (`execution_test_runs`, `execution_test_results`, `execution_artifacts`), which ADR-011's amendment deferred.

## 1. What exists today

**ChatLedger**
- `task_run_evidence` (008, 009): one row per run with `outcome` and SHA-256 digests (`artifact_sha256`, `source_sha256`, `candidate_sha256`, `test_sha256`). A digest proves *which* bytes were tested, not *what happened*.
- `execution_attempts` (013): attempt lineage, states, immutable transition receipts with optional `evidence_sha256`, and the rule that a `project-worker` attempt is `verified` only with matching `managed-local-verified` evidence.

**Framer** (read from `framer/src/v2/runtime`, commit `7d3ef80`; not modified)
- `workflow-store.ts` `recordProjectCheck` / `workflow_checks_v1`: per attempt, at most 64 checks, each `{sequence, revision (64-hex), phase: 'compile' | 'candidate-test' | 'independent-test' | 'candidate', passed: boolean, codes: string[] (≤12 TypeScript diagnostic codes)}`.
- `project-runner.ts`: the sandbox returns `exitCode` and diagnostics for compile/candidate-test, and `passed` for the trusted independent oracle. "Candidate code can return observations, never the verdict."
- `assisted-artifacts.ts`: content-addressed blobs `{sha256, size}` in a private directory owned by Framer. No media type, no retention policy.

**Gap:** none of Framer's check records reach ChatLedger, so a later session cannot see *why* an attempt failed or which verification phases ran.

## 2. Decision proposed

Record what Framer actually produces, at the granularity it produces it. Do **not** build per-test-case tables now.

The original ADR-011 sketch had per-case results (`passed/failed/skipped/not_run/errored`), suite names, durations and criterion links. Framer has no producer for any of these: its runner reports one verdict per phase. Building tables nothing writes would violate MASTER_VISION §10 ("Do not implement speculative features") and would leave Gate 2 reporting empty data as if it were evidence. Per-case results become a separate ADR when a Framer runner emits them.

### 2.1 `execution_attempt_checks`

| Column | Type | Rule |
|---|---|---|
| `user_id, project_id, task_id, attempt_id` | UUID | Composite FK to `execution_attempts`, `ON DELETE CASCADE` like the rest of 013. |
| `sequence` | integer | 1–64, unique per attempt. Matches Framer's limit. |
| `phase` | text | `compile`, `candidate-test`, `independent-test`, `candidate`. |
| `outcome` | text | `passed`, `failed`, `not-run`. |
| `revision` | text | 64-hex: the source revision the check ran against. |
| `diagnostic_codes` | text[] | ≤12 codes, each `^[A-Z]{1,8}\d{1,6}$`. Codes only; never diagnostic text, which can contain paths or secrets. |
| `recorded_by_transition` | integer | The transition version that published it. |

`not-run` is the honest record of a phase the attempt's profile required but that did not execute (for example, the attempt was cancelled first). Framer must emit it explicitly; ChatLedger never infers a missing phase as `not-run` or `passed`.

### 2.2 `execution_artifact_refs`

| Column | Type | Rule |
|---|---|---|
| scope + `attempt_id` | UUID | Same composite FK. |
| `sha256` | text | 64-hex; unique per attempt. |
| `byte_size` | bigint | 0 to Framer's `maxArtifactBytes`. |
| `role` | text | `candidate-bundle`, `test-report`, `diagnostics`, `other`. |
| `media_type` | text, nullable | `^[a-z]+/[a-z0-9.+-]{1,64}$` when Framer knows it; `NULL` otherwise. Never guessed. |
| `availability` | text | `framer-held` at publication. |

Retrieval and retention: ChatLedger stores references only. Bytes stay in Framer's store and are retrieved from Framer by `sha256`. ChatLedger never stores, fetches or follows a path or URL, so there is no duplicate binary storage and nothing to leak. Retention is Framer's policy; ChatLedger records availability as last reported and makes no promise that a `framer-held` artifact still exists.

### 2.3 Wire contract (additive)

Checks and artifact references are published **with the transition that ends the attempt**, inside the existing `POST …/execution-attempts/:attemptId/transitions` body:

```json
{
  "expectedVersion": 1,
  "state": "failed",
  "reasonCode": "CANDIDATE_TEST_FAILED",
  "checks": [
    { "sequence": 1, "phase": "compile", "outcome": "passed", "revision": "<64-hex>", "diagnosticCodes": [] },
    { "sequence": 2, "phase": "candidate-test", "outcome": "failed", "revision": "<64-hex>", "diagnosticCodes": ["TS2322"] },
    { "sequence": 3, "phase": "independent-test", "outcome": "not-run", "revision": "<64-hex>", "diagnosticCodes": [] }
  ],
  "artifacts": [
    { "sha256": "<64-hex>", "byteSize": 18234, "role": "diagnostics", "mediaType": "text/plain" }
  ]
}
```

- Both fields are optional, so current Framer clients keep working unchanged. The capability flag `features.verificationChecks` tells Framer the server accepts them.
- They are part of the transition receipt. An exact replay returns them unchanged, and a replay with different checks is `409`, like every other ADR-011 field.
- They are written in the transition's transaction under its existing lock order (operation-key lock, then attempt row). The project graph lock is not taken, and attempts stay out of `full-v2` and review-context digests.
- Read side: `GET …/execution-attempts/:attemptId` returns `checks` and `artifacts`; task context's `recentAttempts` adds only a per-phase summary to stay within 16 KiB; the MCP `list_attempts` tool shows the summary.

### 2.4 Invariants

1. Checks never change `tasks.status` or `tasks.version`; no automatic Done.
2. A `verified` `project-worker` attempt still requires matching `managed-local-verified` evidence (ADR-011). This ADR adds no second path to `verified`.
3. No backfill from `task_run_evidence` or Framer's history.
4. Bounded input: at most 64 checks and 32 artifact refs per transition; transition body limit raised from 4 KiB to 16 KiB for this route only.

## 3. Alternatives rejected

- **Per-case test tables now** (ADR-011 sketch §2): no producer; would ship empty "evidence".
- **Separate `POST …/checks` route**: checks could then arrive after an attempt ends, breaking the "terminal is final" fence, and would need its own idempotency story.
- **Storing diagnostic text**: unbounded and can contain paths and secrets; codes carry the actionable signal.
- **Storing artifact bytes in PostgreSQL**: duplicates Framer's store (Gate 2 says not to).

## 4. Tests required before acceptance

On disposable PostgreSQL via `verify-disposable.cjs`: exact replay with checks; conflicting replay `409`; checks on a non-terminal transition rejected; 65 checks / 33 artifacts rejected; invalid phase, outcome, code and media type rejected; cross-project attempt `404`; concurrent terminal transitions (one wins, loser `409`, no partial checks); upgrade 001–013 → 014 on a populated database; digests unchanged; task status untouched; context stays ≤16 KiB with 64 checks; Framer consumer smoke unchanged.

## 5. Decisions needed

1. **Owner:** accept "record what Framer produces" (phase-level checks), deferring per-case results to a later ADR. This narrows Gate 2's literal wording ("run/suite/result outcomes"), so the acceptance document should be updated to match if accepted.
2. **Framer (Codex):** agree to send `checks` and `artifacts` on terminal transitions, including explicit `not-run` phases and, where known, `mediaType`.
3. **Owner:** confirm this ADR's migration is applied only after the owner database's 010–014 cutover (Gate 6), never by a generic `db:migrate` against it before then.
