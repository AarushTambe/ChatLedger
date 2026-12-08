
# ChatLedger

ChatLedger is a conversation-linked project filesystem and task management system.

It connects conversations, projects, decisions, and tasks through persistent records so work can continue across conversations without losing its state.

## Core principles

- PostgreSQL is the source of truth for task state.
- Tasks can link to multiple conversations.
- Decisions and important state changes are recorded.
- The dashboard and ChatGPT integration use the same backend.
- AI-generated summaries never override authoritative task records.
- Every important state transition is verifiable and auditable.

## Layout

- `services/api/` — Express 5 API over PostgreSQL (`src/`), SQL migrations (`migrations/`), static graph/control pages (`public/`)
- `services/mcp/` — MCP server for coding agents (stdio), talks to the API over HTTP
- `apps/web/` — small Next.js dashboard using the legacy `/api` routes
- `data-model/`, `docs/` — domain model, architecture, ADRs, Framer contract, `openapi.v1.json`
- `tests/` — test suites, run against a throwaway PostgreSQL cluster by `verify-disposable.cjs`

## Setup

Requires Node 22–24 and PostgreSQL (its `bin` directory on `PATH` for tests).

`.env` in the repo root:

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string (required) |
| `CHATLEDGER_OWNER_EMAIL`, `CHATLEDGER_OWNER_NAME` | The single local owner (required) |
| `CHATLEDGER_LOCAL_TOKEN` | Bearer token, 43–128 chars of `[A-Za-z0-9_-]`; required for `/framer/v1`, optional for `/api` |
| `PORT` | API port, default `3002` |

```sh
npm install
npm run db:migrate   # apply services/api/migrations
npm run dev:api      # http://127.0.0.1:3002 (loopback only)
npm run typecheck
npm run test:all     # full suite on a disposable PostgreSQL cluster
```

The API only answers direct IPv4 loopback requests. See `docs/FRAMER_INTEGRATION_CONTRACT.md` and `docs/openapi.v1.json` for the `/framer/v1` API.

## Use ChatLedger from any coding agent

ChatLedger ships an MCP server (`services/mcp/`) so Claude Code, Codex CLI, Cursor, Gemini CLI or any other MCP client can read and update project state. It talks to the running API over HTTP on `127.0.0.1` only; it never touches the database.

### Quick start

1. **Start the API**: `npm run db:migrate` (on a new database this also creates your owner record from `CHATLEDGER_OWNER_EMAIL`/`CHATLEDGER_OWNER_NAME`), then `npm run dev:api`.

   > **Existing database:** `db:migrate` applies *every* pending migration, and migrations cannot be undone. If your database is behind this checkout (for example still on 001–009), do not run it until the upgrade is approved and you have a tested backup. Until then the MCP server reports the missing migrations instead of working, because readiness requires the full set.
2. **Print the setup commands**: `npm run mcp:setup`. Nothing is run, and no token is printed; the server reads `CHATLEDGER_LOCAL_TOKEN` from this checkout's `.env` when it starts.
3. **Paste** the command for your agent: the `claude mcp add …` line for Claude Code, the JSON block for Cursor, Gemini CLI or a `.mcp.json`, or the TOML block for Codex CLI. Restart the agent and ask it to "list my ChatLedger projects".

To restrict an agent to one project, append `--project <project-uuid>` to the server args; its tools then take no `project_id`, and `create_project` and `link_folder` are hidden.

### How agents keep memory between sessions

ChatLedger stores only what agents (or you) record. It keeps memory at two levels:

- **Folder:** each project is linked to one working folder. The server finds the folder from the client's workspace root (or, failing that, the folder the client started it in), so tools need no `project_id`: they act on the folder's project. In a new folder the first call says no project is linked; the agent then runs `create_project` (which links the folder) or `link_folder` for an existing project.
- **Chat:** every agent session is its own chat in the folder's project. Notes saved with `save_chat_note` go to that chat, and the tasks it creates or updates and the decisions it records are linked to it automatically.

At the start of a session the agent reads `project_context`: the folder's tasks and decisions plus its recent chats, each with its latest notes and the tasks and decisions it touched. The next chat in the folder starts from that briefing instead of re-reading the code. It is a summary, not a copy of the codebase: an agent still opens files when it needs exact code.

**Briefing at start-up.** When the server starts in a linked folder, it puts a short briefing (at most 1,500 characters: open tasks, decisions, recent notes) into its MCP instructions. The agent starts with it already in context, with no `project_context` call and no tool lookup. In an unlinked folder, or if the API is down, the server sends the plain instructions instead, so registering it globally costs little in folders that don't use it.

**References, not copies.** `save_chat_note` takes `refs` such as `src/a.ts#L10-24`. ChatLedger stores the path, the line range and a hash of those lines, never the code. In later sessions the briefing lists each ref. A ref is marked `stale` when its lines have changed and `gone` when the file or range no longer exists, so the agent reads that exact range instead of searching, and knows when to re-check a note.

**Memory across compaction (Claude Code hooks).** Long sessions get compacted, and the summary can drop decisions and file locations. `npm run mcp:setup` also prints three hooks for `~/.claude/settings.json`; none costs model tokens:
- `PreCompact` and `SessionEnd` save a checkpoint note from the transcript: your last asks, the agent's last conclusion, the files changed, and ranged reads as refs. So every session leaves a record, even if the agent never called `save_chat_note`.
- `SessionStart` (after compact, clear or resume) puts the current briefing, including that checkpoint, back into context.

Mid-session, `search` also finds earlier notes by keyword, so the agent can look up what a past chat learned instead of re-exploring the code.

Folder paths are compared exactly (lower-cased on Windows). Opening the same repository from a different path, such as a second clone, counts as a different folder until you `link_folder` it. A project has one folder; linking a new one replaces the old.

### Tools

| Tool | Use it to | Calls (`/framer/v1`) |
|---|---|---|
| `list_projects` | find a `project_id` | `GET /projects` |
| `create_project` | start a project for a new repository | `POST /projects` |
| `link_folder` | attach the working folder to an existing project | `PUT /projects/:id/folder` |
| `project_context` | start-of-session briefing: tasks, decisions, recent chats and their notes | `GET /projects/:id/context`, `/decisions`, `/conversations`, `/conversations/notes` |
| `list_chats` | list the folder's chats and what each touched | `GET /projects/:id/conversations` |
| `chat_context` | read one chat's notes | `GET /projects/:id/conversations/notes?conversationId=` |
| `list_tasks` | pick a task, see status and version | `GET /projects/:id/tasks` |
| `task_context` | read one task before working on it | `GET /projects/:id/tasks/:taskId/context` |
| `list_decisions` | check what was already decided | `GET /projects/:id/decisions` |
| `search` | find prior work by keyword | `GET /projects/:id/search` |
| `list_attempts` | see execution attempts for a task (read only) | `GET /projects/:id/tasks/:taskId/execution-attempts` |
| `create_task` | track new work | `POST /projects/:id/tasks` |
| `set_task_status` | change status (the only tool that does) | `PATCH /projects/:id/tasks/:taskId/status` |
| `record_decision` | record a decision (`proposed` unless the user confirmed it: `status: "accepted"`) | `POST /projects/:id/decisions` |
| `save_chat_note` | add a note to this chat (save as you go and at the end) | `POST /projects/:id/conversations/:chatId/notes` |

Every write sends an `Idempotency-Key` derived from its arguments and the chat, so retrying an identical call in the same chat returns the original result instead of a duplicate, while another chat doing the same thing is recorded as its own action. Pass `operation_key` to choose the key yourself. Lists return 20 compact items per page with `next_offset` or `next_cursor`; every result stays under 16 KiB.

### Troubleshooting

| Message | Fix |
|---|---|
| `ChatLedger API not reachable at <origin>…` | Start the API: `npm run dev:api`. The server follows `PORT` from `.env`; otherwise set `CHATLEDGER_ORIGIN=http://127.0.0.1:<port>`. |
| `ChatLedger token not found…` | Add `CHATLEDGER_LOCAL_TOKEN` to `.env` (43–128 chars of `[A-Za-z0-9_-]`), or set `CHATLEDGER_HOME` to the checkout that has it. |
| `ChatLedger rejected the token…` | The token the server uses differs from the API's. Make the client's `CHATLEDGER_LOCAL_TOKEN` (if set) match `.env`, or remove it so `.env` is used. |
| `ChatLedger API has no CHATLEDGER_LOCAL_TOKEN configured…` | Add the token to `.env` and restart `npm run dev:api`. |
| `ChatLedger only accepts direct loopback calls…` / `CHATLEDGER_ORIGIN must be http://127.0.0.1:<port>…` | Use `http://127.0.0.1:<port>`, not `localhost`, another host, `https` or a path. |
| `ChatLedger database is missing migrations: …` / `…schema does not match…` | `npm run db:migrate`, then retry. |
| `No ChatLedger project is linked to <folder>…` | Call `create_project` from that folder, or `link_folder` with an existing project's id. Or pass `project_id` explicitly. |
| `ChatLedger has no owner record yet…` | Check `CHATLEDGER_OWNER_EMAIL`/`CHATLEDGER_OWNER_NAME` in `.env`, then `npm run db:migrate`. |
| `ChatLedger API cannot reach its database…` | Start PostgreSQL and check `DATABASE_URL` in `.env`. |
| `<Thing> not found in this project.` / `Project not found.` | Check the ids with `list_projects` / `list_tasks`; tasks belong to exactly one project. |
| `Task changed (now version N)…` | Someone else updated the task. Call `task_context`, then retry with `expected_version` N. |
| `This operation_key was already used with different arguments.` | Use a new `operation_key`, or omit it. |
| `Invalid input: <field>: <reason>` | Fix that argument. |
| `ChatLedger is busy; retry shortly.` | Retry the same call; it is safe to repeat. |
| `Result is too large for ChatLedger to return…` | Use `list_tasks` or `search` for a narrower view. |

## Design constraint

ChatGPT conversation access and synchronization depend on the integration capabilities actually exposed by the platform. ChatLedger maintains its own durable state and does not assume unrestricted access to ChatGPT's internal memory or conversation history.
