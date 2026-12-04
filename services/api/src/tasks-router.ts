import express, { type ErrorRequestHandler } from "express";
import { findLocalOwnerId } from "./local-owner";
import { getNode } from "./nodes-repository";
import { getProject } from "./projects-repository";
import { evidenceUuid } from "./task-run-evidence-format";
import {
  addTaskDependency,
  createTaskIdempotent,
  getTask,
  getTaskNodes,
  linkTaskToNode,
  listSubtasks,
  listTaskDependencies,
  listTasks,
  removeTaskDependency,
  unlinkTaskFromNode,
  type Task,
  type TaskNodeRelationship,
  type TaskPriority,
} from "./tasks-repository";

const validPriorities: TaskPriority[] = ["low", "medium", "high", "urgent"];
const validRelationships: TaskNodeRelationship[] = ["target", "context", "verification", "output"];
const idempotencyPattern = /^[A-Za-z0-9_-]{16,128}$/;
const allowedCreateTaskFields = new Set(["title", "description", "acceptanceCriteria", "priority", "parentTaskId"]);

function formatTask(t: Task) {
  return {
    id: t.id,
    projectId: t.project_id,
    parentTaskId: t.parent_task_id,
    title: t.title,
    description: t.description,
    acceptanceCriteria: t.acceptance_criteria,
    status: t.status,
    priority: t.priority,
    version: t.version,
    createdAt: t.created_at.toISOString(),
    updatedAt: t.updated_at.toISOString(),
  };
}

export const tasksRouter = express.Router({ mergeParams: true });

async function resolveTaskScope(req: express.Request, res: express.Response) {
  const projectId = evidenceUuid(req.params.id);
  if (!projectId) {
    res.status(400).json({ error: "Valid project UUID is required." });
    return undefined;
  }
  const ownerId = await findLocalOwnerId();
  const project = ownerId ? await getProject(ownerId, projectId) : null;
  if (!ownerId || !project) {
    res.status(404).json({ error: "Project not found." });
    return undefined;
  }
  return { ownerId, projectId };
}

tasksRouter.get("/", async (req, res) => {
  const queryStart = req.originalUrl.indexOf("?");
  const params = new URLSearchParams(queryStart === -1 ? "" : req.originalUrl.slice(queryStart + 1));
  if ([...params.keys()].some((k) => k !== "limit" && k !== "offset")) {
    res.status(400).json({ error: "Only limit and offset query parameters are supported." });
    return;
  }
  const limitRaw = params.get("limit");
  const offsetRaw = params.get("offset");
  const limit = limitRaw === null ? 25 : Number(limitRaw);
  const offset = offsetRaw === null ? 0 : Number(offsetRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50 || !Number.isInteger(offset) || offset < 0) {
    res.status(400).json({ error: "Invalid pagination parameters." });
    return;
  }
  try {
    const scope = await resolveTaskScope(req, res);
    if (!scope) return;
    const all = await listTasks(scope.ownerId, scope.projectId);
    const items = all.slice(offset, offset + limit).map(formatTask);
    const hasMore = offset + items.length < all.length;
    res.json({ schemaVersion: 1, projectId: scope.projectId, items, total: all.length, hasMore, nextOffset: hasMore ? offset + items.length : null });
  } catch {
    res.status(503).json({ error: "Unable to list tasks." });
  }
});

tasksRouter.post("/", express.json({ limit: "16kb", inflate: false }), async (req, res) => {
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    res.status(400).json({ error: "Task request body must be a JSON object." });
    return;
  }
  const unknownFields = Object.keys(req.body).filter((k) => !allowedCreateTaskFields.has(k));
  if (unknownFields.length > 0) {
    res.status(400).json({ error: `Unsupported task field(s): ${unknownFields.join(", ")}.` });
    return;
  }
  const { title, description, acceptanceCriteria, priority, parentTaskId } = req.body as Record<string, unknown>;
  const keyHeaders = req.headersDistinct["idempotency-key"];
  const key = keyHeaders?.length === 1 ? keyHeaders[0] : undefined;
  if (keyHeaders && (!key || !idempotencyPattern.test(key))) {
    res.status(400).json({ error: "Idempotency-Key must be 16–128 [A-Za-z0-9_-] characters." });
    return;
  }
  if (typeof title !== "string" || !title.trim() || title.trim().length > 240) {
    res.status(400).json({ error: "Non-empty task title (<=240 chars) is required." });
    return;
  }
  if (description !== undefined && description !== null && (typeof description !== "string" || description.length > 4000)) {
    res.status(400).json({ error: "Description must be null or string <= 4000 chars." });
    return;
  }
  if (acceptanceCriteria !== undefined && acceptanceCriteria !== null && (typeof acceptanceCriteria !== "string" || acceptanceCriteria.length > 4000)) {
    res.status(400).json({ error: "acceptanceCriteria must be null or string <= 4000 chars." });
    return;
  }
  const selectedPriority = priority === undefined || priority === null ? "medium" : priority;
  if (typeof selectedPriority !== "string" || !validPriorities.includes(selectedPriority as TaskPriority)) {
    res.status(400).json({ error: "Invalid task priority." });
    return;
  }
  const resolvedParentId = parentTaskId === undefined || parentTaskId === null ? null : evidenceUuid(parentTaskId);
  if (parentTaskId !== undefined && parentTaskId !== null && !resolvedParentId) {
    res.status(400).json({ error: "parentTaskId must be a UUID or null." });
    return;
  }

  try {
    const scope = await resolveTaskScope(req, res);
    if (!scope) return;
    const { ownerId, projectId } = scope;
    const outcome = await createTaskIdempotent(
      ownerId,
      projectId,
      {
        title,
        description: description ?? null,
        acceptanceCriteria: acceptanceCriteria ?? null,
        priority: selectedPriority as TaskPriority,
        parentTaskId: resolvedParentId,
      },
      key,
    );
    if (outcome.state === "busy") {
      res.status(503).json({ error: "Project graph is busy; retry shortly." });
      return;
    }
    if (outcome.state === "project_not_found") {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    if (outcome.state === "parent_not_found") {
      res.status(404).json({ error: "Parent task not found in this project." });
      return;
    }
    if (outcome.state === "conflict") {
      res.status(409).json({ error: outcome.error });
      return;
    }
    if (!("task" in outcome)) throw new Error("Unexpected task creation outcome.");
    res.status(outcome.state === "replayed" ? 200 : 201).json({
      schemaVersion: 1,
      task: formatTask(outcome.task),
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    if (msg.includes("Parent task") || msg.includes("project scope")) res.status(409).json({ error: msg });
    else res.status(503).json({ error: "Unable to create task." });
  }
});

tasksRouter.get("/:taskId", async (req, res) => {
  const taskId = evidenceUuid(req.params.taskId);
  if (!taskId || req.originalUrl.includes("?")) {
    res.status(400).json({ error: "Valid task UUID is required without query parameters." });
    return;
  }
  try {
    const scope = await resolveTaskScope(req, res);
    if (!scope) return;
    const { ownerId, projectId } = scope;
    const task = await getTask(ownerId, taskId);
    if (!task || task.project_id !== projectId) {
      res.status(404).json({ error: "Task not found." });
      return;
    }
    const [subtasks, dependencies, logicalNodes] = await Promise.all([
      listSubtasks(ownerId, taskId),
      listTaskDependencies(ownerId, taskId),
      getTaskNodes(ownerId, taskId),
    ]);
    res.json({
      schemaVersion: 1,
      task: formatTask(task),
      subtasks: subtasks.slice(0, 50).map(formatTask),
      dependencies: dependencies.slice(0, 50).map(formatTask),
      logicalNodes: logicalNodes.slice(0, 50).map((l) => ({
        taskId: l.task_id,
        nodeId: l.node_id,
        relationship: l.relationship,
        createdAt: l.created_at.toISOString(),
      })),
    });
  } catch {
    res.status(503).json({ error: "Unable to read task." });
  }
});

tasksRouter.post("/:taskId/dependencies", express.json({ limit: "2kb", inflate: false }), async (req, res) => {
  const taskId = evidenceUuid(req.params.taskId);
  const dependsOnTaskId = evidenceUuid(req.body?.dependsOnTaskId);
  if (!taskId || !dependsOnTaskId) {
    res.status(400).json({ error: "Valid taskId and dependsOnTaskId UUIDs are required." });
    return;
  }
  try {
    const scope = await resolveTaskScope(req, res);
    if (!scope) return;
    const { ownerId, projectId } = scope;
    const [t1, t2] = await Promise.all([getTask(ownerId, taskId), getTask(ownerId, dependsOnTaskId)]);
    if (!t1 || t1.project_id !== projectId || !t2 || t2.project_id !== projectId) {
      res.status(404).json({ error: "Both tasks must exist in this project." });
      return;
    }
    const dep = await addTaskDependency(ownerId, taskId, dependsOnTaskId);
    res.status(201).json({
      schemaVersion: 1,
      dependency: {
        taskId: dep.task_id,
        dependsOnTaskId: dep.depends_on_task_id,
        createdAt: dep.created_at.toISOString(),
      },
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    if (msg.includes("Circular") || msg.includes("itself")) res.status(409).json({ error: msg });
    else res.status(503).json({ error: "Unable to add task dependency." });
  }
});

tasksRouter.delete("/:taskId/dependencies/:dependsOnTaskId", async (req, res) => {
  const taskId = evidenceUuid(req.params.taskId);
  const dependsOnTaskId = evidenceUuid(req.params.dependsOnTaskId);
  if (!taskId || !dependsOnTaskId) {
    res.status(400).json({ error: "Valid taskId and dependsOnTaskId UUIDs are required." });
    return;
  }
  try {
    const scope = await resolveTaskScope(req, res);
    if (!scope) return;
    const removed = await removeTaskDependency(scope.ownerId, scope.projectId, taskId, dependsOnTaskId);
    if (!removed) {
      res.status(404).json({ error: "Task dependency not found." });
      return;
    }
    res.json({ schemaVersion: 1, removed: true, taskId, dependsOnTaskId });
  } catch {
    res.status(503).json({ error: "Unable to remove task dependency." });
  }
});

tasksRouter.post("/:taskId/nodes", express.json({ limit: "2kb", inflate: false }), async (req, res) => {
  const taskId = evidenceUuid(req.params.taskId);
  const nodeId = evidenceUuid(req.body?.nodeId);
  const relationship = req.body?.relationship ?? "target";
  if (!taskId || !nodeId || !validRelationships.includes(relationship)) {
    res.status(400).json({ error: "Valid taskId, nodeId, and relationship are required." });
    return;
  }
  try {
    const scope = await resolveTaskScope(req, res);
    if (!scope) return;
    const { ownerId, projectId } = scope;
    const [task, node] = await Promise.all([getTask(ownerId, taskId), getNode(ownerId, nodeId)]);
    if (!task || task.project_id !== projectId || !node || node.project_id !== projectId) {
      res.status(404).json({ error: "Task and node must belong to this project." });
      return;
    }
    const link = await linkTaskToNode(ownerId, taskId, nodeId, relationship);
    res.status(200).json({
      schemaVersion: 1,
      link: {
        taskId: link.task_id,
        nodeId: link.node_id,
        relationship: link.relationship,
        createdAt: link.created_at.toISOString(),
      },
    });
  } catch {
    res.status(503).json({ error: "Unable to link task and node." });
  }
});

tasksRouter.delete("/:taskId/nodes/:nodeId", async (req, res) => {
  const taskId = evidenceUuid(req.params.taskId);
  const nodeId = evidenceUuid(req.params.nodeId);
  if (!taskId || !nodeId) {
    res.status(400).json({ error: "Valid taskId and nodeId UUIDs are required." });
    return;
  }
  try {
    const scope = await resolveTaskScope(req, res);
    if (!scope) return;
    const { ownerId, projectId } = scope;
    const task = await getTask(ownerId, taskId);
    if (!task || task.project_id !== projectId) {
      res.status(404).json({ error: "Task not found." });
      return;
    }
    const removed = await unlinkTaskFromNode(ownerId, taskId, nodeId);
    if (!removed) {
      res.status(404).json({ error: "Task node link not found." });
      return;
    }
    res.json({ schemaVersion: 1, unlinked: true, taskId, nodeId });
  } catch {
    res.status(503).json({ error: "Unable to unlink task and node." });
  }
});

const invalidBody: ErrorRequestHandler = (error, _req, res, _next) => {
  const status = [400, 413, 415].includes(error.status) ? error.status : 503;
  res.status(status).json({ error: "Invalid task request." });
};
tasksRouter.use(invalidBody);
