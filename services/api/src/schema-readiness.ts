import { Client, type QueryResultRow } from "pg";

const requiredMigrations = [
  "001_initial_schema",
  "002_filesystem_and_task_hierarchy",
  "003_hierarchy_and_deletion_triggers",
  "004_task_status_receipts",
  "005_project_graph_checkpoints",
  "006_repository_observations",
  "007_task_repository_links",
  "008_task_run_evidence",
  "009_managed_task_run_evidence",
  "010_review_context_freshness",
  "011_conversation_intelligence",
  "012_decision_lifecycle",
  "013_execution_lineage",
  "014_folders_and_chat_notes",
] as const;

type FailureCode = "MIGRATIONS_MISSING" | "SCHEMA_MISMATCH" | "OWNER_MISSING" | "UNAVAILABLE";

type SchemaReadiness =
  | { schemaVersion: 1; ready: true; missingMigrations: [] }
  | { schemaVersion: 1; ready: false; code: FailureCode; missingMigrations: string[] };

function unready(code: FailureCode, missingMigrations: string[] = []): SchemaReadiness {
  return { schemaVersion: 1, ready: false, code, missingMigrations };
}

// The Framer v1 readers and publishers share these columns with the scoped
// status mutation. Keep this contract in step with the repository queries.
const columns = {
  users: { id: "uuid", email: "text" },
  projects: { id: "uuid", user_id: "uuid", name: "text", updated_at: "timestamptz", folder_path: "text" },
  conversation_notes: {
    id: "uuid", user_id: "uuid", project_id: "uuid", conversation_id: "uuid", body: "text",
    idempotency_key: "text", created_at: "timestamptz",
  },
  tasks: {
    id: "uuid", user_id: "uuid", project_id: "uuid", parent_task_id: "uuid",
    title: "text", status: "text", version: "int4", updated_at: "timestamptz",
  },
  project_nodes: {
    id: "uuid", user_id: "uuid", project_id: "uuid", parent_id: "uuid", name: "text",
    node_type: "text", lifecycle_state: "text", updated_at: "timestamptz",
  },
  task_dependencies: { task_id: "uuid", depends_on_task_id: "uuid", created_at: "timestamptz" },
  activity_events: {
    user_id: "uuid", project_id: "uuid", task_id: "uuid", event_type: "text",
    entity_type: "text", entity_id: "uuid", payload: "jsonb",
  },
  project_graph_checkpoints: {
    user_id: "uuid", project_id: "uuid", revision: "text", graph: "jsonb", created_at: "timestamptz",
  },
  repository_graph_observations: {
    user_id: "uuid", project_id: "uuid", repository_id: "uuid", selection_id: "text",
    source_revision: "text", captured_at: "timestamptz", stored_at: "timestamptz", graph: "jsonb",
  },
  task_repository_links: {
    id: "uuid", user_id: "uuid", project_id: "uuid", repository_id: "uuid", selection_id: "text",
    task_id: "uuid", node_id: "text", evidence_note: "text", created_at: "timestamptz",
  },
  task_run_evidence: {
    user_id: "uuid", project_id: "uuid", task_id: "uuid", run_id: "uuid",
    mode: "text", outcome: "text", checkpoint_revision: "text", artifact_sha256: "text",
    source_sha256: "text", candidate_sha256: "text", test_sha256: "text",
    review_context_revision: "text", review_context_algorithm: "text", created_at: "timestamptz",
  },
  conversations: {
    id: "uuid", user_id: "uuid", title: "text", source: "text", external_ref: "text",
    summary: "text", summary_origin: "text", content_excerpt: "text",
    excerpt_sha256: "text", provenance: "text", updated_at: "timestamptz",
  },
  decisions: {
    id: "uuid", user_id: "uuid", project_id: "uuid", task_id: "uuid",
    title: "text", rationale: "text", details: "text",
    status: "text", superseded_by_decision_id: "uuid", updated_at: "timestamptz",
  },
  decision_nodes: {
    decision_id: "uuid", node_id: "uuid", project_id: "uuid", user_id: "uuid", created_at: "timestamptz",
  },
  execution_attempts: {
    user_id: "uuid", project_id: "uuid", task_id: "uuid", attempt_id: "uuid", repository_id: "uuid",
    admission_key: "text", workflow_id: "uuid", workflow_task_id: "uuid", retry_of_attempt_id: "uuid",
    chain_root_attempt_id: "uuid", attempt_number: "int4", role: "text", source_revision: "text",
    profile_sha256: "text", protected_inputs_sha256: "text", approval_sha256: "text", state: "text",
    version: "int4", reason_code: "text", evidence_sha256: "text", created_at: "timestamptz", updated_at: "timestamptz",
  },
  execution_attempt_transitions: {
    user_id: "uuid", project_id: "uuid", task_id: "uuid", attempt_id: "uuid", transition_key: "text",
    from_state: "text", to_state: "text", version: "int4", reason_code: "text", evidence_sha256: "text",
    created_at: "timestamptz",
  },
  execution_attempt_dependencies: {
    user_id: "uuid", project_id: "uuid", task_id: "uuid", attempt_id: "uuid",
    depends_on_task_id: "uuid", depends_on_attempt_id: "uuid", created_at: "timestamptz",
  },
};

const requiredColumns = JSON.stringify(Object.entries(columns).flatMap(([relation, fields]) =>
  Object.entries(fields).map(([name, type]) => ({ relation, name, type }))));

const requiredKeys = JSON.stringify([
  { relation: "users", names: ["email"] },
  { relation: "project_graph_checkpoints", names: ["user_id", "project_id", "revision"] },
  { relation: "repository_graph_observations", names: ["user_id", "project_id", "repository_id", "selection_id"] },
  { relation: "task_repository_links", names: ["user_id", "project_id", "repository_id", "task_id", "selection_id", "node_id"] },
  { relation: "task_run_evidence", names: ["user_id", "project_id", "task_id", "run_id"] },
  { relation: "decisions", names: ["id", "project_id", "user_id"] },
  { relation: "decision_nodes", names: ["decision_id", "node_id"] },
  { relation: "execution_attempts", names: ["user_id", "project_id", "task_id", "attempt_id"] },
  { relation: "execution_attempts", names: ["user_id", "project_id", "admission_key"] },
  { relation: "execution_attempts", names: ["user_id", "project_id", "task_id", "retry_of_attempt_id"] },
  { relation: "execution_attempt_transitions", names: ["user_id", "project_id", "transition_key"] },
  { relation: "execution_attempt_transitions", names: ["user_id", "project_id", "task_id", "attempt_id", "version"] },
  { relation: "execution_attempt_dependencies", names: ["user_id", "project_id", "task_id", "attempt_id", "depends_on_task_id", "depends_on_attempt_id"] },
]);

const requiredDefaults = JSON.stringify([
  { relation: "task_run_evidence", column: "created_at", expression: "now()" },
  { relation: "task_repository_links", column: "id", expression: "gen_random_uuid()" },
  { relation: "activity_events", column: "id", expression: "gen_random_uuid()" },
  { relation: "activity_events", column: "occurred_at", expression: "now()" },
  { relation: "project_graph_checkpoints", column: "created_at", expression: "now()" },
  { relation: "repository_graph_observations", column: "stored_at", expression: "now()" },
  { relation: "task_repository_links", column: "created_at", expression: "now()" },
  { relation: "conversations", column: "summary_origin", expression: "'unknown'::text" },
  { relation: "conversations", column: "provenance", expression: "'unknown'::text" },
  { relation: "decisions", column: "status", expression: "'unknown'::text" },
  { relation: "decision_nodes", column: "created_at", expression: "now()" },
  { relation: "execution_attempts", column: "state", expression: "'running'::text" },
  { relation: "execution_attempts", column: "version", expression: "1" },
]);

const requiredChecks = JSON.stringify([
  {
    relation: "project_graph_checkpoints",
    name: "project_graph_checkpoints_revision_check",
    predicate: "(revision ~ '^[0-9a-f]{64}$'::text)",
  },
  {
    relation: "task_run_evidence",
    name: "task_run_evidence_artifact_sha256_check",
    predicate: "(artifact_sha256 ~ '^[0-9a-f]{64}$'::text)",
  },
  {
    relation: "task_run_evidence",
    name: "task_run_evidence_mode_check",
    predicate: "(mode = ANY (ARRAY['fixture'::text, 'assisted-user-reported'::text, 'managed-local-verified'::text]))",
  },
  {
    relation: "task_run_evidence",
    name: "task_run_evidence_outcome_check",
    predicate: "(outcome = ANY (ARRAY['completed'::text, 'failed'::text, 'cancelled'::text]))",
  },
  {
    relation: "task_run_evidence",
    name: "task_run_evidence_managed_metadata_check",
    predicate: "(((mode = 'managed-local-verified'::text) AND (outcome = 'completed'::text) AND (source_sha256 IS NOT NULL) AND (source_sha256 ~ '^[0-9a-f]{64}$'::text) AND (candidate_sha256 IS NOT NULL) AND (candidate_sha256 ~ '^[0-9a-f]{64}$'::text) AND (test_sha256 IS NOT NULL) AND (test_sha256 ~ '^[0-9a-f]{64}$'::text)) OR ((mode <> 'managed-local-verified'::text) AND (source_sha256 IS NULL) AND (candidate_sha256 IS NULL) AND (test_sha256 IS NULL)))",
  },
  {
    relation: "task_run_evidence",
    name: "task_run_evidence_review_context_check",
    predicate: "(((review_context_revision IS NULL) AND (review_context_algorithm IS NULL)) OR ((review_context_revision IS NOT NULL) AND (review_context_revision ~ '^[0-9a-f]{64}$'::text) AND (review_context_algorithm = ANY (ARRAY['review-context:v1'::text, 'review-context:v2'::text]))))",
  },
  {
    relation: "conversations",
    name: "conversations_provenance_check",
    predicate: "(provenance = ANY (ARRAY['unknown'::text, 'user-supplied'::text, 'framer-supplied'::text]))",
  },
  {
    relation: "decisions",
    name: "decisions_status_check",
    predicate: "(status = ANY (ARRAY['unknown'::text, 'proposed'::text, 'accepted'::text, 'superseded'::text]))",
  },
  {
    relation: "execution_attempts",
    name: "execution_attempts_state_check",
    predicate: "(state = ANY (ARRAY['running'::text, 'cleanup-required'::text, 'verified'::text, 'failed'::text, 'cancelled'::text]))",
  },
  {
    relation: "execution_attempts",
    name: "execution_attempts_role_check",
    predicate: "(role = ANY (ARRAY['project-worker'::text, 'checkpoint-handoff'::text]))",
  },
]);

const requiredForeignKeys = JSON.stringify([
  {
    relation: "task_run_evidence",
    target: "tasks",
    localColumns: ["task_id", "project_id", "user_id"],
    targetColumns: ["id", "project_id", "user_id"],
  },
  {
    relation: "task_run_evidence",
    target: "project_graph_checkpoints",
    localColumns: ["user_id", "project_id", "checkpoint_revision"],
    targetColumns: ["user_id", "project_id", "revision"],
  },
  {
    relation: "project_graph_checkpoints",
    target: "projects",
    localColumns: ["project_id", "user_id"],
    targetColumns: ["id", "user_id"],
  },
  {
    relation: "decision_nodes",
    target: "decisions",
    localColumns: ["decision_id", "project_id", "user_id"],
    targetColumns: ["id", "project_id", "user_id"],
  },
  {
    relation: "decision_nodes",
    target: "project_nodes",
    localColumns: ["node_id", "project_id", "user_id"],
    targetColumns: ["id", "project_id", "user_id"],
  },
  {
    relation: "execution_attempts",
    target: "tasks",
    localColumns: ["task_id", "project_id", "user_id"],
    targetColumns: ["id", "project_id", "user_id"],
  },
  {
    relation: "execution_attempts",
    target: "execution_attempts",
    localColumns: ["user_id", "project_id", "task_id", "retry_of_attempt_id"],
    targetColumns: ["user_id", "project_id", "task_id", "attempt_id"],
  },
  {
    relation: "execution_attempt_transitions",
    target: "execution_attempts",
    localColumns: ["user_id", "project_id", "task_id", "attempt_id"],
    targetColumns: ["user_id", "project_id", "task_id", "attempt_id"],
  },
  {
    relation: "execution_attempt_dependencies",
    target: "execution_attempts",
    localColumns: ["user_id", "project_id", "depends_on_task_id", "depends_on_attempt_id"],
    targetColumns: ["user_id", "project_id", "task_id", "attempt_id"],
  },
]);

const schemaQuery = `
  WITH relations AS (
    SELECT oid, relname::text AS name FROM pg_catalog.pg_class
     WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
       AND oid = pg_catalog.to_regclass(pg_catalog.quote_ident(relname))
  )
  SELECT (
    NOT EXISTS (
      SELECT 1 FROM pg_catalog.jsonb_to_recordset($1::jsonb) AS expected(relation text, name text, type text)
      WHERE NOT EXISTS (
        SELECT 1 FROM relations r JOIN pg_catalog.pg_attribute a ON a.attrelid = r.oid
        WHERE r.name = expected.relation AND a.attname::text = expected.name
          AND a.attnum > 0 AND NOT a.attisdropped
          AND a.atttypid = pg_catalog.to_regtype('pg_catalog.' || expected.type)
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.jsonb_to_recordset($2::jsonb) AS expected(relation text, names text[])
      WHERE NOT EXISTS (
        SELECT 1 FROM relations r JOIN pg_catalog.pg_index i ON i.indrelid = r.oid
        WHERE r.name = expected.relation AND i.indisunique AND i.indisvalid AND i.indisready AND i.indimmediate
          AND i.indpred IS NULL AND i.indexprs IS NULL
          AND expected.names = ARRAY(
            SELECT a.attname::text
            FROM unnest(i.indkey) WITH ORDINALITY AS k(number, position)
            JOIN pg_catalog.pg_attribute a ON a.attrelid = r.oid AND a.attnum = k.number
            WHERE k.position <= i.indnkeyatts ORDER BY k.position
          )
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.jsonb_to_recordset($3::jsonb) AS expected(relation text, "column" text, expression text)
      WHERE NOT EXISTS (
        SELECT 1 FROM relations r
        JOIN pg_catalog.pg_attribute a ON a.attrelid = r.oid
        JOIN pg_catalog.pg_attrdef d ON d.adrelid = r.oid AND d.adnum = a.attnum
        WHERE r.name = expected.relation AND a.attname::text = expected."column"
          AND a.attnum > 0 AND NOT a.attisdropped AND a.atthasdef
          AND pg_catalog.pg_get_expr(d.adbin, d.adrelid) = expected.expression
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.jsonb_to_recordset($4::jsonb) AS expected(relation text, name text, predicate text)
      WHERE NOT EXISTS (
        SELECT 1 FROM relations r
        JOIN pg_catalog.pg_constraint c ON c.conrelid = r.oid
        WHERE r.name = expected.relation AND c.conname::text = expected.name
          AND c.contype = 'c' AND c.convalidated
          AND pg_catalog.pg_get_expr(c.conbin, c.conrelid) = expected.predicate
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.jsonb_to_recordset($5::jsonb) AS expected(relation text, target text, "localColumns" text[], "targetColumns" text[])
      WHERE NOT EXISTS (
        SELECT 1 FROM relations r
        JOIN relations t ON t.name = expected.target
        JOIN pg_catalog.pg_constraint c ON c.conrelid = r.oid AND c.confrelid = t.oid
        WHERE r.name = expected.relation
          AND c.contype = 'f' AND c.convalidated AND c.confdeltype = 'c'
          AND expected."localColumns" = ARRAY(
            SELECT a.attname::text
            FROM unnest(c.conkey) WITH ORDINALITY AS k(number, position)
            JOIN pg_catalog.pg_attribute a ON a.attrelid = r.oid AND a.attnum = k.number
            ORDER BY k.position
          )
          AND expected."targetColumns" = ARRAY(
            SELECT a.attname::text
            FROM unnest(c.confkey) WITH ORDINALITY AS k(number, position)
            JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.number
            ORDER BY k.position
          )
      )
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_index
      WHERE indexrelid = pg_catalog.to_regclass('public.task_status_receipt_by_scope')
        AND indrelid = pg_catalog.to_regclass('public.activity_events')
        AND indisunique AND indisvalid AND indisready AND indpred IS NOT NULL AND indexprs IS NOT NULL
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_index
      WHERE indexrelid = pg_catalog.to_regclass('public.uq_conversations_owner_source_external_ref')
        AND indrelid = pg_catalog.to_regclass('public.conversations')
        AND indisunique AND indisvalid AND indisready AND indpred IS NOT NULL AND indexprs IS NULL
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger
      WHERE tgrelid = pg_catalog.to_regclass('public.tasks') AND tgname = 'trg_tasks_hierarchy_and_scope_guard'
        AND tgenabled IN ('O', 'A')
    )
  ) AS matches`;

const budgetMs = 1_800;
const schemaErrorCodes = new Set(["42P01", "42703", "42804", "42883"]);

async function probe(): Promise<SchemaReadiness> {
  const deadline = performance.now() + budgetMs;
  let client: Client | undefined;
  try {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) return unready("UNAVAILABLE");
    const connection = new Client({ connectionString, connectionTimeoutMillis: 600 });
    client = connection;
    // pg emits errors for socket failures between active queries.
    connection.on("error", () => {});
    await connection.connect();

    function query<Row extends QueryResultRow>(sql: string, values?: unknown[]) {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) throw new Error("Readiness deadline expired.");
      const config = { text: sql, values, query_timeout: remaining };
      return connection.query<Row>(config);
    }

    await query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout = '700ms'; SET LOCAL lock_timeout = '250ms'");
    const ledger = await query<{ present: boolean; valid: boolean }>(`
      SELECT pg_catalog.to_regclass('public.schema_migrations') IS NOT NULL AS present,
             EXISTS (
               SELECT 1 FROM pg_catalog.pg_class c
               JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
               WHERE c.oid = pg_catalog.to_regclass('public.schema_migrations')
                 AND c.oid = pg_catalog.to_regclass('schema_migrations') AND c.relkind = 'r'
                 AND a.attname = 'version' AND a.atttypid = 'pg_catalog.text'::regtype
                 AND a.attnum > 0 AND NOT a.attisdropped
             ) AS valid`);
    if (!ledger.rows[0]?.present) return unready("MIGRATIONS_MISSING", [...requiredMigrations]);
    if (!ledger.rows[0].valid) return unready("SCHEMA_MISMATCH");

    const { rows: applied } = await query<{ version: string }>(`
      SELECT DISTINCT version FROM public.schema_migrations WHERE version = ANY($1::text[])
    `, [requiredMigrations]);
    const appliedVersions = new Set(applied.map(({ version }) => version));
    const missing = requiredMigrations.filter((version) => !appliedVersions.has(version));
    if (missing.length) return unready("MIGRATIONS_MISSING", missing);

    const schema = await query<{ matches: boolean }>(schemaQuery, [
      requiredColumns,
      requiredKeys,
      requiredDefaults,
      requiredChecks,
      requiredForeignKeys,
    ]);
    if (!schema.rows[0]?.matches) return unready("SCHEMA_MISMATCH");

    // Match local-owner.ts configuration and lookup without calling the provisioning path.
    const email = process.env.CHATLEDGER_OWNER_EMAIL;
    if (!email || !process.env.CHATLEDGER_OWNER_NAME) return unready("OWNER_MISSING");
    const owner = await query<{ exists: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM public.users WHERE email = $1) AS exists",
      [email],
    );
    if (!owner.rows[0]?.exists) return unready("OWNER_MISSING");
    return { schemaVersion: 1, ready: true, missingMigrations: [] };
  } catch (error) {
    const code = (error as { code?: string } | undefined)?.code;
    return unready(code && schemaErrorCodes.has(code) ? "SCHEMA_MISMATCH" : "UNAVAILABLE");
  } finally {
    // Closing this dedicated session ends its read-only transaction, including on timeout.
    void client?.end().catch(() => {});
  }
}

let pending: Promise<SchemaReadiness> | undefined;

export function checkSchemaReadiness(): Promise<SchemaReadiness> {
  pending ??= probe().finally(() => { pending = undefined; });
  return pending;
}
