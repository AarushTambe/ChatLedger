
import express, { type ErrorRequestHandler, type RequestHandler } from "express";
import path from "node:path";
import { createProject, listProjects } from "./projects-repository";
import { findLocalOwnerId, getLocalOwnerId } from "./local-owner";
import { checkSchemaReadiness } from "./schema-readiness";
import { ProjectContextTooLarge, readProjectContext, requireLocalToken } from "./live-context";
import { readTaskContext } from "./task-context";
import { parseReconciliationQuery, readRepositoryReconciliation } from "./repository-reconciliation";
import { readProjectGraph } from "./project-graph";
import { parseProjectSearchQuery, searchProjectKnowledge } from "./project-search";
import { observationRouter } from "./repository-observations-router";
import { taskRepositoryLinksRouter } from "./task-repository-links-router";
import { taskRunEvidenceRouter } from "./task-run-evidence-router";
import { executionAttemptsRouter } from "./execution-attempts-router";
import { projectsRouter } from "./projects-router";
import { nodesRouter } from "./nodes-router";
import { tasksRouter } from "./tasks-router";
import { decisionsRouter } from "./decisions-router";
import { conversationsRouter } from "./conversations-router";
import { conversationNotesRouter, foldersRouter } from "./folders-and-notes";
import { activityRouter } from "./activity-router";
import { controlRouter } from "./control-router";
import { controlAssetsRouter } from "./control-assets";
import { linkedProjection } from "./linked-projection";
import { parsePathQuery, shortestGraphPath } from "./graph-path";
import { createGraphCheckpoint, listGraphCheckpoints, readGraphCheckpoint } from "./graph-checkpoints";
import { updateScopedTaskStatus } from "./scoped-task-status";
import {
  createTask,
  getTask,
  listTasks,
  updateTaskStatus,
  type TaskPriority,
  type TaskStatus,
} from "./tasks-repository";

const app = express();

const requireDirectLoopback: RequestHandler = (req, res, next) => {
  if (req.socket.remoteAddress !== "127.0.0.1" ||
      req.get("host") !== `127.0.0.1:${req.socket.localPort}`) {
    res.status(403).json({ error: "Direct IPv4 loopback access is required." });
    return;
  }
  next();
};

app.use("/framer/v1", requireLocalToken, requireDirectLoopback);
app.get("/framer/v1/readiness", async (_req, res) => {
  const readiness = await checkSchemaReadiness();
  res.status(readiness.ready ? 200 : 503).json(readiness);
});
app.get("/framer/v1/capabilities", (req, res) => {
  res.json({
    schemaVersion: 1,
    apiVersion: "v1",
    service: "chatledger-api",
    baseUrl: `http://127.0.0.1:${req.socket.localPort}/framer/v1`,
    revisionAlgorithm: "full-v2",
    reviewContextAlgorithm: "review-context:v2",
    features: {
      projects: true,
      hierarchy: true,
      tasks: true,
      decisions: true,
      decisionLifecycle: true,
      conversations: true,
      repositoryObservations: true,
      taskRepositoryLinks: true,
      reconciliation: true,
      boundedContext: true,
      graphCheckpoints: true,
      runEvidence: true,
      executionAttempts: true,
      reviewContextFreshness: true,
      search: true,
      activity: true,
      controlUi: true,
    },
    limits: {
      projectContextBytes: 16384,
      taskContextBytes: 16384,
      searchBytes: 16384,
      searchLimitMax: 25,
      graphBytes: 131072,
      graphNodes: 80,
      graphTasks: 40,
      graphDependencies: 160,
      checkpointBytes: 131072,
      reconciliationLimitMax: 50,
      activityLimitMax: 50,
      controlPageLimitMax: 50,
    },
    deferred: ["ADR-011 run lineage (migration 013)", "ADR-012 Option B generation counter"],
  });
});
app.use("/framer/v1/control", controlRouter);
app.get("/framer/v1/control/projects/:projectId/tasks/:taskId/repositories/:repositoryId/projection", linkedProjection);
app.use("/framer/control", requireDirectLoopback, controlAssetsRouter);
app.use("/framer/v1/projects", projectsRouter);
app.use("/framer/v1/projects/:id", nodesRouter);
app.use("/framer/v1/projects/:id/tasks", tasksRouter);
app.use("/framer/v1/projects/:id/decisions", decisionsRouter);
app.use("/framer/v1", foldersRouter);
app.use("/framer/v1/projects/:id/conversations", conversationNotesRouter);
app.use("/framer/v1/projects/:id/conversations", conversationsRouter);
app.use("/framer/v1/projects/:id", activityRouter);
app.use("/framer/v1/projects/:id/repositories/:repositoryId/observations", observationRouter);
app.use("/framer/v1/projects/:id/repositories/:repositoryId/task-links", taskRepositoryLinksRouter);
app.use("/framer/v1/projects/:id/tasks/:taskId/run-evidence", taskRunEvidenceRouter);
app.use("/framer/v1/projects/:id/tasks/:taskId/execution-attempts", executionAttemptsRouter);
// Secure mode covers the legacy routes too, with strict loopback host binding.
app.use("/api", requireDirectLoopback, (req, res, next) => {
  if (process.env.CHATLEDGER_LOCAL_TOKEN !== undefined) requireLocalToken(req, res, next);
  else next();
});
app.use(express.json({ limit: "100kb" }));
const rejectInvalidBody: ErrorRequestHandler = (error, _req, res, _next) => {
  const status = error.status === 413 ? 413 : error.status === 415 ? 415 : 400;
  res.status(status).json({ error: status === 413 ? "Request body exceeds the limit." : "Invalid request body." });
};
app.use(rejectInvalidBody);

app.get("/health", (_req, res) => {
  res.status(200).json({
    status: "ok",
    service: "chatledger-api",
  });
});

app.get("/api/projects", async (_req, res) => {
  try {
    const ownerId = await findLocalOwnerId();
    const projects = ownerId ? await listProjects(ownerId) : [];

    res.status(200).json({ projects });
  } catch (error) {
    console.error("Failed to list projects:", error);
    res.status(500).json({ error: "Unable to retrieve projects." });
  }
});

app.post("/api/projects", async (req, res) => {
  try {
    const { name, description } = req.body ?? {};

    if (typeof name !== "string" || !name.trim()) {
      res.status(400).json({ error: "A non-empty project name is required." });
      return;
    }

    if (
      description !== undefined &&
      description !== null &&
      typeof description !== "string"
    ) {
      res.status(400).json({ error: "Description must be a string or null." });
      return;
    }

    const ownerId = await getLocalOwnerId();

    const project = await createProject(
      ownerId,
      name,
      description ?? null,
    );

    res.status(201).json({ project });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes("duplicate key")
    ) {
      res.status(409).json({
        error: "A project with that name already exists.",
      });
      return;
    }

    console.error("Failed to create project:", error);
    res.status(500).json({ error: "Unable to create project." });
  }
});


const validPriorities: TaskPriority[] = [
  "low", "medium", "high", "urgent",
];

const validStatuses: TaskStatus[] = [
  "Proposed", "Open", "In Progress",
  "Blocked", "Done", "Cancelled",
];
const projectIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidParam = (value: unknown) =>
  typeof value === "string" && projectIdPattern.test(value) ? value.toLowerCase() : undefined;

const graphPublic = path.resolve(__dirname, "../public");
app.get("/framer/graph", requireDirectLoopback, (_req, res) => {
  res.set({
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  }).sendFile(path.join(graphPublic, "graph.html"));
});
app.get("/framer/graph.js", requireDirectLoopback, (_req, res) => {
  res.set("X-Content-Type-Options", "nosniff").sendFile(path.join(graphPublic, "graph.js"));
});

app.get("/framer/v1/projects/:id/context", async (req, res) => {
  const projectId = uuidParam(req.params.id);
  if (!projectId) {
    res.status(400).json({ error: "Project ID must be a UUID." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    const snapshot = ownerId && await readProjectContext(ownerId, projectId);
    if (!snapshot) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    const body = JSON.stringify(snapshot);
    if (Buffer.byteLength(body) > 16 * 1024) {
      res.status(413).json({ error: "Project context exceeds the response limit." });
      return;
    }
    res.type("application/json").send(body);
  } catch (error) {
    if (error instanceof ProjectContextTooLarge) {
      res.status(413).json({ error: "Project context exceeds the response limit." });
    } else {
      res.status(503).json({ error: "Project context unavailable." });
    }
  }
});

app.get("/framer/v1/projects/:id/tasks/:taskId/context", async (req, res) => {
  const projectId = uuidParam(req.params.id);
  const taskId = uuidParam(req.params.taskId);
  if (!projectId || !taskId || req.originalUrl.includes("?")) {
    res.status(400).json({ error: "Project and task UUIDs are required without query parameters." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    const snapshot = ownerId && await readTaskContext(ownerId, projectId, taskId);
    if (!snapshot) {
      res.status(404).json({ error: "Task not found." });
      return;
    }
    const body = JSON.stringify(snapshot);
    if (Buffer.byteLength(body, "utf8") > 16 * 1024) {
      res.status(413).json({ error: "Task context exceeds the response limit." });
      return;
    }
    res.type("application/json").send(body);
  } catch {
    res.status(503).json({ error: "Task context unavailable." });
  }
});

app.get("/framer/v1/projects/:id/repositories/:repositoryId/reconciliation", async (req, res) => {
  const projectId = uuidParam(req.params.id);
  const repositoryId = uuidParam(req.params.repositoryId);
  const queryStart = req.originalUrl.indexOf("?");
  const params = new URLSearchParams(queryStart === -1 ? "" : req.originalUrl.slice(queryStart + 1));
  const options = parseReconciliationQuery(params);
  if (!projectId || !repositoryId || !options) {
    res.status(400).json({ error: "Valid project, repository UUIDs and reconciliation query parameters are required." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    const report = ownerId && await readRepositoryReconciliation(ownerId, projectId, repositoryId, options);
    if (!report) {
      res.status(404).json({ error: "Repository observation not found." });
      return;
    }
    res.json(report);
  } catch {
    res.status(503).json({ error: "Repository reconciliation unavailable." });
  }
});

app.get("/framer/v1/projects/:id/search", async (req, res) => {
  const projectId = uuidParam(req.params.id);
  const queryStart = req.originalUrl.indexOf("?");
  const params = new URLSearchParams(queryStart === -1 ? "" : req.originalUrl.slice(queryStart + 1));
  const options = parseProjectSearchQuery(params);
  if (!projectId || !options) {
    res.status(400).json({ error: "Valid project UUID, non-empty search q (<=200 chars), and valid filters are required." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    const results = ownerId && await searchProjectKnowledge(ownerId, projectId, options);
    if (!results) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    res.json(results);
  } catch {
    res.status(503).json({ error: "Project knowledge search unavailable." });
  }
});

app.get("/framer/v1/projects/:id/graph", async (req, res) => {
  const projectId = uuidParam(req.params.id);
  if (!projectId) {
    res.status(400).json({ error: "Project ID must be a UUID." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    const graph = ownerId && await readProjectGraph(ownerId, projectId);
    if (!graph) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    const body = JSON.stringify(graph);
    if (Buffer.byteLength(body) > 128 * 1024) {
      res.status(413).json({ error: "Graph exceeds the response limit." });
      return;
    }
    res.type("application/json").send(body);
  } catch {
    res.status(503).json({ error: "Project graph unavailable." });
  }
});

const checkpoints = express.Router({ mergeParams: true });
app.get("/framer/v1/projects/:id/graph/path", async (req, res) => {
  const projectId = uuidParam(req.params.id);
  const query = parsePathQuery(new URL(req.originalUrl, "http://localhost").searchParams);
  if (!projectId || !query) {
    res.status(400).json({ error: "Supply valid from and to node IDs, optional relation and depth (1–8)." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    const graph = ownerId && await readProjectGraph(ownerId, projectId);
    const trace = graph && shortestGraphPath(graph, query);
    if (!trace) res.status(404).json({ error: "Graph selection unavailable." });
    else res.json(trace);
  } catch {
    res.status(503).json({ error: "Graph path unavailable." });
  }
});
app.use("/framer/v1/projects/:id/checkpoints", checkpoints);
checkpoints.use(async (req, res, next) => {
  const projectId = uuidParam(req.params.id);
  if (!projectId || req.originalUrl.includes("?") || req.headers["transfer-encoding"] ||
      (req.headers["content-length"] !== undefined && req.headers["content-length"] !== "0")) {
    res.status(400).json({ error: "A project UUID and an empty request without filters are required." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    if (!ownerId) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    res.locals.ownerId = ownerId;
    res.locals.projectId = projectId;
    next();
  } catch {
    res.status(503).json({ error: "Checkpoint service unavailable." });
  }
});
checkpoints.post("/", async (_req, res) => {
  try {
    const checkpoint = await createGraphCheckpoint(res.locals.ownerId, res.locals.projectId);
    if (checkpoint === null) res.status(413).json({ error: "Graph exceeds the checkpoint limit." });
    else if (!checkpoint) res.status(404).json({ error: "Project not found." });
    else res.json(checkpoint);
  } catch {
    res.status(503).json({ error: "Unable to capture checkpoint." });
  }
});
checkpoints.get("/", async (_req, res) => {
  try {
    const snapshots = await listGraphCheckpoints(res.locals.ownerId, res.locals.projectId);
    if (snapshots === undefined) res.status(404).json({ error: "Project not found." });
    else res.json({ checkpoints: snapshots });
  } catch {
    res.status(503).json({ error: "Unable to list checkpoints." });
  }
});
checkpoints.get("/:revision", async (req, res) => {
  const revision = req.params.revision;
  if (!/^[0-9a-f]{64}$/.test(revision)) {
    res.status(400).json({ error: "Invalid graph revision." });
    return;
  }
  try {
    const graph = await readGraphCheckpoint(res.locals.ownerId, res.locals.projectId, revision);
    if (!graph) res.status(404).json({ error: "Checkpoint not found." });
    else res.json(graph);
  } catch {
    res.status(503).json({ error: "Unable to read checkpoint." });
  }
});

app.patch("/framer/v1/projects/:id/tasks/:taskId/status", async (req, res) => {
  const projectId = uuidParam(req.params.id);
  const taskId = uuidParam(req.params.taskId);
  const keyHeaders = req.headersDistinct["idempotency-key"];
  const key = keyHeaders?.length === 1 ? keyHeaders[0] : undefined;
  const { expectedVersion, status } = req.body ?? {};
  if (!projectId || !taskId ||
      !key || !/^[A-Za-z0-9_-]{16,128}$/.test(key) ||
      !Number.isInteger(expectedVersion) || expectedVersion < 1 || expectedVersion > 2147483647 ||
      !validStatuses.includes(status)) {
    res.status(400).json({ error: "A project UUID, task UUID, version, status and valid idempotency key are required." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    if (!ownerId) {
      res.status(404).json({ error: "Task not found." });
      return;
    }
    const task = await updateScopedTaskStatus(ownerId, projectId, taskId, expectedVersion, status, key);
    res.status(200).json({ task });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.startsWith("Task not found")) res.status(404).json({ error: "Task not found." });
    else if (message.startsWith("Task version conflict") || message === "Idempotency key conflict.") {
      res.status(409).json({ error: message });
    } else res.status(503).json({ error: "Task update unavailable." });
  }
});

app.get("/api/tasks", async (req, res) => {
  try {
    // Read the full query so Express's parser limit cannot discard a supplied filter.
    const queryStart = req.originalUrl.indexOf("?");
    const query = new URLSearchParams(queryStart === -1 ? "" : req.originalUrl.slice(queryStart + 1));
    const projectIds = query.getAll("projectId");
    const projectId = projectIds[0];
    const hasBracketFilter = [...query.keys()].some((key) => key.startsWith("projectId["));
    if (hasBracketFilter || projectIds.length > 1 ||
        (projectId !== undefined && !projectIdPattern.test(projectId))) {
      res.status(400).json({ error: "projectId must be a single UUID." });
      return;
    }

    const ownerId = await findLocalOwnerId();
    const tasks = ownerId ? await listTasks(ownerId, projectId) : [];

    res.status(200).json({ tasks });
  } catch (error) {
    console.error("Failed to list tasks:", error);
    res.status(500).json({ error: "Unable to retrieve tasks." });
  }
});

app.post("/api/tasks", async (req, res) => {
  try {
    const { title, description, projectId, priority } = req.body ?? {};

    if (typeof title !== "string" || !title.trim()) {
      res.status(400).json({ error: "A non-empty task title is required." });
      return;
    }

    if (
      description !== undefined &&
      description !== null &&
      typeof description !== "string"
    ) {
      res.status(400).json({ error: "Description must be a string or null." });
      return;
    }

    if (
      projectId !== undefined &&
      projectId !== null &&
      !uuidParam(projectId)
    ) {
      res.status(400).json({ error: "projectId must be a valid UUID or null." });
      return;
    }

    const resolvedProjectId = projectId ? uuidParam(projectId)! : null;
    const selectedPriority = priority ?? "medium";

    if (
      typeof selectedPriority !== "string" ||
      !validPriorities.includes(selectedPriority as TaskPriority)
    ) {
      res.status(400).json({ error: "Invalid task priority." });
      return;
    }

    const ownerId = await getLocalOwnerId();
    if (resolvedProjectId) {
      const ownerProjects = await listProjects(ownerId);
      if (!ownerProjects.some((p) => p.id === resolvedProjectId)) {
        res.status(404).json({ error: "Project not found." });
        return;
      }
    }

    const task = await createTask(
      ownerId,
      title,
      resolvedProjectId,
      description ?? null,
      selectedPriority as TaskPriority,
    );

    res.status(201).json({ task });
  } catch (error) {
    console.error("Failed to create task:", error);
    res.status(500).json({ error: "Unable to create task." });
  }
});

app.patch("/api/tasks/:id/status", async (req, res) => {
  try {
    const taskId = uuidParam(req.params.id);
    if (!taskId) {
      res.status(400).json({ error: "Valid task UUID is required." });
      return;
    }
    const { expectedVersion, status } = req.body ?? {};

    if (
      !Number.isInteger(expectedVersion) ||
      expectedVersion < 1
    ) {
      res.status(400).json({
        error: "expectedVersion must be a positive integer.",
      });
      return;
    }

    if (
      typeof status !== "string" ||
      !validStatuses.includes(status as TaskStatus)
    ) {
      res.status(400).json({ error: "Invalid task status." });
      return;
    }

    const ownerId = await getLocalOwnerId();

    const task = await updateTaskStatus(
      ownerId,
      taskId,
      expectedVersion,
      status as TaskStatus,
    );

    res.status(200).json({ task });
  } catch (error) {
    if (error instanceof Error && error.message.includes("version conflict")) {
      res.status(409).json({ error: error.message });
      return;
    }

    if (error instanceof Error && error.message.includes("Task not found")) {
      res.status(404).json({ error: error.message });
      return;
    }

    console.error("Failed to update task status:", error);
    res.status(500).json({ error: "Unable to update task status." });
  }
});

export default app;
