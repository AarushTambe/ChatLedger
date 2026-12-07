"use strict";

const SVG_NS = "http://www.w3.org/2000/svg";
const element = (id) => document.getElementById(id);
const svg = element("map-2d");
const canvas = element("map");
const context = canvas.getContext ? canvas.getContext("2d") : null;
const status = element("status");
const labels = new Map();

let graph;
let selected;
let viewMode = "2d";
let collapsedIds = new Set();
let loadedDecisions = [];
let projected = [];
let coordinates = new Map();
let layout2d = { positions: new Map(), visibleIds: new Set(), childrenMap: new Map(), parentMap: new Map() };
let view2d = { x: 24, y: 24, scale: 1 };
let pan2dGesture;
let loadController;
let detailController;
let pollDetailController;
let treeController;
let searchController;
let yaw = 0.35;
let pitch = 0.2;
let zoom = 1;
let panX = 0;
let panY = 0;
let gesture;
let activeSession;
let pollTimer;
let activityInFlight = false;
let pendingManualRefresh = false;
let seenActivityIds = new Set();
let activityItems = [];
let lastDecisionsJson = "";
let lastConversationsJson = "";
let decisionsPagination = { hasMore: false, nextOffset: null };
let conversationsPagination = { hasMore: false, nextOffset: null };
let searchPagination = { query: "", nextOffset: null, totalMatches: 0, items: [] };

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

function visibleEdges() {
  if (!graph) return [];
  const relation = element("relation").value;
  return graph.edges.filter((edge) => !relation || edge.relation === relation);
}

function matchesFilter(node) {
  const kind = element("filter-kind").value;
  const taskStatus = element("filter-status").value;
  if (kind && node.kind !== kind) return false;
  if (taskStatus && (node.kind !== "task" || node.status !== taskStatus)) return false;
  return true;
}

function computeHierarchyMaps() {
  const childrenMap = new Map();
  const parentMap = new Map();
  for (const edge of graph.edges) {
    if (edge.relation === "contains" && labels.has(edge.from) && labels.has(edge.to)) {
      const list = childrenMap.get(edge.from) ?? [];
      list.push(edge.to);
      childrenMap.set(edge.from, list);
      if (!parentMap.has(edge.to)) parentMap.set(edge.to, edge.from);
    }
  }
  return { childrenMap, parentMap };
}

function compute2DLayout() {
  if (!graph) return;
  const { childrenMap, parentMap } = computeHierarchyMaps();
  const rootId = (graph.roots && graph.roots[0]) || graph.root;
  const positions = new Map();
  const visibleIds = new Set();
  const visited = new Set();

  const cardW = 200;
  const cardH = 44;
  const colGap = 250;
  const rowGap = 58;

  const filterActive = Boolean(element("filter-kind").value || element("filter-status").value);
  const matchingIds = new Set();
  if (filterActive) {
    for (const n of graph.nodes) {
      if (matchesFilter(n)) {
        matchingIds.add(n.id);
        let cur = n.id;
        while (parentMap.has(cur)) {
          cur = parentMap.get(cur);
          matchingIds.add(cur);
        }
      }
    }
    if (rootId) matchingIds.add(rootId);
  }

  function markCollapsedSubtree(id) {
    for (const cid of childrenMap.get(id) ?? []) {
      if (!visited.has(cid)) {
        visited.add(cid);
        markCollapsedSubtree(cid);
      }
    }
  }

  function getVisibleChildren(id) {
    if (collapsedIds.has(id) && !filterActive) {
      markCollapsedSubtree(id);
      return [];
    }
    const kids = (childrenMap.get(id) ?? []).filter((cid) => !visited.has(cid) && (!filterActive || matchingIds.has(cid)));
    return kids;
  }

  let nextRow = 0;
  function place(id, depth) {
    if (visited.has(id) || !labels.has(id)) return null;
    visited.add(id);
    visibleIds.add(id);
    const kids = getVisibleChildren(id);
    if (!kids.length) {
      const y = nextRow * rowGap;
      nextRow += 1;
      positions.set(id, { x: depth * colGap, y, w: cardW, h: cardH });
      return y;
    }
    const childYs = [];
    for (const cid of kids) {
      const cy = place(cid, depth + 1);
      if (cy !== null) childYs.push(cy);
    }
    const y = childYs.length ? (childYs[0] + childYs[childYs.length - 1]) / 2 : nextRow++ * rowGap;
    positions.set(id, { x: depth * colGap, y, w: cardW, h: cardH });
    return y;
  }

  if (rootId && labels.has(rootId)) place(rootId, 0);
  if (graph.roots) {
    for (const r of graph.roots) {
      if (!visited.has(r) && labels.has(r)) place(r, 0);
    }
  }
  for (const n of graph.nodes) {
    if (!visited.has(n.id) && (!filterActive || matchingIds.has(n.id))) {
      place(n.id, 1);
    }
  }

  layout2d = { positions, visibleIds, childrenMap, parentMap };
}

function getTracedSets(edges) {
  const direction = element("impact").value;
  const impacted = new Set(selected ? [selected] : []);
  const traced = new Set();
  if (direction && selected) {
    const queue = [selected];
    for (const id of queue) {
      for (const edge of edges) {
        const [from, to] = direction === "incoming" ? [edge.to, edge.from] : [edge.from, edge.to];
        if (from !== id) continue;
        traced.add(edge);
        if (!impacted.has(to)) {
          impacted.add(to);
          queue.push(to);
        }
      }
    }
  }
  return { impacted, traced };
}

function render2D() {
  svg.replaceChildren();
  if (!graph) return;
  compute2DLayout();
  const { positions, visibleIds, childrenMap } = layout2d;
  const edges = visibleEdges();
  const { impacted, traced } = getTracedSets(edges);

  const viewport = svgEl("g", {
    id: "viewport-2d",
    transform: `translate(${view2d.x}, ${view2d.y}) scale(${view2d.scale})`,
  });
  const edgeLayer = svgEl("g");
  const nodeLayer = svgEl("g");

  for (const edge of edges) {
    if (!visibleIds.has(edge.from) || !visibleIds.has(edge.to)) continue;
    const p1 = positions.get(edge.from);
    const p2 = positions.get(edge.to);
    if (!p1 || !p2) continue;
    const x1 = p1.x + p1.w;
    const y1 = p1.y + p1.h / 2;
    const x2 = p2.x;
    const y2 = p2.y + p2.h / 2;
    const dx = Math.max(24, Math.abs(x2 - x1) * 0.45);
    const d = edge.relation === "contains"
      ? `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
      : `M ${p1.x + p1.w / 2} ${p1.y + p1.h} Q ${(p1.x + p2.x) / 2} ${Math.max(y1, y2) + 32}, ${p2.x + p2.w / 2} ${p2.y + p2.h}`;
    const cls = `edge-line rel-${edge.relation}${traced.has(edge) ? " traced" : ""}`;
    edgeLayer.append(svgEl("path", { d, class: cls }));
  }

  for (const id of visibleIds) {
    const node = labels.get(id);
    const pos = positions.get(id);
    if (!node || !pos) continue;
    const kids = childrenMap.get(id) ?? [];
    const cls = [
      "node-card",
      `kind-${node.kind}`,
      node.status ? `status-${node.status.replace(/\s+/g, "-")}` : "",
      id === selected ? "selected" : "",
      impacted.has(id) && id !== selected ? "impacted" : "",
    ].filter(Boolean).join(" ");

    const group = svgEl("g", { class: cls, transform: `translate(${pos.x}, ${pos.y})`, "data-node-id": id });
    const rect = svgEl("rect", { width: pos.w, height: pos.h });
    rect.style.cursor = "pointer";
    rect.addEventListener("click", (ev) => {
      ev.stopPropagation();
      select(id);
    });
    const title = svgEl("text", { x: 10, y: 18 });
    const rawLabel = String(node.label ?? id);
    title.textContent = rawLabel.length > 25 ? rawLabel.slice(0, 24) + "…" : rawLabel;
    const sub = svgEl("text", { x: 10, y: 34, class: "sub" });
    sub.textContent = node.status ? `${node.kind} · ${node.status}` : node.kind;
    group.append(rect, title, sub);

    if (kids.length > 0) {
      const isCollapsed = collapsedIds.has(id);
      const toggle = svgEl("g", { class: "toggle-btn", transform: `translate(${pos.w}, ${pos.h / 2})` });
      toggle.append(svgEl("circle", { r: 9 }));
      const glyph = svgEl("text", { x: 0, y: 0 });
      glyph.textContent = isCollapsed ? `+${kids.length}` : "−";
      toggle.append(glyph);
      toggle.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (collapsedIds.has(id)) collapsedIds.delete(id);
        else collapsedIds.add(id);
        render2D();
        updateTable();
      });
      group.append(toggle);
    }
    nodeLayer.append(group);
  }

  viewport.append(edgeLayer, nodeLayer);
  svg.append(viewport);
}

function fit2DView() {
  if (!graph || !layout2d.positions.size) return;
  const rect = svg.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pos of layout2d.positions.values()) {
    minX = Math.min(minX, pos.x);
    minY = Math.min(minY, pos.y);
    maxX = Math.max(maxX, pos.x + pos.w + 20);
    maxY = Math.max(maxY, pos.y + pos.h);
  }
  const contentW = Math.max(100, maxX - minX);
  const contentH = Math.max(80, maxY - minY);
  const scale = Math.min(1.15, Math.max(0.55, Math.min((rect.width - 48) / contentW, (rect.height - 48) / contentH)));
  view2d = {
    scale,
    x: Math.round((rect.width - contentW * scale) / 2 - minX * scale),
    y: Math.round((rect.height - contentH * scale) / 2 - minY * scale),
  };
  render2D();
}

function layout3D() {
  const children = new Map();
  for (const edge of graph.edges) {
    if (edge.relation === "contains") {
      const list = children.get(edge.from) ?? [];
      list.push(edge.to);
      children.set(edge.from, list);
    }
  }
  const levels = [graph.roots ?? [graph.root]];
  const seen = new Set(levels[0]);
  for (const level of levels) {
    const next = [];
    for (const parent of level) {
      for (const child of children.get(parent) ?? []) {
        if (!seen.has(child)) {
          seen.add(child);
          next.push(child);
        }
      }
    }
    if (next.length) levels.push(next);
  }
  const disconnected = graph.nodes.filter(({ id }) => !seen.has(id)).map(({ id }) => id);
  if (disconnected.length) levels.push(disconnected);
  coordinates = new Map();
  levels.forEach((level, depth) => level.forEach((id, index) => {
    const angle = (index * Math.PI * 2 / level.length) + depth * 0.46;
    const radius = depth || level.length > 1 ? 1.45 + Math.min(level.length, 32) * 0.10 + depth * 0.35 : 0;
    coordinates.set(id, {
      x: radius * Math.cos(angle),
      y: depth * 0.9 - (levels.length - 1) * 0.42,
      z: radius * Math.sin(angle),
    });
  }));
  const extent = Math.max(5, ...[...coordinates.values()].map(({ x, y, z }) => Math.hypot(x, y, z)));
  const fit = 5 / extent;
  for (const point of coordinates.values()) {
    point.x *= fit;
    point.y *= fit;
    point.z *= fit;
  }
}

function draw3D() {
  if (!context) return;
  const { width, height } = canvas.getBoundingClientRect();
  if (!width || !height) return;
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  context.scale(ratio, ratio);
  if (!graph) return;
  const scale = Math.min(width, height) * 0.11 * zoom;
  projected = graph.nodes
    .filter((node) => matchesFilter(node) || node.id === graph.root)
    .map((node) => {
      const pt = coordinates.get(node.id) ?? { x: 0, y: 0, z: 0 };
      const rotatedX = pt.x * Math.cos(yaw) - pt.z * Math.sin(yaw);
      const rotatedZ = pt.x * Math.sin(yaw) + pt.z * Math.cos(yaw);
      const viewY = pt.y * Math.cos(pitch) - rotatedZ * Math.sin(pitch);
      const depth = pt.y * Math.sin(pitch) + rotatedZ * Math.cos(pitch);
      const perspective = 14 / (14 - depth);
      return {
        node,
        x: width / 2 + rotatedX * scale * perspective + panX,
        y: height / 2 + viewY * scale * perspective + panY,
        depth,
        radius: 5 * perspective,
      };
    }).sort((a, b) => a.depth - b.depth);
  const points = new Map(projected.map((point) => [point.node.id, point]));
  const edges = visibleEdges();
  const { impacted, traced } = getTracedSets(edges);
  for (const edge of edges) {
    const from = points.get(edge.from);
    const to = points.get(edge.to);
    if (!from || !to) continue;
    const angle = Math.atan2(to.y - from.y, to.x - from.x);
    const x = to.x - Math.cos(angle) * (to.radius + 3);
    const y = to.y - Math.sin(angle) * (to.radius + 3);
    context.strokeStyle = traced.has(edge) ? "#f7cb73" : edge.relation === "contains" ? "#526e91" : "#ae8bd4";
    context.beginPath();
    context.moveTo(from.x, from.y);
    context.lineTo(x, y);
    context.lineTo(x - Math.cos(angle - 0.45) * 5, y - Math.sin(angle - 0.45) * 5);
    context.moveTo(x, y);
    context.lineTo(x - Math.cos(angle + 0.45) * 5, y - Math.sin(angle + 0.45) * 5);
    context.stroke();
  }
  context.font = "12px system-ui";
  for (const point of projected) {
    context.fillStyle = point.node.id === selected || impacted.has(point.node.id)
      ? "#f7cb73"
      : point.node.kind === "task" ? "#79dbca" : "#9bbcf5";
    context.beginPath();
    context.arc(point.x, point.y, point.radius, 0, Math.PI * 2);
    context.fill();
    if (point.node.id === selected || point.node.id === graph.root || (zoom >= 1.5 && projected.length <= 45)) {
      context.fillText(point.node.label, point.x + 9, point.y - 7);
    }
  }
}

function drawActiveView() {
  if (viewMode === "2d") render2D();
  else draw3D();
}

function updateBreadcrumb(id) {
  const container = element("breadcrumb");
  container.replaceChildren();
  if (!graph || !id) return;
  const trail = [];
  let cur = id;
  const seen = new Set();
  while (cur && !seen.has(cur) && labels.has(cur)) {
    seen.add(cur);
    trail.unshift(cur);
    cur = layout2d.parentMap.get(cur);
  }
  trail.forEach((nodeId, idx) => {
    if (idx > 0) {
      const sep = document.createElement("span");
      sep.textContent = "›";
      container.append(sep);
    }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = labels.get(nodeId).label;
    if (nodeId === id) btn.setAttribute("aria-pressed", "true");
    btn.addEventListener("click", () => select(nodeId));
    container.append(btn);
  });
}

function navigateToGraphEntity(targetId) {
  if (!graph || !targetId) return false;
  if (!labels.has(targetId)) return false;
  let cur = targetId;
  const seen = new Set();
  while (layout2d.parentMap.has(cur) && !seen.has(cur)) {
    seen.add(cur);
    cur = layout2d.parentMap.get(cur);
    collapsedIds.delete(cur);
  }
  select(targetId);
  return true;
}

function appendNavButton(container, label, targetId, fallbackTaskId) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "nav-chip";
  btn.textContent = label;
  btn.addEventListener("click", () => {
    if (targetId && navigateToGraphEntity(targetId)) return;
    if (fallbackTaskId) void loadTaskDetails(fallbackTaskId);
  });
  container.append(btn);
}

function showTaskContext(ctx) {
  const panel = element("task-context-panel");
  const list = element("task-context-details");
  list.replaceChildren();
  panel.hidden = false;
  if (!ctx || !ctx.task) {
    element("task-context-status").textContent = "Task context unavailable.";
    return;
  }
  element("task-context-status").textContent =
    `Canonical status: ${ctx.task.status} (v${ctx.task.version}) · Priority: ${ctx.task.priority}` +
    (ctx.graph?.reviewContextRevision ? ` · review ${ctx.graph.reviewContextRevision.slice(0, 12)}` : "") +
    (ctx.omissions?.textTruncated ? " · text truncated" : "");
  const rows = [];
  if (ctx.task.acceptanceCriteria) rows.push({ text: `Acceptance criteria: ${ctx.task.acceptanceCriteria}` });
  if (Array.isArray(ctx.blockers) && ctx.blockers.length) {
    rows.push({ text: `Blockers: ${ctx.blockers.map((b) => b.message).join("; ")}` });
  } else {
    rows.push({ text: "Blockers: None recorded" });
  }
  if (ctx.parentTask) {
    rows.push({
      text: `Parent task: ${ctx.parentTask.title} [${ctx.parentTask.status}]`,
      links: [{ label: `Open parent: ${ctx.parentTask.title}`, targetId: `task:${ctx.parentTask.id}`, taskId: ctx.parentTask.id }],
    });
  }
  if (Array.isArray(ctx.subtasks) && ctx.subtasks.length) {
    rows.push({
      text: `Subtasks (${ctx.subtasks.length}): ${ctx.subtasks.map((s) => `${s.title} [${s.status}]`).join(", ")}`,
      links: ctx.subtasks.map((s) => ({ label: `Jump: ${s.title}`, targetId: `task:${s.id}`, taskId: s.id })),
    });
  }
  if (Array.isArray(ctx.dependencies?.prerequisites) && ctx.dependencies.prerequisites.length) {
    rows.push({
      text: `Prerequisites: ${ctx.dependencies.prerequisites.map((p) => `${p.title} [${p.status}]`).join(", ")}`,
      links: ctx.dependencies.prerequisites.map((p) => ({ label: `Prereq: ${p.title}`, targetId: `task:${p.id}`, taskId: p.id })),
    });
  }
  if (Array.isArray(ctx.logicalNodes) && ctx.logicalNodes.length) {
    rows.push({
      text: `Logical nodes (declared): ${ctx.logicalNodes.map((n) => `${n.relativePath ?? n.name} (${n.nodeType}/${n.lifecycleState})`).join(", ")}`,
      links: ctx.logicalNodes.map((n) => ({ label: `${n.nodeType}: ${n.name}`, targetId: `node:${n.id}` })),
    });
  }
  if (Array.isArray(ctx.recentAttempts) && ctx.recentAttempts.length) {
    rows.push({
      text: `Execution attempts (Framer-reported): ${ctx.recentAttempts.map((a) =>
        `#${a.attemptNumber} ${a.role} ${a.state}${a.reasonCode ? ` (${a.reasonCode})` : ""} · ${a.attemptId.slice(0, 8)}`).join(", ")}`
        + (ctx.omissions?.attemptsTruncated ? " · older attempts omitted" : ""),
    });
  }
  if (Array.isArray(ctx.repositoryLinks) && ctx.repositoryLinks.length) {
    rows.push({
      text: `Repository links (observed): ${ctx.repositoryLinks.map((l) => `${l.nodeId} @ ${l.sourceRevision.slice(0, 12)}`).join(", ")}`,
    });
  }
  const omittedSections = Object.entries(ctx.omissions ?? {})
    .filter(([, flagged]) => Boolean(flagged))
    .map(([name]) => name);
  if (omittedSections.length) {
    rows.push({ text: `Bounded omissions: ${omittedSections.join(", ")}` });
  }
  for (const entry of rows) {
    const li = document.createElement("li");
    const span = document.createElement("span");
    span.textContent = entry.text;
    li.append(span);
    if (Array.isArray(entry.links)) {
      for (const link of entry.links) appendNavButton(li, link.label, link.targetId, link.taskId);
    }
    list.append(li);
  }
}

function showRunEvidence(rows) {
  const panel = element("run-evidence");
  const list = element("run-evidence-list");
  panel.hidden = false;
  list.replaceChildren();
  if (!Array.isArray(rows)) {
    element("run-evidence-status").textContent = "Task evidence unavailable.";
    return;
  }
  const modeLabels = {
    fixture: "Deterministic fixture",
    "assisted-user-reported": "Assisted user report",
    "managed-local-verified": "Verified Framer-managed run",
  };
  for (const evidence of rows) {
    const row = document.createElement("li");
    const mode = modeLabels[evidence.mode] ?? "Unrecognized evidence mode";
    row.textContent = `${mode} · ${evidence.outcome} · ${evidence.runId} · checkpoint ${evidence.checkpointRevision} · artifact ${evidence.artifactSha256}`
      + (evidence.mode === "managed-local-verified" && evidence.sourceSha256
        ? ` · source ${evidence.sourceSha256.slice(0, 12)} · candidate ${evidence.candidateSha256.slice(0, 12)} · test ${evidence.testSha256.slice(0, 12)}`
        : "");
    list.append(row);
  }
  element("run-evidence-status").textContent = rows.length ? "" : "No run evidence for this task.";
}

async function loadTaskDetails(taskId) {
  if (!activeSession || !taskId) return;
  detailController?.abort();
  detailController = new AbortController();
  const current = detailController;
  element("evidence-task").value = taskId;
  element("run-evidence").hidden = false;
  element("run-evidence-list").replaceChildren();
  element("run-evidence-status").textContent = "Loading task evidence…";
  element("task-context-panel").hidden = false;
  element("task-context-details").replaceChildren();
  element("task-context-status").textContent = "Loading task context…";

  async function fetchTaskJson(suffix) {
    const res = await fetch(
      `/framer/v1/projects/${encodeURIComponent(activeSession.project)}/tasks/${encodeURIComponent(taskId)}/${suffix}`,
      { headers: { Authorization: `Bearer ${activeSession.token}` }, signal: current.signal, cache: "no-store", redirect: "error" },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  await Promise.all([
    fetchTaskJson("run-evidence").then(
      (payload) => { if (detailController === current) showRunEvidence(payload.evidence); },
      () => { if (detailController === current) element("run-evidence-status").textContent = "Task evidence unavailable."; },
    ),
    fetchTaskJson("context").then(
      (payload) => { if (detailController === current) showTaskContext(payload); },
      () => { if (detailController === current) element("task-context-status").textContent = "Task context unavailable."; },
    ),
  ]);
}

function select(id, loadDetails = true) {
  selected = id;
  const node = labels.get(id);
  if (!node) return;
  const inspector = element("inspector");
  inspector.replaceChildren();
  const source = node.source;
  const rows = [
    node.label,
    `Kind: ${node.kind}`,
    node.status ? `Canonical status: ${node.status}` : null,
    `ID: ${node.id}`,
    source?.table && `Source: ${source.table} / ${source.id}`,
    source?.path && `Source path: ${source.path}${source.line ? ":" + source.line : ""}`,
    source?.contentHash && `Content SHA-256: ${source.contentHash}`,
    source?.version && `Version: ${source.version}`,
    source?.updatedAt && `Updated: ${source.updatedAt}`,
    `Revision: ${node.projectionRevision ?? graph.revision}`,
  ].filter(Boolean);
  const navLinks = [];
  for (const edge of visibleEdges()) {
    if (edge.from === id || edge.to === id) {
      const otherId = edge.from === id ? edge.to : edge.from;
      const fromLabel = labels.get(edge.from)?.label ?? edge.from;
      const toLabel = labels.get(edge.to)?.label ?? edge.to;
      rows.push(`${fromLabel} → ${edge.relation} → ${toLabel} (${edge.provenance})`);
      if (labels.has(otherId)) {
        navLinks.push({ label: `Go to ${labels.get(otherId)?.label ?? otherId}`, targetId: otherId });
      }
      if (edge.pinned) rows.push(`Link source: ${edge.source.id} · pinned ${edge.pinned.sourceRevision}`);
    }
  }
  const relatedDecisions = loadedDecisions.filter((d) =>
    (source?.table === "tasks" && (d.taskId === source.id || d.taskId === null)) ||
    (source?.table === "project_nodes" && Array.isArray(d.nodeIds) && d.nodeIds.includes(source.id)));
  for (const dec of relatedDecisions) {
    const scopeTag = dec.taskId ? "task" : (dec.nodeIds?.length ? "subsystem" : "project");
    const statusTag = dec.status ?? "unknown";
    const supTag = dec.supersededByDecisionId ? ` -> superseded by ${dec.supersededByDecisionId.slice(0, 8)}` : "";
    const convTag = dec.conversationId ? ` · conv ${dec.conversationId.slice(0, 8)}` : "";
    rows.push(`Decision [${statusTag}, ${scopeTag}${supTag}]: ${dec.title}${dec.rationale ? " (" + dec.rationale + ")" : ""}${convTag}`);
    if (dec.taskId && `task:${dec.taskId}` !== id) {
      navLinks.push({ label: `Decision task`, targetId: `task:${dec.taskId}`, taskId: dec.taskId });
    }
    for (const nid of dec.nodeIds ?? []) {
      if (`node:${nid}` !== id && labels.has(`node:${nid}`)) {
        navLinks.push({ label: `Subsystem: ${labels.get(`node:${nid}`)?.label ?? nid.slice(0, 8)}`, targetId: `node:${nid}` });
      }
    }
  }
  for (const value of rows) {
    const line = document.createElement("p");
    line.textContent = value;
    inspector.append(line);
  }
  if (navLinks.length) {
    const navWrap = document.createElement("div");
    const seenNav = new Set();
    for (const link of navLinks) {
      const k = `${link.targetId ?? ""}|${link.label}`;
      if (seenNav.has(k)) continue;
      seenNav.add(k);
      appendNavButton(navWrap, link.label, link.targetId, link.taskId);
    }
    inspector.append(navWrap);
  }
  if (node.kind === "task" && source?.table === "tasks") {
    const choose = document.createElement("button");
    choose.type = "button";
    choose.textContent = "Inspect task context & evidence";
    choose.addEventListener("click", () => void loadTaskDetails(source.id));
    inspector.append(choose);
    if (loadDetails) void loadTaskDetails(source.id);
  }
  updateBreadcrumb(id);
  drawActiveView();
}

function showDecisions(items, pageMeta = null, append = false) {
  const next = Array.isArray(items) ? items : [];
  const combined = append ? [...loadedDecisions, ...next.filter((d) => !loadedDecisions.some((e) => e.id === d.id))] : next;
  if (pageMeta) {
    decisionsPagination = { hasMore: Boolean(pageMeta.hasMore), nextOffset: pageMeta.nextOffset ?? null };
  }
  element("decisions-more").hidden = !decisionsPagination.hasMore;
  const nextJson = JSON.stringify(combined);
  if (nextJson === lastDecisionsJson && !element("decisions-panel").hidden) return;
  lastDecisionsJson = nextJson;
  loadedDecisions = combined;
  const panel = element("decisions-panel");
  const list = element("decisions-list");
  list.replaceChildren();
  panel.hidden = false;
  if (!loadedDecisions.length) {
    element("decisions-status").textContent = "No persisted decisions for this project.";
    return;
  }
  element("decisions-status").textContent = `${loadedDecisions.length} persisted${decisionsPagination.hasMore ? " (more available)" : ""}`;
  for (const decision of loadedDecisions) {
    const row = document.createElement("li");
    const st = decision.status ?? "unknown";
    const sup = decision.supersededByDecisionId ? ` -> superseded by ${decision.supersededByDecisionId.slice(0, 8)}` : "";
    const nodesNote = decision.nodeIds?.length ? ` · ${decision.nodeIds.length} subsystem(s)` : "";
    const convNote = decision.conversationId ? ` · conv ${decision.conversationId.slice(0, 8)}` : "";
    const txt = document.createElement("span");
    txt.textContent = `[${st}${sup}] ${decision.title}${decision.rationale ? " · Rationale: " + decision.rationale : ""}${decision.details ? " · " + decision.details : ""}${nodesNote}${convNote} (${decision.updatedAt})`;
    row.append(txt);
    if (decision.taskId) appendNavButton(row, "Task", `task:${decision.taskId}`, decision.taskId);
    for (const nid of decision.nodeIds ?? []) {
      if (labels.has(`node:${nid}`)) appendNavButton(row, labels.get(`node:${nid}`)?.label ?? "Node", `node:${nid}`);
    }
    list.append(row);
  }
}

let loadedConversations = [];
function showConversations(items, pageMeta = null, append = false) {
  const next = Array.isArray(items) ? items : [];
  const combined = append ? [...loadedConversations, ...next.filter((c) => !loadedConversations.some((e) => e.id === c.id))] : next;
  if (pageMeta) {
    conversationsPagination = { hasMore: Boolean(pageMeta.hasMore), nextOffset: pageMeta.nextOffset ?? null };
  }
  element("conversations-more").hidden = !conversationsPagination.hasMore;
  const nextJson = JSON.stringify(combined);
  if (nextJson === lastConversationsJson && !element("conversations-panel").hidden) return;
  lastConversationsJson = nextJson;
  loadedConversations = combined;
  const panel = element("conversations-panel");
  const list = element("conversations-list");
  list.replaceChildren();
  panel.hidden = false;
  if (!combined.length) {
    element("conversations-status").textContent = "No linked conversation references for this project.";
    return;
  }
  element("conversations-status").textContent = `${combined.length} untrusted conversation reference(s)${conversationsPagination.hasMore ? " (more available)" : ""}`;
  for (const conv of combined) {
    const row = document.createElement("li");
    const summaryText = conv.summary ? ` · Summary (${conv.summaryOrigin}): ${conv.summary}` : "";
    const digestText = conv.excerptSha256 ? ` · excerpt sha256 ${conv.excerptSha256.slice(0, 12)}` : "";
    const crossLinks = [
      conv.linkedTaskIds?.length ? `${conv.linkedTaskIds.length} task(s)` : "",
      conv.linkedDecisionIds?.length ? `${conv.linkedDecisionIds.length} decision(s)` : "",
      conv.linkedNodeIds?.length ? `${conv.linkedNodeIds.length} node(s)` : "",
    ].filter(Boolean).join(", ");
    const linkText = crossLinks ? ` · links: ${crossLinks}` : "";
    const txt = document.createElement("span");
    txt.textContent = `[Untrusted Data · ${conv.provenance} · ${conv.source}] ${conv.title}${summaryText}${digestText}${linkText} (${conv.updatedAt})`;
    row.append(txt);
    for (const tid of conv.linkedTaskIds ?? []) appendNavButton(row, `Task ${tid.slice(0, 8)}`, `task:${tid}`, tid);
    for (const nid of conv.linkedNodeIds ?? []) {
      if (labels.has(`node:${nid}`)) appendNavButton(row, labels.get(`node:${nid}`)?.label ?? `Node ${nid.slice(0, 8)}`, `node:${nid}`);
    }
    list.append(row);
  }
}

function renderActivityList() {
  const panel = element("activity-panel");
  const list = element("activity-list");
  list.replaceChildren();
  panel.hidden = false;
  if (!activityItems.length) {
    element("activity-status").textContent = "No durable activity recorded yet.";
    return;
  }
  element("activity-status").textContent = "";
  for (const item of activityItems) {
    const row = document.createElement("li");
    const summary = item.payload?.milestone ?? item.payload?.title ?? item.payload?.new_status ?? item.payload?.mode ?? "";
    row.textContent = `${item.occurredAt} · ${item.eventType}${summary ? " · " + summary : ""}`;
    list.append(row);
  }
}

function mergeActivityItems(incoming) {
  if (!Array.isArray(incoming)) return;
  let added = 0;
  for (const item of incoming) {
    if (!item?.id || seenActivityIds.has(item.id)) continue;
    seenActivityIds.add(item.id);
    activityItems.push(item);
    added += 1;
  }
  if (added > 0 || !activityItems.length) {
    activityItems.sort((a, b) => (b.occurredAt > a.occurredAt ? 1 : b.occurredAt < a.occurredAt ? -1 : 0));
    if (activityItems.length > 50) activityItems = activityItems.slice(0, 50);
    renderActivityList();
  }
}

function setActivityConnState(state, message) {
  const badge = element("activity-conn-badge");
  const reconnect = element("activity-reconnect");
  badge.className = "badge " + (state === "ok" ? "ok" : state === "paused" ? "warn" : "err");
  badge.textContent = message;
  reconnect.hidden = state !== "err";
}

function applyGraphUpdatePreservingView(next) {
  if (!next || next.revision === graph?.revision) return false;
  const previousRelation = element("relation").value;
  const previousSelected = selected;
  graph = next;
  const relations = element("relation");
  relations.replaceChildren(new Option("All", ""));
  const relTypes = new Set(graph.edges.map((edge) => edge.relation));
  for (const type of relTypes) relations.add(new Option(type, type));
  if (previousRelation && relTypes.has(previousRelation)) relations.value = previousRelation;

  labels.clear();
  for (const node of graph.nodes) labels.set(node.id, node);

  const partialBadge = element("partial-badge");
  const fullTreeBtn = element("load-full-tree");
  if (graph.partial) {
    partialBadge.hidden = false;
    partialBadge.textContent = "Bounded visualization (80 nodes / 40 tasks / 160 edges; full-v2 digest covers entire project)";
    fullTreeBtn.hidden = false;
  } else {
    partialBadge.hidden = true;
    fullTreeBtn.hidden = true;
  }

  layout3D();
  updateTable();
  const nextTarget = previousSelected && labels.has(previousSelected) ? previousSelected : graph.root;
  select(nextTarget, false);
  status.textContent = `${graph.nodes.length} nodes · ${graph.edges.length} relationships · revision ${graph.revision.slice(0, 12)}`
    + (graph.revisionAlgorithm ? ` (${graph.revisionAlgorithm})` : "")
    + (graph.partial ? " · bounded selection" : "");
  if (graph.summary) status.textContent += " · " + graph.summary;
  return true;
}

async function refreshActivity(fromTimer = false) {
  if (!activeSession) return;
  if (activityInFlight) {
    if (!fromTimer) pendingManualRefresh = true;
    return;
  }
  if (fromTimer && !element("activity-poll").checked) return;
  activityInFlight = true;
  const sessionSnapshot = activeSession;
  pollDetailController?.abort();
  pollDetailController = new AbortController();
  const pollSignal = AbortSignal.any([pollDetailController.signal, AbortSignal.timeout(6000)]);
  const authHeaders = { Authorization: `Bearer ${sessionSnapshot.token}` };
  const baseUrl = `/framer/v1/projects/${encodeURIComponent(sessionSnapshot.project)}`;

  try {
    const activityRes = await fetch(`${baseUrl}/activity?limit=15`, {
      headers: authHeaders, cache: "no-store", redirect: "error", signal: pollSignal,
    });
    if (activeSession !== sessionSnapshot || (fromTimer && !element("activity-poll").checked)) return;
    if (!activityRes.ok) throw new Error(`HTTP ${activityRes.status}`);
    const activityData = await activityRes.json();
    if (activeSession !== sessionSnapshot || (fromTimer && !element("activity-poll").checked)) return;

    const hadPrior = activityItems.length > 0;
    let page = activityData;
    let bridgePages = 0;
    const maxBridgePages = 4;
    let boundedGapOmission = false;
    while (true) {
      const pageItems = Array.isArray(page.items) ? page.items : [];
      const hitSeen = pageItems.some((item) => item?.id && seenActivityIds.has(item.id));
      mergeActivityItems(pageItems);
      if (!hadPrior || hitSeen || !page.nextCursor || pageItems.length === 0) break;
      if (bridgePages >= maxBridgePages) {
        boundedGapOmission = true;
        break;
      }
      bridgePages += 1;
      const gapRes = await fetch(`${baseUrl}/activity?limit=15&cursor=${encodeURIComponent(page.nextCursor)}`, {
        headers: authHeaders, cache: "no-store", redirect: "error", signal: pollSignal,
      });
      if (!gapRes.ok || activeSession !== sessionSnapshot || (fromTimer && !element("activity-poll").checked)) break;
      page = await gapRes.json();
    }
    if (boundedGapOmission) {
      element("activity-status").textContent = "Bounded omission: backlog exceeded 60 new events; showing newest 50.";
    }

    // Refresh canonical graph (when not viewing a saved checkpoint or repository observation) + decisions + selected task.
    const tasks = [];
    if (!sessionSnapshot.repository && !sessionSnapshot.revision) {
      tasks.push(
        fetch(`${baseUrl}/graph`, { headers: authHeaders, cache: "no-store", redirect: "error", signal: pollSignal })
          .then(async (r) => {
            if (!r.ok) return;
            const latestGraph = await r.json();
            if (activeSession !== sessionSnapshot || (fromTimer && !element("activity-poll").checked)) return;
            applyGraphUpdatePreservingView(latestGraph);
          }),
      );
    }
    tasks.push(
      fetch(`${baseUrl}/decisions?limit=25`, { headers: authHeaders, cache: "no-store", redirect: "error", signal: pollSignal })
        .then(async (r) => {
          if (!r.ok) return;
          const decData = await r.json();
          if (activeSession !== sessionSnapshot || (fromTimer && !element("activity-poll").checked)) return;
          showDecisions(decData.items, decData, false);
        }),
      fetch(`${baseUrl}/conversations?limit=15`, { headers: authHeaders, cache: "no-store", redirect: "error", signal: pollSignal })
        .then(async (r) => {
          if (!r.ok) return;
          const convData = await r.json();
          if (activeSession !== sessionSnapshot || (fromTimer && !element("activity-poll").checked)) return;
          showConversations(convData.items, convData, false);
        }),
    );

    const activeTaskId = element("evidence-task").value.trim();
    if (activeTaskId) {
      tasks.push(
        fetch(`${baseUrl}/tasks/${encodeURIComponent(activeTaskId)}/run-evidence`, { headers: authHeaders, cache: "no-store", redirect: "error", signal: pollSignal })
          .then(async (r) => {
            if (!r.ok) return;
            const ev = await r.json();
            if (activeSession !== sessionSnapshot || (fromTimer && !element("activity-poll").checked)) return;
            showRunEvidence(ev.evidence);
          }),
        fetch(`${baseUrl}/tasks/${encodeURIComponent(activeTaskId)}/context`, { headers: authHeaders, cache: "no-store", redirect: "error", signal: pollSignal })
          .then(async (r) => {
            if (!r.ok) return;
            const ctx = await r.json();
            if (activeSession !== sessionSnapshot || (fromTimer && !element("activity-poll").checked)) return;
            showTaskContext(ctx);
          }),
      );
    }

    await Promise.all(tasks);
    if (activeSession !== sessionSnapshot || (fromTimer && !element("activity-poll").checked)) return;
    element("activity-refresh-time").textContent = "Last refreshed: " + new Date().toISOString();
    setActivityConnState(element("activity-poll").checked ? "ok" : "paused", element("activity-poll").checked ? "Live polling" : "Connected (paused)");
  } catch {
    if (activeSession === sessionSnapshot) {
      setActivityConnState("err", "Disconnected / stale");
      element("activity-status").textContent = "Connection lost while refreshing workspace. Click Reconnect to retry.";
    }
  } finally {
    activityInFlight = false;
    if (pendingManualRefresh && activeSession) {
      pendingManualRefresh = false;
      void refreshActivity(false);
    }
  }
}

function updateTable() {
  const rows = element("rows");
  rows.replaceChildren();
  if (!graph) {
    element("visible-count").textContent = "0";
    return;
  }
  const visibleNodes = graph.nodes.filter((n) => matchesFilter(n));
  element("visible-count").textContent = String(visibleNodes.length);
  for (const node of visibleNodes) {
    const row = rows.insertRow();
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = node.label;
    button.addEventListener("click", () => select(node.id));
    row.insertCell().append(button);
    row.insertCell().textContent = node.kind;
    row.insertCell().textContent = node.status ?? "";
  }
}

function show(next) {
  graph = next;
  const relations = element("relation");
  relations.replaceChildren(new Option("All", ""));
  for (const type of new Set(graph.edges.map((edge) => edge.relation))) relations.add(new Option(type, type));
  labels.clear();
  for (const node of graph.nodes) labels.set(node.id, node);

  collapsedIds = new Set();
  if (graph.nodes.length > 40) {
    const { childrenMap } = computeHierarchyMaps();
    const rootId = (graph.roots && graph.roots[0]) || graph.root;
    const level1 = new Set(childrenMap.get(rootId) ?? []);
    for (const [parentId, kids] of childrenMap.entries()) {
      if (parentId !== rootId && !level1.has(parentId) && kids.length > 0) collapsedIds.add(parentId);
    }
  }

  const partialBadge = element("partial-badge");
  const fullTreeBtn = element("load-full-tree");
  if (graph.partial) {
    partialBadge.hidden = false;
    partialBadge.textContent = "Bounded visualization (80 nodes / 40 tasks / 160 edges; full-v2 digest covers entire project)";
    fullTreeBtn.hidden = false;
  } else {
    partialBadge.hidden = true;
    fullTreeBtn.hidden = true;
  }

  layout3D();
  updateTable();
  const initialTaskId = element("evidence-task").value.trim();
  const initialTarget = initialTaskId && labels.has(`task:${initialTaskId}`) ? `task:${initialTaskId}` : graph.root;
  select(initialTarget, false);
  fit2DView();
  status.textContent = `${graph.nodes.length} nodes · ${graph.edges.length} relationships · revision ${graph.revision.slice(0, 12)}`
    + (graph.revisionAlgorithm ? ` (${graph.revisionAlgorithm})` : "")
    + (graph.partial ? " · bounded selection" : "");
  if (graph.summary) status.textContent += " · " + graph.summary;
}

function showChanges(before, after) {
  const list = element("changes").querySelector("ul");
  const descriptions = [];
  function compare(previous, current, identity, label, content) {
    const prior = new Map(previous.map((item) => [identity(item), item]));
    for (const item of current) {
      const key = identity(item);
      const old = prior.get(key);
      if (!old) descriptions.push("Added " + label(item));
      else if (content(old) !== content(item)) descriptions.push("Changed " + label(item));
      prior.delete(key);
    }
    for (const item of prior.values()) descriptions.push((before.partial || after.partial ? "No longer in selection: " : "Removed ") + label(item));
  }
  compare(before.nodes, after.nodes, (node) => node.id, (node) => node.label,
    (node) => JSON.stringify([node.kind, node.label, node.status, node.source?.table, node.source?.id,
      node.source?.updatedAt, node.source?.version, node.source?.contentHash, node.source?.path, node.source?.line, node.source?.endLine]));
  compare(before.edges, after.edges, (edge) => JSON.stringify([edge.from, edge.relation, edge.to, edge.source?.line]),
    (edge) => [edge.from, edge.relation, edge.to].join(" → "),
    (edge) => JSON.stringify([edge.provenance, edge.source?.table, edge.source?.id, edge.source?.createdAt,
      edge.source?.path, edge.source?.contentHash, edge.typeOnly]));
  if (!descriptions.length) descriptions.push("No changes in the selected graph.");
  if (before.partial || after.partial) descriptions.unshift("Comparison covers the bounded selections only.");
  for (const description of descriptions) {
    const entry = document.createElement("li");
    entry.textContent = description;
    list.append(entry);
  }
  element("changes").hidden = false;
}

async function populateProjectsList(token) {
  if (!token) return;
  try {
    const res = await fetch("/framer/v1/projects?limit=50", {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      redirect: "error",
    });
    if (!res.ok) return;
    const data = await res.json();
    const sel = element("project-select");
    const current = element("project").value.trim();
    sel.replaceChildren(new Option("Select a project…", ""));
    for (const p of data.items ?? []) {
      const opt = new Option(`${p.name} (${p.id.slice(0, 8)})`, p.id);
      if (p.id === current) opt.selected = true;
      sel.add(opt);
    }
  } catch {}
}

element("project-select").addEventListener("change", (event) => {
  if (event.target.value) {
    element("project").value = event.target.value;
    element("evidence-task").value = "";
    if (activeSession?.token) {
      element("token").value = activeSession.token;
      element("load").requestSubmit();
    }
  }
});

element("load-projects").addEventListener("click", () => {
  const token = element("token").value.trim() || activeSession?.token || "";
  if (!token) {
    status.textContent = "Enter the local access token to list projects.";
    return;
  }
  void populateProjectsList(token);
});

async function loadFullHierarchy(includeArchived = Boolean(element("include-archived")?.checked)) {
  if (!activeSession || !graph) return;
  const sessionSnapshot = activeSession;
  treeController?.abort();
  treeController = new AbortController();
  const current = treeController;
  try {
    const authHeaders = { Authorization: `Bearer ${sessionSnapshot.token}` };
    const base = `/framer/v1/projects/${encodeURIComponent(sessionSnapshot.project)}`;
    const treeRes = await fetch(`${base}/tree?maxDepth=20&includeArchived=${includeArchived ? "true" : "false"}`, {
      headers: authHeaders, cache: "no-store", signal: current.signal,
    });
    if (!treeRes.ok) throw new Error("Failed to load full tree.");
    const treeData = await treeRes.json();

    const allTasks = [];
    let nextOffset = 0;
    let hasMoreTasks = false;
    for (let page = 0; page < 4; page++) {
      const tRes = await fetch(`${base}/tasks?limit=50&offset=${nextOffset}`, {
        headers: authHeaders, cache: "no-store", signal: current.signal,
      });
      if (!tRes.ok) throw new Error("Failed to load project tasks.");
      const tData = await tRes.json();
      allTasks.push(...(tData.items ?? []));
      hasMoreTasks = Boolean(tData.hasMore);
      if (!hasMoreTasks || tData.nextOffset === null || tData.nextOffset === undefined) break;
      nextOffset = tData.nextOffset;
    }
    if (activeSession !== sessionSnapshot || treeController !== current) return;

    const rootId = `project:${sessionSnapshot.project}`;
    const nodes = [
      labels.get(rootId) ?? { id: rootId, kind: "project", label: "Project" },
      ...(treeData.nodes ?? []).map((n) => ({
        id: `node:${n.id}`, kind: n.nodeType, label: n.name, status: n.lifecycleState,
        source: { table: "project_nodes", id: n.id, path: n.relativePath, version: n.version, updatedAt: n.updatedAt },
      })),
      ...allTasks.map((t) => ({
        id: `task:${t.id}`, kind: "task", label: t.title, status: t.status,
        source: { table: "tasks", id: t.id, version: t.version, updatedAt: t.updatedAt },
      })),
    ];
    const nodeIds = new Set(nodes.map((n) => n.id));
    const edges = [
      ...(treeData.nodes ?? []).map((n) => ({
        from: n.parentId ? `node:${n.parentId}` : rootId,
        to: `node:${n.id}`,
        relation: "contains",
        provenance: "declared",
      })),
      ...allTasks.map((t) => ({
        from: t.parentTaskId ? `task:${t.parentTaskId}` : rootId,
        to: `task:${t.id}`,
        relation: "contains",
        provenance: "declared",
      })),
      ...graph.edges.filter((e) => e.relation !== "contains"),
    ].filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to));
    show({
      ...graph,
      nodes,
      edges,
      partial: Boolean(treeData.truncated || hasMoreTasks),
      summary: includeArchived ? "Expanded hierarchy (including archived)" : "Expanded full hierarchy view",
    });
  } catch (err) {
    if (current.signal.aborted) return;
    status.textContent = err.message;
  }
}

element("load-full-tree").addEventListener("click", () => void loadFullHierarchy());
element("include-archived").addEventListener("change", () => {
  if (!activeSession || !graph) return;
  if (element("include-archived").checked || graph.nodes.some((n) => n.status === "archived")) {
    void loadFullHierarchy(element("include-archived").checked);
  }
});

element("load").addEventListener("submit", async (event) => {
  event.preventDefault();
  loadController?.abort();
  detailController?.abort();
  pollDetailController?.abort();
  treeController?.abort();
  searchController?.abort();
  loadController = new AbortController();
  const current = loadController;
  const project = element("project").value.trim();
  const repository = element("repository").value.trim();
  const revision = element("revision").value.trim();
  const comparison = element("compare").value.trim();
  const task = element("evidence-task").value.trim();
  const linked = element("linked").checked;
  const token = element("token").value.trim();
  element("token").value = "";

  graph = undefined;
  labels.clear();
  selected = undefined;
  loadedDecisions = [];
  loadedConversations = [];
  lastDecisionsJson = "";
  lastConversationsJson = "";
  decisionsPagination = { hasMore: false, nextOffset: null };
  conversationsPagination = { hasMore: false, nextOffset: null };
  searchPagination = { query: "", nextOffset: null, totalMatches: 0, items: [] };
  collapsedIds = new Set();
  seenActivityIds = new Set();
  activityItems = [];
  coordinates.clear();
  svg.replaceChildren();
  element("breadcrumb").replaceChildren();
  element("search-panel").hidden = true;
  element("search-results").replaceChildren();
  element("search-more").hidden = true;
  element("decisions-more").hidden = true;
  element("conversations-more").hidden = true;
  element("changes").hidden = true;
  element("changes").querySelector("ul").replaceChildren();
  element("run-evidence").hidden = !task;
  element("run-evidence-list").replaceChildren();
  element("run-evidence-status").textContent = task ? "Loading task evidence…" : "";
  element("task-context-panel").hidden = !task;
  element("task-context-details").replaceChildren();
  element("task-context-status").textContent = task ? "Loading task context…" : "";
  element("decisions-panel").hidden = true;
  element("decisions-list").replaceChildren();
  element("conversations-panel").hidden = true;
  element("conversations-list").replaceChildren();
  element("activity-panel").hidden = true;
  element("activity-list").replaceChildren();
  element("partial-badge").hidden = true;
  element("load-full-tree").hidden = true;
  activeSession = { project, token, repository, revision };
  pendingManualRefresh = false;
  clearInterval(pollTimer);
  pollTimer = undefined;
  element("activity-poll").checked = false;
  setActivityConnState("paused", "Connected (paused)");
  projected = [];
  element("rows").replaceChildren();
  element("inspector").textContent = "Select a node from the map or table.";
  drawActiveView();
  status.textContent = "Loading project…";

  async function read(suffix, control = false) {
    const response = await fetch(`/framer/v1/${control ? "control/" : ""}projects/${encodeURIComponent(project)}/${suffix}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: current.signal,
      cache: "no-store",
      redirect: "error",
    });
    if (!response.ok) throw new Error(`The local graph API returned HTTP ${response.status}.`);
    return response.json();
  }
  async function fetchGraph(rev) {
    if (!repository) return read(rev ? "checkpoints/" + encodeURIComponent(rev) : "graph");
    const base = "repositories/" + encodeURIComponent(repository) + "/observations";
    const id = rev || (await read(base)).observations[0]?.selectionId;
    if (!id) throw new Error("This repository has no saved observations.");
    if (linked) {
      const scope = "tasks/" + encodeURIComponent(task) + "/repositories/" + encodeURIComponent(repository);
      const projection = await read(scope + "/projection?" + new URLSearchParams({ selectionId: id }), true);
      const { canonical, repository: observed, edges, omissions } = projection;
      return {
        root: canonical.root,
        roots: [canonical.root, observed.root],
        revision: canonical.revision,
        revisionAlgorithm: canonical.revisionAlgorithm,
        nodes: [
          ...canonical.nodes.map((node) => ({ ...node, projectionRevision: canonical.revision })),
          ...observed.nodes.map((node) => ({ ...node, projectionRevision: observed.revision })),
        ],
        edges: [...canonical.edges, ...observed.edges, ...edges],
        partial: omissions.canonicalPartial || omissions.repositoryPartial || omissions.linksPartial || omissions.taskOutsideSelection,
        summary: `Repository ${observed.revision.slice(0, 12)} · ${edges.length} explicit links · ${omissions.changedLinks} changed · ${omissions.unobservedLinks} unobserved`
          + (omissions.taskOutsideSelection ? " · selected task outside the bounded project graph" : ""),
      };
    }
    return (await read(base + "/" + encodeURIComponent(id))).graph;
  }

  try {
    if (linked && (!repository || !task || comparison)) {
      throw new Error("Linked view needs a repository and task ID. Clear the comparison field to load it.");
    }
    void populateProjectsList(token);
    const evidence = task && read("tasks/" + encodeURIComponent(task) + "/run-evidence").then(
      (payload) => {
        if (current === loadController) showRunEvidence(payload.evidence);
      },
      () => {
        if (current === loadController) element("run-evidence-status").textContent = "Task evidence unavailable.";
      },
    );
    const taskCtx = task && read("tasks/" + encodeURIComponent(task) + "/context").then(
      (payload) => {
        if (current === loadController) showTaskContext(payload);
      },
      () => {
        if (current === loadController) element("task-context-status").textContent = "Task context unavailable.";
      },
    );
    const decisions = read("decisions?limit=25").then(
      (payload) => {
        if (current === loadController) showDecisions(payload.items, payload, false);
      },
      () => {
        if (current === loadController) {
          element("decisions-panel").hidden = false;
          element("decisions-status").textContent = "Decisions unavailable.";
        }
      },
    );
    const conversations = read("conversations?limit=15").then(
      (payload) => {
        if (current === loadController) showConversations(payload.items, payload, false);
      },
      () => {
        if (current === loadController) {
          element("conversations-panel").hidden = false;
          element("conversations-status").textContent = "Conversation references unavailable.";
        }
      },
    );
    const activity = read("activity?limit=15").then(
      (payload) => {
        if (current === loadController) {
          mergeActivityItems(payload.items);
          element("activity-refresh-time").textContent = "Last refreshed: " + new Date().toISOString();
          setActivityConnState("paused", "Connected (paused)");
        }
      },
      () => {
        if (current === loadController) {
          element("activity-panel").hidden = false;
          setActivityConnState("err", "Disconnected");
          element("activity-status").textContent = "Activity unavailable.";
        }
      },
    );
    const [next, before] = await Promise.all([fetchGraph(revision), comparison && fetchGraph(comparison), evidence, taskCtx, decisions, conversations, activity]);
    if (current !== loadController) return;
    show(next);
    if (before) showChanges(before, next);
  } catch (error) {
    if (current === loadController) status.textContent = error.message;
  }
});

function setViewMode(mode) {
  if (mode === "3d" && !context) {
    status.textContent = "3D Canvas context unavailable; staying on 2D Mind Map.";
    return;
  }
  viewMode = mode;
  element("mode-2d").setAttribute("aria-pressed", String(mode === "2d"));
  element("mode-3d").setAttribute("aria-pressed", String(mode === "3d"));
  svg.style.display = mode === "2d" ? "block" : "none";
  canvas.hidden = mode !== "3d";
  drawActiveView();
}

element("mode-2d").addEventListener("click", () => setViewMode("2d"));
element("mode-3d").addEventListener("click", () => setViewMode("3d"));

element("activity-refresh").addEventListener("click", () => void refreshActivity(false));
element("activity-reconnect").addEventListener("click", () => {
  setActivityConnState("paused", "Reconnecting…");
  void refreshActivity(false);
});
element("activity-poll").addEventListener("change", (event) => {
  clearInterval(pollTimer);
  pollTimer = undefined;
  if (event.target.checked && activeSession) {
    setActivityConnState("ok", "Live polling");
    pollTimer = setInterval(() => void refreshActivity(true), 5000);
  } else {
    pollDetailController?.abort();
    setActivityConnState("paused", "Connected (paused)");
  }
});

function renderSearchResults() {
  const panel = element("search-panel");
  const list = element("search-results");
  panel.hidden = false;
  list.replaceChildren();
  if (!searchPagination.items.length) {
    const li = document.createElement("li");
    li.textContent = "No matching records in persisted project knowledge.";
    list.append(li);
    element("search-more").hidden = true;
    return;
  }
  for (const hit of searchPagination.items) {
    const li = document.createElement("li");
    const trustPrefix = hit.trustLevel === "untrusted_data" ? "[Untrusted Data] " : "";
    const statusLabel = hit.status ? ` [${hit.status}]` : "";
    const supLabel = hit.metadata?.supersededByDecisionId ? ` -> ${String(hit.metadata.supersededByDecisionId).slice(0, 8)}` : "";
    const txt = document.createElement("span");
    txt.textContent = `${trustPrefix}${hit.kind.toUpperCase()}${statusLabel}${supLabel}: ${hit.title}${hit.snippet ? " · " + hit.snippet : ""} (${hit.updatedAt})`;
    li.append(txt);
    if (hit.kind === "node") appendNavButton(li, "Select node", `node:${hit.id}`);
    else if (hit.kind === "task") appendNavButton(li, "Select task", `task:${hit.id}`, hit.id);
    else if (hit.kind === "evidence" && hit.metadata?.taskId) appendNavButton(li, "Inspect task evidence", `task:${hit.metadata.taskId}`, hit.metadata.taskId);
    else if (hit.kind === "decision" && hit.metadata?.taskId) appendNavButton(li, "Linked task", `task:${hit.metadata.taskId}`, hit.metadata.taskId);
    else if (hit.kind === "conversation" && Array.isArray(hit.metadata?.linkedTaskIds) && hit.metadata.linkedTaskIds[0]) {
      appendNavButton(li, "Linked task", `task:${hit.metadata.linkedTaskIds[0]}`, hit.metadata.linkedTaskIds[0]);
    }
    list.append(li);
  }
  element("search-more").hidden = searchPagination.nextOffset === null;
}

async function runServerSearch(query, append = false) {
  if (!activeSession || !query) return;
  const sessionSnapshot = activeSession;
  searchController?.abort();
  searchController = new AbortController();
  const current = searchController;
  const includeArchived = Boolean(element("include-archived")?.checked);
  const offset = append && searchPagination.nextOffset !== null ? searchPagination.nextOffset : 0;
  try {
    const params = new URLSearchParams({
      q: query,
      includeSuperseded: "true",
      includeArchived: includeArchived ? "true" : "false",
      limit: "15",
      offset: String(offset),
    });
    const res = await fetch(`/framer/v1/projects/${encodeURIComponent(sessionSnapshot.project)}/search?${params}`, {
      headers: { Authorization: `Bearer ${sessionSnapshot.token}` },
      cache: "no-store",
      signal: current.signal,
    });
    if (!res.ok || activeSession !== sessionSnapshot || searchController !== current) return;
    const data = await res.json();
    const combined = append ? [...searchPagination.items, ...(data.items ?? [])] : (data.items ?? []);
    searchPagination = {
      query,
      nextOffset: data.nextOffset ?? null,
      totalMatches: data.totalMatches ?? combined.length,
      items: combined,
    };
    const omissionsNotes = [];
    if (data.omissions?.supersededExcluded) omissionsNotes.push(`${data.omissions.supersededExcluded} superseded excluded`);
    if (data.omissions?.archivedExcluded) omissionsNotes.push(`${data.omissions.archivedExcluded} archived excluded`);
    if (data.omissions?.truncatedByByteBudget) omissionsNotes.push("bounded by 16 KiB limit");
    if (data.omissions?.untrustedDataIncluded) omissionsNotes.push("includes untrusted_data");
    element("search-meta").textContent = `${combined.length} of ${searchPagination.totalMatches} match(es)`
      + (omissionsNotes.length ? ` · ${omissionsNotes.join(", ")}` : "");
    renderSearchResults();
  } catch (err) {
    if (!current.signal.aborted && activeSession === sessionSnapshot) {
      element("search-panel").hidden = false;
      element("search-meta").textContent = "Search unavailable.";
    }
  }
}

element("jump").addEventListener("click", () => {
  const rawQuery = element("search").value.trim();
  const query = rawQuery.toLowerCase();
  if (!query || !graph) return;
  const match = graph.nodes.find((node) => `${node.label} ${node.id}`.toLowerCase().includes(query));
  if (match) {
    navigateToGraphEntity(match.id);
  } else {
    const decMatch = loadedDecisions.find((d) => `${d.title} ${d.rationale ?? ""}`.toLowerCase().includes(query));
    if (decMatch && decMatch.taskId && labels.has(`task:${decMatch.taskId}`)) {
      navigateToGraphEntity(`task:${decMatch.taskId}`);
    } else {
      status.textContent = "Querying full project knowledge…";
    }
  }
  void runServerSearch(rawQuery, false);
});

element("search-more").addEventListener("click", () => {
  if (searchPagination.query && searchPagination.nextOffset !== null) {
    void runServerSearch(searchPagination.query, true);
  }
});

element("decisions-more").addEventListener("click", async () => {
  if (!activeSession || !decisionsPagination.hasMore || decisionsPagination.nextOffset === null) return;
  const sessionSnapshot = activeSession;
  const res = await fetch(`/framer/v1/projects/${encodeURIComponent(sessionSnapshot.project)}/decisions?limit=25&offset=${decisionsPagination.nextOffset}`, {
    headers: { Authorization: `Bearer ${sessionSnapshot.token}` }, cache: "no-store",
  });
  if (!res.ok || activeSession !== sessionSnapshot) return;
  const data = await res.json();
  showDecisions(data.items, data, true);
});

element("conversations-more").addEventListener("click", async () => {
  if (!activeSession || !conversationsPagination.hasMore || conversationsPagination.nextOffset === null) return;
  const sessionSnapshot = activeSession;
  const res = await fetch(`/framer/v1/projects/${encodeURIComponent(sessionSnapshot.project)}/conversations?limit=15&offset=${conversationsPagination.nextOffset}`, {
    headers: { Authorization: `Bearer ${sessionSnapshot.token}` }, cache: "no-store",
  });
  if (!res.ok || activeSession !== sessionSnapshot) return;
  const data = await res.json();
  showConversations(data.items, data, true);
});

element("filter-kind").addEventListener("change", () => {
  drawActiveView();
  updateTable();
});
element("filter-status").addEventListener("change", () => {
  drawActiveView();
  updateTable();
});
element("relation").addEventListener("change", () => {
  if (selected && graph) select(selected, false);
  else drawActiveView();
});
element("impact").addEventListener("change", drawActiveView);

element("clear-filters").addEventListener("click", () => {
  element("search").value = "";
  element("filter-kind").value = "";
  element("filter-status").value = "";
  element("relation").value = "";
  element("impact").value = "";
  drawActiveView();
  updateTable();
});

element("expand-all").addEventListener("click", () => {
  collapsedIds.clear();
  render2D();
  updateTable();
  fit2DView();
});

element("collapse-all").addEventListener("click", () => {
  if (!graph) return;
  const { childrenMap } = computeHierarchyMaps();
  const rootId = (graph.roots && graph.roots[0]) || graph.root;
  collapsedIds = new Set();
  for (const [parentId, kids] of childrenMap.entries()) {
    if (parentId !== rootId && kids.length > 0) collapsedIds.add(parentId);
  }
  render2D();
  updateTable();
  fit2DView();
});

element("fit-view").addEventListener("click", () => {
  if (viewMode === "2d") fit2DView();
  else {
    yaw = 0.35; pitch = 0.2; zoom = 1; panX = 0; panY = 0;
    draw3D();
  }
});

element("reset").addEventListener("click", () => {
  if (viewMode === "2d") fit2DView();
  else {
    yaw = 0.35; pitch = 0.2; zoom = 1; panX = 0; panY = 0;
    draw3D();
  }
});

function adjustViewportZoom(factor) {
  if (viewMode === "2d") {
    view2d.scale = Math.max(0.25, Math.min(2.5, view2d.scale * factor));
    render2D();
  } else {
    zoom = Math.max(0.55, Math.min(3, zoom * factor));
    draw3D();
  }
}

element("zoom-in").addEventListener("click", () => adjustViewportZoom(1.15));
element("zoom-out").addEventListener("click", () => adjustViewportZoom(0.87));

svg.addEventListener("pointerdown", (event) => {
  if (event.target.closest(".node-card") || event.target.closest(".toggle-btn")) return;
  svg.setPointerCapture(event.pointerId);
  pan2dGesture = { x: event.clientX, y: event.clientY };
});
svg.addEventListener("pointermove", (event) => {
  if (!pan2dGesture) return;
  view2d.x += event.clientX - pan2dGesture.x;
  view2d.y += event.clientY - pan2dGesture.y;
  pan2dGesture = { x: event.clientX, y: event.clientY };
  render2D();
});
svg.addEventListener("pointerup", () => { pan2dGesture = undefined; });
svg.addEventListener("pointercancel", () => { pan2dGesture = undefined; });
svg.addEventListener("wheel", (event) => {
  if (!graph) return;
  event.preventDefault();
  adjustViewportZoom(event.deltaY < 0 ? 1.08 : 0.93);
}, { passive: false });
svg.addEventListener("keydown", (event) => {
  if (event.key === "+" || event.key === "=") adjustViewportZoom(1.1);
  else if (event.key === "-") adjustViewportZoom(0.91);
  else if (event.key === "ArrowLeft") { view2d.x += 24; render2D(); }
  else if (event.key === "ArrowRight") { view2d.x -= 24; render2D(); }
  else if (event.key === "ArrowUp") { view2d.y += 24; render2D(); }
  else if (event.key === "ArrowDown") { view2d.y -= 24; render2D(); }
  else return;
  event.preventDefault();
});

canvas.addEventListener("pointerdown", (event) => {
  canvas.setPointerCapture(event.pointerId);
  gesture = { x: event.clientX, y: event.clientY, moved: false };
});
canvas.addEventListener("pointermove", (event) => {
  if (!gesture) return;
  const dx = event.clientX - gesture.x;
  const dy = event.clientY - gesture.y;
  if (!dx && !dy) return;
  if (event.shiftKey) { panX += dx; panY += dy; }
  else { yaw += dx * 0.01; pitch += dy * 0.01; }
  gesture = { x: event.clientX, y: event.clientY, moved: true };
  draw3D();
});
canvas.addEventListener("pointerup", (event) => {
  if (gesture && !gesture.moved) {
    const bounds = canvas.getBoundingClientRect();
    const point = projected.slice().reverse().find(({ x, y, radius }) =>
      Math.hypot(x - (event.clientX - bounds.left), y - (event.clientY - bounds.top)) <= radius + 5);
    if (point) select(point.node.id);
  }
  gesture = undefined;
});
canvas.addEventListener("pointercancel", () => { gesture = undefined; });
canvas.addEventListener("wheel", (event) => {
  if (!graph) return;
  event.preventDefault();
  adjustViewportZoom(event.deltaY < 0 ? 1.08 : 0.93);
}, { passive: false });
canvas.addEventListener("keydown", (event) => {
  if (event.key === "+") adjustViewportZoom(1.1);
  else if (event.key === "-") adjustViewportZoom(0.91);
  else if (event.key === "ArrowLeft") yaw -= 0.14;
  else if (event.key === "ArrowRight") yaw += 0.14;
  else if (event.key === "ArrowUp") pitch -= 0.14;
  else if (event.key === "ArrowDown") pitch += 0.14;
  else return;
  event.preventDefault();
  draw3D();
});
new ResizeObserver(drawActiveView).observe(canvas);
new ResizeObserver(drawActiveView).observe(svg);

const linkedScope = new URLSearchParams(location.search);
for (const [key, field, pattern] of [
  ["project", "project", /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i],
  ["task", "evidence-task", /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i],
  ["revision", "revision", /^[a-f\d]{64}$/],
]) {
  const value = linkedScope.get(key) ?? "";
  if (pattern.test(value)) element(field).value = value;
}
