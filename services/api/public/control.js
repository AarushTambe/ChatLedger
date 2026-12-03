"use strict";

const element = (id) => document.getElementById(id);
const states = {
  projects: { selected: null },
  tasks: { selected: null },
  runs: { selected: null },
};
const modes = {
  fixture: "Deterministic fixture",
  "assisted-user-reported": "Assisted user report",
  "managed-local-verified": "Verified Framer-managed run",
};
let token = "";

function reset(name, message) {
  const state = states[name];
  state.request?.abort();
  state.request = undefined;
  state.selected = null;
  state.cursor = null;
  state.seen = new Set();
  element(name + "-list").replaceChildren();
  element(name + "-status").textContent = message;
  element(name + "-more").hidden = true;
  element(name + "-more").disabled = false;
}

function disconnect() {
  token = "";
  reset("projects", "Waiting for connection.");
  reset("tasks", "Select a project.");
  reset("runs", "Select a task.");
  element("graph").href = "/framer/graph";
  element("disconnect").disabled = true;
}

function choose(name, button, id) {
  states[name].selected = id;
  for (const option of element(name + "-list").querySelectorAll("button")) {
    option.setAttribute("aria-pressed", String(option === button));
  }
  if (name === "projects") {
    element("graph").href = "/framer/graph?project=" + encodeURIComponent(id);
    reset("tasks", "");
    reset("runs", "Select a task.");
    void load("tasks");
  } else {
    element("graph").href = "/framer/graph?" + new URLSearchParams({ project: states.projects.selected, task: id });
    reset("runs", "");
    void load("runs");
  }
}

function addItem(name, item) {
  const itemId = name === "runs" ? item.runId : item.id;
  if (typeof itemId !== "string" || states[name].seen.has(itemId)) return;
  states[name].seen.add(itemId);
  const row = document.createElement("li");
  if (name === "runs") {
    const heading = document.createElement("strong");
    heading.textContent = (modes[item.mode] ?? "Unrecognized evidence mode") + " · " + item.outcome;
    const details = document.createElement("span");
    details.className = "meta";
    details.textContent = item.runId + " · " + item.createdAt;
    const checkpoint = document.createElement("a");
    checkpoint.href = "/framer/graph?" + new URLSearchParams({
      project: states.projects.selected, revision: item.checkpointRevision, task: states.tasks.selected,
    });
    checkpoint.textContent = "Graph checkpoint";
    const hash = document.createElement("span");
    hash.className = "meta";
    hash.textContent = "Artifact digest · " + item.artifactSha256;
    row.append(heading, details, checkpoint, hash);
    if (item.mode === "managed-local-verified" && item.sourceSha256 && item.candidateSha256 && item.testSha256) {
      const verified = document.createElement("span");
      verified.className = "meta";
      verified.textContent = `Source ${item.sourceSha256.slice(0, 12)} · Candidate ${item.candidateSha256.slice(0, 12)} · Test ${item.testSha256.slice(0, 12)}`;
      row.append(verified);
    }
  } else {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("aria-pressed", "false");
    button.textContent = name === "projects" ? item.name : item.title;
    if (name === "tasks") {
      const meta = document.createElement("span");
      meta.className = "meta";
      meta.textContent = item.status + " · " + item.priority;
      button.append(meta);
    }
    button.addEventListener("click", () => choose(name, button, item.id));
    row.append(button);
  }
  element(name + "-list").append(row);
}

async function load(name, more = false) {
  const state = states[name];
  const message = element(name + "-status");
  const button = element(name + "-more");
  const project = states.projects.selected;
  const task = states.tasks.selected;
  const prefix = "/framer/v1/control/projects";
  const scope = name === "projects" ? prefix : prefix + "/" + encodeURIComponent(project) + "/tasks";
  const endpoint = name === "runs" ? scope + "/" + encodeURIComponent(task) + "/runs" : scope;
  const params = new URLSearchParams({ limit: "10" });
  if (more && state.cursor) params.set("cursor", state.cursor);
  state.request?.abort();
  const request = new AbortController();
  state.request = request;
  message.textContent = "Loading " + name + "…";
  button.disabled = true;
  try {
    const response = await fetch(endpoint + "?" + params, {
      headers: { Authorization: "Bearer " + token },
      cache: "no-store", redirect: "error", signal: AbortSignal.any([request.signal, AbortSignal.timeout(8000)]),
    });
    if (state.request !== request) return;
    if (response.status === 401 || response.status === 403) {
      disconnect();
      element("connection-status").textContent = "Access denied. Check the token and local service, then reconnect.";
      return;
    }
    if (response.status === 404) {
      reset(name, "This selection is unavailable or outside your scope.");
      if (name !== "runs") reset("runs", "Select a task.");
      if (name === "projects") reset("tasks", "Select a project.");
      return;
    }
    if (!response.ok) throw new Error("Control request failed.");
    const payload = await response.json();
    if (state.request !== request) return;
    if (!Array.isArray(payload.items) || (payload.nextCursor !== null && typeof payload.nextCursor !== "string")) {
      throw new Error("Invalid control response.");
    }
    for (const item of payload.items) addItem(name, item);
    state.cursor = payload.nextCursor;
    button.hidden = !state.cursor;
    button.textContent = "More " + name;
    message.textContent = state.seen.size ? state.seen.size + " loaded." : "No " + (name === "runs" ? "run evidence" : name) + " found.";
    element("connection-status").textContent = "Connected to ChatLedger.";
  } catch {
    if (state.request === request) {
      message.textContent = "Could not load " + name + ".";
      button.hidden = false;
      button.textContent = "Retry loading " + name;
    }
  } finally {
    if (state.request === request) button.disabled = false;
  }
}

for (const name of Object.keys(states)) {
  element(name + "-more").addEventListener("click", () => void load(name, true));
}
element("connect").addEventListener("submit", (event) => {
  event.preventDefault();
  const field = element("token");
  const supplied = field.value.trim();
  field.value = "";
  disconnect();
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(supplied)) {
    element("connection-status").textContent = "Enter the configured local access token.";
    return;
  }
  token = supplied;
  element("disconnect").disabled = false;
  element("connection-status").textContent = "Connecting to ChatLedger…";
  void load("projects");
});
element("disconnect").addEventListener("click", () => {
  disconnect();
  element("connection-status").textContent = "Disconnected.";
});
