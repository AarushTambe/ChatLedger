import express, { type ErrorRequestHandler } from "express";
import { findLocalOwnerId } from "./local-owner";
import { linkUuid, parseLinkBody, parseLinkQuery } from "./task-repository-link-format";
import { createTaskRepositoryLink, readTaskRepositoryLinks } from "./task-repository-links";

export const taskRepositoryLinksRouter = express.Router({ mergeParams: true });
taskRepositoryLinksRouter.use(async (req, res, next) => {
  const projectId = linkUuid(req.params.id);
  const repositoryId = linkUuid(req.params.repositoryId);
  if (!projectId || !repositoryId) {
    res.status(400).json({ error: "Valid project and repository UUIDs are required." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    if (!ownerId) {
      res.status(404).json({ error: "Task or repository observation not found." });
      return;
    }
    res.locals.ownerId = ownerId;
    res.locals.projectId = projectId;
    res.locals.repositoryId = repositoryId;
    next();
  } catch {
    res.status(503).json({ error: "Repository links unavailable." });
  }
});

taskRepositoryLinksRouter.get("/", async (req, res) => {
  const parameters = new URLSearchParams(req.originalUrl.split("?").slice(1).join("?"));
  const filter = parseLinkQuery(parameters);
  if (!filter) {
    res.status(400).json({ error: "One task ID and one comparison selection ID are required." });
    return;
  }
  const { ownerId, projectId, repositoryId } = res.locals;
  try {
    const result = await readTaskRepositoryLinks(ownerId, projectId, repositoryId, filter.taskId, filter.selectionId);
    if (!result) {
      res.status(404).json({ error: "Task or repository observation not found." });
      return;
    }
    const body = JSON.stringify(result);
    if (Buffer.byteLength(body) > 192 * 1024) res.status(413).json({ error: "Repository links exceed the response limit." });
    else res.type("application/json").send(body);
  } catch {
    res.status(503).json({ error: "Repository links unavailable." });
  }
});

taskRepositoryLinksRouter.post("/", express.json({ limit: "8kb", inflate: false }), async (req, res) => {
  const input = parseLinkBody(req.body);
  if (!input || req.originalUrl.includes("?")) {
    res.status(400).json({ error: "Provide a versioned observation node and explicit link evidence." });
    return;
  }
  const { ownerId, projectId, repositoryId } = res.locals;
  try {
    const result = await createTaskRepositoryLink(ownerId, projectId, repositoryId, input);
    if (result.state === "missing") res.status(404).json({ error: "Task or repository observation not found." });
    else if (result.state === "conflict") res.status(409).json({ error: "This link already has different evidence." });
    else res.json(result.receipt);
  } catch {
    res.status(503).json({ error: "Unable to save repository link." });
  }
});

const invalidBody: ErrorRequestHandler = (error, _req, res, _next) => {
  const status = [400, 413, 415].includes(error.status) ? error.status : 503;
  res.status(status).json({ error: "Invalid repository link request." });
};
taskRepositoryLinksRouter.use(invalidBody);
