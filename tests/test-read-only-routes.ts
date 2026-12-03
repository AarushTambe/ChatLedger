import assert from "node:assert/strict";
import { once } from "node:events";
import { devNull } from "node:os";
import test from "node:test";

test("project and task GET requests preserve read-only owner and project scope", async (t) => {
  process.env.DOTENV_CONFIG_PATH = devNull;
  process.env.DATABASE_URL = "postgresql://127.0.0.1:1/unused";
  process.env.CHATLEDGER_OWNER_EMAIL = "owner@example.test";
  process.env.CHATLEDGER_OWNER_NAME = "Fixture Owner";

  const { pool } = await import("../services/api/src/db");
  const { getLocalOwnerId } = await import("../services/api/src/local-owner");
  const { default: app } = await import("../services/api/src/server");
  let ownerExists = false;
  const ownerId = "owner-fixture";
  const projectId = "11111111-1111-4111-8111-111111111111";
  const queries: string[] = [];
  t.mock.method(pool, "query", async (sql: string, params: unknown[]) => {
    queries.push(sql);
    if (sql === "SELECT id FROM users WHERE email = $1") {
      assert.deepEqual(params, ["owner@example.test"]);
      return { rows: ownerExists ? [{ id: ownerId }] : [] };
    }
    if (sql.includes("FROM projects")) {
      assert.match(sql, /WHERE user_id = \$1/);
      assert.deepEqual(params, [ownerId]);
      return { rows: [{ id: projectId }] };
    }
    if (sql.includes("FROM tasks")) {
      if (params.length === 1) {
        assert.match(sql, /WHERE user_id = \$1\s+ORDER BY/);
        assert.deepEqual(params, [ownerId]);
        return { rows: [{ id: "owner-task-fixture" }] };
      }
      assert.match(sql, /WHERE user_id = \$1 AND project_id = \$2/);
      assert.deepEqual(params, [ownerId, projectId]);
      return { rows: [{ id: "task-fixture", project_id: projectId }] };
    }
    assert.match(sql, /^INSERT INTO users/);
    assert.deepEqual(params, ["owner@example.test", "Fixture Owner"]);
    ownerExists = true;
    return { rows: [{ id: ownerId }] };
  });
  t.mock.method(pool, "connect", () => assert.fail("Unexpected database connection"));

  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const get = async (pathname: string, status = 200) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${pathname}`);
    assert.equal(response.status, status);
    return response.json();
  };

  for (const query of [
    "projectId=", "projectId=invalid", `projectId=${projectId}&projectId=${projectId}`,
    `projectId%5B%5D=${projectId}`, `projectId=${projectId}&projectId%5Bid%5D=${projectId}`,
    `${"x&".repeat(1001)}projectId=invalid`,
  ]) {
    assert.deepEqual(await get(`/api/tasks?${query}`, 400), { error: "projectId must be a single UUID." });
  }
  assert.equal(queries.length, 0);
  assert.deepEqual(await get("/api/projects"), { projects: [] });
  assert.deepEqual(await get(`/api/tasks?projectId=${projectId}`), { tasks: [] });
  assert.equal(queries.length, 2);
  assert.ok(queries.every((query) => query.startsWith("SELECT")));

  assert.equal(await getLocalOwnerId(), ownerId);
  assert.match(queries[2], /^INSERT INTO users/);

  assert.deepEqual(await get("/api/projects"), { projects: [{ id: projectId }] });
  assert.deepEqual(await get(`/api/tasks?projectId=${projectId}`), {
    tasks: [{ id: "task-fixture", project_id: projectId }],
  });
  assert.deepEqual(await get("/api/tasks"), { tasks: [{ id: "owner-task-fixture" }] });
  assert.equal(queries.length, 9);
  assert.ok(queries.slice(3).every((query) => query.startsWith("SELECT")));
});
