import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { rmSync, realpathSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

test("Checkpoint F large-project latency and disposable pg_dump/pg_restore recovery", { timeout: 45_000 }, async (t) => {
  const data = process.env.CHATLEDGER_TEST_DATA_DIR;
  assert.ok(data && process.env.DATABASE_URL, "Provide an explicit disposable PostgreSQL fixture.");
  const tempRoot = realpathSync(process.env.CHATLEDGER_TEST_TEMP_ROOT ?? tmpdir());
  const fixtureDir = path.dirname(realpathSync(data));
  assert.match(path.relative(tempRoot, realpathSync(data)), /^chatledger-postgres-fixture-[0-9a-f]{32}[\\/]data$/);
  process.env.DOTENV_CONFIG_PATH = devNull;

  const { Client } = await import("pg");
  const { pool } = await import("../services/api/src/db");
  const { createProject } = await import("../services/api/src/projects-repository");
  const { getProjectRootNode } = await import("../services/api/src/nodes-repository");
  const { readFullProjectRevision, readReviewContextRevision } = await import("../services/api/src/project-graph");
  const { checkSchemaReadiness } = await import("../services/api/src/schema-readiness");
  t.after(() => pool.end());

  const token = randomBytes(32).toString("base64url");
  process.env.CHATLEDGER_LOCAL_TOKEN = token;
  process.env.CHATLEDGER_OWNER_EMAIL = `maturity-${randomBytes(6).toString("hex")}@fixture.invalid`;
  process.env.CHATLEDGER_OWNER_NAME = "Maturity Owner";

  const { rows: [owner] } = await pool.query<{ id: string }>(
    "INSERT INTO users(email, display_name) VALUES ($1, $2) RETURNING id",
    [process.env.CHATLEDGER_OWNER_EMAIL, process.env.CHATLEDGER_OWNER_NAME],
  );
  const project = await createProject(owner.id, "Scale & Backup Project");
  const root = await getProjectRootNode(owner.id, project.id);
  assert.ok(root);

  // Seed 160 active project nodes, 60 tasks, and 220 task dependencies (exceeds 80/40/160 visualization cap).
  await pool.query(
    `INSERT INTO project_nodes (user_id, project_id, parent_id, node_type, name, relative_path)
     SELECT $1, $2, $3, 'file', 'mod-' || g || '.ts', 'src/mod-' || g || '.ts'
     FROM generate_series(1, 160) g`,
    [owner.id, project.id, root.id],
  );
  const { rows: taskRows } = await pool.query<{ id: string }>(
    `INSERT INTO tasks (user_id, project_id, title, acceptance_criteria)
     SELECT $1, $2, 'Scale Task ' || g, 'Criteria ' || g
     FROM generate_series(1, 60) g
     RETURNING id`,
    [owner.id, project.id],
  );
  for (let i = 1; i < taskRows.length; i++) {
    for (let j = 0; j < Math.min(4, i); j++) {
      await pool.query(
        "INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        [taskRows[i].id, taskRows[j].id],
      );
    }
  }
  const targetTaskId = taskRows[0].id;

  const { default: app } = await import("../services/api/src/server");
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const auth = { Authorization: `Bearer ${token}` };

  const gStart = performance.now();
  const graphRes = await fetch(`http://127.0.0.1:${addr.port}/framer/v1/projects/${project.id}/graph`, { headers: auth });
  const graphMs = performance.now() - gStart;
  assert.equal(graphRes.status, 200);
  const graphJson = await graphRes.json();
  assert.equal(graphJson.partial, true);
  assert.equal(graphJson.revisionAlgorithm, "full-v2");
  assert.ok(graphJson.nodes.length <= 121);

  const treeRes = await fetch(`http://127.0.0.1:${addr.port}/framer/v1/projects/${project.id}/tree?maxDepth=20`, { headers: auth });
  assert.equal(treeRes.status, 200);
  const treeJson = await treeRes.json();
  assert.equal(treeJson.nodes.length, 161);

  const rStart = performance.now();
  const fullRevBefore = await readFullProjectRevision(owner.id, project.id);
  const reviewRevBefore = await readReviewContextRevision(owner.id, project.id, targetTaskId);
  const revMs = performance.now() - rStart;
  assert.match(fullRevBefore ?? "", /^[a-f0-9]{64}$/);
  assert.match(reviewRevBefore ?? "", /^[a-f0-9]{64}$/);
  assert.equal(graphJson.revision, fullRevBefore);
  t.diagnostic(`Scale project (161 nodes, 60 tasks, >220 deps): GET /graph ${graphMs.toFixed(1)}ms, full+review digests ${revMs.toFixed(1)}ms`);

  // Disposable pg_dump / pg_restore verification inside temporary fixture DB cluster.
  const dumpFile = path.join(fixtureDir, "disposable-backup.dump");
  const restoreDb = "restore_verify_" + randomBytes(4).toString("hex");
  const baseUrl = new URL(process.env.DATABASE_URL);
  const adminUrl = new URL(process.env.DATABASE_URL);
  const restoreUrl = new URL(process.env.DATABASE_URL);
  restoreUrl.pathname = "/" + restoreDb;

  const admin = new Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  const restored = new Client({ connectionString: restoreUrl.toString() });
  try {
    await admin.query(`CREATE DATABASE "${restoreDb}"`);
    execFileSync("pg_dump", ["-Fc", "-f", dumpFile, baseUrl.toString()], { stdio: "pipe" });
    execFileSync("pg_restore", ["-d", restoreUrl.toString(), "--no-owner", "--no-privileges", dumpFile], { stdio: "pipe" });

    await restored.connect();
    // Readiness connects via DATABASE_URL, so aim it at the restored copy for this check.
    const sourceUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = restoreUrl.toString();
    const readiness = await checkSchemaReadiness().finally(() => { process.env.DATABASE_URL = sourceUrl; });
    assert.deepEqual(readiness, { schemaVersion: 1, ready: true, missingMigrations: [] });

    const restoredRev = await readFullProjectRevision(owner.id, project.id, restored as unknown as any);
    const restoredReview = await readReviewContextRevision(owner.id, project.id, targetTaskId, restored as unknown as any);
    assert.equal(restoredRev, fullRevBefore);
    assert.equal(restoredReview, reviewRevBefore);
  } finally {
    await restored.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS "${restoreDb}" WITH (FORCE)`).catch(() => {});
    await admin.end().catch(() => {});
    rmSync(dumpFile, { force: true });
  }
});
