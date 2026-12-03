import express, { type ErrorRequestHandler } from "express";
import { findLocalOwnerId } from "./local-owner";
import { createProjectIdempotent, getProject, listProjects, updateProject } from "./projects-repository";
import { evidenceUuid } from "./task-run-evidence-format";

const idempotencyPattern = /^[A-Za-z0-9_-]{16,128}$/;

function formatProject(p: { id: string; user_id: string; name: string; description: string | null; created_at: Date; updated_at: Date }) {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    createdAt: p.created_at.toISOString(),
    updatedAt: p.updated_at.toISOString(),
  };
}

export const projectsRouter = express.Router();

projectsRouter.get("/", async (req, res) => {
  const queryStart = req.originalUrl.indexOf("?");
  const params = new URLSearchParams(queryStart === -1 ? "" : req.originalUrl.slice(queryStart + 1));
  for (const key of params.keys()) {
    if (key !== "limit" && key !== "offset") {
      res.status(400).json({ error: "Only limit and offset query parameters are supported." });
      return;
    }
  }
  const limitRaw = params.get("limit");
  const offsetRaw = params.get("offset");
  const limit = limitRaw === null ? 20 : Number(limitRaw);
  const offset = offsetRaw === null ? 0 : Number(offsetRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50 || !Number.isInteger(offset) || offset < 0) {
    res.status(400).json({ error: "Invalid pagination parameters." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    if (!ownerId) {
      res.json({ schemaVersion: 1, items: [], total: 0, hasMore: false, nextOffset: null });
      return;
    }
    const all = await listProjects(ownerId);
    const items = all.slice(offset, offset + limit).map(formatProject);
    const hasMore = offset + items.length < all.length;
    res.json({
      schemaVersion: 1,
      items,
      total: all.length,
      hasMore,
      nextOffset: hasMore ? offset + items.length : null,
    });
  } catch {
    res.status(503).json({ error: "Unable to list projects." });
  }
});

projectsRouter.post("/", express.json({ limit: "8kb", inflate: false }), async (req, res) => {
  const { name, description } = req.body ?? {};
  const keyHeaders = req.headersDistinct["idempotency-key"];
  const key = keyHeaders?.length === 1 ? keyHeaders[0] : undefined;
  if (keyHeaders && (!key || !idempotencyPattern.test(key))) {
    res.status(400).json({ error: "Idempotency-Key must be 16–128 [A-Za-z0-9_-] characters." });
    return;
  }
  if (typeof name !== "string" || !name.trim() || name.trim().length > 160) {
    res.status(400).json({ error: "A non-empty project name (<= 160 chars) is required." });
    return;
  }
  if (description !== undefined && description !== null && (typeof description !== "string" || description.length > 2000)) {
    res.status(400).json({ error: "Description must be null or a string <= 2000 chars." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    if (!ownerId) {
      res.status(503).json({ error: "Configured owner is missing.", code: "OWNER_MISSING" });
      return;
    }
    const result = await createProjectIdempotent(ownerId, name, description ?? null, key);
    if (result.state === "conflict") {
      res.status(409).json({ error: "Idempotency-Key conflict." });
      return;
    }
    res.status(result.state === "created" ? 201 : 200).json({
      schemaVersion: 1,
      project: formatProject(result.project),
    });
  } catch (error) {
    if (error instanceof Error && error.message.includes("duplicate key")) {
      res.status(409).json({ error: "A project with that name already exists." });
      return;
    }
    res.status(503).json({ error: "Unable to create project." });
  }
});

projectsRouter.get("/:id", async (req, res) => {
  const projectId = evidenceUuid(req.params.id);
  if (!projectId || req.originalUrl.includes("?")) {
    res.status(400).json({ error: "Valid project UUID is required without query parameters." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    const project = ownerId ? await getProject(ownerId, projectId) : null;
    if (!project) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    res.json({ schemaVersion: 1, project: formatProject(project) });
  } catch {
    res.status(503).json({ error: "Project unavailable." });
  }
});

projectsRouter.patch("/:id", express.json({ limit: "8kb", inflate: false }), async (req, res) => {
  const projectId = evidenceUuid(req.params.id);
  const { name, description } = req.body ?? {};
  if (!projectId) {
    res.status(400).json({ error: "Valid project UUID is required." });
    return;
  }
  if (name === undefined && description === undefined) {
    res.status(400).json({ error: "Provide name or description to update." });
    return;
  }
  if (name !== undefined && (typeof name !== "string" || !name.trim() || name.trim().length > 160)) {
    res.status(400).json({ error: "Project name must be a non-empty string <= 160 chars." });
    return;
  }
  if (description !== undefined && description !== null && (typeof description !== "string" || description.length > 2000)) {
    res.status(400).json({ error: "Description must be null or a string <= 2000 chars." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    const updated = ownerId ? await updateProject(ownerId, projectId, { name, description }) : null;
    if (!updated) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    res.json({ schemaVersion: 1, project: formatProject(updated) });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    if (msg.includes("duplicate key")) {
      res.status(409).json({ error: "A project with that name already exists." });
      return;
    }
    res.status(503).json({ error: "Unable to update project." });
  }
});

const invalidBody: ErrorRequestHandler = (error, _req, res, _next) => {
  const status = [400, 413, 415].includes(error.status) ? error.status : 503;
  res.status(status).json({ error: "Invalid project request." });
};
projectsRouter.use(invalidBody);
