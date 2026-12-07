# ChatLedger standalone: definition of done

Date: 2026-12-07 · Owner decision: finish ChatLedger as a standalone memory layer for any coding agent (Claude Code, Codex, Cursor, Gemini CLI) through its MCP server. Framer integration is paused, not removed.

This replaces the six gates in `CHATLEDGER_DEFINITIVE_PRODUCT_ACCEPTANCE.md` **for now**. Those gates define ChatLedger + Framer and resume if Framer work restarts. Framer-only parts (execution attempts, run evidence, checkpoints, repository observations, ADR-020) stay in place and unused; nothing here removes them.

## Done means all six are true

| # | Requirement | How it is proven | Status |
|---|---|---|---|
| 1 | **Setup in minutes.** From a clone with `.env`: `npm run db:migrate`, `npm run dev:api`, `npm run mcp:setup`, paste one command, and the agent is connected. | README quick start followed on a fresh database; `tests/test-mcp-e2e.ts` "README launch". | Tested in suite; **not yet followed by hand.** |
| 2 | **Session memory loop.** In a repository, an agent finds or creates the project, reads `project_context`, works, and saves notes, decisions and tasks. A new agent session then starts from that briefing without re-studying the code. | `tests/test-mcp-e2e.ts` (briefing shows saved notes and decisions); one real run (item 6). | Tested in suite; real run pending. |
| 3 | **Safe writes.** Retries never duplicate, stale updates are refused, one project never sees another's data, and no token or database URL leaks. | `tests/test-mcp-unit.ts`, `tests/test-mcp-e2e.ts`, existing ownership and cycle suites (`docs/REQUIREMENT_EVIDENCE_MATRIX.md` §6). | **Done** (`npm run test:all` exit 0). |
| 4 | **You can see what agents saved.** Projects, tasks, decisions and notes are viewable in a browser with the token set. | `/framer/graph` shows decisions and conversations; `/framer/control` takes the token. The `apps/web` dashboard returns 401 for every call once a token is set. | **Partial:** fix or retire `apps/web`. |
| 5 | **Your real database is on the current schema,** safely. | Backup, restore rehearsal into a scratch database, owner approval, then migrations 010–014 applied once. | **Not started; needs your approval.** |
| 6 | **Real-world proof.** One real repository, two separate agent sessions; the second resumes from ChatLedger alone. | A written log of both sessions: the briefing the second session received and what it did not have to redo. | **Not started** (needs item 5 first). |

## Order of work

1. Item 4: make the `apps/web` dashboard send the token (or retire it in favour of `/framer/graph`).
2. Item 5: prepare the backup and migration package for your approval.
3. Items 1 and 6: follow the README by hand on the real setup, then run the two-session proof.

## Out of scope until Framer work resumes

Gate 2 (ADR-020 checks and artifacts), Gate 5 (native Framer run), Framer contract alignment, and the `list_attempts` tool's usefulness (always empty without Framer).
