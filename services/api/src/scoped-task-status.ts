import { pool } from "./db";
import { changeTaskStatus, type TaskStatus } from "./tasks-repository";

export async function updateScopedTaskStatus(
  ownerId: string, projectId: string, taskId: string, expectedVersion: number,
  status: TaskStatus, idempotencyKey: string,
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '1500ms'");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [`task-status:${ownerId}:${projectId}:${idempotencyKey}`]);
    const receipt = await client.query<{
      task_id: string; payload: { previous_version: number; new_status: TaskStatus; new_version: number; updated_at: string };
    }>(`
      SELECT a.task_id, a.payload FROM activity_events a
       JOIN tasks t ON t.id = a.task_id AND t.project_id = a.project_id AND t.user_id = a.user_id
       WHERE a.user_id = $1 AND a.project_id = $2
         AND a.event_type = 'task.status_changed' AND a.payload ? 'idempotency_key'
         AND a.payload ->> 'idempotency_key' = $3
    `, [ownerId, projectId, idempotencyKey]);
    const previous = receipt.rows[0];
    if (previous && (previous.task_id !== taskId || previous.payload.previous_version !== expectedVersion ||
      previous.payload.new_status !== status)) {
      throw new Error("Idempotency key conflict.");
    }
    let view;
    if (previous) {
      view = { id: taskId, projectId, status, version: previous.payload.new_version, updatedAt: previous.payload.updated_at };
    } else {
      const task = await changeTaskStatus(client, ownerId, taskId, expectedVersion, status, { projectId, idempotencyKey });
      view = { id: task.id, projectId, status: task.status, version: task.version, updatedAt: task.updated_at.toISOString() };
    }
    await client.query("COMMIT");
    return view;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
