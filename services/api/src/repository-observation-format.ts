import { createHash } from "node:crypto";

const hash = /^[a-f0-9]{64}$/;
const idSegment = /^[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*$/u;
export class InvalidObservation extends Error {}

function ensure(condition: unknown): asserts condition {
  if (!condition) throw new InvalidObservation("Invalid version 1 repository observation.");
}
function fields(value: unknown, allowed: string[]): asserts value is Record<string, unknown> {
  ensure(typeof value === "object" && value !== null && !Array.isArray(value));
  ensure(Object.keys(value).every(key => allowed.includes(key)));
}
function pathSegment(value: string) {
  return value.length > 0 && value.length <= 255 && !/[<>:"|?*\\/\x00-\x1f\x7f]/.test(value)
    && !/[. ]$/.test(value) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(value);
}
function safePath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 1024 && value.split("/").every(pathSegment);
}
function line(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 262145;
}
interface Source { path: string; contentHash?: string; line?: number; endLine?: number }
function source(value: unknown, kind: "folder" | "file" | "symbol" | "import"): Source {
  const keys = ["path"];
  if (kind !== "folder") keys.push("contentHash");
  if (kind === "symbol" || kind === "import") keys.push("line");
  if (kind === "symbol") keys.push("endLine");
  fields(value, keys);
  ensure(safePath(value.path));
  const path = value.path;
  if (kind === "folder") return { path };
  ensure(typeof value.contentHash === "string" && hash.test(value.contentHash));
  const file = { path, contentHash: value.contentHash };
  if (kind === "file") return file;
  ensure(line(value.line));
  if (kind === "import") return { ...file, line: value.line };
  ensure(line(value.endLine) && value.endLine >= value.line);
  return { ...file, line: value.line, endLine: value.endLine };
}
function node(value: unknown) {
  fields(value, ["id", "kind", "label", "source"]);
  const { id, kind, label } = value;
  ensure(typeof id === "string" && typeof label === "string");
  if (kind === "repository") {
    ensure(id === "repository" && value.source === undefined && pathSegment(label));
    return { id, kind, label };
  }
  ensure(kind === "folder" || kind === "file" || kind === "symbol");
  const evidence = source(value.source, kind);
  if (kind === "symbol") {
    const prefix = "symbol:" + evidence.path + "#";
    ensure(id.startsWith(prefix));
    const names = id.slice(prefix.length).split(".");
    ensure(names.length <= 2 && names.every(name => name.length <= 255 && idSegment.test(name)) && names.at(-1) === label);
  } else {
    ensure(id === kind + ":" + evidence.path && label === evidence.path.split("/").at(-1));
  }
  return { id, kind, label, source: evidence };
}
type Node = ReturnType<typeof node>;
function edge(value: unknown, byId: Map<string, Node>) {
  fields(value, ["from", "to", "relation", "provenance", "source", "typeOnly"]);
  const { from, to, relation } = value;
  ensure(typeof from === "string" && typeof to === "string" && value.provenance === "observed");
  const parent = byId.get(from), child = byId.get(to);
  ensure(parent && child);
  if (relation === "imports") {
    ensure(parent.kind === "file" && child.kind === "file" && typeof value.typeOnly === "boolean");
    const evidence = source(value.source, "import");
    ensure(evidence.path === parent.source?.path && evidence.contentHash === parent.source.contentHash);
    return { from, to, relation, provenance: "observed", source: evidence, typeOnly: value.typeOnly };
  }
  ensure(relation === "contains" && child.source && value.typeOnly === undefined);
  const childKind = child.kind;
  ensure(childKind === "file" || childKind === "folder" || childKind === "symbol");
  const evidence = source(value.source, childKind);
  ensure(JSON.stringify(evidence) === JSON.stringify(child.source));
  const path = evidence.path;
  const parentPath = path.includes("/") ? "folder:" + path.slice(0, path.lastIndexOf("/")) : "repository";
  ensure(from === (childKind === "symbol" ? "file:" + path : parentPath));
  if (childKind === "symbol") ensure(parent.source?.contentHash === evidence.contentHash);
  return { from, to, relation, provenance: "observed", source: evidence };
}

export function parseRepositoryObservation(input: unknown) {
  fields(input, ["schemaVersion", "revision", "capturedAt", "root", "partial", "inspectedFiles", "nodes", "edges", "matches"]);
  const { revision, capturedAt, root, partial, inspectedFiles } = input;
  ensure(input.schemaVersion === 1 && typeof revision === "string" && hash.test(revision));
  ensure(typeof capturedAt === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(capturedAt)
    && Number.isFinite(Date.parse(capturedAt)) && new Date(capturedAt).toISOString() === capturedAt);
  ensure(typeof inspectedFiles === "number" && Number.isInteger(inspectedFiles) && inspectedFiles >= 0 && inspectedFiles <= 200);
  ensure(typeof root === "string" && typeof partial === "boolean");
  ensure(Array.isArray(input.nodes) && input.nodes.length > 0 && input.nodes.length <= 200);
  ensure(Array.isArray(input.edges) && input.edges.length <= 400);
  const nodes = input.nodes.map(node);
  const byId = new Map(nodes.map(item => [item.id, item]));
  ensure(byId.size === nodes.length && byId.has(root));
  const edges = input.edges.map(item => edge(item, byId));
  let matches: Node[] | undefined;
  if (input.matches !== undefined) {
    ensure(Array.isArray(input.matches) && input.matches.length <= 20);
    matches = input.matches.map(node);
    ensure(new Set(matches.map(item => item.id)).size === matches.length);
    for (const match of matches) {
      const existing = byId.get(match.id);
      ensure(!existing || JSON.stringify(existing) === JSON.stringify(match));
    }
  }
  const content = { schemaVersion: 1, revision, root, partial, inspectedFiles, nodes, edges, ...(matches && { matches }) };
  const selectionId = createHash("sha256").update(JSON.stringify(content)).digest("hex");
  return { selectionId, graph: { ...content, capturedAt } };
}
