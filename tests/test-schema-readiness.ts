import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readdirSync, realpathSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

test("Framer readiness against disposable PostgreSQL", { timeout: 30_000 }, async (t) => {
  const expectedDir = process.env.CHATLEDGER_TEST_DATA_DIR;
  assert.ok(expectedDir && process.env.DATABASE_URL, "Provide an explicit disposable PostgreSQL fixture.");
  const tempRoot = realpathSync(process.env.CHATLEDGER_TEST_TEMP_ROOT ?? tmpdir());
  assert.match(path.relative(tempRoot, realpathSync(expectedDir)), /^chatledger-postgres-fixture-[a-f0-9]{32}[\\/]data$/);
  const { pool } = await import("../services/api/src/db");
  t.after(() => pool.end());
  const identity = await pool.query("SHOW data_directory");
  assert.equal(realpathSync(identity.rows[0].data_directory), realpathSync(expectedDir));

  const migrationDir = path.resolve(__dirname, "../services/api/migrations");
  const versions = readdirSync(migrationDir).filter((name) => name.endsWith(".sql"))
    .sort().map((name) => path.basename(name, ".sql"));
  const token = randomBytes(32).toString("base64url");
  const ownerEmail = "readiness-" + randomBytes(12).toString("hex") + "@fixture.invalid";
  process.env.CHATLEDGER_LOCAL_TOKEN = token;
  process.env.CHATLEDGER_OWNER_EMAIL = ownerEmail;
  process.env.CHATLEDGER_OWNER_NAME = "Readiness fixture";

  const { default: app } = await import("../services/api/src/server");
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve, reject) =>
    server.close((error) => error ? reject(error) : resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port + "/framer/v1/readiness";

  async function get(credential = token) {
    return fetch(url, {
      headers: credential ? { Authorization: "Bearer " + credential } : {},
      signal: AbortSignal.timeout(3_500),
    });
  }

  async function expectReadiness(code?: string, missingMigrations: string[] = []) {
    const response = await get();
    assert.equal(response.status, code ? 503 : 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(),
      code ? { schemaVersion: 1, ready: false, code, missingMigrations }
        : { schemaVersion: 1, ready: true, missingMigrations });
  }

  await t.test("requires the configured bearer and direct loopback Host", async () => {
    const missing = await get("");
    assert.equal(missing.status, 401);
    await missing.arrayBuffer();
    const wrong = await get(randomBytes(32).toString("base64url"));
    assert.equal(wrong.status, 401);
    await wrong.arrayBuffer();
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(url, {
        headers: { Authorization: "Bearer " + token, Host: "localhost:" + address.port },
        signal: AbortSignal.timeout(3_500),
      }, (response) => {
        response.resume();
        response.once("end", () => resolve(response.statusCode));
      });
      req.once("error", reject).end();
    });
    assert.equal(status, 403);
  });

  await t.test("reports only known missing migration versions", async () => {
    await pool.query("ALTER TABLE public.schema_migrations RENAME TO schema_migrations_fixture");
    try {
      await expectReadiness("MIGRATIONS_MISSING", versions);
    } finally {
      await pool.query("ALTER TABLE public.schema_migrations_fixture RENAME TO schema_migrations");
    }
    const missing = versions.slice(3);
    const removed = await pool.query<{ version: string; applied_at: Date }>(
      "DELETE FROM public.schema_migrations WHERE version = ANY($1) RETURNING version, applied_at", [missing]);
    const unknown = "private-fixture-marker.sql";
    try {
      await pool.query("INSERT INTO public.schema_migrations (version) VALUES ($1)", [unknown]);
      await expectReadiness("MIGRATIONS_MISSING", missing);
    } finally {
      await pool.query("DELETE FROM public.schema_migrations WHERE version = $1", [unknown]);
      for (const row of removed.rows) {
        await pool.query("INSERT INTO public.schema_migrations (version, applied_at) VALUES ($1, $2)",
          [row.version, row.applied_at]);
      }
    }
  });

  await t.test("detects operational schema drift with a complete ledger", async () => {
    const mutations = [
      [
        "ALTER TABLE public.repository_graph_observations RENAME TO fixture_observations",
        "ALTER TABLE public.fixture_observations RENAME TO repository_graph_observations",
      ],
      [
        "ALTER TABLE public.task_run_evidence RENAME COLUMN candidate_sha256 TO fixture_candidate_sha256",
        "ALTER TABLE public.task_run_evidence RENAME COLUMN fixture_candidate_sha256 TO candidate_sha256",
      ],
      [
        "ALTER TABLE public.projects ALTER COLUMN name TYPE varchar",
        "ALTER TABLE public.projects ALTER COLUMN name TYPE text",
      ],
      [
        "ALTER INDEX public.task_status_receipt_by_scope RENAME TO fixture_status_receipt",
        "ALTER INDEX public.fixture_status_receipt RENAME TO task_status_receipt_by_scope",
      ],
      [
        "ALTER TABLE public.tasks DISABLE TRIGGER trg_tasks_hierarchy_and_scope_guard",
        "ALTER TABLE public.tasks ENABLE TRIGGER trg_tasks_hierarchy_and_scope_guard",
      ],
      [
        "ALTER TABLE public.task_run_evidence RENAME CONSTRAINT task_run_evidence_mode_check TO fixture_evidence_mode",
        "ALTER TABLE public.task_run_evidence RENAME CONSTRAINT fixture_evidence_mode TO task_run_evidence_mode_check",
      ],
    ];
    for (const [change, restore] of mutations) {
      await pool.query(change);
      try {
        await expectReadiness("SCHEMA_MISMATCH");
      } finally {
        await pool.query(restore);
      }
    }
  });


  async function withConstraintDrift(
    relation: "task_run_evidence" | "project_graph_checkpoints",
    constraint: string,
    replacement?: string,
  ) {
    const { rows } = await pool.query<{ definition: string }>(
      "SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = $1::regclass AND conname = $2",
      ["public." + relation, constraint],
    );
    assert.equal(rows.length, 1);
    const table = "ALTER TABLE public." + relation;
    const drop = table + " DROP CONSTRAINT " + constraint;
    const add = table + " ADD CONSTRAINT " + constraint + " ";
    await pool.query(replacement ? drop + "; " + add + replacement : drop);
    try {
      await expectReadiness("SCHEMA_MISMATCH");
    } finally {
      await pool.query((replacement ? drop + "; " : "") + add + rows[0].definition);
    }
  }

  await t.test("rejects drift in defaults required by scoped inserts", async () => {
    const defaults = [
      ["task_run_evidence", "created_at", "now()", undefined],
      ["task_repository_links", "id", "gen_random_uuid()", "NULL"],
      ["activity_events", "id", "gen_random_uuid()", undefined],
      ["activity_events", "occurred_at", "now()", undefined],
      ["project_graph_checkpoints", "created_at", "now()", undefined],
      ["repository_graph_observations", "stored_at", "now()", undefined],
      ["task_repository_links", "created_at", "now()", undefined],
    ];
    for (const [relation, column, expected, replacement] of defaults) {
      const alter = "ALTER TABLE public." + relation + " ALTER COLUMN " + column;
      await pool.query(alter + (replacement ? " SET DEFAULT " + replacement : " DROP DEFAULT"));
      try {
        await expectReadiness("SCHEMA_MISMATCH");
      } finally {
        await pool.query(alter + " SET DEFAULT " + expected);
      }
    }
  });

  await t.test("rejects false and misleading same-name evidence predicates", async () => {
    await withConstraintDrift("task_run_evidence", "task_run_evidence_mode_check", "CHECK (false) NOT VALID");
    await withConstraintDrift("task_run_evidence", "task_run_evidence_mode_check",
      "CHECK (mode IS NOT NULL OR mode = 'managed-local-verified')");
    await withConstraintDrift("task_run_evidence", "task_run_evidence_managed_metadata_check",
      "CHECK (mode = 'managed-local-verified' OR source_sha256 IS NULL OR candidate_sha256 IS NULL OR test_sha256 IS NULL)");
  });

  await t.test("requires scoped evidence and checkpoint foreign keys and valid checkpoint revisions", async () => {
    const references = [
      ["task_run_evidence", "tasks"],
      ["task_run_evidence", "project_graph_checkpoints"],
      ["project_graph_checkpoints", "projects"],
    ] as const;
    for (const [relation, target] of references) {
      const { rows } = await pool.query<{ name: string }>(
        "SELECT conname AS name FROM pg_constraint WHERE contype = 'f' AND conrelid = $1::regclass AND confrelid = $2::regclass",
        ["public." + relation, "public." + target],
      );
      assert.equal(rows.length, 1);
      await withConstraintDrift(relation, rows[0].name,
        relation === "project_graph_checkpoints"
          ? "FOREIGN KEY (project_id, user_id) REFERENCES public.projects (id, user_id) ON DELETE RESTRICT"
          : undefined);
    }
    await withConstraintDrift("project_graph_checkpoints", "project_graph_checkpoints_revision_check",
      "CHECK (revision IS NOT NULL)");
  });


  const predicates = await pool.query(
    "SELECT conname, pg_get_expr(conbin, conrelid) AS predicate FROM pg_constraint WHERE contype = 'c' AND conrelid IN ('public.task_run_evidence'::regclass, 'public.project_graph_checkpoints'::regclass) ORDER BY conname",
  );
  t.diagnostic(JSON.stringify(predicates.rows));


  await t.test("requires an existing configured owner without creating or updating it", async () => {
    const ownerName = "Readiness fixture";
    delete process.env.CHATLEDGER_OWNER_NAME;
    try {
      await expectReadiness("OWNER_MISSING");
    } finally {
      process.env.CHATLEDGER_OWNER_NAME = ownerName;
    }
    await expectReadiness("OWNER_MISSING");
    const absent = await pool.query("SELECT id FROM public.users WHERE email = $1", [ownerEmail]);
    assert.equal(absent.rowCount, 0);
    await pool.query("INSERT INTO public.users (email, display_name) VALUES ($1, 'Original fixture name')", [ownerEmail]);
    await expectReadiness();
    const existing = await pool.query("SELECT display_name FROM public.users WHERE email = $1", [ownerEmail]);
    assert.deepEqual(existing.rows, [{ display_name: "Original fixture name" }]);
  });

  await t.test("returns bounded unavailable on a lock timeout and recovers", async () => {
    const locker = await pool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("LOCK TABLE public.users IN ACCESS EXCLUSIVE MODE");
      const start = performance.now();
      await Promise.all([expectReadiness("UNAVAILABLE"), expectReadiness("UNAVAILABLE")]);
      assert.ok(performance.now() - start < 2_500);
    } finally {
      try { await locker.query("ROLLBACK"); } finally { locker.release(); }
    }
    await expectReadiness();
  });

  await t.test("returns bounded unavailable if PostgreSQL never completes the handshake", async () => {
    const stalled = createServer();
    stalled.on("connection", (socket) => {
      // Consume the startup packet without sending a PostgreSQL response.
      socket.resume();
      socket.on("error", () => {});
    });
    stalled.listen(0, "127.0.0.1");
    await once(stalled, "listening");
    const target = stalled.address();
    assert.ok(target && typeof target !== "string");
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgresql://fixture@127.0.0.1:" + target.port + "/unused";
    try {
      const start = performance.now();
      await expectReadiness("UNAVAILABLE");
      assert.ok(performance.now() - start < 2_500);
    } finally {
      process.env.DATABASE_URL = previous;
      await new Promise<void>((resolve) => stalled.close(() => resolve()));
    }
    await expectReadiness();
  });
});
