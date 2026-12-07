// Run from the ChatLedger checkout with PostgreSQL's bin directory on PATH.
const { spawnSync } = require("node:child_process");
const { randomBytes, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { Client } = require("pg");

const repo = path.resolve(__dirname, "..");
const temp = fs.realpathSync(os.tmpdir());
const fixture = path.join(temp, "chatledger-postgres-fixture-" + randomUUID().replaceAll("-", ""));
const data = path.join(fixture, "data");
const env = { ...process.env, DOTENV_CONFIG_PATH: os.devNull };
const evidenceOnly = process.argv[2] === "--task-run-evidence-only";
const readinessOnly = process.argv[2] === "--schema-readiness-only";
const frontendOnly = process.argv[2] === "--frontend-only";
const idempotencyOnly = process.argv[2] === "--task-idempotency-only";
const attemptsOnly = process.argv[2] === "--execution-attempts-only";
const mcpOnly = process.argv[2] === "--mcp-only";
for (const key of Object.keys(env)) {
  if (/^(PG|DATABASE_URL$|CHATLEDGER_(?!TEST_)|NODE_OPTIONS$|FRAMER_TEST_)/i.test(key)) delete env[key];
}

function run(command, args) {
  const child = spawnSync(command, args, {
    env, cwd: repo, stdio: "inherit", windowsHide: true,
  });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(command + " failed with exit " + child.status);
}

async function loopbackPort() {
  const server = net.createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject).listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function verify() {
  const port = await loopbackPort();
  const password = randomBytes(32).toString("hex");
  fs.mkdirSync(fixture, { mode: 0o700 });
  let started = false;
  try {
    const passfile = path.join(fixture, "init.pw");
    fs.writeFileSync(passfile, password + "\n", { mode: 0o600, flag: "wx" });
    run("initdb", ["-D", data, "-U", "fixture", "-A", "scram-sha-256", "--pwfile=" + passfile, "--encoding=UTF8", "--no-locale"]);
    fs.unlinkSync(passfile);
    run("pg_ctl", ["-D", data, "-w", "-l", path.join(fixture, "postgres.log"), "-o", "-h 127.0.0.1 -p " + port, "start"]);
    started = true;
    env.DATABASE_URL = "postgresql://fixture:" + password + "@127.0.0.1:" + port + "/postgres";
    env.CHATLEDGER_TEST_TEMP_ROOT = temp;
    env.CHATLEDGER_TEST_DATA_DIR = data;
    const client = new Client({ connectionString: env.DATABASE_URL });
    await client.connect();
    try {
      const result = await client.query("SHOW data_directory");
      if (fs.realpathSync(result.rows[0].data_directory) !== fs.realpathSync(data)) {
        throw new Error("Fixture identity mismatch");
      }
    } finally { await client.end(); }
    const node = process.execPath;
    run(node, ["--import", "tsx", "services/api/src/run-migration.ts"]);
    if (readinessOnly) {
      run(node, ["--import", "tsx", "--test", "tests/test-schema-readiness.ts"]);
      return;
    }
    if (frontendOnly) {
      run(node, ["--import", "tsx", "--test", "tests/test-frontend-qualification.ts"]);
      return;
    }
    if (idempotencyOnly) {
      run(node, ["--import", "tsx", "--test", "tests/test-task-idempotency.ts"]);
      return;
    }
    if (attemptsOnly) {
      run(node, ["--import", "tsx", "--test", "tests/test-execution-attempts.ts"]);
      return;
    }
    if (mcpOnly) {
      run(node, ["--import", "tsx", "--test", "tests/test-mcp-unit.ts"]);
      run(node, ["--import", "tsx", "--test", "tests/test-mcp-e2e.ts"]);
      return;
    }
    if (evidenceOnly) {
      run(node, ["--import", "tsx", "--test", "tests/test-task-run-evidence.ts"]);
      return;
    }
    for (const suite of ["projects", "tasks", "phase1-hierarchy", "phase2-operations"]) {
      run(node, ["--import", "tsx", "tests/test-" + suite + ".ts"]);
    }
    if (process.env.FRAMER_TEST_REPO_ROOT) {
      const framer = fs.realpathSync(process.env.FRAMER_TEST_REPO_ROOT);
      const build = path.join(fixture, "framer-build");
      run(node, [path.join(framer, "node_modules/typescript/bin/tsc"), "-p", path.join(framer, "tsconfig.json"), "--outDir", build, "--incremental", "false"]);
      env.NODE_PATH = path.join(framer, "node_modules");
      env.FRAMER_TEST_CLI = path.join(build, "cli/index.js");
      env.FRAMER_TEST_CWD = path.join(fixture, "project");
      fs.mkdirSync(env.FRAMER_TEST_CWD);
    }
    run(node, ["--import", "tsx", "--test", "tests/test-repository-observations.ts"]);
    run(node, ["--import", "tsx", "--test", "tests/test-task-repository-links.ts"]);
    run(node, ["--import", "tsx", "--test", "tests/test-task-idempotency.ts"]);
    run(node, ["--import", "tsx", "--test", "tests/test-task-run-evidence.ts"]);
    run(node, ["--import", "tsx", "--test", "tests/test-execution-attempts.ts"]);
    run(node, ["--import", "tsx", "--test", "tests/test-control-pages.ts"]);
    run(node, ["--import", "tsx", "--test", "tests/test-dec04-intelligence.ts"]);
    run(node, ["--import", "tsx", "--test", "tests/test-migrations-010-012.ts"]);
    run(node, ["--import", "tsx", "--test", "tests/framer-consumer-smoke.ts"]);
    run(node, ["--import", "tsx", "--test", "tests/test-mcp-unit.ts"]);
    run(node, ["--import", "tsx", "--test", "tests/test-mcp-e2e.ts"]);
    run(node, ["--import", "tsx", "--test", "tests/test-web-proxy.ts"]);
    run(node, ["--import", "tsx", "--test", "tests/test-live-context.ts"]);
    run(node, ["--import", "tsx", "--test", "tests/test-frontend-qualification.ts"]);
    run(node, ["--import", "tsx", "--test", "tests/test-product-maturity.ts"]);
    run(node, ["--import", "tsx", "--test", "tests/test-schema-readiness.ts"]);
    run(node, ["--import", "tsx", "--test", "tests/test-context-snapshot.ts"]);
    run(node, ["--import", "tsx", "--test", "tests/test-read-only-routes.ts"]);
  } finally {
    if (started) run("pg_ctl", ["-D", data, "-w", "-m", "fast", "stop"]);
    // Never remove data while a server may still own it, including after a failed startup.
    if (!fs.existsSync(path.join(data, "postmaster.pid")) &&
        path.dirname(fs.realpathSync(fixture)) === temp &&
        /^chatledger-postgres-fixture-[a-f0-9]{32}$/.test(path.basename(fixture))) {
      fs.rmSync(fixture, { recursive: true });
    }
  }
}
verify().catch((error) => { console.error(error.message); process.exitCode = 1; });
