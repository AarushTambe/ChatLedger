import express, { type ErrorRequestHandler, type Request, type Response } from "express";
import { controlScope, makeControlPage, parseControlPage } from "./control-page";
import { admitAttempt, listAttempts, readAttempt, transitionAttempt } from "./execution-attempts";
import { idempotencyPattern, parseAttemptAdmission, parseAttemptTransition } from "./execution-attempts-format";
import { findLocalOwnerId } from "./local-owner";
import { evidenceUuid } from "./task-run-evidence-format";

export const executionAttemptsRouter = express.Router({ mergeParams: true });
const notFound = { error: "Task, repository or attempt not found." };

executionAttemptsRouter.use(async (req, res, next) => {
  const projectId = evidenceUuid(req.params.id);
  const taskId = evidenceUuid(req.params.taskId);
  if (!projectId || !taskId) {
    res.status(400).json({ error: "Valid project and task UUIDs are required." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    if (!ownerId) {
      res.status(404).json(notFound);
      return;
    }
    res.locals.attemptScope = { ownerId, projectId, taskId };
    next();
  } catch {
    res.status(503).json({ error: "Execution attempts unavailable." });
  }
});

function idempotencyKey(req: Request) {
  const values = req.headersDistinct["idempotency-key"];
  const key = values?.length === 1 ? values[0] : undefined;
  return key && idempotencyPattern.test(key) ? key : undefined;
}

const rejections: Record<string, [number, string, string]> = {
  missing: [404, "", notFound.error],
  conflict: [409, "ATTEMPT_CONFLICT", "Idempotency key or attempt already recorded with a different payload."],
  busy: [503, "ATTEMPT_BUSY", "Execution attempts are busy; retry the identical request."],
  retry_parent_not_terminal: [409, "RETRY_PARENT_NOT_TERMINAL", "A retry requires a failed or cancelled predecessor."],
  retry_scope_mismatch: [409, "RETRY_SCOPE_MISMATCH", "A retry must keep its predecessor's repository and workflow."],
  retry_already_recorded: [409, "RETRY_ALREADY_RECORDED", "This predecessor already has a retry."],
  prerequisite_not_verified: [409, "PREREQUISITE_NOT_VERIFIED", "Every prerequisite attempt must be verified."],
  stale_version: [409, "STALE_ATTEMPT_VERSION", "Attempt version changed; refresh and reassess."],
  invalid_transition: [409, "INVALID_ATTEMPT_TRANSITION", "This attempt cannot move to the requested state."],
  verification_evidence_required: [409, "VERIFICATION_EVIDENCE_REQUIRED",
    "Verified project-worker attempts need matching managed evidence; checkpoint-handoff needs evidenceSha256."],
};

function reply(res: Response, result: { state: string; receipt?: unknown }, successStatus: number) {
  if (result.state === "created" || result.state === "saved") res.status(successStatus).json(result.receipt);
  else if (result.state === "replayed") res.status(200).json(result.receipt);
  else {
    const [status, code, error] = rejections[result.state] ?? [503, "", "Execution attempts unavailable."];
    res.status(status).json(code ? { error, code } : { error });
  }
}

executionAttemptsRouter.get("/", async (req, res) => {
  const { ownerId, projectId, taskId } = res.locals.attemptScope;
  const queryStart = req.originalUrl.indexOf("?");
  const scope = controlScope(ownerId, JSON.stringify(["execution-attempts", projectId, taskId]));
  const page = parseControlPage(queryStart === -1 ? "" : req.originalUrl.slice(queryStart + 1), scope);
  if (!page) {
    res.status(400).json({ error: "Invalid page limit or cursor." });
    return;
  }
  try {
    const rows = await listAttempts(ownerId, projectId, taskId, page.limit, page.boundary);
    if (!rows) res.status(404).json(notFound);
    else res.json(makeControlPage(rows, page.limit, scope, (row) => ({ createdAt: row.createdAt, id: row.attemptId })));
  } catch {
    res.status(503).json({ error: "Execution attempts unavailable." });
  }
});

executionAttemptsRouter.get("/:attemptId", async (req, res) => {
  const { ownerId, projectId, taskId } = res.locals.attemptScope;
  const attemptId = evidenceUuid(req.params.attemptId);
  if (!attemptId || req.originalUrl.includes("?")) {
    res.status(400).json({ error: "A valid attempt UUID is required without query parameters." });
    return;
  }
  try {
    const attempt = await readAttempt(ownerId, projectId, taskId, attemptId);
    if (attempt) res.json(attempt);
    else res.status(404).json(notFound);
  } catch {
    res.status(503).json({ error: "Execution attempts unavailable." });
  }
});

const body = express.json({ limit: "4kb", inflate: false });

executionAttemptsRouter.post("/", body, async (req, res) => {
  const key = idempotencyKey(req);
  const input = parseAttemptAdmission(req.body);
  if (!key || !input || req.originalUrl.includes("?")) {
    res.status(400).json({ error: "Provide an Idempotency-Key (16–128 chars) and a bounded attempt admission." });
    return;
  }
  const { ownerId, projectId, taskId } = res.locals.attemptScope;
  try {
    reply(res, await admitAttempt(ownerId, projectId, taskId, key, input), 201);
  } catch {
    res.status(503).json({ error: "Unable to record execution attempt." });
  }
});

executionAttemptsRouter.post("/:attemptId/transitions", body, async (req, res) => {
  const key = idempotencyKey(req);
  const attemptId = evidenceUuid(req.params.attemptId);
  const input = parseAttemptTransition(req.body);
  if (!key || !attemptId || !input || req.originalUrl.includes("?")) {
    res.status(400).json({ error: "Provide an Idempotency-Key (16–128 chars), attempt UUID and a bounded transition." });
    return;
  }
  const { ownerId, projectId, taskId } = res.locals.attemptScope;
  try {
    reply(res, await transitionAttempt(ownerId, projectId, taskId, attemptId, key, input), 200);
  } catch {
    res.status(503).json({ error: "Unable to record attempt transition." });
  }
});

const invalidBody: ErrorRequestHandler = (error, _req, res, _next) => {
  const status = [400, 413, 415].includes(error.status) ? error.status : 503;
  res.status(status).json({ error: "Invalid execution attempt request." });
};
executionAttemptsRouter.use(invalidBody);
