import express, { type ErrorRequestHandler } from "express";
import { createDecision, listDecisions } from "./decisions-repository";
import { findLocalOwnerId } from "./local-owner";
import { evidenceUuid } from "./task-run-evidence-format";

const idempotencyPattern = /^[A-Za-z0-9_-]{16,128}$/;

export const decisionsRouter = express.Router({ mergeParams: true });

decisionsRouter.use(async (req, res, next) => {
  const projectId = evidenceUuid(req.params.id);
  if (!projectId) {
    res.status(400).json({ error: "Valid project UUID is required." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    if (!ownerId) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    res.locals.decisionScope = { ownerId, projectId };
    next();
  } catch {
    res.status(503).json({ error: "Decisions service unavailable." });
  }
});

decisionsRouter.get("/", async (req, res) => {
  const { ownerId, projectId } = res.locals.decisionScope;
  const queryStart = req.originalUrl.indexOf("?");
  const params = new URLSearchParams(queryStart === -1 ? "" : req.originalUrl.slice(queryStart + 1));
  if ([...params.keys()].some((k) => k !== "taskId" && k !== "limit" && k !== "offset")) {
    res.status(400).json({ error: "Only taskId, limit, and offset query parameters are supported." });
    return;
  }
  const taskIdRaw = params.get("taskId");
  const taskId = taskIdRaw === null ? undefined : evidenceUuid(taskIdRaw);
  if (taskIdRaw !== null && !taskId) {
    res.status(400).json({ error: "taskId must be a valid UUID." });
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
    const result = await listDecisions(ownerId, projectId, { taskId, limit, offset });
    if (!result) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    res.json(result);
  } catch {
    res.status(503).json({ error: "Unable to list decisions." });
  }
});

decisionsRouter.post("/", express.json({ limit: "8kb", inflate: false }), async (req, res) => {
  const { ownerId, projectId } = res.locals.decisionScope;
  const { title, rationale, details, taskId } = req.body ?? {};
  const keyHeaders = req.headersDistinct["idempotency-key"];
  const key = keyHeaders?.length === 1 ? keyHeaders[0] : undefined;
  if (keyHeaders && (!key || !idempotencyPattern.test(key))) {
    res.status(400).json({ error: "Idempotency-Key must be 16–128 [A-Za-z0-9_-] characters." });
    return;
  }
  if (typeof title !== "string" || !title.trim() || title.trim().length > 240) {
    res.status(400).json({ error: "Non-empty decision title (<=240 chars) is required." });
    return;
  }
  if (rationale !== undefined && rationale !== null && (typeof rationale !== "string" || rationale.length > 2000)) {
    res.status(400).json({ error: "rationale must be null or string <= 2000 chars." });
    return;
  }
  if (details !== undefined && details !== null && (typeof details !== "string" || details.length > 2000)) {
    res.status(400).json({ error: "details must be null or string <= 2000 chars." });
    return;
  }
  const resolvedTaskId = taskId === undefined || taskId === null ? null : evidenceUuid(taskId);
  if (taskId !== undefined && taskId !== null && !resolvedTaskId) {
    res.status(400).json({ error: "taskId must be a valid UUID or null." });
    return;
  }
  try {
    const result = await createDecision(
      ownerId,
      projectId,
      { title, rationale: rationale ?? null, details: details ?? null, taskId: resolvedTaskId },
      key,
    );
    if (result.state === "missing") {
      res.status(404).json({ error: "Project or task not found." });
      return;
    }
    if (result.state === "conflict") {
      res.status(409).json({ error: "Idempotency-Key conflict." });
      return;
    }
    res.status(result.state === "created" ? 201 : 200).json({ schemaVersion: 1, decision: result.decision });
  } catch {
    res.status(503).json({ error: "Unable to record decision." });
  }
});

const invalidBody: ErrorRequestHandler = (error, _req, res, _next) => {
  const status = [400, 413, 415].includes(error.status) ? error.status : 503;
  res.status(status).json({ error: "Invalid decision request." });
};
decisionsRouter.use(invalidBody);
