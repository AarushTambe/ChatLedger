"use strict";

const SVG_NS = "http://www.w3.org/2000/svg";
const el = (id) => document.getElementById(id);

const COLOR = {
  project: "#7f6df2",
  specification: "#56b6c2",
  subsystem: "#8b93a7",
  folder: "#6e778c",
  file: "#7da2d9",
  artifact: "#67b7dc",
  task: "#58c0a3",
  taskProg: "#e5a952",
  taskBlocked: "#e06c75",
  taskDone: "#58c0a3",
  decision: "#a88bfa",
  decisionProposed: "#e5c07b",
  decisionSuperseded: "#5c6375",
  conversation: "#646c80",
  evidence: "#4db896",
};

const state = {
  token: "",
  demoMode: false,
  projectId: "",
  projects: [],
  graphRaw: null,
  treeNodes: [],
  tasks: [],
  decisions: [],
  conversations: [],
  taskLogicalLinks: new Map(), // taskId -> [{ nodeId, relationship }]
  taskEvidenceCache: new Map(), // taskId -> { evidence, context }
  activityItems: [],
  seenActivity: new Set(),

  // Derived unified model
  entities: new Map(), // id -> Entity
  links: [], // [{ from, to, relation, provenance }]
  simNodes: [], // Array for physics & 3D

  // UI state
  mode: "graph", // "graph" | "mindmap" | "3d"
  tab: "tree", // "tree" | "tasks" | "decisions" | "conversations"
  selectedId: null,
  hoveredId: null,
  localDepth: 0, // 0 = All, 1 = 1-hop, 2 = 2-hop
  collapsedMindmap: new Set(),
  collapsedExplorer: new Set(),
  showCrossLinks: true,
  inspectorManualOpen: false,
  clusters: new Map(), // clusterId -> { id, label, color, memberIds, sectorAngle }
  explorerFilter: "",
  filters: {
    entities: new Set(["project", "specification", "subsystem", "folder", "file", "artifact", "task", "decision"]),
    relations: new Set(["contains", "depends_on", "governs", "affects", "supersedes", "referenced_in"]),
    arrows: true,
    labels: true,
    archived: false,
    superseded: true,
    repel: 760,
  },

  // Cameras
  cam2d: { x: 0, y: 0, scale: 1 },
  camMM: { x: 40, y: 40, scale: 1 },
  mmBounds: null,
  cam3d: { yaw: 0.45, pitch: 0.24, zoom: 1, panX: 0, panY: 0, projected: [] },

  // Physics
  alpha: 0,
  rafId: 0,
  pollTimer: null,
  loadController: null,
  searchController: null,
  lastSearch: { query: "", nextOffset: null, total: 0, items: [] },
};

const forceCanvas = el("canvas-force");
const forceCtx = forceCanvas.getContext("2d");
const mmSvg = el("svg-mindmap");
const canvas3d = el("canvas-3d");
const ctx3d = canvas3d.getContext("2d");
const tooltip = el("hover-tooltip");

function setConnStatus(kind, text) {
  const dot = el("conn-dot");
  dot.className = "dot " + (kind === "ok" ? "dot-ok" : kind === "warn" ? "dot-warn" : kind === "err" ? "dot-err" : "dot-muted");
  el("conn-label").textContent = text;
}

function showStateCard(badgeText, title, desc, actions = [], badgeClass = "pill") {
  el("state-badge").className = badgeClass;
  el("state-badge").textContent = badgeText;
  el("state-title").textContent = title;
  el("state-desc").textContent = desc;
  const wrap = el("state-actions");
  wrap.replaceChildren();
  for (const act of actions) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = act.primary ? "btn-primary" : "seg-btn";
    btn.textContent = act.label;
    btn.addEventListener("click", act.onClick);
    wrap.append(btn);
  }
  el("state-overlay").hidden = false;
}

function hideStateCard() {
  el("state-overlay").hidden = true;
}

function entityColor(ent) {
  if (!ent) return COLOR.subsystem;
  if (ent.kind === "task") {
    if (ent.status === "Blocked") return COLOR.taskBlocked;
    if (ent.status === "In Progress") return COLOR.taskProg;
    if (ent.status === "Done") return COLOR.taskDone;
    return COLOR.task;
  }
  if (ent.kind === "decision") {
    if (ent.status === "superseded") return COLOR.decisionSuperseded;
    if (ent.status === "proposed") return COLOR.decisionProposed;
    return COLOR.decision;
  }
  return COLOR[ent.kind] ?? COLOR.subsystem;
}

function entityCategory(ent) {
  if (!ent) return "subsystem";
  if (ent.kind === "folder") return "subsystem";
  if (ent.kind === "artifact") return "file";
  return ent.kind;
}

function isEntityVisible(ent) {
  if (!ent) return false;
  if (ent.kind === "project") return true;
  if (ent.status === "archived" && !state.filters.archived) return false;
  if (ent.kind === "decision" && ent.status === "superseded" && !state.filters.superseded) return false;
  return state.filters.entities.has(entityCategory(ent));
}

function computeLocalNeighborhood(rootId, hops) {
  if (!rootId || hops <= 0 || !state.entities.has(rootId)) return null;
  const allowed = new Set([rootId]);
  let frontier = [rootId];
  for (let step = 0; step < hops; step++) {
    const next = [];
    for (const id of frontier) {
      for (const l of state.links) {
        if (!state.filters.relations.has(l.relation)) continue;
        const other = l.from === id ? l.to : l.to === id ? l.from : null;
        if (other && !allowed.has(other) && isEntityVisible(state.entities.get(other))) {
          allowed.add(other);
          next.push(other);
        }
      }
    }
    frontier = next;
  }
  return allowed;
}

function visibleGraphSubset() {
  const localSet = state.localDepth > 0 ? computeLocalNeighborhood(state.selectedId, state.localDepth) : null;
  const nodes = [];
  const nodeIds = new Set();
  for (const ent of state.entities.values()) {
    if (!isEntityVisible(ent)) continue;
    if (localSet && !localSet.has(ent.id)) continue;
    nodes.push(ent);
    nodeIds.add(ent.id);
  }
  const links = state.links.filter((l) => state.filters.relations.has(l.relation) && nodeIds.has(l.from) && nodeIds.has(l.to));
  return { nodes, nodeIds, links };
}

function rebuildUnifiedModel(preservePositions = true) {
  const oldPos = new Map();
  if (preservePositions) {
    for (const sn of state.simNodes) {
      oldPos.set(sn.id, { x: sn.x, y: sn.y, vx: sn.vx, vy: sn.vy, x3: sn.x3, y3: sn.y3, z3: sn.z3 });
    }
  }

  const entities = new Map();
  const links = [];
  const seenLink = new Set();
  const addLink = (from, to, relation, provenance = "declared") => {
    const key = `${from}|${relation}|${to}`;
    if (seenLink.has(key)) return;
    seenLink.add(key);
    links.push({ from, to, relation, provenance });
  };

  if (state.graphRaw) {
    const rootNode = state.graphRaw.nodes.find((n) => n.kind === "project");
    if (rootNode) {
      entities.set(rootNode.id, {
        id: rootNode.id,
        rawId: state.projectId,
        kind: "project",
        label: rootNode.label,
        status: "active",
        table: "projects",
        updatedAt: rootNode.source?.updatedAt ?? null,
        raw: rootNode,
      });
    }
  }

  // Hierarchy nodes from /tree (rich metadata & paths) or fallback to graphRaw
  const rootFolderIds = new Set();
  if (state.treeNodes.length) {
    const projectLabel = state.graphRaw?.nodes?.find((x) => x.kind === "project")?.label;
    for (const n of state.treeNodes) {
      if (n.parentId === null && n.nodeType === "folder" && n.name === projectLabel) {
        rootFolderIds.add(n.id);
        continue;
      }
      const id = `node:${n.id}`;
      const mappedParent = n.parentId && !rootFolderIds.has(n.parentId) ? `node:${n.parentId}` : `project:${state.projectId}`;
      entities.set(id, {
        id,
        rawId: n.id,
        parentId: mappedParent,
        kind: n.nodeType,
        label: n.name,
        status: n.lifecycleState,
        table: "project_nodes",
        path: n.relativePath,
        description: n.description,
        sourceConversationId: n.sourceConversationId ?? null,
        version: n.version,
        updatedAt: n.updatedAt,
        raw: n,
      });
      addLink(mappedParent, id, "contains", "declared");
    }
  } else if (state.graphRaw) {
    for (const n of state.graphRaw.nodes) {
      if (n.source?.table !== "project_nodes") continue;
      entities.set(n.id, {
        id: n.id,
        rawId: n.source.id,
        kind: n.kind,
        label: n.label,
        status: n.status ?? "planned",
        table: "project_nodes",
        updatedAt: n.source?.updatedAt ?? null,
        raw: n,
      });
    }
    for (const e of state.graphRaw.edges) addLink(e.from, e.to, e.relation, e.provenance);
  }

  // Tasks from /tasks or graphRaw
  const taskSource = state.tasks.length ? state.tasks : [];
  if (taskSource.length) {
    for (const t of taskSource) {
      const id = `task:${t.id}`;
      entities.set(id, {
        id,
        rawId: t.id,
        parentId: t.parentTaskId ? `task:${t.parentTaskId}` : `project:${state.projectId}`,
        kind: "task",
        label: t.title,
        status: t.status,
        priority: t.priority,
        description: t.description,
        acceptanceCriteria: t.acceptanceCriteria,
        version: t.version,
        table: "tasks",
        updatedAt: t.updatedAt,
        raw: t,
      });
      addLink(t.parentTaskId ? `task:${t.parentTaskId}` : `project:${state.projectId}`, id, "contains", "declared");
    }
  }
  if (state.graphRaw) {
    for (const n of state.graphRaw.nodes) {
      if (n.source?.table === "tasks" && !entities.has(n.id)) {
        entities.set(n.id, {
          id: n.id,
          rawId: n.source.id,
          kind: "task",
          label: n.label,
          status: n.status,
          version: n.source.version,
          table: "tasks",
          updatedAt: n.source.updatedAt,
          raw: n,
        });
      }
    }
    for (const e of state.graphRaw.edges) {
      if (e.relation === "depends_on" || e.relation === "contains") {
        addLink(e.from, e.to, e.relation, e.provenance);
      }
    }
  }

  // Decisions from /decisions
  for (const d of state.decisions) {
    const id = `decision:${d.id}`;
    entities.set(id, {
      id,
      rawId: d.id,
      kind: "decision",
      label: d.title,
      status: d.status,
      rationale: d.rationale,
      details: d.details,
      taskId: d.taskId,
      conversationId: d.conversationId,
      supersededByDecisionId: d.supersededByDecisionId,
      nodeIds: d.nodeIds ?? [],
      table: "decisions",
      updatedAt: d.updatedAt,
      raw: d,
    });
    if (d.taskId && entities.has(`task:${d.taskId}`)) {
      addLink(id, `task:${d.taskId}`, "governs", "canonical");
    }
    for (const nid of d.nodeIds ?? []) {
      if (entities.has(`node:${nid}`)) addLink(id, `node:${nid}`, "governs", "canonical");
    }
    if (!d.taskId && !(d.nodeIds?.length) && entities.has(`project:${state.projectId}`)) {
      addLink(id, `project:${state.projectId}`, "governs", "canonical");
    }
    if (d.supersededByDecisionId) {
      addLink(`decision:${d.supersededByDecisionId}`, id, "supersedes", "canonical");
    }
  }

  // Conversations (untrusted provenance)
  for (const c of state.conversations) {
    const id = `conv:${c.id}`;
    entities.set(id, {
      id,
      rawId: c.id,
      kind: "conversation",
      label: c.title,
      status: c.provenance,
      summary: c.summary,
      summaryOrigin: c.summaryOrigin,
      excerptSha256: c.excerptSha256,
      source: c.source,
      externalRef: c.externalRef,
      linkedTaskIds: c.linkedTaskIds ?? [],
      linkedDecisionIds: c.linkedDecisionIds ?? [],
      linkedNodeIds: c.linkedNodeIds ?? [],
      table: "conversations",
      updatedAt: c.updatedAt,
      raw: c,
    });
    for (const tid of c.linkedTaskIds ?? []) {
      if (entities.has(`task:${tid}`)) addLink(id, `task:${tid}`, "referenced_in", "untrusted_data");
    }
    for (const did of c.linkedDecisionIds ?? []) {
      if (entities.has(`decision:${did}`)) addLink(id, `decision:${did}`, "referenced_in", "untrusted_data");
    }
    for (const nid of c.linkedNodeIds ?? []) {
      if (entities.has(`node:${nid}`)) addLink(id, `node:${nid}`, "referenced_in", "untrusted_data");
    }
  }

  // Persisted task_nodes links loaded on demand or preloaded
  for (const [tid, tLinks] of state.taskLogicalLinks.entries()) {
    if (!entities.has(`task:${tid}`)) continue;
    for (const tl of tLinks) {
      if (entities.has(`node:${tl.nodeId}`)) {
        addLink(`task:${tid}`, `node:${tl.nodeId}`, "affects", "declared");
      }
    }
  }

  // Build visual subsystem clusters without altering canonical links
  const subsystemOrder = [...entities.values()].filter((e) => e.kind === "subsystem" || (e.kind === "folder" && e.parentId === `project:${state.projectId}`));
  const subPalette = ["#56b6c2", "#7f6df2", "#e5a952", "#58c0a3", "#7da2d9", "#d19a66"];
  const clusterOf = new Map();
  const clusters = new Map();
  subsystemOrder.forEach((sub, i) => {
    const c = { id: sub.id, label: sub.label, color: subPalette[i % subPalette.length], memberIds: new Set([sub.id]), sectorAngle: (i / Math.max(1, subsystemOrder.length)) * Math.PI * 2 };
    clusters.set(sub.id, c);
    clusterOf.set(sub.id, sub.id);
  });
  let changed = true;
  for (let pass = 0; pass < 6 && changed; pass++) {
    changed = false;
    for (const l of links) {
      if (l.relation !== "contains") continue;
      const cid = clusterOf.get(l.from);
      if (cid && !clusterOf.has(l.to)) {
        clusterOf.set(l.to, cid);
        clusters.get(cid).memberIds.add(l.to);
        changed = true;
      }
    }
  }
  for (const ent of entities.values()) {
    if (clusterOf.has(ent.id) || ent.kind === "project") continue;
    const votes = new Map();
    for (const l of links) {
      if (l.relation === "contains") continue;
      const other = l.from === ent.id ? l.to : l.to === ent.id ? l.from : null;
      const cid = other ? clusterOf.get(other) : null;
      if (cid) votes.set(cid, (votes.get(cid) ?? 0) + 1);
    }
    if (votes.size) {
      const top = [...votes.entries()].sort((a, b) => b[1] - a[1])[0][0];
      clusterOf.set(ent.id, top);
      clusters.get(top).memberIds.add(ent.id);
    }
  }
  state.clusters = clusters;

  // Preserve node degrees
  const degree = new Map();
  for (const l of links) {
    degree.set(l.from, (degree.get(l.from) ?? 0) + 1);
    degree.set(l.to, (degree.get(l.to) ?? 0) + 1);
  }

  state.entities = entities;
  state.links = links;

  // Build physics nodes seeded cleanly around subsystem sectors
  const simNodes = [];
  let idx = 0;
  const total = entities.size || 1;
  for (const ent of entities.values()) {
    const prev = oldPos.get(ent.id);
    const cid = clusterOf.get(ent.id) ?? null;
    const cl = cid ? clusters.get(cid) : null;
    const sector = cl ? cl.sectorAngle : (idx * 2.399963) % (Math.PI * 2);
    const spread = ent.kind === "subsystem" ? 150 : cl ? 215 + ((idx % 5) * 26) : 250 + Math.sqrt(idx + 1) * 18;
    const jitterAngle = sector + (((idx % 7) - 3) * 0.16);
    const deg = degree.get(ent.id) ?? 0;
    const baseRadius = ent.kind === "project" ? 13 : ent.kind === "subsystem" || ent.kind === "specification" || ent.kind === "decision" ? 8.2 : ent.kind === "task" ? 7.6 : 5.6;
    const radius = Math.min(15, baseRadius + Math.min(deg, 8) * 0.45);
    simNodes.push({
      id: ent.id,
      ent,
      clusterId: cid,
      deg,
      radius,
      x: prev ? prev.x : ent.kind === "project" ? 0 : Math.cos(jitterAngle) * spread,
      y: prev ? prev.y : ent.kind === "project" ? 0 : Math.sin(jitterAngle) * spread,
      vx: prev ? prev.vx : 0,
      vy: prev ? prev.vy : 0,
      fx: null,
      fy: null,
      x3: prev ? prev.x3 : Math.cos(jitterAngle) * (1.2 + (idx / total) * 2.2),
      y3: prev ? prev.y3 : ((idx % 5) - 2) * 0.55,
      z3: prev ? prev.z3 : Math.sin(jitterAngle) * (1.2 + (idx / total) * 2.2),
    });
    idx += 1;
  }
  state.simNodes = simNodes;

  if (!preservePositions || state.alpha < 0.25) state.alpha = 1;
  startLoop();
  renderExplorer();
  updateStatusCounts();
  if (state.mode === "mindmap") renderMindMap();
}

function updateStatusCounts() {
  const sub = visibleGraphSubset();
  el("status-counts").textContent = `${sub.nodes.length} nodes · ${sub.links.length} relationships`;
  if (state.graphRaw) {
    el("status-rev").textContent = `full-v2: ${state.graphRaw.revision.slice(0, 12)}`;
  } else {
    el("status-rev").textContent = "rev —";
  }
}

function wrapLines(ctx, text, maxWidth, maxLines = 2) {
  const words = String(text ?? "").split(/\s+/).filter(Boolean);
  if (!words.length) return [""];
  const lines = [];
  let cur = "";
  for (const w of words) {
    const test = cur ? `${cur} ${w}` : w;
    if (ctx.measureText(test).width <= maxWidth) {
      cur = test;
    } else {
      if (cur) lines.push(cur);
      if (lines.length >= maxLines) {
        lines[maxLines - 1] = lines[maxLines - 1].replace(/.{0,2}$/, "") + "…";
        return lines;
      }
      cur = w;
    }
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  return lines;
}

// ---------- Force Physics & High-DPI Canvas Renderer ----------
function stepPhysics(subset) {
  if (state.alpha < 0.008) return;
  const visibleMap = new Map();
  const activeNodes = state.simNodes.filter((n) => {
    if (!subset.nodeIds.has(n.id)) return false;
    visibleMap.set(n.id, n);
    return true;
  });

  // Compute live subsystem centroids for gentle intra-cluster grouping
  const centroids = new Map();
  for (const n of activeNodes) {
    if (!n.clusterId) continue;
    const c = centroids.get(n.clusterId) ?? { sx: 0, sy: 0, count: 0 };
    c.sx += n.x;
    c.sy += n.y;
    c.count += 1;
    centroids.set(n.clusterId, c);
  }

  const repel = state.filters.repel;
  for (let i = 0; i < activeNodes.length; i++) {
    const a = activeNodes[i];
    // Mild centering gravity + subsystem cluster anchor pull
    a.vx -= a.x * 0.009 * state.alpha;
    a.vy -= a.y * 0.009 * state.alpha;
    if (a.clusterId && a.ent.kind !== "project") {
      const cen = centroids.get(a.clusterId);
      if (cen && cen.count > 1) {
        const cx = cen.sx / cen.count;
        const cy = cen.sy / cen.count;
        a.vx += (cx - a.x) * 0.022 * state.alpha;
        a.vy += (cy - a.y) * 0.022 * state.alpha;
      }
    }
    for (let j = i + 1; j < activeNodes.length; j++) {
      const b = activeNodes[j];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d2 = dx * dx + dy * dy + 0.1;
      if (d2 > 130000) continue;
      const clusterBoost = a.clusterId && b.clusterId && a.clusterId !== b.clusterId ? 1.45 : 1.0;
      const f = (repel * clusterBoost * state.alpha) / d2;
      const fx = dx * f;
      const fy = dy * f;
      a.vx -= fx;
      a.vy -= fy;
      b.vx += fx;
      b.vy += fy;
    }
  }

  for (const l of subset.links) {
    const a = visibleMap.get(l.from);
    const b = visibleMap.get(l.to);
    if (!a || !b) continue;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy) || 1;
    const target = l.relation === "contains" ? 108 : l.relation === "governs" ? 136 : 154;
    const strength = l.relation === "contains" ? 0.068 : 0.034;
    const k = ((dist - target) / dist) * strength * state.alpha;
    const fx = dx * k;
    const fy = dy * k;
    a.vx += fx;
    a.vy += fy;
    b.vx -= fx;
    b.vy -= fy;
  }

  for (const n of activeNodes) {
    if (n.fx !== null) {
      n.x = n.fx;
      n.y = n.fy;
      n.vx = 0;
      n.vy = 0;
      continue;
    }
    n.vx *= 0.82;
    n.vy *= 0.82;
    n.x += Math.max(-18, Math.min(18, n.vx));
    n.y += Math.max(-18, Math.min(18, n.vy));
  }
  state.alpha *= 0.986;
}

function fitForceCamera() {
  const sub = visibleGraphSubset();
  const rect = forceCanvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const pts = state.simNodes.filter((n) => sub.nodeIds.has(n.id));
  if (!pts.length) return;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of pts) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x + 1);
    maxY = Math.max(maxY, p.y + 1);
  }
  const w = Math.max(140, maxX - minX + 190);
  const h = Math.max(140, maxY - minY + 210);
  const scale = Math.min(1.5, Math.max(0.28, Math.min(rect.width / w, rect.height / h) * 0.84));
  state.cam2d.scale = scale;
  state.cam2d.x = rect.width / 2 - ((minX + maxX) / 2) * scale;
  state.cam2d.y = rect.height / 2 - ((minY + maxY) / 2) * scale;
}

function drawForceFrame() {
  if (state.mode !== "graph") return;
  const rect = forceCanvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.round(rect.width * dpr);
  const h = Math.round(rect.height * dpr);
  if (forceCanvas.width !== w || forceCanvas.height !== h) {
    forceCanvas.width = w;
    forceCanvas.height = h;
  }

  const subset = visibleGraphSubset();
  stepPhysics(subset);

  forceCtx.save();
  forceCtx.scale(dpr, dpr);
  forceCtx.clearRect(0, 0, rect.width, rect.height);

  if (subset.nodes.length === 0 && state.projectId && el("state-overlay").hidden) {
    showStateCard(
      state.entities.size === 0 ? "Empty Vault" : "Filtered Out",
      state.entities.size === 0 ? "This project has no graph entities yet." : "All entities are hidden by current filters.",
      state.entities.size === 0 ? "Create specifications, tasks, or architectural decisions to populate the knowledge graph." : "Reset filters or include archived/superseded entities to inspect hidden items.",
      state.entities.size === 0 ? [] : [{ label: "Reset filters", primary: true, onClick: resetFilters }],
    );
  }

  const focusId = state.hoveredId ?? state.selectedId;
  const focusNeighbors = new Set();
  if (focusId) {
    focusNeighbors.add(focusId);
    for (const l of subset.links) {
      if (l.from === focusId) focusNeighbors.add(l.to);
      if (l.to === focusId) focusNeighbors.add(l.from);
    }
  }

  const posMap = new Map();
  for (const n of state.simNodes) {
    if (subset.nodeIds.has(n.id)) posMap.set(n.id, n);
  }

  forceCtx.translate(state.cam2d.x, state.cam2d.y);
  forceCtx.scale(state.cam2d.scale, state.cam2d.scale);

  // Subtle Obsidian subsystem cluster halos
  for (const cl of state.clusters.values()) {
    const members = [];
    for (const id of cl.memberIds) {
      const m = posMap.get(id);
      if (m) members.push(m);
    }
    if (members.length < 2) continue;
    let sx = 0, sy = 0;
    for (const m of members) { sx += m.x; sy += m.y; }
    const cx = sx / members.length;
    const cy = sy / members.length;
    let rad = 52;
    for (const m of members) rad = Math.max(rad, Math.hypot(m.x - cx, m.y - cy) + 34);
    forceCtx.save();
    forceCtx.globalAlpha = focusId ? 0.25 : 0.72;
    forceCtx.beginPath();
    forceCtx.arc(cx, cy, rad, 0, Math.PI * 2);
    forceCtx.fillStyle = `${cl.color}12`;
    forceCtx.fill();
    forceCtx.strokeStyle = `${cl.color}42`;
    forceCtx.lineWidth = 1.2 / Math.max(0.55, state.cam2d.scale);
    forceCtx.setLineDash([5, 5]);
    forceCtx.stroke();
    forceCtx.setLineDash([]);
    if (state.cam2d.scale >= 0.36 && members.length >= 3) {
      const cFont = Math.max(10, Math.min(13, 10.5 / Math.max(0.5, state.cam2d.scale)));
      forceCtx.font = `600 ${cFont}px Inter, system-ui, sans-serif`;
      forceCtx.fillStyle = cl.color;
      forceCtx.textAlign = "center";
      forceCtx.textBaseline = "bottom";
      forceCtx.fillText(cl.label.toUpperCase(), cx, cy - rad - 4);
    }
    forceCtx.restore();
  }

  // Pair count for parallel curved links
  const pairSeen = new Map();
  const focusEdgeLabels = [];

  // Curved / typed edges
  for (const l of subset.links) {
    const a = posMap.get(l.from);
    const b = posMap.get(l.to);
    if (!a || !b) continue;
    const pairKey = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
    const idx = pairSeen.get(pairKey) ?? 0;
    pairSeen.set(pairKey, idx + 1);
    const isFocusEdge = !focusId || l.from === focusId || l.to === focusId;

    forceCtx.save();
    forceCtx.globalAlpha = focusId ? (isFocusEdge ? 0.92 : 0.1) : (l.relation === "contains" ? 0.42 : 0.68);
    forceCtx.lineWidth = (isFocusEdge && focusId ? 2.0 : 1.25) / Math.max(0.55, state.cam2d.scale * 0.75);
    if (l.relation === "depends_on") {
      forceCtx.strokeStyle = "#9d8df7";
      forceCtx.setLineDash([6, 4]);
    } else if (l.relation === "governs") {
      forceCtx.strokeStyle = "#b496ff";
    } else if (l.relation === "affects") {
      forceCtx.strokeStyle = "#56b6c2";
    } else if (l.relation === "supersedes") {
      forceCtx.strokeStyle = "#e5c07b";
      forceCtx.setLineDash([3, 3]);
    } else if (l.relation === "referenced_in") {
      forceCtx.strokeStyle = "#7a8399";
      forceCtx.setLineDash([2, 3]);
    } else {
      forceCtx.strokeStyle = "#485168";
    }

    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    const curveSign = idx === 0 ? (l.relation === "contains" ? 0 : 0.08) : ((idx % 2 === 1 ? 1 : -1) * (0.14 + Math.floor(idx / 2) * 0.08));
    const cpx = (a.x + b.x) / 2 + nx * len * curveSign;
    const cpy = (a.y + b.y) / 2 + ny * len * curveSign;

    forceCtx.beginPath();
    forceCtx.moveTo(a.x, a.y);
    forceCtx.quadraticCurveTo(cpx, cpy, b.x, b.y);
    forceCtx.stroke();

    if (state.filters.arrows && state.cam2d.scale > 0.32) {
      const tx = b.x - cpx;
      const ty = b.y - cpy;
      const ang = Math.atan2(ty || dy, tx || dx);
      const tipX = b.x - Math.cos(ang) * (b.radius + 3);
      const tipY = b.y - Math.sin(ang) * (b.radius + 3);
      forceCtx.setLineDash([]);
      forceCtx.fillStyle = forceCtx.strokeStyle;
      forceCtx.beginPath();
      forceCtx.moveTo(tipX, tipY);
      forceCtx.lineTo(tipX - Math.cos(ang - 0.42) * 6.5, tipY - Math.sin(ang - 0.42) * 6.5);
      forceCtx.lineTo(tipX - Math.cos(ang + 0.42) * 6.5, tipY - Math.sin(ang + 0.42) * 6.5);
      forceCtx.closePath();
      forceCtx.fill();
    }
    if (focusId && isFocusEdge && l.relation !== "contains") {
      focusEdgeLabels.push({
        x: 0.25 * a.x + 0.5 * cpx + 0.25 * b.x,
        y: 0.25 * a.y + 0.5 * cpy + 0.25 * b.y,
        text: l.relation,
        color: forceCtx.strokeStyle,
      });
    }
    forceCtx.restore();
  }

  // Edge relation badge pills on active selection/hover
  for (const elbl of focusEdgeLabels) {
    forceCtx.save();
    const fz = Math.max(9.5, 10.5 / Math.max(0.7, state.cam2d.scale));
    forceCtx.font = `600 ${fz}px JetBrains Mono, ui-monospace, monospace`;
    const tw = forceCtx.measureText(elbl.text).width;
    forceCtx.fillStyle = "rgba(17, 19, 24, 0.92)";
    forceCtx.strokeStyle = elbl.color;
    forceCtx.lineWidth = 1 / Math.max(0.7, state.cam2d.scale);
    forceCtx.beginPath();
    forceCtx.roundRect(elbl.x - tw / 2 - 5, elbl.y - fz * 0.65, tw + 10, fz * 1.35, 4);
    forceCtx.fill();
    forceCtx.stroke();
    forceCtx.fillStyle = "#e6e9f2";
    forceCtx.textAlign = "center";
    forceCtx.textBaseline = "middle";
    forceCtx.fillText(elbl.text, elbl.x, elbl.y);
    forceCtx.restore();
  }

  // Nodes (shapes first, then collision-free readable labels + full focus pill)
  const labelQueue = [];
  for (const n of posMap.values()) {
    const isSelected = n.id === state.selectedId;
    const isHovered = n.id === state.hoveredId;
    const isNeighbor = !focusId || focusNeighbors.has(n.id);
    const col = entityColor(n.ent);

    forceCtx.save();
    forceCtx.globalAlpha = isNeighbor ? 1 : 0.16;

    if (isSelected || isHovered) {
      forceCtx.beginPath();
      forceCtx.arc(n.x, n.y, n.radius + 6, 0, Math.PI * 2);
      forceCtx.fillStyle = isSelected ? "rgba(127, 109, 242, 0.28)" : "rgba(220, 223, 228, 0.16)";
      forceCtx.fill();
      forceCtx.strokeStyle = isSelected ? "#c4b8ff" : "#dcdfe4";
      forceCtx.lineWidth = 1.8 / Math.max(0.6, state.cam2d.scale);
      forceCtx.stroke();
    }

    forceCtx.beginPath();
    forceCtx.arc(n.x, n.y, n.radius, 0, Math.PI * 2);
    forceCtx.fillStyle = col;
    forceCtx.fill();
    if (n.ent.status === "superseded" || n.ent.status === "archived") {
      forceCtx.strokeStyle = "#dcdfe4";
      forceCtx.lineWidth = 1.1;
      forceCtx.stroke();
    }
    forceCtx.restore();

    const showLabel = state.filters.labels && (
      isSelected || isHovered ||
      (focusId && isNeighbor && state.cam2d.scale > 0.34) ||
      state.cam2d.scale >= 0.65 ||
      (state.cam2d.scale >= 0.36 && (n.ent.kind === "project" || n.deg >= 3 || n.ent.kind === "subsystem" || n.ent.kind === "specification"))
    );
    if (showLabel) {
      const priority = isSelected ? 5 : isHovered ? 4 : isNeighbor && focusId ? 3 : n.ent.kind === "project" || n.ent.kind === "subsystem" ? 2 : 1;
      labelQueue.push({ n, isSelected, isHovered, isNeighbor, priority });
    }
  }

  labelQueue.sort((a, b) => (b.priority - a.priority) || (b.n.deg - a.n.deg));
  const placedBoxes = [];
  for (const item of labelQueue) {
    const { n, isSelected, isHovered, isNeighbor } = item;
    const isFocusNode = isSelected || isHovered;
    const fontSize = isFocusNode
      ? Math.max(12, Math.min(15, 13 / Math.max(0.65, state.cam2d.scale)))
      : Math.max(11, Math.min(14, 12 / Math.max(0.65, state.cam2d.scale)));
    forceCtx.font = `${isFocusNode ? "650 " : "500 "}${fontSize}px Inter, system-ui, sans-serif`;

    // Full untruncated multi-line label on selection/hover; crisp semantic width otherwise
    const lines = isFocusNode
      ? wrapLines(forceCtx, n.ent.label, 260, 3)
      : [n.ent.label.length > 34 ? n.ent.label.slice(0, 33) + "…" : n.ent.label];
    const maxW = Math.max(...lines.map((ln) => forceCtx.measureText(ln).width));
    const lineH = fontSize + 4;
    const totalH = lines.length * lineH + (isFocusNode ? 6 : 4);
    const padX = isFocusNode ? 9 : 6;
    const bw = maxW + padX * 2;
    const bx = n.x - bw / 2;
    const by = isFocusNode ? (n.y - n.radius - totalH - 8) : (n.y + n.radius + 5);
    const box = { x1: bx, y1: by, x2: bx + bw, y2: by + totalH };
    const overlaps = placedBoxes.some((b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2));
    if (overlaps && item.priority < 3) continue;
    placedBoxes.push(box);

    forceCtx.save();
    forceCtx.globalAlpha = isNeighbor ? 1 : 0.2;
    forceCtx.fillStyle = isFocusNode ? "rgba(22, 24, 34, 0.96)" : "rgba(17, 19, 24, 0.84)";
    forceCtx.beginPath();
    forceCtx.roundRect(box.x1, box.y1, bw, totalH, isFocusNode ? 6 : 4);
    forceCtx.fill();
    if (isFocusNode) {
      forceCtx.strokeStyle = isSelected ? "#9b8af8" : "#7d88a8";
      forceCtx.lineWidth = 1.4 / Math.max(0.65, state.cam2d.scale);
      forceCtx.stroke();
    }
    forceCtx.textAlign = "center";
    forceCtx.textBaseline = "top";
    forceCtx.fillStyle = isFocusNode ? "#ffffff" : isNeighbor ? "#e4e7f0" : "#6c7385";
    lines.forEach((ln, li) => {
      forceCtx.fillText(ln, n.x, box.y1 + (isFocusNode ? 4 : 2) + li * lineH);
    });
    forceCtx.restore();
  }

  forceCtx.restore();
}

function startLoop() {
  if (state.rafId) return;
  const tick = () => {
    state.rafId = 0;
    if (state.mode === "graph") {
      drawForceFrame();
      if (state.alpha >= 0.008) state.rafId = requestAnimationFrame(tick);
    } else if (state.mode === "3d") {
      draw3DFrame();
    }
  };
  state.rafId = requestAnimationFrame(tick);
}

// ---------- Hierarchical Mind Map (XMind Architectural Clarity) ----------
function wrapCardText(label, maxChars = 30) {
  const words = String(label ?? "").split(/\s+/).filter(Boolean);
  if (!words.length) return [""];
  const lines = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (next.length <= maxChars) cur = next;
    else {
      if (cur) lines.push(cur);
      if (lines.length === 1) {
        const rem = [w, ...words.slice(words.indexOf(w) + 1)].join(" ");
        lines.push(rem.length > maxChars ? rem.slice(0, maxChars - 1) + "…" : rem);
        return lines;
      }
      cur = w.slice(0, maxChars);
    }
  }
  if (cur && lines.length < 2) lines.push(cur);
  return lines;
}

function renderMindMap() {
  mmSvg.replaceChildren();
  const subset = visibleGraphSubset();
  if (!subset.nodes.length) return;

  const rootId = `project:${state.projectId}`;
  const entById = new Map(subset.nodes.map((n) => [n.id, n]));
  const mmNodes = new Map();
  for (const ent of subset.nodes) mmNodes.set(ent.id, ent);

  // Separate canonical hierarchy links from visual category groups without changing canonical state.links
  const treeChildren = new Map(); // parentId -> [{ id, color, grouped }]
  const addBranchChild = (pid, cid, color, grouped = false) => {
    const list = treeChildren.get(pid) ?? [];
    if (!list.some((x) => x.id === cid)) list.push({ id: cid, color, grouped });
    treeChildren.set(pid, list);
  };

  // Non-project canonical hierarchy links (project_nodes & parentTaskId sub-tasks)
  const branchPalette = ["#56b6c2", "#7da2d9", "#e5a952", "#58c0a3", "#a88bfa"];
  let branchIdx = 0;
  const subColors = new Map();

  for (const l of subset.links) {
    if (l.relation !== "contains") continue;
    if (l.from !== rootId) {
      addBranchChild(l.from, l.to, subColors.get(l.from) ?? "#7da2d9", false);
    } else {
      const childEnt = entById.get(l.to);
      if (childEnt && (childEnt.kind === "subsystem" || childEnt.kind === "folder" || childEnt.kind === "specification")) {
        const col = branchPalette[branchIdx++ % branchPalette.length];
        subColors.set(l.to, col);
        addBranchChild(rootId, l.to, col, false);
      }
    }
  }
  // Propagate subsystem branch theme color cleanly
  for (let pass = 0; pass < 4; pass++) {
    for (const [pid, list] of treeChildren.entries()) {
      const pCol = subColors.get(pid);
      if (!pCol) continue;
      for (const item of list) {
        if (!subColors.has(item.id)) subColors.set(item.id, pCol);
        item.color = pCol;
      }
    }
  }

  // Group top-level tasks under explicit visual group node (Execution Backlog)
  const topTasks = subset.nodes.filter((n) => n.kind === "task" && (!n.parentId || n.parentId === rootId));
  if (topTasks.length) {
    const groupTaskId = "group:tasks";
    mmNodes.set(groupTaskId, { id: groupTaskId, isGroup: true, kind: "visual group", label: `Execution Backlog (${topTasks.length})`, status: "canonical tasks" });
    addBranchChild(rootId, groupTaskId, "#58c0a3", true);
    for (const t of topTasks) addBranchChild(groupTaskId, t.id, "#58c0a3", true);
  }

  // Group architectural decisions + nest superseded ADRs beneath the ADR that supersedes them
  const decNodes = subset.nodes.filter((n) => n.kind === "decision");
  if (decNodes.length) {
    const groupDecId = "group:decisions";
    mmNodes.set(groupDecId, { id: groupDecId, isGroup: true, kind: "visual group", label: `Decision Architecture (${decNodes.length})`, status: "ADRs & lineage" });
    addBranchChild(rootId, groupDecId, "#a88bfa", true);
    const supersededChildIds = new Set();
    for (const l of subset.links) {
      if (l.relation === "supersedes" && entById.has(l.from) && entById.has(l.to)) {
        addBranchChild(l.from, l.to, "#e5c07b", false);
        supersededChildIds.add(l.to);
      }
    }
    for (const d of decNodes) {
      if (!supersededChildIds.has(d.id)) addBranchChild(groupDecId, d.id, "#a88bfa", true);
    }
  }

  // Any remaining orphan conversation/evidence nodes if filtered in
  const visitedCheck = new Set();
  const collectPlaced = (id) => {
    if (visitedCheck.has(id)) return;
    visitedCheck.add(id);
    for (const ch of treeChildren.get(id) ?? []) collectPlaced(ch.id);
  };
  if (mmNodes.has(rootId)) collectPlaced(rootId);
  for (const ent of subset.nodes) {
    if (!visitedCheck.has(ent.id)) {
      addBranchChild(rootId, ent.id, entityColor(ent), true);
      collectPlaced(ent.id);
    }
  }

  // Count non-tree cross-links per node
  const crossLinksAll = subset.links.filter((l) => l.relation !== "contains" && l.relation !== "supersedes");
  const crossCount = new Map();
  for (const l of crossLinksAll) {
    crossCount.set(l.from, (crossCount.get(l.from) ?? 0) + 1);
    crossCount.set(l.to, (crossCount.get(l.to) ?? 0) + 1);
  }

  // Deterministic XMind column/row sizing with readable 256px wrapped cards
  const cardW = 256, colGap = 312, vGap = 16;
  const dims = new Map();
  for (const [id, ent] of mmNodes.entries()) {
    const lines = wrapCardText(ent.label, 30);
    dims.set(id, { w: id === rootId ? 268 : cardW, h: lines.length > 1 ? 68 : 54, lines });
  }

  const visited = new Set();
  const pos = new Map();
  let curY = 0;

  function place(id, depth, branchCol = "#7f6df2") {
    if (visited.has(id) || !mmNodes.has(id)) return null;
    visited.add(id);
    const d = dims.get(id);
    const rawKids = state.collapsedMindmap.has(id) ? [] : (treeChildren.get(id) ?? []).filter((ch) => !visited.has(ch.id));
    if (!rawKids.length) {
      const y = curY;
      curY += d.h + vGap;
      pos.set(id, { x: depth * colGap, y, w: d.w, h: d.h, lines: d.lines, branchCol });
      return y + d.h / 2;
    }
    const childMids = [];
    for (const ch of rawKids) {
      const cy = place(ch.id, depth + 1, ch.color || branchCol);
      if (cy !== null) childMids.push(cy);
    }
    const mid = childMids.length ? (childMids[0] + childMids[childMids.length - 1]) / 2 : (curY + d.h / 2);
    const y = Math.max(0, mid - d.h / 2);
    pos.set(id, { x: depth * colGap, y, w: d.w, h: d.h, lines: d.lines, branchCol });
    return y + d.h / 2;
  }

  if (mmNodes.has(rootId)) place(rootId, 0, "#8f7df7");

  const vp = document.createElementNS(SVG_NS, "g");
  vp.setAttribute("id", "mm-viewport");
  vp.setAttribute("transform", `translate(${state.camMM.x}, ${state.camMM.y}) scale(${state.camMM.scale})`);

  // Draw strong colored XMind hierarchy branches
  for (const [pid, kids] of treeChildren.entries()) {
    if (state.collapsedMindmap.has(pid)) continue;
    const p1 = pos.get(pid);
    if (!p1) continue;
    for (const ch of kids) {
      const p2 = pos.get(ch.id);
      if (!p2) continue;
      const x1 = p1.x + p1.w, y1 = p1.y + p1.h / 2;
      const x2 = p2.x, y2 = p2.y + p2.h / 2;
      const dx = Math.max(32, Math.abs(x2 - x1) * 0.48);
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`);
      const isTraced = state.selectedId && (pid === state.selectedId || ch.id === state.selectedId);
      path.setAttribute("class", `mm-link${ch.grouped ? " mm-link-grouped" : ""}${isTraced ? " traced" : ""}`);
      path.setAttribute("stroke", ch.color || "#6c7694");
      vp.append(path);
    }
  }

  // Draw optional XMind cross-branch relationship arcs (focused node or top governance/dependency arcs)
  if (state.showCrossLinks) {
    let maxRight = 0;
    for (const p of pos.values()) maxRight = Math.max(maxRight, p.x + p.w);
    const shownCross = state.selectedId
      ? crossLinksAll.filter((l) => l.from === state.selectedId || l.to === state.selectedId)
      : crossLinksAll.slice(0, 10);
    shownCross.forEach((l, ci) => {
      const p1 = pos.get(l.from);
      const p2 = pos.get(l.to);
      if (!p1 || !p2) return;
      const arcOut = maxRight + 38 + (ci % 5) * 32;
      const x1 = p1.x + p1.w, y1 = p1.y + p1.h / 2;
      const x2 = p2.x + p2.w, y2 = p2.y + p2.h / 2;
      const arcCol = l.relation === "governs" ? "#b496ff" : l.relation === "affects" ? "#56b6c2" : l.relation === "depends_on" ? "#9d8df7" : "#e5c07b";
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", `M ${x1} ${y1} C ${arcOut} ${y1}, ${arcOut} ${y2}, ${x2} ${y2}`);
      path.setAttribute("class", "mm-crosslink");
      path.setAttribute("stroke", arcCol);
      vp.append(path);

      if (state.selectedId || ci < 6) {
        const my = (y1 + y2) / 2;
        const mx = Math.max(x1, x2) + 0.75 * (arcOut - Math.max(x1, x2));
        const pillG = document.createElementNS(SVG_NS, "g");
        pillG.setAttribute("class", "mm-cross-pill");
        const pr = document.createElementNS(SVG_NS, "rect");
        const pw = l.relation.length * 6.4 + 14;
        pr.setAttribute("x", String(mx - pw / 2));
        pr.setAttribute("y", String(my - 9));
        pr.setAttribute("width", String(pw));
        pr.setAttribute("height", "18");
        pr.setAttribute("rx", "9");
        pr.setAttribute("stroke", arcCol);
        const pt = document.createElementNS(SVG_NS, "text");
        pt.setAttribute("x", String(mx));
        pt.setAttribute("y", String(my));
        pt.textContent = l.relation;
        pillG.append(pr, pt);
        vp.append(pillG);
      }
    });
  }

  for (const [id, p] of pos.entries()) {
    const ent = mmNodes.get(id);
    if (!ent) continue;
    const isRoot = id === rootId;
    const isGroup = Boolean(ent.isGroup);
    const g = document.createElementNS(SVG_NS, "g");
    g.setAttribute("class", `mm-node ${isRoot ? "mm-root " : ""}${isGroup ? "mm-group " : ""}${id === state.selectedId ? "selected " : ""}${ent.status ? "status-" + String(ent.status).replace(/\s+/g, "-") : ""}`);
    g.setAttribute("transform", `translate(${p.x}, ${p.y})`);
    g.setAttribute("data-node-id", id);

    const rect = document.createElementNS(SVG_NS, "rect");
    rect.setAttribute("class", "mm-card");
    rect.setAttribute("width", String(p.w));
    rect.setAttribute("height", String(p.h));
    rect.setAttribute("rx", "8");
    rect.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (isGroup) {
        if (state.collapsedMindmap.has(id)) state.collapsedMindmap.delete(id);
        else state.collapsedMindmap.add(id);
        renderMindMap();
      } else {
        void selectEntity(id);
      }
    });

    const accent = document.createElementNS(SVG_NS, "rect");
    accent.setAttribute("class", "mm-accent");
    accent.setAttribute("width", "5");
    accent.setAttribute("height", String(p.h - 12));
    accent.setAttribute("x", "6");
    accent.setAttribute("y", "6");
    accent.setAttribute("rx", "2.5");
    accent.setAttribute("fill", isGroup ? p.branchCol : entityColor(ent));

    const title = document.createElementNS(SVG_NS, "text");
    title.setAttribute("class", "mm-title");
    title.setAttribute("x", "18");
    title.setAttribute("y", "20");
    p.lines.forEach((ln, li) => {
      const ts = document.createElementNS(SVG_NS, "tspan");
      ts.setAttribute("x", "18");
      ts.setAttribute("dy", li === 0 ? "0" : "15");
      ts.textContent = ln;
      title.append(ts);
    });

    const sub = document.createElementNS(SVG_NS, "text");
    sub.setAttribute("x", "18");
    sub.setAttribute("y", String(p.h - 10));
    sub.setAttribute("class", "mm-sub");
    sub.textContent = ent.status && ent.status !== "active" ? `${ent.kind} · ${ent.status}` : ent.kind;

    g.append(rect, accent, title, sub);

    const xCnt = crossCount.get(id) ?? 0;
    if (xCnt > 0) {
      const xb = document.createElementNS(SVG_NS, "text");
      xb.setAttribute("class", "mm-xlinks");
      xb.setAttribute("x", String(p.w - 14));
      xb.setAttribute("y", String(p.h - 10));
      xb.setAttribute("text-anchor", "end");
      xb.textContent = `↗ ${xCnt} link${xCnt > 1 ? "s" : ""}`;
      xb.addEventListener("click", (ev) => {
        ev.stopPropagation();
        state.showCrossLinks = true;
        el("btn-crosslinks").classList.add("active");
        void selectEntity(id);
      });
      g.append(xb);
    }

    const kids = treeChildren.get(id) ?? [];
    if (kids.length) {
      const tg = document.createElementNS(SVG_NS, "g");
      tg.setAttribute("class", "mm-toggle");
      tg.setAttribute("transform", `translate(${p.w}, ${p.h / 2})`);
      const c = document.createElementNS(SVG_NS, "circle");
      c.setAttribute("r", "10");
      const t = document.createElementNS(SVG_NS, "text");
      t.textContent = state.collapsedMindmap.has(id) ? `+${kids.length}` : "−";
      tg.append(c, t);
      tg.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (state.collapsedMindmap.has(id)) state.collapsedMindmap.delete(id);
        else state.collapsedMindmap.add(id);
        renderMindMap();
      });
      g.append(tg);
    }
    vp.append(g);
  }
  mmSvg.append(vp);

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of pos.values()) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x + p.w + (state.showCrossLinks ? 110 : 24));
    maxY = Math.max(maxY, p.y + p.h);
  }
  state.mmBounds = Number.isFinite(minX) ? { x: minX, y: minY, width: Math.max(280, maxX - minX), height: Math.max(120, maxY - minY) } : null;
}

function fitMindMap() {
  const b = state.mmBounds;
  const rect = mmSvg.getBoundingClientRect();
  if (!b || !rect.width || !rect.height) return;
  const scale = Math.min(1.06, Math.max(0.38, Math.min((rect.width - 76) / b.width, (rect.height - 96) / b.height)));
  state.camMM = {
    scale,
    x: Math.round((rect.width - b.width * scale) / 2 - b.x * scale),
    y: Math.round((rect.height - b.height * scale) / 2 - b.y * scale - 8),
  };
  renderMindMap();
}

// ---------- 3D Stratified Architectural Explorer ----------
function project3DPoint(px, py, pz, rect, scale) {
  const { yaw, pitch, panX, panY } = state.cam3d;
  const rx = px * Math.cos(yaw) - pz * Math.sin(yaw);
  const rz = px * Math.sin(yaw) + pz * Math.cos(yaw);
  const vy = py * Math.cos(pitch) - rz * Math.sin(pitch);
  const depth = py * Math.sin(pitch) + rz * Math.cos(pitch);
  const persp = 15 / Math.max(3.5, 15 - depth);
  return {
    x: rect.width / 2 + rx * scale * persp + panX,
    y: rect.height / 2 + vy * scale * persp + panY,
    depth,
    persp,
  };
}

function update3DHud() {
  const hud = el("hud-3d");
  if (!hud) return;
  const degYaw = Math.round(((state.cam3d.yaw * 180) / Math.PI) % 360);
  const degPitch = Math.round((state.cam3d.pitch * 180) / Math.PI);
  hud.textContent = `Yaw ${degYaw}° · Pitch ${degPitch}° · ${state.cam3d.zoom.toFixed(2)}× · Drag: Orbit · Shift+Drag: Pan · Click: Pick`;
}

function draw3DFrame() {
  if (state.mode !== "3d") return;
  const rect = canvas3d.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas3d.width = Math.round(rect.width * dpr);
  canvas3d.height = Math.round(rect.height * dpr);
  ctx3d.save();
  ctx3d.scale(dpr, dpr);

  const subset = visibleGraphSubset();
  const scale = Math.min(rect.width, rect.height) * 0.145 * state.cam3d.zoom;

  // Draw 3 stratified architectural layer planes so 3D vertical separation has clear meaning
  const planes = [
    { y: -1.35, label: "LAYER 1 · ADRs & SPECS", color: "rgba(168, 139, 250, 0.24)", half: 2.85 },
    { y: 0.0, label: "LAYER 2 · SUBSYSTEMS & ROOT", color: "rgba(86, 182, 194, 0.22)", half: 2.85 },
    { y: 1.35, label: "LAYER 3 · TASKS & FILES", color: "rgba(88, 192, 163, 0.22)", half: 2.85 },
  ];
  for (const pl of planes) {
    const c1 = project3DPoint(-pl.half, pl.y, -pl.half, rect, scale);
    const c2 = project3DPoint(pl.half, pl.y, -pl.half, rect, scale);
    const c3 = project3DPoint(pl.half, pl.y, pl.half, rect, scale);
    const c4 = project3DPoint(-pl.half, pl.y, pl.half, rect, scale);
    ctx3d.save();
    ctx3d.beginPath();
    ctx3d.moveTo(c1.x, c1.y);
    ctx3d.lineTo(c2.x, c2.y);
    ctx3d.lineTo(c3.x, c3.y);
    ctx3d.lineTo(c4.x, c4.y);
    ctx3d.closePath();
    ctx3d.fillStyle = "rgba(24, 27, 37, 0.22)";
    ctx3d.fill();
    ctx3d.strokeStyle = pl.color;
    ctx3d.lineWidth = 1;
    ctx3d.stroke();
    ctx3d.font = "600 10px JetBrains Mono, ui-monospace, monospace";
    ctx3d.fillStyle = pl.color.replace(/0\.\d+/, "0.78");
    ctx3d.fillText(pl.label, c1.x + 8, c1.y - 5);
    ctx3d.restore();
  }

  const projected = [];
  for (const n of state.simNodes) {
    if (!subset.nodeIds.has(n.id)) continue;
    const tierY = n.ent.kind === "decision" ? -1.35 : n.ent.kind === "specification" ? -0.95 : (n.ent.kind === "project" || n.ent.kind === "subsystem" || n.ent.kind === "folder") ? 0.0 : 1.35;
    const px = Math.max(-2.7, Math.min(2.7, n.x / 120));
    const pz = Math.max(-2.7, Math.min(2.7, n.y / 120));
    const pt = project3DPoint(px, tierY, pz, rect, scale);
    const basePt = project3DPoint(px, 0.0, pz, rect, scale);
    projected.push({
      id: n.id,
      ent: n.ent,
      x: pt.x,
      y: pt.y,
      baseX: basePt.x,
      baseY: basePt.y,
      depth: pt.depth,
      radius: Math.max(4, (n.radius * 0.9) * pt.persp),
    });
  }
  projected.sort((a, b) => a.depth - b.depth);
  state.cam3d.projected = projected;
  const pMap = new Map(projected.map((p) => [p.id, p]));

  const focusId = state.hoveredId ?? state.selectedId;
  // Subtle elevation drop stems so users see which horizontal cluster sits above/below Layer 2
  for (const p of projected) {
    if (Math.abs(p.y - p.baseY) < 4) continue;
    ctx3d.save();
    ctx3d.globalAlpha = focusId && focusId !== p.id ? 0.09 : 0.24;
    ctx3d.strokeStyle = entityColor(p.ent);
    ctx3d.setLineDash([2, 3]);
    ctx3d.beginPath();
    ctx3d.moveTo(p.x, p.y);
    ctx3d.lineTo(p.baseX, p.baseY);
    ctx3d.stroke();
    ctx3d.restore();
  }

  for (const l of subset.links) {
    const a = pMap.get(l.from);
    const b = pMap.get(l.to);
    if (!a || !b) continue;
    const isHit = !focusId || l.from === focusId || l.to === focusId;
    ctx3d.save();
    ctx3d.strokeStyle = l.relation === "governs" ? "#b496ff" : l.relation === "depends_on" ? "#9d8df7" : l.relation === "affects" ? "#56b6c2" : l.relation === "supersedes" ? "#e5c07b" : "#434c64";
    ctx3d.globalAlpha = focusId ? (isHit ? 0.88 : 0.1) : (l.relation === "contains" ? 0.3 : 0.56);
    ctx3d.lineWidth = isHit && focusId ? 1.8 : 1.05;
    if (l.relation === "depends_on") ctx3d.setLineDash([5, 4]);
    ctx3d.beginPath();
    ctx3d.moveTo(a.x, a.y);
    ctx3d.lineTo(b.x, b.y);
    ctx3d.stroke();
    ctx3d.restore();
  }

  const placed3d = [];
  for (const p of projected) {
    const fog = Math.max(0.42, Math.min(1, (p.depth + 4.5) / 7));
    const isSelected = p.id === state.selectedId;
    const isHovered = p.id === state.hoveredId;
    const col = entityColor(p.ent);
    ctx3d.save();
    ctx3d.globalAlpha = isSelected || isHovered ? 1 : fog;
    if (isSelected || isHovered) {
      ctx3d.beginPath();
      ctx3d.arc(p.x, p.y, p.radius + 6, 0, Math.PI * 2);
      ctx3d.fillStyle = isSelected ? "rgba(127, 109, 242, 0.32)" : "rgba(220, 223, 228, 0.18)";
      ctx3d.fill();
      ctx3d.strokeStyle = isSelected ? "#c4b8ff" : "#dcdfe4";
      ctx3d.lineWidth = 1.6;
      ctx3d.stroke();
    }
    const grad = ctx3d.createRadialGradient(p.x - p.radius * 0.3, p.y - p.radius * 0.3, p.radius * 0.15, p.x, p.y, p.radius);
    grad.addColorStop(0, "#ffffff");
    grad.addColorStop(0.28, col);
    grad.addColorStop(1, col);
    ctx3d.beginPath();
    ctx3d.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
    ctx3d.fillStyle = grad;
    ctx3d.fill();

    if (isSelected || isHovered || p.ent.kind === "project" || p.ent.kind === "subsystem" || p.depth > -0.35) {
      const fullTxt = isSelected || isHovered ? p.ent.label : (p.ent.label.length > 26 ? p.ent.label.slice(0, 25) + "…" : p.ent.label);
      ctx3d.font = `${isSelected || isHovered ? "650 " : ""}11.5px Inter, system-ui, sans-serif`;
      const tw = ctx3d.measureText(fullTxt).width;
      const lx = p.x + p.radius + 7;
      const ly = p.y - 8;
      const box = { x1: lx - 4, y1: ly - 2, x2: lx + tw + 8, y2: ly + 17 };
      const collides = placed3d.some((b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2));
      if (!collides || isSelected || isHovered) {
        placed3d.push(box);
        if (isSelected || isHovered) {
          ctx3d.fillStyle = "rgba(22, 24, 34, 0.94)";
          ctx3d.strokeStyle = isSelected ? "#9b8af8" : "#7d88a8";
          ctx3d.beginPath();
          ctx3d.roundRect(box.x1, box.y1, box.x2 - box.x1, box.y2 - box.y1, 5);
          ctx3d.fill();
          ctx3d.stroke();
        }
        ctx3d.fillStyle = isSelected || isHovered ? "#ffffff" : "#d6dbe8";
        ctx3d.fillText(fullTxt, lx + 2, p.y + 4);
      }
    }
    ctx3d.restore();
  }
  update3DHud();
  ctx3d.restore();
}

// ---------- Explorer & Inspector Rendering ----------
function renderExplorer() {
  const container = el("explorer-body");
  container.replaceChildren();
  const q = state.explorerFilter.trim().toLowerCase();

  if (!state.projectId) {
    const p = document.createElement("p");
    p.className = "meta-muted";
    p.textContent = "Connect to load a project vault.";
    container.append(p);
    return;
  }

  const addTreeRow = (ent, depth, sublabel, childCount = 0) => {
    const row = document.createElement("div");
    row.className = "tree-row";
    for (let g = 0; g < depth; g++) {
      const guide = document.createElement("span");
      guide.className = "tree-guide";
      guide.style.left = `${14 + g * 14}px`;
      row.append(guide);
    }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tree-item" + (state.selectedId === ent.id ? " selected" : "");
    btn.style.paddingLeft = `${6 + depth * 14}px`;
    btn.title = ent.path ? `${ent.label} (${ent.path})` : ent.label;

    if (childCount > 0) {
      const caret = document.createElement("span");
      caret.className = "tree-caret";
      caret.textContent = state.collapsedExplorer.has(ent.id) ? "▸" : "▾";
      caret.title = state.collapsedExplorer.has(ent.id) ? "Expand branch" : "Collapse branch";
      caret.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (state.collapsedExplorer.has(ent.id)) state.collapsedExplorer.delete(ent.id);
        else state.collapsedExplorer.add(ent.id);
        renderExplorer();
      });
      btn.append(caret);
    } else if (depth > 0 && state.tab === "tree") {
      const spacer = document.createElement("span");
      spacer.className = "tree-caret-spacer";
      btn.append(spacer);
    }

    const dot = document.createElement("span");
    dot.className = "swatch";
    dot.style.background = entityColor(ent);

    const wrap = document.createElement("span");
    wrap.className = "tree-label-wrap";
    const lbl = document.createElement("span");
    lbl.className = "tree-label";
    lbl.textContent = ent.label;
    wrap.append(lbl);
    if (ent.path && ent.path !== ent.label) {
      const sp = document.createElement("span");
      sp.className = "tree-subpath";
      sp.textContent = ent.path;
      wrap.append(sp);
    }
    btn.append(dot, wrap);

    if (sublabel || childCount > 0) {
      const b = document.createElement("span");
      b.className = "tree-badge";
      b.textContent = childCount > 0 && sublabel ? `${sublabel} (${childCount})` : (sublabel || String(childCount));
      btn.append(b);
    }
    btn.addEventListener("click", () => selectEntity(ent.id));
    row.append(btn);
    container.append(row);
  };

  if (state.tab === "tree") {
    const nodes = [...state.entities.values()].filter((e) => e.table === "project_nodes" && (state.filters.archived || e.status !== "archived"));
    const byParent = new Map();
    for (const n of nodes) {
      const pk = n.parentId ?? `project:${state.projectId}`;
      const list = byParent.get(pk) ?? [];
      list.push(n);
      byParent.set(pk, list);
    }
    const root = state.entities.get(`project:${state.projectId}`);
    const rootKids = (byParent.get(`project:${state.projectId}`) ?? []).length;
    if (root && (!q || root.label.toLowerCase().includes(q))) addTreeRow(root, 0, "root", q ? 0 : rootKids);
    const walk = (parentId, depth) => {
      if (!q && state.collapsedExplorer.has(parentId)) return;
      for (const child of byParent.get(parentId) ?? []) {
        const match = !q || child.label.toLowerCase().includes(q) || (child.path ?? "").toLowerCase().includes(q);
        const childCount = (byParent.get(child.id) ?? []).length;
        if (match) addTreeRow(child, depth, child.kind, q ? 0 : childCount);
        walk(child.id, depth + 1);
      }
    };
    walk(`project:${state.projectId}`, 1);
  } else if (state.tab === "tasks") {
    const tasks = [...state.entities.values()].filter((e) => e.kind === "task" && (!q || e.label.toLowerCase().includes(q)));
    if (!tasks.length) {
      const p = document.createElement("p");
      p.className = "meta-muted";
      p.textContent = "No tasks found.";
      container.append(p);
    }
    for (const t of tasks) addTreeRow(t, 0, t.status);
  } else if (state.tab === "decisions") {
    const decs = [...state.entities.values()].filter((e) => e.kind === "decision" && (!q || e.label.toLowerCase().includes(q)));
    if (!decs.length) {
      const p = document.createElement("p");
      p.className = "meta-muted";
      p.textContent = "No architectural decisions recorded.";
      container.append(p);
    }
    for (const d of decs) addTreeRow(d, 0, d.status);
  } else if (state.tab === "conversations") {
    const convs = [...state.entities.values()].filter((e) => e.kind === "conversation" && (!q || e.label.toLowerCase().includes(q)));
    if (!convs.length) {
      const p = document.createElement("p");
      p.className = "meta-muted";
      p.textContent = "No linked conversation references.";
      container.append(p);
    }
    for (const c of convs) addTreeRow(c, 0, "untrusted");
  }
}

function updateBreadcrumb(ent) {
  const bc = el("breadcrumb");
  bc.replaceChildren();
  const proj = state.entities.get(`project:${state.projectId}`);
  if (proj) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "crumb-btn";
    b.textContent = proj.label;
    b.addEventListener("click", () => selectEntity(proj.id));
    bc.append(b);
  }
  if (ent && ent.id !== `project:${state.projectId}`) {
    const sep = document.createElement("span");
    sep.className = "crumb-sep";
    sep.textContent = "/";
    const b = document.createElement("button");
    b.type = "button";
    b.className = "crumb-btn";
    b.textContent = ent.label;
    bc.append(sep, b);
  }
}

function syncInspectorVisibility() {
  const show = Boolean(state.selectedId) || state.inspectorManualOpen;
  el("app").classList.toggle("right-collapsed", !show);
  el("rail-inspector").setAttribute("aria-pressed", String(show));
}

function renderInspector(ent) {
  syncInspectorVisibility();
  const host = el("inspector-content");
  host.replaceChildren();
  if (!ent) {
    el("inspector-kind-pill").textContent = "No selection";
    el("inspector-kind-pill").className = "pill";
    const p = document.createElement("p");
    p.className = "meta-muted";
    p.textContent = "Select any node, specification, task, architectural decision, or thread from the graph or explorer to inspect provenance, relationships, and evidence.";
    host.append(p);
    return;
  }

  el("inspector-kind-pill").textContent = ent.kind;
  el("inspector-kind-pill").className = "pill pill-accent";

  const statusPill = document.createElement("span");
  statusPill.className = "pill " + (ent.status === "Blocked" ? "pill-err" : ent.status === "Done" || ent.status === "accepted" || ent.status === "present" ? "pill-ok" : ent.status === "In Progress" || ent.status === "proposed" ? "pill-warn" : "");
  statusPill.textContent = ent.kind === "conversation" ? `untrusted_data · ${ent.status}` : (ent.status ?? "active");
  host.append(statusPill);

  const h = document.createElement("div");
  h.className = "insp-title";
  h.textContent = ent.label;
  host.append(h);

  // Quick contextual action bar
  const actionsBar = document.createElement("div");
  actionsBar.className = "insp-actions";
  const addAct = (label, onClick) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "insp-action-btn";
    b.textContent = label;
    b.addEventListener("click", onClick);
    actionsBar.append(b);
  };
  addAct(state.localDepth === 1 ? "Show All" : "Isolate 1-hop", () => {
    const nextD = state.localDepth === 1 ? 0 : 1;
    state.localDepth = nextD;
    for (const x of document.querySelectorAll("[data-depth]")) x.classList.toggle("active", Number(x.dataset.depth) === nextD);
    updateStatusCounts();
    state.alpha = 0.45;
    startLoop();
    renderInspector(ent);
    if (state.mode === "mindmap") { renderMindMap(); fitMindMap(); }
    if (state.mode === "3d") draw3DFrame();
  });
  addAct("Center View", () => {
    const sn = state.simNodes.find((x) => x.id === ent.id);
    if (state.mode === "graph" && sn) {
      const r = forceCanvas.getBoundingClientRect();
      state.cam2d.scale = Math.max(state.cam2d.scale, 1.05);
      state.cam2d.x = r.width / 2 - sn.x * state.cam2d.scale;
      state.cam2d.y = r.height / 2 - sn.y * state.cam2d.scale;
      drawForceFrame();
    } else if (state.mode === "mindmap") fitMindMap();
    else draw3DFrame();
  });
  addAct("Mind Map", () => setMode("mindmap"));
  addAct("3D View", () => setMode("3d"));
  host.append(actionsBar);

  const metaPairs = [
    ["Entity ID", ent.rawId],
    ent.path ? ["Path", ent.path] : null,
    ent.version !== undefined ? ["Version", `v${ent.version}`] : null,
    ent.priority ? ["Priority", ent.priority] : null,
    ent.source ? ["Source", `${ent.source}${ent.externalRef ? " / " + ent.externalRef : ""}`] : null,
    ent.excerptSha256 ? ["Excerpt SHA-256", ent.excerptSha256.slice(0, 16) + "…"] : null,
    ent.updatedAt ? ["Updated", ent.updatedAt] : null,
  ].filter(Boolean);

  for (const [k, v] of metaPairs) {
    const kv = document.createElement("div");
    kv.className = "insp-kv";
    const ks = document.createElement("span");
    ks.className = "insp-k";
    ks.textContent = k;
    const vs = document.createElement("span");
    vs.className = "insp-v mono";
    vs.textContent = String(v);
    kv.append(ks, vs);
    host.append(kv);
  }

  const bodyText = ent.acceptanceCriteria ?? ent.rationale ?? ent.description ?? ent.summary;
  if (bodyText) {
    const sec = document.createElement("div");
    sec.className = "insp-section";
    const h3 = document.createElement("h3");
    h3.textContent = ent.kind === "task" ? "Acceptance Criteria / Scope" : ent.kind === "decision" ? "Architectural Rationale" : ent.kind === "conversation" ? `Summary (Untrusted · ${ent.summaryOrigin})` : "Description";
    const box = document.createElement("div");
    box.className = "insp-body";
    box.textContent = bodyText;
    sec.append(h3, box);
    if (ent.details) {
      const box2 = document.createElement("div");
      box2.className = "insp-body";
      box2.textContent = ent.details;
      sec.append(box2);
    }
    host.append(sec);
  }

function renderGroupedLinks(container, items, isOutgoing) {
  const groups = new Map();
  for (const l of items) {
    const arr = groups.get(l.relation) ?? [];
    arr.push(l);
    groups.set(l.relation, arr);
  }
  for (const [rel, list] of groups.entries()) {
    const gLbl = document.createElement("div");
    gLbl.className = "insp-rel-group";
    gLbl.textContent = `${rel} (${list.length})`;
    container.append(gLbl);
    for (const l of list) {
      const other = state.entities.get(isOutgoing ? l.to : l.from);
      if (!other) continue;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "insp-link-btn";
      const sw = document.createElement("span");
      sw.className = "swatch";
      sw.style.background = entityColor(other);
      const txt = document.createElement("span");
      txt.textContent = other.label;
      btn.append(sw, txt);
      btn.addEventListener("click", () => selectEntity(other.id));
      container.append(btn);
    }
  }
}

  // Outgoing Links & Obsidian Backlinks grouped by relationship semantics
  const outgoing = state.links.filter((l) => l.from === ent.id && state.entities.has(l.to));
  const incoming = state.links.filter((l) => l.to === ent.id && state.entities.has(l.from));

  const linkSection = document.createElement("div");
  linkSection.className = "insp-section";
  const lh = document.createElement("h3");
  lh.textContent = `Outgoing Links (${outgoing.length})`;
  linkSection.append(lh);
  if (!outgoing.length) {
    const m = document.createElement("div");
    m.className = "meta-muted";
    m.textContent = "None";
    linkSection.append(m);
  } else {
    renderGroupedLinks(linkSection, outgoing, true);
  }
  host.append(linkSection);

  const backSection = document.createElement("div");
  backSection.className = "insp-section";
  const bh = document.createElement("h3");
  bh.textContent = `Backlinks (${incoming.length})`;
  backSection.append(bh);
  if (!incoming.length) {
    const m = document.createElement("div");
    m.className = "meta-muted";
    m.textContent = "No incoming references";
    backSection.append(m);
  } else {
    renderGroupedLinks(backSection, incoming, false);
  }
  host.append(backSection);

  // Task Context & Run Evidence
  if (ent.kind === "task") {
    const cached = state.taskEvidenceCache.get(ent.rawId);
    const evSec = document.createElement("div");
    evSec.className = "insp-section";
    const eh = document.createElement("h3");
    eh.textContent = "Review Context & Verification Evidence";
    evSec.append(eh);
    if (!cached) {
      const m = document.createElement("div");
      m.className = "meta-muted";
      m.textContent = "Loading task context & run evidence…";
      evSec.append(m);
    } else {
      if (cached.context?.graph?.reviewContextRevision) {
        const kv = document.createElement("div");
        kv.className = "insp-kv";
        const ks = document.createElement("span");
        ks.className = "insp-k";
        ks.textContent = cached.context.graph.reviewContextAlgorithm ?? "review-context";
        const vs = document.createElement("span");
        vs.className = "insp-v mono";
        vs.textContent = cached.context.graph.reviewContextRevision.slice(0, 16) + "…";
        kv.append(ks, vs);
        evSec.append(kv);
      }
      if (cached.context?.repositoryLinks?.length) {
        for (const rl of cached.context.repositoryLinks) {
          const card = document.createElement("div");
          card.className = "insp-card";
          card.textContent = `Pinned Observed File: ${rl.nodeId} @ ${rl.sourceRevision.slice(0, 12)} (${rl.evidenceNote})`;
          evSec.append(card);
        }
      }
      const evRows = cached.evidence ?? [];
      if (!evRows.length) {
        const m = document.createElement("div");
        m.className = "meta-muted";
        m.textContent = "No persisted run evidence for this task.";
        evSec.append(m);
      } else {
        const ul = document.createElement("ul");
        ul.className = "insp-list";
        for (const ev of evRows) {
          const li = document.createElement("li");
          li.className = "insp-card";
          const line1 = document.createElement("div");
          line1.textContent = `${ev.mode} · ${ev.outcome}`;
          const line2 = document.createElement("div");
          line2.className = "mono meta-muted";
          line2.textContent = `run ${ev.runId.slice(0, 8)} · artifact ${ev.artifactSha256.slice(0, 12)}`
            + (ev.sourceSha256 ? ` · src ${ev.sourceSha256.slice(0, 8)}` : "");
          li.append(line1, line2);
          ul.append(li);
        }
        evSec.append(ul);
      }
      const attempts = cached.context?.recentAttempts ?? [];
      const note = document.createElement("p");
      note.className = "meta-muted";
      note.style.marginTop = "8px";
      note.textContent = attempts.length
        ? `Execution attempts (Framer-reported)${cached.context?.omissions?.attemptsTruncated ? " · older omitted" : ""}:`
        : "No execution attempts recorded for this task.";
      evSec.append(note);
      if (attempts.length) {
        const ul = document.createElement("ul");
        ul.className = "insp-list";
        for (const a of attempts) {
          const li = document.createElement("li");
          li.className = "insp-card mono";
          li.textContent = `#${a.attemptNumber} ${a.role} · ${a.state}${a.reasonCode ? ` (${a.reasonCode})` : ""} · ${a.attemptId.slice(0, 8)}`;
          ul.append(li);
        }
        evSec.append(ul);
      }
    }
    host.append(evSec);
  }
}

async function selectEntity(id) {
  const wasCollapsed = el("app").classList.contains("right-collapsed");
  state.selectedId = id;
  const ent = state.entities.get(id) ?? null;
  updateBreadcrumb(ent);
  renderExplorer();
  renderInspector(ent);
  if (wasCollapsed && id) {
    if (state.mode === "graph") fitForceCamera();
    else if (state.mode === "mindmap") fitMindMap();
  }
  if (ent?.kind === "task" && !state.taskEvidenceCache.has(ent.rawId)) {
    try {
      const [ctx, ev, taskDetail] = await Promise.all([
        apiGet(`/framer/v1/projects/${encodeURIComponent(state.projectId)}/tasks/${encodeURIComponent(ent.rawId)}/context`),
        apiGet(`/framer/v1/projects/${encodeURIComponent(state.projectId)}/tasks/${encodeURIComponent(ent.rawId)}/run-evidence`),
        apiGet(`/framer/v1/projects/${encodeURIComponent(state.projectId)}/tasks/${encodeURIComponent(ent.rawId)}`),
      ]);
      state.taskEvidenceCache.set(ent.rawId, { context: ctx, evidence: ev.evidence ?? [] });
      if (Array.isArray(taskDetail.logicalNodes) && taskDetail.logicalNodes.length) {
        state.taskLogicalLinks.set(ent.rawId, taskDetail.logicalNodes);
        rebuildUnifiedModel(true);
      }
      if (state.selectedId === id) renderInspector(state.entities.get(id));
    } catch {}
  }
  if (state.mode === "graph") {
    state.alpha = Math.max(state.alpha, 0.08);
    startLoop();
  } else if (state.mode === "mindmap") {
    renderMindMap();
  } else {
    draw3DFrame();
  }
}

// ---------- API Client & Loading ----------
async function apiGet(path, signal) {
  const res = await fetch(path, {
    headers: { Authorization: `Bearer ${state.token}` },
    cache: "no-store",
    redirect: "error",
    signal,
  });
  if (res.status === 401 || res.status === 403) {
    const err = new Error("Unauthorized or non-loopback host.");
    err.status = res.status;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`API returned HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function loadProject(projectId, silent = false) {
  if (!state.token || !projectId) return;
  state.loadController?.abort();
  state.loadController = new AbortController();
  const sig = state.loadController.signal;
  const isSameProject = state.projectId === projectId;
  const prevSelected = silent || isSameProject ? state.selectedId : null;
  state.projectId = projectId;
  state.selectedId = prevSelected;
  if (!silent) {
    state.taskEvidenceCache.clear();
    state.taskLogicalLinks.clear();
    el("status-sync").textContent = "Loading project…";
    showStateCard("Loading", "Syncing canonical project intelligence…", "Fetching hierarchy, tasks, decisions, conversations, and checkpoint revision.", [], "pill pill-accent");
  }

  try {
    const [graphRaw, treeData, tasksData, decData, convData, actData] = await Promise.all([
      apiGet(`/framer/v1/projects/${encodeURIComponent(projectId)}/graph`, sig),
      apiGet(`/framer/v1/projects/${encodeURIComponent(projectId)}/tree?maxDepth=20&includeArchived=${state.filters.archived ? "true" : "false"}`, sig),
      apiGet(`/framer/v1/projects/${encodeURIComponent(projectId)}/tasks?limit=50`, sig),
      apiGet(`/framer/v1/projects/${encodeURIComponent(projectId)}/decisions?limit=50`, sig),
      apiGet(`/framer/v1/projects/${encodeURIComponent(projectId)}/conversations?limit=50`, sig),
      apiGet(`/framer/v1/projects/${encodeURIComponent(projectId)}/activity?limit=25`, sig),
    ]);

    state.graphRaw = graphRaw;
    state.treeNodes = treeData.nodes ?? [];
    state.tasks = tasksData.items ?? [];
    state.decisions = decData.items ?? [];
    state.conversations = convData.items ?? [];
    state.activityItems = actData.items ?? [];

    // Fetch real task_nodes associations for up to 15 tasks so relationship graph displays real affects links immediately
    const headTasks = state.tasks.slice(0, 15);
    await Promise.all(headTasks.map(async (t) => {
      try {
        const td = await apiGet(`/framer/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(t.id)}`, sig);
        if (Array.isArray(td.logicalNodes) && td.logicalNodes.length) {
          state.taskLogicalLinks.set(t.id, td.logicalNodes);
        }
      } catch {}
    }));

    const isPartial = Boolean(graphRaw.partial || treeData.truncated || tasksData.hasMore);
    if (isPartial) {
      el("bounded-banner").hidden = false;
      el("bounded-text").textContent = `Bounded view (${state.treeNodes.length} hierarchy nodes, ${state.tasks.length} tasks) · full-v2 hash covers entire project`;
    } else {
      el("bounded-banner").hidden = true;
    }

    hideStateCard();
    rebuildUnifiedModel(silent || isSameProject);
    if (!silent && state.tasks.length === 0 && state.decisions.length === 0 && state.conversations.length === 0 && state.treeNodes.length <= 1) {
      showStateCard(
        "Empty Vault",
        "No engineering entities in this vault yet",
        "Connect Framer or create specifications, tasks, and architectural decisions to map this project's knowledge graph.",
        [{ label: "Inspect Root Node", primary: true, onClick: () => { hideStateCard(); void selectEntity(`project:${projectId}`); } }],
        "pill pill-warn",
      );
    }
    if (!silent) {
      const sub = visibleGraphSubset();
      for (let i = 0; i < 65; i++) stepPhysics(sub);
      fitForceCamera();
    }
    drawForceFrame();
    if (state.mode === "mindmap") {
      renderMindMap();
      if (!silent) fitMindMap();
    } else if (state.mode === "3d") {
      draw3DFrame();
    }

    const activeEnt = state.selectedId ? state.entities.get(state.selectedId) : null;
    updateBreadcrumb(activeEnt ?? state.entities.get(`project:${projectId}`));
    renderInspector(activeEnt);
    el("status-sync").textContent = `Synced · ${new Date().toLocaleTimeString()}`;
    setConnStatus("ok", state.demoMode ? "Demo Vault Connected" : "Connected");
  } catch (err) {
    if (sig.aborted) return;
    if (err.status === 401 || err.status === 403) {
      setConnStatus("err", "Unauthorized");
      showStateCard("Unauthorized", "Authentication required", "The local token was rejected or this page was not accessed via direct 127.0.0.1 loopback.", [{ label: "Enter Token", primary: true, onClick: openAuthModal }], "pill pill-err");
    } else {
      setConnStatus("err", "Disconnected");
      showStateCard("Connection Error", "Unable to reach ChatLedger API", err.message || "Verify that the local API server is running.", [{ label: "Retry", primary: true, onClick: () => void loadProject(projectId) }], "pill pill-err");
    }
  }
}

async function connectWithToken(token, preferredProjectId = "") {
  state.token = token;
  setConnStatus("warn", "Connecting…");
  try {
    const data = await apiGet("/framer/v1/projects?limit=50");
    state.projects = data.items ?? [];
    const sel = el("project-select");
    sel.replaceChildren();
    if (!state.projects.length) {
      sel.add(new Option("No projects found", ""));
      setConnStatus("ok", "Connected (empty)");
      showStateCard("No Vaults", "No projects exist for this owner", "Create a project through Framer or the ChatLedger API to start mapping architecture.");
      return;
    }
    for (const p of state.projects) sel.add(new Option(p.name, p.id));
    const chosen = (preferredProjectId && state.projects.some((p) => p.id === preferredProjectId)) ? preferredProjectId : state.projects[0].id;
    sel.value = chosen;
    await loadProject(chosen);
  } catch (err) {
    setConnStatus("err", "Disconnected");
    showStateCard("Unauthorized", "Connection failed", err.message, [{ label: "Authenticate", primary: true, onClick: openAuthModal }], "pill pill-err");
  }
}

// ---------- Mode & Filter Wiring ----------
function setMode(mode) {
  state.mode = mode;
  for (const btn of document.querySelectorAll(".mode-pill")) btn.classList.toggle("active", btn.dataset.mode === mode);
  el("rail-graph").classList.toggle("active-view", mode === "graph");
  el("rail-mindmap").classList.toggle("active-view", mode === "mindmap");
  el("rail-3d").classList.toggle("active-view", mode === "3d");

  forceCanvas.toggleAttribute("hidden", mode !== "graph");
  mmSvg.toggleAttribute("hidden", mode !== "mindmap");
  canvas3d.toggleAttribute("hidden", mode !== "3d");
  el("btn-expand-all").toggleAttribute("hidden", mode !== "mindmap");
  el("btn-collapse-all").toggleAttribute("hidden", mode !== "mindmap");
  el("btn-crosslinks").toggleAttribute("hidden", mode !== "mindmap");
  el("btn-reheat").toggleAttribute("hidden", mode !== "graph");
  el("controls-3d").toggleAttribute("hidden", mode !== "3d");
  el("hud-3d").toggleAttribute("hidden", mode !== "3d");

  if (mode === "graph") {
    state.alpha = Math.max(state.alpha, 0.15);
    startLoop();
  } else if (mode === "mindmap") {
    renderMindMap();
    fitMindMap();
  } else {
    draw3DFrame();
  }
}

function resetFilters() {
  state.filters.entities = new Set(["project", "specification", "subsystem", "folder", "file", "artifact", "task", "decision"]);
  state.filters.relations = new Set(["contains", "depends_on", "governs", "affects", "supersedes", "referenced_in"]);
  state.filters.superseded = true;
  state.localDepth = 0;
  for (const cb of document.querySelectorAll("[data-entity]")) cb.checked = state.filters.entities.has(cb.dataset.entity);
  for (const cb of document.querySelectorAll("[data-rel]")) cb.checked = state.filters.relations.has(cb.dataset.rel);
  el("opt-superseded").checked = true;
  for (const b of document.querySelectorAll("[data-depth]")) b.classList.toggle("active", b.dataset.depth === "0");
  hideStateCard();
  updateStatusCounts();
  startLoop();
  if (state.mode === "mindmap") renderMindMap();
  if (state.mode === "3d") draw3DFrame();
}

// Force canvas pointer interaction (drag node / pan / hover / wheel zoom)
let dragNode = null;
let panning2d = null;
let dragMoved = false;

function screenToWorldForce(clientX, clientY) {
  const r = forceCanvas.getBoundingClientRect();
  return {
    x: (clientX - r.left - state.cam2d.x) / state.cam2d.scale,
    y: (clientY - r.top - state.cam2d.y) / state.cam2d.scale,
    localX: clientX - r.left,
    localY: clientY - r.top,
  };
}

function hitTestForce(wx, wy) {
  const sub = visibleGraphSubset();
  let best = null;
  let bestD = Infinity;
  for (const n of state.simNodes) {
    if (!sub.nodeIds.has(n.id)) continue;
    const hitR = Math.max(10, n.radius + 5) / Math.min(1, state.cam2d.scale);
    const d = Math.hypot(wx - n.x, wy - n.y);
    if (d <= hitR && d < bestD) {
      bestD = d;
      best = n;
    }
  }
  return best;
}

forceCanvas.addEventListener("pointerdown", (e) => {
  forceCanvas.setPointerCapture(e.pointerId);
  dragMoved = false;
  const { x, y } = screenToWorldForce(e.clientX, e.clientY);
  const hit = hitTestForce(x, y);
  if (hit) {
    dragNode = hit;
    hit.fx = hit.x;
    hit.fy = hit.y;
  } else {
    panning2d = { x: e.clientX, y: e.clientY };
  }
});

forceCanvas.addEventListener("pointermove", (e) => {
  const { x, y, localX, localY } = screenToWorldForce(e.clientX, e.clientY);
  if (dragNode) {
    dragMoved = true;
    dragNode.fx = x;
    dragNode.fy = y;
    state.alpha = Math.max(state.alpha, 0.25);
    startLoop();
    return;
  }
  if (panning2d) {
    dragMoved = true;
    state.cam2d.x += e.clientX - panning2d.x;
    state.cam2d.y += e.clientY - panning2d.y;
    panning2d = { x: e.clientX, y: e.clientY };
    drawForceFrame();
    return;
  }
  const hit = hitTestForce(x, y);
  const prevHover = state.hoveredId;
  state.hoveredId = hit ? hit.id : null;
  forceCanvas.style.cursor = hit ? "pointer" : "grab";
  if (hit) {
    tooltip.hidden = false;
    tooltip.textContent = `${hit.ent.kind.toUpperCase()} · ${hit.ent.label}${hit.ent.status ? " [" + hit.ent.status + "]" : ""}`;
    tooltip.style.left = `${Math.min(forceCanvas.clientWidth - 240, localX + 14)}px`;
    tooltip.style.top = `${Math.max(12, localY - 12)}px`;
  } else {
    tooltip.hidden = true;
  }
  if (prevHover !== state.hoveredId) drawForceFrame();
});

forceCanvas.addEventListener("pointerup", () => {
  if (dragNode) {
    const clicked = !dragMoved ? dragNode.id : null;
    dragNode.fx = null;
    dragNode.fy = null;
    dragNode = null;
    if (clicked) void selectEntity(clicked);
  }
  panning2d = null;
});

forceCanvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  const factor = e.deltaY < 0 ? 1.1 : 0.91;
  const r = forceCanvas.getBoundingClientRect();
  const mx = e.clientX - r.left;
  const my = e.clientY - r.top;
  const nextScale = Math.max(0.2, Math.min(3.5, state.cam2d.scale * factor));
  const ratio = nextScale / state.cam2d.scale;
  state.cam2d.x = mx - (mx - state.cam2d.x) * ratio;
  state.cam2d.y = my - (my - state.cam2d.y) * ratio;
  state.cam2d.scale = nextScale;
  drawForceFrame();
}, { passive: false });

// MindMap pan/zoom
let panMM = null;
mmSvg.addEventListener("pointerdown", (e) => {
  if (e.target.closest(".mm-node")) return;
  mmSvg.setPointerCapture(e.pointerId);
  panMM = { x: e.clientX, y: e.clientY };
});
mmSvg.addEventListener("pointermove", (e) => {
  if (!panMM) return;
  state.camMM.x += e.clientX - panMM.x;
  state.camMM.y += e.clientY - panMM.y;
  panMM = { x: e.clientX, y: e.clientY };
  mmSvg.querySelector("#mm-viewport")?.setAttribute("transform", `translate(${state.camMM.x}, ${state.camMM.y}) scale(${state.camMM.scale})`);
});
mmSvg.addEventListener("pointerup", () => { panMM = null; });
mmSvg.addEventListener("wheel", (e) => {
  e.preventDefault();
  state.camMM.scale = Math.max(0.3, Math.min(2.4, state.camMM.scale * (e.deltaY < 0 ? 1.1 : 0.91)));
  renderMindMap();
}, { passive: false });

// 3D orbit/pan/hover/click
let gest3d = null;
function hitTest3D(clientX, clientY) {
  const r = canvas3d.getBoundingClientRect();
  const lx = clientX - r.left;
  const ly = clientY - r.top;
  const hit = [...state.cam3d.projected].reverse().find((p) => Math.hypot(p.x - lx, p.y - ly) <= p.radius + 7);
  return { hit, lx, ly };
}
canvas3d.addEventListener("pointerdown", (e) => {
  canvas3d.setPointerCapture(e.pointerId);
  gest3d = { x: e.clientX, y: e.clientY, moved: false };
});
canvas3d.addEventListener("pointermove", (e) => {
  if (gest3d) {
    const dx = e.clientX - gest3d.x;
    const dy = e.clientY - gest3d.y;
    if (!dx && !dy) return;
    if (e.shiftKey) { state.cam3d.panX += dx; state.cam3d.panY += dy; }
    else { state.cam3d.yaw += dx * 0.01; state.cam3d.pitch = Math.max(-1.4, Math.min(1.4, state.cam3d.pitch + dy * 0.01)); }
    gest3d = { x: e.clientX, y: e.clientY, moved: true };
    draw3DFrame();
    return;
  }
  const { hit, lx, ly } = hitTest3D(e.clientX, e.clientY);
  const prevHover = state.hoveredId;
  state.hoveredId = hit ? hit.id : null;
  canvas3d.style.cursor = hit ? "pointer" : "grab";
  if (hit) {
    tooltip.hidden = false;
    tooltip.textContent = `${hit.ent.kind.toUpperCase()} · ${hit.ent.label}${hit.ent.status ? " [" + hit.ent.status + "]" : ""}`;
    tooltip.style.left = `${Math.min(canvas3d.clientWidth - 260, lx + 14)}px`;
    tooltip.style.top = `${Math.max(12, ly - 12)}px`;
  } else {
    tooltip.hidden = true;
  }
  if (prevHover !== state.hoveredId) draw3DFrame();
});
canvas3d.addEventListener("pointerup", (e) => {
  if (gest3d && !gest3d.moved) {
    const { hit } = hitTest3D(e.clientX, e.clientY);
    if (hit) void selectEntity(hit.id);
  }
  gest3d = null;
});
canvas3d.addEventListener("wheel", (e) => {
  e.preventDefault();
  state.cam3d.zoom = Math.max(0.45, Math.min(3, state.cam3d.zoom * (e.deltaY < 0 ? 1.1 : 0.91)));
  draw3DFrame();
}, { passive: false });

// Search Palette (Ctrl+K)
function openSearchPalette() {
  el("search-modal").hidden = false;
  el("palette-input").focus();
}
function closeSearchPalette() {
  el("search-modal").hidden = true;
}

async function runPaletteSearch(query, append = false) {
  if (!state.projectId || !state.token) return;
  const q = query.trim();
  if (q.length < 2) {
    el("palette-results").replaceChildren();
    el("palette-meta").textContent = "Type at least 2 characters to search across full persisted PostgreSQL knowledge.";
    el("palette-more").hidden = true;
    return;
  }
  state.searchController?.abort();
  state.searchController = new AbortController();
  const offset = append && state.lastSearch.nextOffset !== null ? state.lastSearch.nextOffset : 0;
  try {
    const params = new URLSearchParams({
      q,
      includeSuperseded: state.filters.superseded ? "true" : "false",
      includeArchived: state.filters.archived ? "true" : "false",
      limit: "12",
      offset: String(offset),
    });
    const res = await apiGet(`/framer/v1/projects/${encodeURIComponent(state.projectId)}/search?${params}`, state.searchController.signal);
    const items = append ? [...state.lastSearch.items, ...(res.items ?? [])] : (res.items ?? []);
    state.lastSearch = { query: q, nextOffset: res.nextOffset ?? null, total: res.totalMatches ?? items.length, items };
    el("palette-meta").textContent = `${items.length} of ${state.lastSearch.total} match(es)` +
      (res.omissions?.untrustedDataIncluded ? " · includes untrusted_data" : "");

    const ul = el("palette-results");
    ul.replaceChildren();
    for (const hit of items) {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "palette-hit";
      const top = document.createElement("div");
      top.textContent = `${hit.trustLevel === "untrusted_data" ? "[Untrusted] " : ""}${hit.kind.toUpperCase()} · ${hit.title}${hit.status ? " [" + hit.status + "]" : ""}`;
      btn.append(top);
      if (hit.snippet) {
        const sub = document.createElement("div");
        sub.className = "meta-muted";
        sub.textContent = hit.snippet;
        btn.append(sub);
      }
      btn.addEventListener("click", () => {
        closeSearchPalette();
        const prefix = hit.kind === "node" ? "node:" : hit.kind === "task" ? "task:" : hit.kind === "decision" ? "decision:" : hit.kind === "conversation" ? "conv:" : "";
        if (prefix && state.entities.has(prefix + hit.id)) void selectEntity(prefix + hit.id);
        else if (hit.kind === "evidence" && hit.metadata?.taskId) void selectEntity("task:" + hit.metadata.taskId);
      });
      li.append(btn);
      ul.append(li);
    }
    el("palette-more").hidden = state.lastSearch.nextOffset === null;
  } catch (err) {
    if (!err.name?.includes("Abort")) el("palette-meta").textContent = "Search unavailable.";
  }
}

// Modals & Controls
function openAuthModal() {
  el("auth-error").hidden = true;
  el("auth-modal").hidden = false;
  el("auth-token").focus();
}
function closeAuthModal() {
  el("auth-modal").hidden = true;
}

el("auth-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const tok = el("auth-token").value.trim();
  const proj = el("auth-project").value.trim();
  el("auth-token").value = "";
  if (!tok) {
    el("auth-error").hidden = false;
    el("auth-error").textContent = "Enter a valid local access token.";
    return;
  }
  closeAuthModal();
  state.demoMode = false;
  el("demo-badge").hidden = true;
  await connectWithToken(tok, proj);
});
el("auth-cancel").addEventListener("click", closeAuthModal);
el("btn-connection").addEventListener("click", openAuthModal);
el("rail-auth").addEventListener("click", openAuthModal);

el("project-select").addEventListener("change", (e) => {
  if (e.target.value) void loadProject(e.target.value);
});

el("explorer-filter").addEventListener("input", (e) => {
  state.explorerFilter = e.target.value;
  renderExplorer();
});
for (const tabBtn of document.querySelectorAll(".tab-btn")) {
  tabBtn.addEventListener("click", () => {
    state.tab = tabBtn.dataset.tab;
    for (const b of document.querySelectorAll(".tab-btn")) {
      const on = b === tabBtn;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", String(on));
    }
    renderExplorer();
  });
}

const toggleLeft = () => {
  const shell = el("app");
  const collapsed = shell.classList.toggle("left-collapsed");
  el("rail-explorer").setAttribute("aria-pressed", String(!collapsed));
};
const toggleRight = () => {
  const shell = el("app");
  const willOpen = shell.classList.contains("right-collapsed");
  state.inspectorManualOpen = willOpen;
  if (!willOpen && !state.selectedId) {
    shell.classList.add("right-collapsed");
  } else {
    shell.classList.toggle("right-collapsed", !willOpen);
  }
  el("rail-inspector").setAttribute("aria-pressed", String(!shell.classList.contains("right-collapsed")));
};
el("btn-inspector-close").addEventListener("click", () => {
  state.inspectorManualOpen = false;
  void selectEntity(null);
});
el("toggle-left").addEventListener("click", toggleLeft);
el("rail-explorer").addEventListener("click", toggleLeft);
el("toggle-right").addEventListener("click", toggleRight);
el("rail-inspector").addEventListener("click", toggleRight);

for (const b of document.querySelectorAll(".mode-pill")) b.addEventListener("click", () => setMode(b.dataset.mode));
el("rail-graph").addEventListener("click", () => setMode("graph"));
el("rail-mindmap").addEventListener("click", () => setMode("mindmap"));
el("rail-3d").addEventListener("click", () => setMode("3d"));

for (const b of document.querySelectorAll("[data-depth]")) {
  b.addEventListener("click", () => {
    state.localDepth = Number(b.dataset.depth);
    for (const x of document.querySelectorAll("[data-depth]")) x.classList.toggle("active", x === b);
    hideStateCard();
    updateStatusCounts();
    state.alpha = 0.4;
    startLoop();
    if (state.mode === "mindmap") renderMindMap();
    if (state.mode === "3d") draw3DFrame();
  });
}

el("btn-graph-settings").addEventListener("click", () => {
  const panel = el("graph-settings-panel");
  const open = !panel.hidden;
  panel.hidden = open;
  el("btn-graph-settings").setAttribute("aria-expanded", String(!open));
});
for (const cb of document.querySelectorAll("[data-entity]")) {
  cb.addEventListener("change", () => {
    if (cb.checked) state.filters.entities.add(cb.dataset.entity);
    else state.filters.entities.delete(cb.dataset.entity);
    hideStateCard();
    updateStatusCounts();
    drawForceFrame();
    if (state.mode === "mindmap") renderMindMap();
    if (state.mode === "3d") draw3DFrame();
  });
}
for (const cb of document.querySelectorAll("[data-rel]")) {
  cb.addEventListener("change", () => {
    if (cb.checked) state.filters.relations.add(cb.dataset.rel);
    else state.filters.relations.delete(cb.dataset.rel);
    hideStateCard();
    updateStatusCounts();
    drawForceFrame();
    if (state.mode === "mindmap") renderMindMap();
    if (state.mode === "3d") draw3DFrame();
  });
}
el("opt-arrows").addEventListener("change", (e) => { state.filters.arrows = e.target.checked; drawForceFrame(); });
el("opt-labels").addEventListener("change", (e) => { state.filters.labels = e.target.checked; drawForceFrame(); });
el("opt-superseded").addEventListener("change", (e) => { state.filters.superseded = e.target.checked; updateStatusCounts(); drawForceFrame(); });
el("opt-archived").addEventListener("change", (e) => { state.filters.archived = e.target.checked; if (state.projectId) void loadProject(state.projectId); });
el("opt-repel").addEventListener("input", (e) => { state.filters.repel = Number(e.target.value); state.alpha = 0.65; startLoop(); });
el("btn-reset-filters").addEventListener("click", resetFilters);

const zoomStage = (factor) => {
  if (state.mode === "graph") { state.cam2d.scale = Math.max(0.2, Math.min(3.5, state.cam2d.scale * factor)); drawForceFrame(); }
  else if (state.mode === "mindmap") { state.camMM.scale = Math.max(0.3, Math.min(2.4, state.camMM.scale * factor)); renderMindMap(); }
  else { state.cam3d.zoom = Math.max(0.45, Math.min(3, state.cam3d.zoom * factor)); draw3DFrame(); }
};
el("btn-zoom-in").addEventListener("click", () => zoomStage(1.15));
el("btn-zoom-out").addEventListener("click", () => zoomStage(0.87));
el("btn-zoom-fit").addEventListener("click", () => {
  if (state.mode === "graph") { fitForceCamera(); drawForceFrame(); }
  else if (state.mode === "mindmap") fitMindMap();
  else { state.cam3d = { ...state.cam3d, yaw: 0.45, pitch: 0.24, zoom: 1, panX: 0, panY: 0 }; draw3DFrame(); }
});
el("btn-fit").addEventListener("click", () => el("btn-zoom-fit").click());
el("btn-reheat").addEventListener("click", () => { state.alpha = 1; startLoop(); });
el("btn-expand-all").addEventListener("click", () => { state.collapsedMindmap.clear(); renderMindMap(); fitMindMap(); });
el("btn-collapse-all").addEventListener("click", () => {
  for (const ent of state.entities.values()) {
    if (ent.kind === "subsystem" || ent.kind === "folder") state.collapsedMindmap.add(ent.id);
  }
  renderMindMap();
  fitMindMap();
});
el("btn-crosslinks").addEventListener("click", () => {
  state.showCrossLinks = !state.showCrossLinks;
  el("btn-crosslinks").classList.toggle("active", state.showCrossLinks);
  renderMindMap();
});
const set3DPreset = (yaw, pitch, btnId) => {
  state.cam3d = { ...state.cam3d, yaw, pitch, panX: 0, panY: 0, zoom: 1 };
  for (const bid of ["btn-3d-iso", "btn-3d-top", "btn-3d-side"]) el(bid).classList.toggle("active", bid === btnId);
  draw3DFrame();
};
el("btn-3d-iso").addEventListener("click", () => set3DPreset(0.45, 0.24, "btn-3d-iso"));
el("btn-3d-top").addEventListener("click", () => set3DPreset(0.0, 1.32, "btn-3d-top"));
el("btn-3d-side").addEventListener("click", () => set3DPreset(0.0, 0.04, "btn-3d-side"));
el("btn-refresh").addEventListener("click", () => { if (state.projectId) void loadProject(state.projectId, true); });
el("btn-load-full").addEventListener("click", async () => {
  if (!state.projectId || !state.token) return;
  try {
    const allTasks = [];
    let offset = 0;
    let hasMore = false;
    for (let p = 0; p < 4; p++) {
      const d = await apiGet(`/framer/v1/projects/${encodeURIComponent(state.projectId)}/tasks?limit=50&offset=${offset}`);
      allTasks.push(...(d.items ?? []));
      hasMore = Boolean(d.hasMore);
      if (!hasMore || d.nextOffset === null || d.nextOffset === undefined) break;
      offset = d.nextOffset;
    }
    state.tasks = allTasks;
    rebuildUnifiedModel(true);
    for (let i = 0; i < 45; i++) stepPhysics(visibleGraphSubset());
    fitForceCamera();
    drawForceFrame();
    el("bounded-banner").hidden = !hasMore;
  } catch {}
});
el("opt-autopoll").addEventListener("change", (e) => {
  clearInterval(state.pollTimer);
  if (e.target.checked && state.projectId) {
    state.pollTimer = setInterval(() => void loadProject(state.projectId, true), 5000);
  }
});

// Resizable sidebars
function setupResizer(handleId, cssVar, isRight) {
  const handle = el(handleId);
  let start = null;
  handle.addEventListener("pointerdown", (e) => {
    handle.setPointerCapture(e.pointerId);
    const cur = parseInt(getComputedStyle(document.documentElement).getPropertyValue(cssVar) || (isRight ? "348" : "276"), 10);
    start = { x: e.clientX, w: cur };
  });
  handle.addEventListener("pointermove", (e) => {
    if (!start) return;
    const dx = isRight ? start.x - e.clientX : e.clientX - start.x;
    const next = Math.max(220, Math.min(520, start.w + dx));
    document.documentElement.style.setProperty(cssVar, `${next}px`);
    if (state.mode === "graph") drawForceFrame();
    else if (state.mode === "3d") draw3DFrame();
  });
  handle.addEventListener("pointerup", () => { start = null; });
}
setupResizer("resizer-left", "--left-w", false);
setupResizer("resizer-right", "--right-w", true);

el("open-search-palette").addEventListener("click", openSearchPalette);
el("rail-search").addEventListener("click", openSearchPalette);
el("palette-close").addEventListener("click", closeSearchPalette);
el("palette-input").addEventListener("input", (e) => void runPaletteSearch(e.target.value, false));
el("palette-more").addEventListener("click", () => void runPaletteSearch(state.lastSearch.query, true));

document.addEventListener("keydown", (e) => {
  const inInput = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName ?? "");
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    if (el("search-modal").hidden) openSearchPalette();
    else closeSearchPalette();
    return;
  }
  if (e.key === "Escape") {
    if (!el("search-modal").hidden) return closeSearchPalette();
    if (!el("auth-modal").hidden) return closeAuthModal();
    if (!el("graph-settings-panel").hidden) { el("graph-settings-panel").hidden = true; return; }
    if (state.selectedId) { state.inspectorManualOpen = false; void selectEntity(null); }
    return;
  }
  if (inInput) return;
  if (e.key === "1") setMode("graph");
  else if (e.key === "2") setMode("mindmap");
  else if (e.key === "3") setMode("3d");
  else if (e.key.toLowerCase() === "f") el("btn-zoom-fit").click();
  else if (e.key === "[") toggleLeft();
  else if (e.key === "]") toggleRight();
  else if (state.mode === "3d" && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) {
    e.preventDefault();
    if (e.key === "ArrowLeft") state.cam3d.yaw -= 0.14;
    if (e.key === "ArrowRight") state.cam3d.yaw += 0.14;
    if (e.key === "ArrowUp") state.cam3d.pitch = Math.max(-1.4, state.cam3d.pitch - 0.1);
    if (e.key === "ArrowDown") state.cam3d.pitch = Math.min(1.4, state.cam3d.pitch + 0.1);
    draw3DFrame();
  }
});

new ResizeObserver(() => {
  if (state.mode === "graph") drawForceFrame();
  else if (state.mode === "mindmap") renderMindMap();
  else if (state.mode === "3d") draw3DFrame();
}).observe(el("app"));

// Bootstrap: check if isolated preview server provides a disposable demo vault
async function bootstrap() {
  try {
    const res = await fetch("/framer/preview-demo-info", { cache: "no-store" });
    if (res.ok) {
      const info = await res.json();
      if (info?.demo && info.token) {
        state.demoMode = true;
        el("demo-badge").hidden = false;
        await connectWithToken(info.token, info.projectId ?? "");
        return;
      }
    }
  } catch {}
  showStateCard(
    "Not Connected",
    "Connect to ChatLedger",
    "Authenticate with your local ChatLedger access token to explore project architecture, tasks, decisions, and verification evidence.",
    [{ label: "Connect with Token", primary: true, onClick: openAuthModal }],
  );
}
window.__previewDebug = () => ({
  mode: state.mode,
  selectedId: state.selectedId,
  cam3d: { yaw: state.cam3d.yaw, pitch: state.cam3d.pitch, zoom: state.cam3d.zoom },
  pts3d: state.cam3d.projected.map((p) => ({ id: p.id, x: p.x, y: p.y })),
});

void bootstrap();
