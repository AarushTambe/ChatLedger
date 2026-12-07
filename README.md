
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

## Design constraint

ChatGPT conversation access and synchronization depend on the integration capabilities actually exposed by the platform. ChatLedger maintains its own durable state and does not assume unrestricted access to ChatGPT's internal memory or conversation history.
