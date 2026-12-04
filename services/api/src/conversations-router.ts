import express, { type ErrorRequestHandler } from "express";
import {
  createOrReplayConversation,
  linkConversationToTask,
  listConversations,
  sha256Utf8,
  type ConversationProvenance,
  type SummaryOrigin,
} from "./conversations-repository";
import { findLocalOwnerId } from "./local-owner";
import { evidenceUuid } from "./task-run-evidence-format";

const idempotencyPattern = /^[A-Za-z0-9_-]{16,128}$/;
const sourcePattern = /^[A-Za-z0-9_.:-]{1,64}$/;
const hashPattern = /^[0-9a-f]{64}$/;
const allowedFields = new Set([
  "title", "source", "externalRef", "summary", "summaryOrigin",
  "contentExcerpt", "excerptSha256", "provenance", "startedAt", "taskId", "taskIds",
]);

function hasLoneSurrogates(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
      else return true;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export const conversationsRouter = express.Router({ mergeParams: true });

conversationsRouter.use(async (req, res, next) => {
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
    res.locals.conversationScope = { ownerId, projectId };
    next();
  } catch {
    res.status(503).json({ error: "Conversations service unavailable." });
  }
});

conversationsRouter.get("/", async (req, res) => {
  const { ownerId, projectId } = res.locals.conversationScope;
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
    const result = await listConversations(ownerId, projectId, { taskId, limit, offset });
    if (!result) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    res.json(result);
  } catch {
    res.status(503).json({ error: "Unable to list conversations." });
  }
});

conversationsRouter.post("/", express.json({ limit: "24kb", inflate: false }), async (req, res) => {
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    res.status(400).json({ error: "Conversation request body must be a JSON object." });
    return;
  }
  const unknown = Object.keys(req.body).filter((k) => !allowedFields.has(k));
  if (unknown.length > 0) {
    res.status(400).json({ error: `Unsupported conversation field(s): ${unknown.join(", ")}.` });
    return;
  }

  const keyHeaders = req.headersDistinct["idempotency-key"];
  const key = keyHeaders?.length === 1 ? keyHeaders[0] : undefined;
  if (keyHeaders && (!key || !idempotencyPattern.test(key))) {
    res.status(400).json({ error: "Idempotency-Key must be 16–128 [A-Za-z0-9_-] characters." });
    return;
  }

  const body = req.body as Record<string, unknown>;
  const { title, source, externalRef, summary, summaryOrigin, contentExcerpt, excerptSha256, provenance, startedAt, taskId, taskIds } = body;

  if (typeof title !== "string" || !title.trim() || title.trim().length > 240 || hasLoneSurrogates(title)) {
    res.status(400).json({ error: "Valid non-empty title (<=240 UTF-8 chars) is required." });
    return;
  }
  const resolvedSource = source === undefined || source === null ? "manual" : source;
  if (typeof resolvedSource !== "string" || !sourcePattern.test(resolvedSource)) {
    res.status(400).json({ error: "source must match ^[A-Za-z0-9_.:-]{1,64}$." });
    return;
  }
  let resolvedExternalRef: string | null = null;
  if (externalRef !== undefined && externalRef !== null) {
    if (typeof externalRef !== "string" || !externalRef.trim() || externalRef.length > 256 || hasLoneSurrogates(externalRef)) {
      res.status(400).json({ error: "externalRef must be a non-empty string <= 256 chars or null." });
      return;
    }
    resolvedExternalRef = externalRef.trim();
  }
  if (provenance !== "user-supplied" && provenance !== "framer-supplied") {
    res.status(400).json({ error: "provenance must explicitly be 'user-supplied' or 'framer-supplied'." });
    return;
  }

  let resolvedSummary: string | null = null;
  if (summary !== undefined && summary !== null) {
    if (typeof summary !== "string" || !summary.trim() || [...summary].length > 2000 || Buffer.byteLength(summary, "utf8") > 8000 || hasLoneSurrogates(summary)) {
      res.status(400).json({ error: "summary must be a non-empty valid Unicode string <= 2000 chars or null." });
      return;
    }
    resolvedSummary = summary.trim();
  }

  let resolvedSummaryOrigin: Exclude<SummaryOrigin, "unknown"> = "none";
  if (resolvedSummary === null) {
    if (summaryOrigin !== undefined && summaryOrigin !== null && summaryOrigin !== "none") {
      res.status(400).json({ error: "summaryOrigin must be omitted or 'none' when summary is null." });
      return;
    }
  } else {
    if (summaryOrigin !== "human-authored" && summaryOrigin !== "ai-generated") {
      res.status(400).json({ error: "summaryOrigin must explicitly be 'human-authored' or 'ai-generated' when summary is provided." });
      return;
    }
    resolvedSummaryOrigin = summaryOrigin;
  }

  let resolvedExcerpt: string | null = null;
  let resolvedExcerptSha256: string | null = null;
  if (contentExcerpt !== undefined && contentExcerpt !== null) {
    if (typeof contentExcerpt !== "string" || [...contentExcerpt].length > 4000 || Buffer.byteLength(contentExcerpt, "utf8") > 16000 || hasLoneSurrogates(contentExcerpt)) {
      res.status(400).json({ error: "contentExcerpt must be a valid Unicode string <= 4000 chars or null." });
      return;
    }
    resolvedExcerpt = contentExcerpt;
    const computed = sha256Utf8(resolvedExcerpt);
    if (excerptSha256 !== undefined && excerptSha256 !== null) {
      if (typeof excerptSha256 !== "string" || !hashPattern.test(excerptSha256) || excerptSha256 !== computed) {
        res.status(400).json({ error: "excerptSha256 does not match UTF-8 SHA-256 of contentExcerpt." });
        return;
      }
    }
    resolvedExcerptSha256 = computed;
  } else if (excerptSha256 !== undefined && excerptSha256 !== null) {
    res.status(400).json({ error: "excerptSha256 requires non-null contentExcerpt." });
    return;
  }

  let resolvedStartedAt: Date | null = null;
  if (startedAt !== undefined && startedAt !== null) {
    if (typeof startedAt !== "string" || Number.isNaN(Date.parse(startedAt))) {
      res.status(400).json({ error: "startedAt must be an ISO-8601 timestamp string or null." });
      return;
    }
    resolvedStartedAt = new Date(startedAt);
  }

  const collectedTaskIds: string[] = [];
  if (taskId !== undefined && taskId !== null) {
    const u = evidenceUuid(taskId);
    if (!u) {
      res.status(400).json({ error: "taskId must be a UUID or null." });
      return;
    }
    collectedTaskIds.push(u);
  }
  if (taskIds !== undefined) {
    if (!Array.isArray(taskIds) || taskIds.length > 20) {
      res.status(400).json({ error: "taskIds must be an array of at most 20 UUIDs." });
      return;
    }
    for (const raw of taskIds) {
      const u = evidenceUuid(raw);
      if (!u) {
        res.status(400).json({ error: "Every entry in taskIds must be a valid UUID." });
        return;
      }
      collectedTaskIds.push(u);
    }
  }

  const { ownerId, projectId } = res.locals.conversationScope;
  try {
    const result = await createOrReplayConversation(
      ownerId,
      projectId,
      {
        title,
        source: resolvedSource,
        externalRef: resolvedExternalRef,
        summary: resolvedSummary,
        summaryOrigin: resolvedSummaryOrigin,
        contentExcerpt: resolvedExcerpt,
        excerptSha256: resolvedExcerptSha256,
        provenance: provenance as Exclude<ConversationProvenance, "unknown">,
        startedAt: resolvedStartedAt,
        taskIds: collectedTaskIds,
      },
      key,
    );
    if (result.state === "missing") {
      res.status(404).json({ error: "Project or referenced task not found." });
      return;
    }
    if (result.state === "busy") {
      res.status(503).json({ error: "Conversation storage is busy; retry shortly." });
      return;
    }
    if (result.state === "conflict") {
      res.status(409).json({ error: result.error });
      return;
    }
    res.status(result.state === "created" ? 201 : 200).json({
      schemaVersion: 1,
      conversation: result.conversation,
    });
  } catch {
    res.status(503).json({ error: "Unable to record conversation." });
  }
});

conversationsRouter.post("/:conversationId/tasks", express.json({ limit: "2kb", inflate: false }), async (req, res) => {
  const conversationId = evidenceUuid(req.params.conversationId);
  const taskId = evidenceUuid(req.body?.taskId);
  if (!conversationId || !taskId) {
    res.status(400).json({ error: "Valid conversationId and taskId UUIDs are required." });
    return;
  }
  const { ownerId, projectId } = res.locals.conversationScope;
  try {
    const result = await linkConversationToTask(ownerId, projectId, conversationId, taskId);
    if (result.state === "missing") {
      res.status(404).json({ error: "Conversation or task not found in this project." });
      return;
    }
    if (result.state === "busy") {
      res.status(503).json({ error: "Conversation storage is busy; retry shortly." });
      return;
    }
    res.status(200).json({ schemaVersion: 1, linked: true, conversationId, taskId });
  } catch {
    res.status(503).json({ error: "Unable to link conversation to task." });
  }
});

const invalidBody: ErrorRequestHandler = (error, _req, res, _next) => {
  const status = [400, 413, 415].includes(error.status) ? error.status : 503;
  res.status(status).json({ error: "Invalid conversation request." });
};
conversationsRouter.use(invalidBody);
