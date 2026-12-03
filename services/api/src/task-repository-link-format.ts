const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const hash = /^[a-f0-9]{64}$/;

export function linkUuid(value: unknown) {
  return typeof value === "string" && uuid.test(value) ? value.toLowerCase() : undefined;
}

function selection(value: unknown) {
  return typeof value === "string" && hash.test(value) ? value : undefined;
}

export function parseLinkQuery(params: URLSearchParams) {
  if ([...params.keys()].some((key) => key !== "taskId" && key !== "selectionId") ||
      params.getAll("taskId").length !== 1 || params.getAll("selectionId").length !== 1) return;
  const taskId = linkUuid(params.get("taskId"));
  const selectionId = selection(params.get("selectionId"));
  if (taskId && selectionId) return { taskId, selectionId };
}

export function parseLinkBody(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !["taskId", "selectionId", "nodeId", "relation", "evidence"].includes(key))) return;
  const taskId = linkUuid(record.taskId);
  const selectionId = selection(record.selectionId);
  const nodeId = record.nodeId;
  const evidence = record.evidence;
  if (!taskId || !selectionId || typeof nodeId !== "string" || Buffer.byteLength(nodeId) > 1536 ||
      !/^(file|symbol):[^\x00-\x1f\x7f]+$/.test(nodeId) || record.relation !== "affects" ||
      !evidence || typeof evidence !== "object" || Array.isArray(evidence)) return;
  const { kind, note } = evidence as Record<string, unknown>;
  if (Object.keys(evidence).length !== 2 || kind !== "explicit" || typeof note !== "string" ||
      !note.trim() || note.length > 240 || /[\x00-\x1f\x7f]/.test(note)) return;
  return { taskId, selectionId, nodeId, note: note.trim() };
}

export interface ObservedLinkSource { path: string; contentHash: string; line?: number; endLine?: number }

export function linkStatus(pinned: ObservedLinkSource, comparison?: ObservedLinkSource) {
  if (!comparison) return "unobserved";
  return pinned.path === comparison.path && pinned.contentHash === comparison.contentHash &&
    pinned.line === comparison.line && pinned.endLine === comparison.endLine ? "current" : "changed";
}
