import express, { type ErrorRequestHandler } from "express";
import { findLocalOwnerId } from "./local-owner";
import { evidenceUuid, parseRunEvidence } from "./task-run-evidence-format";
import { listRunEvidence, recordRunEvidence } from "./task-run-evidence";

export const taskRunEvidenceRouter = express.Router({ mergeParams: true });
taskRunEvidenceRouter.use(async (req, res, next) => {
  const projectId = evidenceUuid(req.params.id);
  const taskId = evidenceUuid(req.params.taskId);
  if (!projectId || !taskId || req.originalUrl.includes("?")) {
    res.status(400).json({ error: "Valid project and task UUIDs are required without query parameters." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    if (!ownerId) {
      res.status(404).json({ error: "Task or checkpoint not found." });
      return;
    }
    res.locals.runEvidenceScope = { ownerId, projectId, taskId };
    next();
  } catch {
    res.status(503).json({ error: "Run evidence unavailable." });
  }
});

taskRunEvidenceRouter.get("/", async (_req, res) => {
  const { ownerId, projectId, taskId } = res.locals.runEvidenceScope;
  try {
    const result = await listRunEvidence(ownerId, projectId, taskId);
    if (result) res.json(result);
    else res.status(404).json({ error: "Task or checkpoint not found." });
  } catch {
    res.status(503).json({ error: "Run evidence unavailable." });
  }
});

taskRunEvidenceRouter.post("/", express.json({ limit: "2kb", inflate: false }), async (req, res) => {
  const input = parseRunEvidence(req.body);
  if (!input) {
    res.status(400).json({ error: "Provide bounded run evidence matching its provenance mode." });
    return;
  }
  const { ownerId, projectId, taskId } = res.locals.runEvidenceScope;
  try {
    const result = await recordRunEvidence(ownerId, projectId, taskId, input);
    if (result.state === "missing") res.status(404).json({ error: "Task or checkpoint not found." });
    else if (result.state === "review_context_required") {
      res.status(400).json({ error: "New managed-local-verified evidence requires reviewContextRevision and reviewContextAlgorithm.", code: "REVIEW_CONTEXT_REQUIRED" });
    } else if (result.state === "unsupported_review_algorithm") {
      res.status(409).json({ error: "Unsupported review context algorithm; refresh with review-context:v2.", code: "UNSUPPORTED_REVIEW_CONTEXT_ALGORITHM" });
    } else if (result.state === "conflict") res.status(409).json({ error: "Run ID already has different evidence." });
    else if (result.state === "stale") {
      res.status(409).json({ error: "Project graph has changed since checkpoint.", code: "STALE_GRAPH_CHECKPOINT" });
    } else if (result.state === "stale_review_context") {
      res.status(409).json({ error: "Reviewed task context has changed since review.", code: "STALE_REVIEW_CONTEXT" });
    } else if (result.state === "attempt_not_running") {
      res.status(409).json({ error: "The execution attempt for this run is no longer running.", code: "ATTEMPT_NOT_RUNNING" });
    } else if (result.state === "busy") {
      res.status(503).json({ error: "Project graph is busy; retry shortly." });
    } else res.json(result.receipt);
  } catch {
    res.status(503).json({ error: "Unable to save run evidence." });
  }
});

const invalidBody: ErrorRequestHandler = (error, _req, res, _next) => {
  const status = [400, 413, 415].includes(error.status) ? error.status : 503;
  res.status(status).json({ error: "Invalid run evidence request." });
};
taskRunEvidenceRouter.use(invalidBody);
