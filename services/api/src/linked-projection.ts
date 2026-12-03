import type { RequestHandler } from "express";
import { findLocalOwnerId } from "./local-owner";
import { readProjectGraph } from "./project-graph";
import { readObservation } from "./repository-observations";
import { parseRepositoryObservation } from "./repository-observation-format";
import { readTaskRepositoryLinks } from "./task-repository-links";
import { evidenceUuid } from "./task-run-evidence-format";

export const linkedProjection: RequestHandler = async (req, res) => {
  const projectId = evidenceUuid(req.params.projectId);
  const taskId = evidenceUuid(req.params.taskId);
  const repositoryId = evidenceUuid(req.params.repositoryId);
  const query = new URLSearchParams(req.originalUrl.split("?").slice(1).join("?"));
  const selectionId = query.get("selectionId");
  if (!projectId || !taskId || !repositoryId || [...query].length !== 1 ||
      !selectionId || !/^[a-f0-9]{64}$/.test(selectionId)) {
    res.status(400).json({ error: "Valid project, task, repository and selection identifiers are required." });
    return;
  }
  try {
    const ownerId = await findLocalOwnerId();
    const links = ownerId && await readTaskRepositoryLinks(ownerId, projectId, repositoryId, taskId, selectionId);
    if (!ownerId || !links) {
      res.status(404).json({ error: "Graph selection not found." });
      return;
    }
    const [canonical, observation] = await Promise.all([
      readProjectGraph(ownerId, projectId), readObservation(ownerId, projectId, repositoryId, selectionId),
    ]);
    if (!canonical || !observation) {
      res.status(404).json({ error: "Graph selection not found." });
      return;
    }
    const validated = parseRepositoryObservation(observation.graph);
    const repository = validated.graph;
    if (validated.selectionId !== selectionId || repository.revision !== links.sourceRevision) {
      throw new Error("Projection revision mismatch.");
    }
    const from = `task:${taskId}`;
    const taskVisible = canonical.nodes.some((node) => node.id === from);
    const observed = new Set(repository.nodes.map((node) => node.id));
    const edges = links.links.filter((link) => taskVisible && link.status === "current" && observed.has(link.nodeId))
      .map((link) => ({
        from, to: link.nodeId, relation: "affects", provenance: "declared",
        source: { table: "task_repository_links", id: link.id },
        pinned: link.pinned, comparisonRevision: links.sourceRevision,
      }));
    const body = JSON.stringify({
      schemaVersion: 1, projectId, taskId, repositoryId, selectionId, canonical, repository, edges,
      omissions: {
        canonicalPartial: canonical.partial, repositoryPartial: repository.partial, linksPartial: links.partial,
        taskOutsideSelection: !taskVisible,
        changedLinks: links.links.filter((link) => link.status === "changed").length,
        unobservedLinks: links.links.filter((link) => link.status === "unobserved").length,
      },
    });
    if (Buffer.byteLength(body) > 256 * 1024) res.status(413).json({ error: "Combined projection exceeds the response limit." });
    else res.type("application/json").send(body);
  } catch {
    res.status(503).json({ error: "Graph projection unavailable." });
  }
};
