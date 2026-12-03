import type { readProjectGraph } from "./project-graph";

type Graph = NonNullable<Awaited<ReturnType<typeof readProjectGraph>>>;

export function parsePathQuery(params: URLSearchParams) {
  const keys = ["from", "to", "relation", "depth"];
  if ([...params.keys()].some((key) => !keys.includes(key) || params.getAll(key).length !== 1)) return;
  const from = params.get("from") ?? "";
  const to = params.get("to") ?? "";
  const node = /^(?:project|node|task):[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const relation = params.get("relation") ?? "all";
  const depth = params.get("depth") ?? "6";
  if (!node.test(from) || !node.test(to) || !["contains", "depends_on", "all"].includes(relation) ||
      !/^[1-8]$/.test(depth)) return;
  return { from, to, relation, depth: Number(depth) };
}

export function shortestGraphPath(graph: Graph, query: NonNullable<ReturnType<typeof parsePathQuery>>) {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  if (!nodes.has(query.from) || !nodes.has(query.to)) return;
  const outgoing = new Map<string, Graph["edges"]>();
  for (const edge of graph.edges) {
    if (query.relation !== "all" && edge.relation !== query.relation) continue;
    const list = outgoing.get(edge.from) ?? [];
    list.push(edge);
    outgoing.set(edge.from, list);
  }
  const previous = new Map<string, Graph["edges"][number]>();
  const queue = [{ id: query.from, depth: 0 }];
  for (const step of queue) {
    if (step.id === query.to) break;
    if (step.depth >= query.depth) continue;
    for (const edge of outgoing.get(step.id) ?? []) {
      if (edge.to === query.from || previous.has(edge.to)) continue;
      previous.set(edge.to, edge);
      queue.push({ id: edge.to, depth: step.depth + 1 });
    }
  }
  const found = query.from === query.to || previous.has(query.to);
  const edges: Graph["edges"] = [];
  if (found) {
    let cursor = query.to;
    while (cursor !== query.from) {
      const edge = previous.get(cursor)!;
      edges.push(edge);
      cursor = edge.from;
    }
    edges.reverse();
  }
  return { schemaVersion: 1, projectId: graph.projectId, revision: graph.revision, partial: graph.partial,
    query, found, edges, nodes: found ? [query.from, ...edges.map((edge) => edge.to)].map((id) => nodes.get(id)!) : [] };
}
