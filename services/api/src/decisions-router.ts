import express, { type ErrorRequestHandler } from "express";
import {
  acceptDecision,
  createDecision,
  linkDecisionNode,
  listDecisions,
  supersedeDecision,
  unlinkDecisionNode,
  type DecisionStatus,
} from "./decisions-repository";
import { findLocalOwnerId } from "./local-owner";
import { evidenceUuid } from "./task-run-evidence-format";

const idempotencyPattern = /^[A-Za-z0-9_-]{16,128}$/;
const validStatuses = new Set<DecisionStatus>(["unknown", "proposed", "accepted", "superseded"]);
const creatableStatuses = new Set(["proposed", "accepted"]);

function validateDecisionDraft(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "Decision payload must be a JSON object." };
  }
  const { title, rationale, details, taskId, conversationId, status, nodeIds } = raw as Record<string, unknown>;
  if (typeof title !== "string" || !title.trim() || title.trim().length > 240) {
    return { error: "Non-empty decision title (<=240 chars) is required." };
  }
  if (rationale !== undefined && rationale !== null && (typeof rationale !== "string" || rationale.length > 2000)) {
    return { error: "rationale must be null or string <= 2000 chars." };
  }
  if (details !== undefined && details !== null && (typeof details !== "string" || details.length > 2000)) {
    return { error: "details must be null or string <= 2000 chars." };
  }
  const resolvedTaskId = taskId === undefined || taskId === null ? null : evidenceUuid(taskId);
  if (taskId !== undefined && taskId !== null && !resolvedTaskId) {
    return { error: "taskId must be a valid UUID or null." };
  }
  const resolvedConversationId =
    conversationId === undefined || conversationId === null ? null : evidenceUuid(conversationId);
  if (conversationId !== undefined && conversationId !== null && !resolvedConversationId) {
    return { error: "conversationId must be a valid UUID or null." };
  }
  const resolvedStatus = status === undefined || status === null ? "accepted" : status;
  if (typeof resolvedStatus !== "string" || !creatableStatuses.has(resolvedStatus)) {
    return { error: "status on create must be 'proposed' or 'accepted'." };
  }
  const resolvedNodeIds: string[] = [];
  if (nodeIds !== undefined && nodeIds !== null) {
    if (!Array.isArray(nodeIds) || nodeIds.length > 25) {
      return { error: "nodeIds must be an array of at most 25 node UUIDs." };
    }
    for (const rawId of nodeIds) {
      const uid = evidenceUuid(rawId);
      if (!uid) {
        return { error: "Every nodeId must be a valid UUID." };
      }
      resolvedNodeIds.push(uid);
    }
  }
  return {
    value: {
      title,
      rationale: (rationale ?? null) as string | null,
      details: (details ?? null) as string | null,
      taskId: resolvedTaskId,
      conversationId: resolvedConversationId,
      status: resolvedStatus as "proposed" | "accepted",
      nodeIds: resolvedNodeIds,
    },
  };
}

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
  if ([...params.keys()].some((k) => k !== "taskId" && k !== "nodeId" && k !== "status" && k !== "limit" && k !== "offset")) {
    res.status(400).json({ error: "Only taskId, nodeId, status, limit, and offset query parameters are supported." });
    return;
  }
  const taskIdRaw = params.get("taskId");
  const taskId = taskIdRaw === null ? undefined : evidenceUuid(taskIdRaw);
  if (taskIdRaw !== null && !taskId) {
    res.status(400).json({ error: "taskId must be a valid UUID." });
    return;
  }
  const nodeIdRaw = params.get("nodeId");
  const nodeId = nodeIdRaw === null ? undefined : evidenceUuid(nodeIdRaw);
  if (nodeIdRaw !== null && !nodeId) {
    res.status(400).json({ error: "nodeId must be a valid UUID." });
    return;
  }
  const statusRaw = params.get("status");
  if (statusRaw !== null && !validStatuses.has(statusRaw as DecisionStatus)) {
    res.status(400).json({ error: "status must be unknown, proposed, accepted, or superseded." });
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
    const result = await listDecisions(ownerId, projectId, {
      taskId,
      nodeId,
      status: statusRaw === null ? undefined : (statusRaw as DecisionStatus),
      limit,
      offset,
    });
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
  const keyHeaders = req.headersDistinct["idempotency-key"];
  const key = keyHeaders?.length === 1 ? keyHeaders[0] : undefined;
  if (keyHeaders && (!key || !idempotencyPattern.test(key))) {
    res.status(400).json({ error: "Idempotency-Key must be 16–128 [A-Za-z0-9_-] characters." });
    return;
  }
  const parsed = validateDecisionDraft(req.body);
  if ("error" in parsed) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  try {
    const result = await createDecision(ownerId, projectId, parsed.value, key);
    if (result.state === "missing") {
      res.status(404).json({ error: "Project, task, or node not found." });
      return;
    }
    if (result.state === "busy") {
      res.status(503).json({ error: "Project graph is busy; retry shortly." });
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

decisionsRouter.post("/:decisionId/accept", async (req, res) => {
  const { ownerId, projectId } = res.locals.decisionScope;
  const decisionId = evidenceUuid(req.params.decisionId);
  if (!decisionId) {
    res.status(400).json({ error: "Valid decision UUID is required." });
    return;
  }
  try {
    const result = await acceptDecision(ownerId, projectId, decisionId);
    if (result.state === "missing") {
      res.status(404).json({ error: "Decision not found." });
      return;
    }
    if (result.state === "busy") {
      res.status(503).json({ error: "Project graph is busy; retry shortly." });
      return;
    }
    if (result.state === "conflict") {
      res.status(409).json({ error: result.error });
      return;
    }
    res.status(200).json({ schemaVersion: 1, decision: result.decision });
  } catch {
    res.status(503).json({ error: "Unable to accept decision." });
  }
});

decisionsRouter.post("/:decisionId/supersede", express.json({ limit: "8kb", inflate: false }), async (req, res) => {
  const { ownerId, projectId } = res.locals.decisionScope;
  const decisionId = evidenceUuid(req.params.decisionId);
  if (!decisionId) {
    res.status(400).json({ error: "Valid decision UUID is required." });
    return;
  }
  const keyHeaders = req.headersDistinct["idempotency-key"];
  const key = keyHeaders?.length === 1 ? keyHeaders[0] : undefined;
  if (keyHeaders && (!key || !idempotencyPattern.test(key))) {
    res.status(400).json({ error: "Idempotency-Key must be 16–128 [A-Za-z0-9_-] characters." });
    return;
  }
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    res.status(400).json({ error: "Supersession payload must be a JSON object." });
    return;
  }
  const hasExisting = Object.hasOwn(body, "supersededByDecisionId");
  const hasReplacement = Object.hasOwn(body, "replacement");
  if (hasExisting === hasReplacement) {
    res.status(400).json({ error: "Provide exactly one of supersededByDecisionId or replacement." });
    return;
  }

  let input: Parameters<typeof supersedeDecision>[3];
  if (hasExisting) {
    const targetId = evidenceUuid((body as Record<string, unknown>).supersededByDecisionId);
    if (!targetId) {
      res.status(400).json({ error: "supersededByDecisionId must be a valid UUID." });
      return;
    }
    input = { supersededByDecisionId: targetId };
  } else {
    const parsed = validateDecisionDraft((body as Record<string, unknown>).replacement);
    if ("error" in parsed) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    input = { replacement: parsed.value };
  }

  try {
    const result = await supersedeDecision(ownerId, projectId, decisionId, input, key);
    if (result.state === "missing") {
      res.status(404).json({ error: "Decision or replacement target not found in this project." });
      return;
    }
    if (result.state === "busy") {
      res.status(503).json({ error: "Project graph is busy; retry shortly." });
      return;
    }
    if (result.state === "conflict") {
      res.status(409).json({ error: result.error });
      return;
    }
    res.status(200).json({
      schemaVersion: 1,
      decision: result.decision,
      supersededBy: result.supersededBy,
    });
  } catch {
    res.status(503).json({ error: "Unable to supersede decision." });
  }
});

decisionsRouter.post("/:decisionId/nodes", express.json({ limit: "2kb", inflate: false }), async (req, res) => {
  const { ownerId, projectId } = res.locals.decisionScope;
  const decisionId = evidenceUuid(req.params.decisionId);
  const nodeId = evidenceUuid(req.body?.nodeId);
  if (!decisionId || !nodeId) {
    res.status(400).json({ error: "Valid decisionId and nodeId UUIDs are required." });
    return;
  }
  try {
    const result = await linkDecisionNode(ownerId, projectId, decisionId, nodeId);
    if (result.state === "missing") {
      res.status(404).json({ error: "Decision or active project node not found in this project." });
      return;
    }
    if (result.state === "busy") {
      res.status(503).json({ error: "Project graph is busy; retry shortly." });
      return;
    }
    if (result.state === "conflict") {
      res.status(409).json({ error: result.error });
      return;
    }
    res.status(200).json({ schemaVersion: 1, linked: true, decisionId, nodeId });
  } catch {
    res.status(503).json({ error: "Unable to link decision node." });
  }
});

decisionsRouter.delete("/:decisionId/nodes/:nodeId", async (req, res) => {
  const { ownerId, projectId } = res.locals.decisionScope;
  const decisionId = evidenceUuid(req.params.decisionId);
  const nodeId = evidenceUuid(req.params.nodeId);
  if (!decisionId || !nodeId) {
    res.status(400).json({ error: "Valid decisionId and nodeId UUIDs are required." });
    return;
  }
  try {
    const result = await unlinkDecisionNode(ownerId, projectId, decisionId, nodeId);
    if (result.state === "missing") {
      res.status(404).json({ error: "Decision node link not found." });
      return;
    }
    if (result.state === "busy") {
      res.status(503).json({ error: "Project graph is busy; retry shortly." });
      return;
    }
    if (result.state === "conflict") {
      res.status(409).json({ error: result.error });
      return;
    }
    res.status(200).json({ schemaVersion: 1, unlinked: true, decisionId, nodeId });
  } catch {
    res.status(503).json({ error: "Unable to unlink decision node." });
  }
});

const invalidBody: ErrorRequestHandler = (error, _req, res, _next) => {
  const status = [400, 413, 415].includes(error.status) ? error.status : 503;
  res.status(status).json({ error: "Invalid decision request." });
};
decisionsRouter.use(invalidBody);
