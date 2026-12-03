import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { controlScope, encodeControlCursor, makeControlPage, parseControlPage } from "../services/api/src/control-page";

const taskId = "00000000-0000-4000-8000-000000000011";
const anotherTask = "00000000-0000-4000-8000-000000000013";
const newestTask = "00000000-0000-4000-8000-000000000012";
const instant = "2026-11-29T00:00:00.000001Z";

test("control cursor validates query grammar, scope, timestamps and wire encoding", () => {
  const scope = controlScope("owner", "tasks");
  const boundary = { createdAt: instant, id: taskId };
  const cursor = encodeControlCursor(scope, boundary);
  assert.deepEqual(parseControlPage("limit=1&cursor=" + cursor, scope), { limit: 1, boundary });
  assert.deepEqual(parseControlPage("", scope), { limit: 20 });
  const badDate = encodeControlCursor(scope, { ...boundary, createdAt: "2026-02-29T00:00:00.000001Z" });
  const yearZero = encodeControlCursor(scope, { ...boundary, createdAt: "0000-01-01T00:00:00.000001Z" });
  for (const query of ["limit=0", "limit=00", "limit=51", "limit=1&limit=2", "cursor=", "cursor=" + cursor + "%3D",
    "cursor=" + badDate, "cursor=" + yearZero, "cursor=" + cursor + "&cursor=x", "page=2", "cursor=" + "a".repeat(513)]) {
    assert.equal(parseControlPage(query, scope), undefined, query);
  }
  assert.equal(parseControlPage("cursor=" + cursor, controlScope("another-owner", "tasks")), undefined);
  assert.equal(parseControlPage("cursor=" + cursor, controlScope("owner", "runs")), undefined);
  assert.deepEqual(makeControlPage([boundary], 1, scope, item => item), { items: [boundary], nextCursor: null });
  assert.deepEqual(makeControlPage([boundary, boundary], 1, scope, item => item), { items: [boundary], nextCursor: cursor });
});

test("control API pages scoped projects, tasks and evidence in stable keyset order", async t => {
  const data = process.env.CHATLEDGER_TEST_DATA_DIR;
  assert.ok(data && process.env.DATABASE_URL, "Provide an explicit disposable PostgreSQL fixture.");
  const tempRoot = realpathSync(process.env.CHATLEDGER_TEST_TEMP_ROOT ?? tmpdir());
  assert.match(path.relative(tempRoot, realpathSync(data)), /^chatledger-postgres-fixture-[0-9a-f]{32}[\\/]data$/);
  process.env.DOTENV_CONFIG_PATH = devNull;
  const { pool } = await import("../services/api/src/db");
  t.after(() => pool.end());
  assert.equal(realpathSync((await pool.query("SHOW data_directory")).rows[0].data_directory), realpathSync(data));

  const token = randomBytes(32).toString("base64url");
  process.env.CHATLEDGER_LOCAL_TOKEN = token;
  process.env.CHATLEDGER_OWNER_EMAIL = "control-pages@fixture.invalid";
  process.env.CHATLEDGER_OWNER_NAME = "Fixture owner";
  const { rows: users } = await pool.query(
    "INSERT INTO users(email,display_name) VALUES ($1,'Owner'), ('foreign-control-pages@fixture.invalid','Other') RETURNING id",
    [process.env.CHATLEDGER_OWNER_EMAIL]);
  const [owner, other] = users.map(row => row.id);
  const { rows: projects } = await pool.query(
    "INSERT INTO projects(user_id,name,created_at) VALUES ($1,'Controls',$3),($1,'Empty',$4),($2,'Hidden',$4) RETURNING id",
    [owner, other, instant, "2026-11-28T00:00:00.000000Z"]);
  const [project, empty, foreign] = projects.map(row => row.id);
  const { rows: hidden } = await pool.query("INSERT INTO tasks(user_id,project_id,title) VALUES ($1,$2,'Hidden') RETURNING id",
    [other, foreign]);
  await pool.query(`
    INSERT INTO tasks(id,user_id,project_id,title,created_at)
    VALUES ($3,$1,$2,'Old timestamp',$6), ($4,$1,$2,'Tie winner',$6), ($5,$1,$2,'One microsecond newer',$7)
  `, [owner, project, taskId, anotherTask, newestTask, instant, "2026-11-29T00:00:00.000002Z"]);
  const revision = "a".repeat(64);
  const artifact = "b".repeat(64);
  await pool.query("INSERT INTO project_graph_checkpoints(user_id,project_id,revision,graph) VALUES ($1,$2,$3,'{}')",
    [owner, project, revision]);
  await pool.query(`
    INSERT INTO task_run_evidence(user_id,project_id,task_id,run_id,mode,outcome,checkpoint_revision,artifact_sha256,created_at)
    VALUES ($1,$2,$3,$3,'fixture','cancelled',$4,$5,$7), ($1,$2,$3,$6,'assisted-user-reported','completed',$4,$5,$7)
  `, [owner, project, taskId, revision, artifact, anotherTask, instant]);

  const { default: app } = await import("../services/api/src/server");
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}/framer/v1/control`;
  const projectPath = "/projects";
  const taskPath = `${projectPath}/${project}/tasks`;
  const runPath = `${taskPath}/${taskId}/runs`;
  const headers = { Authorization: `Bearer ${token}` };
  const get = (suffix: string) => fetch(origin + suffix, { headers });
  const getPage = async (suffix: string) => {
    const response = await get(suffix);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  assert.equal((await fetch(origin + projectPath)).status, 401);
  assert.equal((await get(`${projectPath}/${foreign}/tasks`)).status, 404);
  assert.equal((await get(`${taskPath}/${hidden[0].id}/runs`)).status, 404);
  assert.equal((await get(`${projectPath}/${empty}/tasks/${taskId}/runs`)).status, 404);
  assert.deepEqual(await getPage(`${projectPath}/${empty}/tasks`), { items: [], nextCursor: null });
  assert.deepEqual(await getPage(`${taskPath}/${newestTask}/runs`), { items: [], nextCursor: null });

  const projectsOne = await getPage(projectPath + "?limit=1");
  assert.deepEqual(projectsOne.items.map((item: { id: string }) => item.id), [project]);
  assert.equal((await get(taskPath + "?cursor=" + projectsOne.nextCursor)).status, 400);
  const projectsTwo = await getPage(projectPath + "?limit=1&cursor=" + projectsOne.nextCursor);
  assert.deepEqual(projectsTwo.items.map((item: { id: string }) => item.id), [empty]);
  assert.equal(projectsTwo.nextCursor, null);
  const tasksOne = await getPage(taskPath + "?limit=1");
  assert.equal(tasksOne.items[0].id, newestTask);
  const tasksTwo = await getPage(taskPath + "?limit=1&cursor=" + tasksOne.nextCursor);
  assert.equal(tasksTwo.items[0].id, anotherTask);
  const tasksThree = await getPage(taskPath + "?limit=1&cursor=" + tasksTwo.nextCursor);
  assert.equal(tasksThree.items[0].id, taskId);
  assert.equal(tasksThree.nextCursor, null);
  assert.equal((await get(`${projectPath}/${empty}/tasks?cursor=${tasksOne.nextCursor}`)).status, 400);
  const runsOne = await getPage(runPath + "?limit=1");
  assert.equal(runsOne.items[0].mode, "assisted-user-reported");
  assert.equal(runsOne.items[0].createdAt, instant);
  const runsTwo = await getPage(runPath + "?limit=1&cursor=" + runsOne.nextCursor);
  assert.equal(runsTwo.items[0].mode, "fixture");
  assert.equal(runsTwo.items[0].outcome, "cancelled");
  assert.equal(runsTwo.nextCursor, null);

  if (process.env.CHATLEDGER_TEST_PLAYWRIGHT) {
    await pool.query(`
      INSERT INTO task_run_evidence(user_id,project_id,task_id,run_id,mode,outcome,checkpoint_revision,artifact_sha256,created_at)
      SELECT $1,$2,$3,gen_random_uuid(),'fixture','completed',$4,$5,'2026-11-28T00:00:00Z'::timestamptz
      FROM generate_series(1,9)
    `, [owner, project, taskId, revision, artifact]);
    const { chromium } = require(process.env.CHATLEDGER_TEST_PLAYWRIGHT);
    const browser = await chromium.launch({ executablePath: process.env.CHATLEDGER_TEST_BROWSER, chromiumSandbox: true });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${address.port}/framer/control`);
      const connect = async (credential: string) => {
        await page.getByLabel("Local access token").fill(credential);
        await page.getByRole("button", { name: "Connect", exact: true }).click();
      };
      await connect(randomBytes(32).toString("base64url"));
      await page.getByRole("status").filter({ hasText: "Access denied" }).waitFor();
      assert.equal(await page.locator("#projects-list li").count(), 0);

      let releaseRequest!: () => void;
      const requestGate = new Promise<void>(resolve => { releaseRequest = resolve; });
      await page.route(/\/framer\/v1\/control\/projects\?/, async (route: { continue(): Promise<void> }) => {
        await requestGate;
        await route.continue();
      });
      try {
        await connect(token);
        await page.getByRole("status").filter({ hasText: "Loading projects" }).waitFor();
      } finally {
        releaseRequest();
      }
      await page.getByRole("status").filter({ hasText: "Connected to ChatLedger" }).waitFor();
      assert.equal(await page.getByLabel("Local access token").inputValue(), "");
      await page.getByRole("button", { name: "Controls", exact: true }).focus();
      await page.keyboard.press("Enter");
      assert.equal(await page.getByRole("link", { name: "Project graph" }).getAttribute("href"), "/framer/graph?project=" + project);

      await page.getByRole("button", { name: /One microsecond newer/ }).click();
      await page.getByRole("status").filter({ hasText: "No run evidence found" }).waitFor();
      await page.getByRole("button", { name: /Old timestamp/ }).click();
      await page.locator("#runs-list").getByText("Assisted user report · completed").waitFor();
      await page.locator("#runs-list").getByText("Deterministic fixture · cancelled").waitFor();
      assert.equal(await page.locator("#runs-list li").count(), 10);
      await page.getByRole("button", { name: "More runs" }).click();
      await page.getByRole("status").filter({ hasText: "11 loaded." }).waitFor();
      assert.equal(await page.locator("#runs-list li").count(), 11);
      assert.equal(await page.getByRole("button", { name: "More runs" }).isVisible(), false);

      const checkpoint = await page.locator("#runs-list").getByRole("link", { name: "Graph checkpoint" }).first().getAttribute("href");
      assert.equal(checkpoint, "/framer/graph?" + new URLSearchParams({ project, revision, task: taskId }));
      await page.getByRole("button", { name: "Disconnect", exact: true }).click();
      assert.equal(await page.locator("#projects-list li, #tasks-list li, #runs-list li").count(), 0);
      assert.equal(await page.getByRole("button", { name: "Disconnect", exact: true }).isDisabled(), true);
    } finally {
      await browser.close();
    }
  }
});
