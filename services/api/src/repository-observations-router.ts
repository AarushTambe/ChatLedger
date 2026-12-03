import express, { type ErrorRequestHandler } from "express";
import { pool } from "./db";
import { findLocalOwnerId } from "./local-owner";
import { InvalidObservation, parseRepositoryObservation } from "./repository-observation-format";
import { listObservations, readObservation, storeObservation } from "./repository-observations";

const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
export const observationRouter = express.Router({ mergeParams: true });
observationRouter.use(async (req, res, next) => {
  const { id, repositoryId } = req.params;
  if (typeof id !== "string" || !uuid.test(id) || typeof repositoryId !== "string" || !uuid.test(repositoryId)
      || req.originalUrl.includes("?")) {
    res.status(400).json({ error: "Valid project and repository UUIDs without filters are required." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    const project = ownerId ? await pool.query("SELECT 1 FROM projects WHERE user_id=$1 AND id=$2", [ownerId, id]) : undefined;
    if (!project?.rowCount) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    res.locals.ownerId = ownerId;
    res.locals.projectId = id;
    res.locals.repositoryId = repositoryId;
    next();
  } catch {
    res.status(503).json({ error: "Observation service unavailable." });
  }
});
observationRouter.post("/", express.json({ limit: "100kb", inflate: false }), async (req, res) => {
  try {
    const observation = parseRepositoryObservation(req.body);
    const { ownerId, projectId, repositoryId } = res.locals;
    const saved = await storeObservation(ownerId, projectId, repositoryId, observation);
    if (!saved) res.status(404).json({ error: "Project not found." });
    else res.json(saved);
  } catch (error) {
    if (error instanceof InvalidObservation) res.status(400).json({ error: error.message });
    else res.status(503).json({ error: "Unable to save observation." });
  }
});
observationRouter.get("/", async (_req, res) => {
  try {
    const { ownerId, projectId, repositoryId } = res.locals;
    res.json({ observations: await listObservations(ownerId, projectId, repositoryId) });
  } catch {
    res.status(503).json({ error: "Unable to list observations." });
  }
});
observationRouter.get("/:selectionId", async (req, res) => {
  if (!/^[0-9a-f]{64}$/.test(req.params.selectionId)) {
    res.status(400).json({ error: "Invalid selection ID." });
    return;
  }
  try {
    const { ownerId, projectId, repositoryId } = res.locals;
    const result = await readObservation(ownerId, projectId, repositoryId, req.params.selectionId);
    if (!result) res.status(404).json({ error: "Observation not found." });
    else res.json(result);
  } catch {
    res.status(503).json({ error: "Unable to read observation." });
  }
});
const rejectInvalidBody: ErrorRequestHandler = (error, _req, res, _next) => {
  const status = [400, 413, 415].includes(error.status) ? error.status : 503;
  res.status(status).json({ error: "Invalid observation request." });
};
observationRouter.use(rejectInvalidBody);
