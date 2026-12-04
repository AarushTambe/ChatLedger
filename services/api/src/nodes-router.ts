import express, { type ErrorRequestHandler } from "express";
import { pool } from "./db";
import { findLocalOwnerId } from "./local-owner";
import {
  archiveNode,
  createNode,
  getNode,
  getProjectRootNode,
  getProjectTree,
  listChildNodes,
  moveNode,
  updateNode,
  type NodeLifecycleState,
  type NodeType,
  type ProjectNode,
} from "./nodes-repository";
import { getProject } from "./projects-repository";
import { evidenceUuid } from "./task-run-evidence-format";

const validNodeTypes: NodeType[] = ["folder", "subsystem", "file", "specification", "artifact"];
const validActiveStates: Exclude<NodeLifecycleState, "archived">[] = ["planned", "present", "modified", "missing"];

function formatNode(n: ProjectNode & { depth?: number }) {
  return {
    id: n.id,
    projectId: n.project_id,
    parentId: n.parent_id,
    nodeType: n.node_type,
    name: n.name,
    relativePath: n.relative_path,
    description: n.description,
    lifecycleState: n.lifecycle_state,
    sortOrder: n.sort_order,
    metadata: n.metadata,
    sourceConversationId: n.source_conversation_id,
    version: n.version,
    createdAt: n.created_at.toISOString(),
    updatedAt: n.updated_at.toISOString(),
    archivedAt: n.archived_at ? n.archived_at.toISOString() : null,
    ...(n.depth !== undefined ? { depth: n.depth } : {}),
  };
}

export const nodesRouter = express.Router({ mergeParams: true });

async function resolveNodeScope(req: express.Request, res: express.Response) {
  const projectId = evidenceUuid(req.params.id);
  if (!projectId) {
    res.status(400).json({ error: "Valid project UUID is required." });
    return undefined;
  }
  const ownerId = await findLocalOwnerId();
  const project = ownerId ? await getProject(ownerId, projectId) : null;
  if (!ownerId || !project) {
    res.status(404).json({ error: "Project not found." });
    return undefined;
  }
  return { ownerId, projectId };
}

nodesRouter.get("/tree", async (req, res) => {
  const queryStart = req.originalUrl.indexOf("?");
  const params = new URLSearchParams(queryStart === -1 ? "" : req.originalUrl.slice(queryStart + 1));
  for (const key of params.keys()) {
    if (key !== "maxDepth" && key !== "includeArchived") {
      res.status(400).json({ error: "Only maxDepth and includeArchived query parameters are supported." });
      return;
    }
  }
  const maxDepthRaw = params.get("maxDepth");
  const includeArchivedRaw = params.get("includeArchived");
  const maxDepth = maxDepthRaw === null ? 10 : Number(maxDepthRaw);
  const includeArchived = includeArchivedRaw === "true";
  if (!Number.isInteger(maxDepth) || maxDepth < 0 || maxDepth > 20 ||
      (includeArchivedRaw !== null && includeArchivedRaw !== "true" && includeArchivedRaw !== "false")) {
    res.status(400).json({ error: "Invalid tree query parameters." });
    return;
  }
  try {
    const scope = await resolveNodeScope(req, res);
    if (!scope) return;
    const all = await getProjectTree(scope.ownerId, scope.projectId, { maxDepth, includeArchived });
    const truncated = all.length > 200;
    res.json({
      schemaVersion: 1,
      projectId: scope.projectId,
      maxDepth,
      includeArchived,
      truncated,
      nodes: all.slice(0, 200).map(formatNode),
    });
  } catch {
    res.status(503).json({ error: "Unable to load project tree." });
  }
});

nodesRouter.get("/nodes/:nodeId", async (req, res) => {
  const nodeId = evidenceUuid(req.params.nodeId);
  if (!nodeId || req.originalUrl.includes("?")) {
    res.status(400).json({ error: "Valid node UUID is required without query parameters." });
    return;
  }
  try {
    const scope = await resolveNodeScope(req, res);
    if (!scope) return;
    const node = await getNode(scope.ownerId, nodeId);
    if (!node || node.project_id !== scope.projectId) {
      res.status(404).json({ error: "Node not found." });
      return;
    }
    res.json({ schemaVersion: 1, node: formatNode(node) });
  } catch {
    res.status(503).json({ error: "Unable to read node." });
  }
});

nodesRouter.get("/nodes/:nodeId/children", async (req, res) => {
  const nodeId = evidenceUuid(req.params.nodeId);
  const queryStart = req.originalUrl.indexOf("?");
  const params = new URLSearchParams(queryStart === -1 ? "" : req.originalUrl.slice(queryStart + 1));
  const includeArchived = params.get("includeArchived") === "true";
  if (!nodeId || [...params.keys()].some((k) => k !== "includeArchived")) {
    res.status(400).json({ error: "Valid node UUID is required." });
    return;
  }
  try {
    const scope = await resolveNodeScope(req, res);
    if (!scope) return;
    const parent = await getNode(scope.ownerId, nodeId);
    if (!parent || parent.project_id !== scope.projectId) {
      res.status(404).json({ error: "Node not found." });
      return;
    }
    const children = await listChildNodes(scope.ownerId, scope.projectId, nodeId, includeArchived);
    const truncated = children.length > 100;
    res.json({ schemaVersion: 1, parentId: nodeId, truncated, children: children.slice(0, 100).map(formatNode) });
  } catch {
    res.status(503).json({ error: "Unable to list child nodes." });
  }
});

nodesRouter.post("/nodes", express.json({ limit: "16kb", inflate: false }), async (req, res) => {
  const {
    parentId,
    nodeType,
    name,
    relativePath,
    description,
    lifecycleState,
    sortOrder,
    metadata,
    sourceConversationId,
  } = req.body ?? {};
  if (!validNodeTypes.includes(nodeType) || typeof name !== "string" || !name.trim() || name.trim().length > 160) {
    res.status(400).json({ error: "Valid nodeType and non-empty name (<=160 chars) are required." });
    return;
  }
  if (parentId !== undefined && !evidenceUuid(parentId)) {
    res.status(400).json({ error: "parentId must be a valid UUID." });
    return;
  }
  const resolvedSourceConversationId =
    sourceConversationId === undefined || sourceConversationId === null ? null : evidenceUuid(sourceConversationId);
  if (sourceConversationId !== undefined && sourceConversationId !== null && !resolvedSourceConversationId) {
    res.status(400).json({ error: "sourceConversationId must be a valid UUID or null." });
    return;
  }
  if (lifecycleState !== undefined && !validActiveStates.includes(lifecycleState)) {
    res.status(400).json({ error: "Invalid initial lifecycleState." });
    return;
  }
  if (relativePath !== undefined && relativePath !== null && (typeof relativePath !== "string" || relativePath.length > 400)) {
    res.status(400).json({ error: "relativePath must be null or string <= 400 chars." });
    return;
  }
  if (sortOrder !== undefined && !Number.isInteger(sortOrder)) {
    res.status(400).json({ error: "sortOrder must be an integer." });
    return;
  }
  if (metadata !== undefined && (!metadata || typeof metadata !== "object" || Array.isArray(metadata))) {
    res.status(400).json({ error: "metadata must be a plain object." });
    return;
  }
  try {
    const scope = await resolveNodeScope(req, res);
    if (!scope) return;
    const resolvedParentId = parentId === undefined ? (await getProjectRootNode(scope.ownerId, scope.projectId))?.id : evidenceUuid(parentId);
    if (!resolvedParentId) {
      res.status(404).json({ error: "Parent node not found." });
      return;
    }
    if (resolvedSourceConversationId) {
      const convCheck = await pool.query(
        "SELECT 1 FROM projects_conversations WHERE user_id = $1 AND project_id = $2 AND conversation_id = $3",
        [scope.ownerId, scope.projectId, resolvedSourceConversationId],
      );
      if (convCheck.rowCount === 0) {
        res.status(404).json({ error: "Source conversation not found in this project." });
        return;
      }
    }
    const node = await createNode({
      userId: scope.ownerId,
      projectId: scope.projectId,
      parentId: resolvedParentId,
      nodeType,
      name,
      relativePath: relativePath ?? null,
      description: typeof description === "string" ? description : null,
      lifecycleState,
      sortOrder,
      metadata,
      sourceConversationId: resolvedSourceConversationId,
    });
    res.status(201).json({ schemaVersion: 1, node: formatNode(node) });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    if (msg.includes("Parent node not found") || msg.includes("Source conversation not found")) {
      res.status(404).json({ error: msg });
    }
    else if (msg.includes("duplicate key") || msg.includes("archived")) res.status(409).json({ error: msg });
    else res.status(503).json({ error: "Unable to create node." });
  }
});

nodesRouter.patch("/nodes/:nodeId", express.json({ limit: "16kb", inflate: false }), async (req, res) => {
  const nodeId = evidenceUuid(req.params.nodeId);
  const { expectedVersion, name, nodeType, relativePath, description, lifecycleState, sortOrder, metadata, sourceConversationId } = req.body ?? {};
  if (!nodeId || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
    res.status(400).json({ error: "Valid node UUID and positive integer expectedVersion are required." });
    return;
  }
  if (nodeType !== undefined && !validNodeTypes.includes(nodeType)) {
    res.status(400).json({ error: "Invalid nodeType." });
    return;
  }
  if (lifecycleState !== undefined && !validActiveStates.includes(lifecycleState)) {
    res.status(400).json({ error: "Invalid lifecycleState." });
    return;
  }
  const resolvedSourceConversationId =
    sourceConversationId === undefined
      ? undefined
      : sourceConversationId === null
        ? null
        : evidenceUuid(sourceConversationId);
  if (sourceConversationId !== undefined && sourceConversationId !== null && !resolvedSourceConversationId) {
    res.status(400).json({ error: "sourceConversationId must be a valid UUID or null." });
    return;
  }
  try {
    const scope = await resolveNodeScope(req, res);
    if (!scope) return;
    const existing = await getNode(scope.ownerId, nodeId);
    if (!existing || existing.project_id !== scope.projectId) {
      res.status(404).json({ error: "Node not found." });
      return;
    }
    const updated = await updateNode({
      userId: scope.ownerId,
      nodeId,
      expectedVersion,
      name,
      nodeType,
      relativePath,
      description,
      lifecycleState,
      sortOrder,
      metadata,
      sourceConversationId: resolvedSourceConversationId,
    });
    res.json({ schemaVersion: 1, node: formatNode(updated) });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    if (msg.includes("not found")) res.status(404).json({ error: "Node not found." });
    else if (msg.includes("conflict") || msg.includes("duplicate key") || msg.includes("archived") || msg.includes("root node")) {
      res.status(409).json({ error: msg });
    } else res.status(503).json({ error: "Unable to update node." });
  }
});

nodesRouter.post("/nodes/:nodeId/move", express.json({ limit: "4kb", inflate: false }), async (req, res) => {
  const nodeId = evidenceUuid(req.params.nodeId);
  const { expectedVersion, newParentId, newSortOrder } = req.body ?? {};
  const targetParentId = evidenceUuid(newParentId);
  if (!nodeId || !targetParentId || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
    res.status(400).json({ error: "Valid nodeId, newParentId, and expectedVersion are required." });
    return;
  }
  try {
    const scope = await resolveNodeScope(req, res);
    if (!scope) return;
    const existing = await getNode(scope.ownerId, nodeId);
    if (!existing || existing.project_id !== scope.projectId) {
      res.status(404).json({ error: "Node not found." });
      return;
    }
    const moved = await moveNode({ userId: scope.ownerId, nodeId, expectedVersion, newParentId: targetParentId, newSortOrder });
    res.json({ schemaVersion: 1, node: formatNode(moved) });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    if (msg.includes("not found")) res.status(404).json({ error: msg });
    else if (msg.includes("conflict") || msg.includes("cycle") || msg.includes("different project") || msg.includes("archived") || msg.includes("root")) {
      res.status(409).json({ error: msg });
    } else res.status(503).json({ error: "Unable to move node." });
  }
});

nodesRouter.post("/nodes/:nodeId/archive", express.json({ limit: "2kb", inflate: false }), async (req, res) => {
  const nodeId = evidenceUuid(req.params.nodeId);
  const { expectedVersion } = req.body ?? {};
  if (!nodeId || !Number.isInteger(expectedVersion) || expectedVersion < 1) {
    res.status(400).json({ error: "Valid nodeId and expectedVersion are required." });
    return;
  }
  try {
    const scope = await resolveNodeScope(req, res);
    if (!scope) return;
    const existing = await getNode(scope.ownerId, nodeId);
    if (!existing || existing.project_id !== scope.projectId) {
      res.status(404).json({ error: "Node not found." });
      return;
    }
    const archived = await archiveNode(scope.ownerId, nodeId, expectedVersion);
    res.json({ schemaVersion: 1, node: formatNode(archived) });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    if (msg.includes("not found")) res.status(404).json({ error: "Node not found." });
    else if (msg.includes("conflict") || msg.includes("root")) res.status(409).json({ error: msg });
    else res.status(503).json({ error: "Unable to archive node." });
  }
});

const invalidBody: ErrorRequestHandler = (error, _req, res, _next) => {
  const status = [400, 413, 415].includes(error.status) ? error.status : 503;
  res.status(status).json({ error: "Invalid hierarchy request." });
};
nodesRouter.use(invalidBody);
