import { pool } from "./db";
import type { ProjectNode } from "./nodes-repository";
import { lockProjectGraph } from "./project-graph";

export interface Project {
  id: string;
  user_id: string;
  name: string;
  description: string | null;
  created_at: Date;
  updated_at: Date;
}

export async function createProject(
  userId: string,
  name: string,
  description: string | null = null,
): Promise<Project> {
  const cleanName = name.trim();

  if (!userId) {
    throw new Error("A user ID is required.");
  }

  if (!cleanName) {
    throw new Error("Project name cannot be empty.");
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const projectResult = await client.query<Project>(
      `INSERT INTO projects (user_id, name, description)
       VALUES ($1, $2, $3)
       RETURNING id, user_id, name, description, created_at, updated_at`,
      [userId, cleanName, description],
    );

    const project = projectResult.rows[0];

    const rootNodeResult = await client.query<ProjectNode>(
      `INSERT INTO project_nodes (
         user_id,
         project_id,
         parent_id,
         node_type,
         name,
         relative_path,
         description,
         lifecycle_state,
         sort_order,
         metadata
       )
       VALUES ($1, $2, NULL, 'folder', $3, '', 'Logical project root folder', 'planned', 0, '{"is_root": true}'::jsonb)
       RETURNING *`,
      [userId, project.id, cleanName],
    );

    const rootNode = rootNodeResult.rows[0];

    await client.query(
      `INSERT INTO activity_events
         (user_id, project_id, event_type, entity_type, entity_id, payload)
       VALUES
         ($1, $2, 'project.created', 'project', $2, $3::jsonb),
         ($1, $2, 'node.created', 'node', $4, $5::jsonb)`,
      [
        userId,
        project.id,
        JSON.stringify({
          name: project.name,
          root_node_id: rootNode.id,
        }),
        rootNode.id,
        JSON.stringify({
          name: rootNode.name,
          node_type: rootNode.node_type,
          lifecycle_state: rootNode.lifecycle_state,
          is_root: true,
        }),
      ],
    );

    await client.query("COMMIT");
    return project;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function listProjects(
  userId: string,
): Promise<Project[]> {
  if (!userId) {
    throw new Error("A user ID is required.");
  }

  const result = await pool.query<Project>(
    `SELECT id, user_id, name, description, created_at, updated_at
     FROM projects
     WHERE user_id = $1
     ORDER BY created_at DESC`,
    [userId],
  );

  return result.rows;
}

export async function getProject(
  userId: string,
  projectId: string,
): Promise<Project | null> {
  const result = await pool.query<Project>(
    `SELECT id, user_id, name, description, created_at, updated_at
     FROM projects
     WHERE user_id = $1 AND id = $2`,
    [userId, projectId],
  );
  return result.rows[0] ?? null;
}

export async function createProjectIdempotent(
  userId: string,
  name: string,
  description: string | null,
  idempotencyKey?: string,
): Promise<{ state: "created" | "replayed"; project: Project } | { state: "conflict" }> {
  if (!idempotencyKey) {
    const project = await createProject(userId, name, description);
    return { state: "created", project };
  }
  const cleanName = name.trim();
  if (!userId) throw new Error("A user ID is required.");
  if (!cleanName) throw new Error("Project name cannot be empty.");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '1500ms'");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `project-create:${userId}:${idempotencyKey}`,
    ]);

    const existing = await client.query<{
      entity_id: string;
      payload: { name?: string; description?: string | null };
    }>(
      `SELECT entity_id, payload
       FROM activity_events
       WHERE user_id = $1 AND event_type = 'project.created'
         AND payload ->> 'idempotency_key' = $2
       LIMIT 1`,
      [userId, idempotencyKey],
    );
    const prior = existing.rows[0];
    if (prior) {
      const priorDesc = prior.payload.description ?? null;
      if (prior.payload.name !== cleanName || priorDesc !== description) {
        await client.query("ROLLBACK");
        return { state: "conflict" };
      }
      const proj = await client.query<Project>(
        `SELECT id, user_id, name, description, created_at, updated_at
         FROM projects WHERE user_id = $1 AND id = $2`,
        [userId, prior.entity_id],
      );
      if (!proj.rows[0]) {
        await client.query("ROLLBACK");
        return { state: "conflict" };
      }
      await client.query("COMMIT");
      return { state: "replayed", project: proj.rows[0] };
    }

    const projectResult = await client.query<Project>(
      `INSERT INTO projects (user_id, name, description)
       VALUES ($1, $2, $3)
       RETURNING id, user_id, name, description, created_at, updated_at`,
      [userId, cleanName, description],
    );
    const project = projectResult.rows[0];
    const rootNodeResult = await client.query<ProjectNode>(
      `INSERT INTO project_nodes (
         user_id, project_id, parent_id, node_type, name, relative_path,
         description, lifecycle_state, sort_order, metadata
       )
       VALUES ($1, $2, NULL, 'folder', $3, '', 'Logical project root folder', 'planned', 0, '{"is_root": true}'::jsonb)
       RETURNING *`,
      [userId, project.id, cleanName],
    );
    const rootNode = rootNodeResult.rows[0];

    await client.query(
      `INSERT INTO activity_events
         (user_id, project_id, event_type, entity_type, entity_id, payload)
       VALUES
         ($1, $2, 'project.created', 'project', $2, $3::jsonb),
         ($1, $2, 'node.created', 'node', $4, $5::jsonb)`,
      [
        userId,
        project.id,
        JSON.stringify({
          name: project.name,
          description: project.description,
          root_node_id: rootNode.id,
          idempotency_key: idempotencyKey,
        }),
        rootNode.id,
        JSON.stringify({
          name: rootNode.name,
          node_type: rootNode.node_type,
          lifecycle_state: rootNode.lifecycle_state,
          is_root: true,
        }),
      ],
    );
    await client.query("COMMIT");
    return { state: "created", project };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function updateProject(
  userId: string,
  projectId: string,
  patch: { name?: string; description?: string | null },
): Promise<Project | null> {
  const cleanName = patch.name !== undefined ? patch.name.trim() : undefined;
  if (cleanName !== undefined && !cleanName) {
    throw new Error("Project name cannot be empty.");
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockProjectGraph(client, projectId);
    const currentRes = await client.query<Project>(
      `SELECT id, user_id, name, description, created_at, updated_at
       FROM projects
       WHERE user_id = $1 AND id = $2
       FOR UPDATE`,
      [userId, projectId],
    );
    const current = currentRes.rows[0];
    if (!current) {
      await client.query("ROLLBACK");
      return null;
    }
    const nextName = cleanName ?? current.name;
    const nextDesc = patch.description !== undefined ? patch.description : current.description;
    const updatedRes = await client.query<Project>(
      `UPDATE projects
       SET name = $1, description = $2, updated_at = NOW()
       WHERE user_id = $3 AND id = $4
       RETURNING id, user_id, name, description, created_at, updated_at`,
      [nextName, nextDesc, userId, projectId],
    );
    const updated = updatedRes.rows[0];
    await client.query(
      `INSERT INTO activity_events (user_id, project_id, event_type, entity_type, entity_id, payload)
       VALUES ($1, $2, 'project.updated', 'project', $2, $3::jsonb)`,
      [
        userId,
        projectId,
        JSON.stringify({
          previous_name: current.name,
          new_name: updated.name,
        }),
      ],
    );
    await client.query("COMMIT");
    return updated;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}