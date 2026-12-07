"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "./page.css";

type Project = {
  id: string;
  name: string;
  description: string | null;
};

type TaskStatus =
  | "Proposed"
  | "Open"
  | "In Progress"
  | "Blocked"
  | "Done"
  | "Cancelled";

type Task = {
  id: string;
  project_id: string | null;
  title: string;
  description: string | null;
  status: TaskStatus;
  priority: "low" | "medium" | "high" | "urgent";
  version: number;
  created_at: string;
  updated_at: string;
};

const statuses: TaskStatus[] = [
  "Proposed",
  "Open",
  "In Progress",
  "Blocked",
  "Done",
  "Cancelled",
];

const projectHues = [158, 205, 32, 280, 350, 95, 18, 240];

class RequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...options?.headers,
    },
  });

  // A dead proxy returns HTML, not JSON: keep the status, drop the body.
  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new RequestError(
      data.error ?? `Request failed (${response.status})`,
      response.status,
    );
  }

  return data as T;
}

const slug = (status: string) => status.toLowerCase().replaceAll(" ", "-");

function projectHue(id: string) {
  let sum = 0;
  for (const char of id) sum = (sum * 31 + char.charCodeAt(0)) % 9973;
  return projectHues[sum % projectHues.length];
}

function formatDate(value: string) {
  return new Date(value).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}

export default function Home() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState("all");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [loadFailed, setLoadFailed] = useState(false);
  const [authFailed, setAuthFailed] = useState(false);
  const [toast, setToast] = useState("");
  const [projectName, setProjectName] = useState("");
  const [projectDescription, setProjectDescription] = useState("");
  const [showProjectDescription, setShowProjectDescription] = useState(false);
  const [taskTitle, setTaskTitle] = useState("");
  const [taskDescription, setTaskDescription] = useState("");
  const [taskPriority, setTaskPriority] = useState("medium");
  const [taskProjectId, setTaskProjectId] = useState("");
  const [showProjectForm, setShowProjectForm] = useState(false);
  const [showTaskDetails, setShowTaskDetails] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pendingTaskId, setPendingTaskId] = useState("");
  const taskInputRef = useRef<HTMLInputElement>(null);

  const loadWorkspace = useCallback(async () => {
    try {
      const [projectData, taskData] = await Promise.all([
        request<{ projects: Project[] }>("/api/projects"),
        request<{ tasks: Task[] }>("/api/tasks"),
      ]);

      setProjects(projectData.projects);
      setTasks(taskData.tasks);
      setLoadFailed(false);
      setAuthFailed(false);
    } catch (err) {
      const denied =
        err instanceof RequestError && (err.status === 401 || err.status === 403);
      setLoadFailed(true);
      setAuthFailed(denied);
      setError(
        denied
          ? "The local API rejected this app. Check CHATLEDGER_LOCAL_TOKEN in the repo .env, then restart the web server."
          : err instanceof Error
            ? err.message
            : "Unable to load your workspace.",
      );
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 3200);
    return () => clearTimeout(timer);
  }, [toast]);

  // The quick-add form files new tasks under whatever project is in view.
  function selectProject(id: string) {
    setSelectedProjectId(id);
    setTaskProjectId(id === "all" ? "" : id);
  }

  function refresh() {
    setError("");
    setRefreshing(true);
    void loadWorkspace();
  }

  const selectedProject = projects.find(
    (project) => project.id === selectedProjectId,
  );

  const visibleTasks = useMemo(
    () =>
      selectedProjectId === "all"
        ? tasks
        : tasks.filter((task) => task.project_id === selectedProjectId),
    [tasks, selectedProjectId],
  );

  const statusCounts = useMemo(
    () =>
      statuses
        .map((status) => ({
          status,
          count: visibleTasks.filter((task) => task.status === status).length,
        }))
        .filter((entry) => entry.count > 0),
    [visibleTasks],
  );

  const openCount = visibleTasks.filter(
    (task) => task.status !== "Done" && task.status !== "Cancelled",
  ).length;
  const doneCount = visibleTasks.filter((task) => task.status === "Done").length;

  const projectNames = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects],
  );

  function startTask() {
    setTaskProjectId(selectedProjectId === "all" ? "" : selectedProjectId);
    taskInputRef.current?.focus();
  }

  async function createProject(event: React.SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!projectName.trim()) return;

    setSaving(true);
    setError("");

    try {
      const data = await request<{ project: Project }>("/api/projects", {
        method: "POST",
        body: JSON.stringify({
          name: projectName.trim(),
          description: projectDescription.trim() || null,
        }),
      });

      await loadWorkspace();
      selectProject(data.project.id);
      setProjectName("");
      setProjectDescription("");
      setShowProjectDescription(false);
      setShowProjectForm(false);
      setToast(`Project “${data.project.name}” created`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create project.");
    } finally {
      setSaving(false);
    }
  }

  async function createTask(event: React.SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!taskTitle.trim()) return;

    setSaving(true);
    setError("");

    try {
      const data = await request<{ task: Task }>("/api/tasks", {
        method: "POST",
        body: JSON.stringify({
          title: taskTitle.trim(),
          description: taskDescription.trim() || null,
          priority: taskPriority,
          projectId: taskProjectId || null,
        }),
      });

      // Newest first, matching the server's list order: no reload round trip.
      setTasks((current) => [data.task, ...current]);
      setTaskTitle("");
      setTaskDescription("");
      setTaskPriority("medium");
      setTaskProjectId(selectedProjectId === "all" ? "" : selectedProjectId);
      setShowTaskDetails(false);
      setToast("Task created");
      taskInputRef.current?.focus();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create task.");
    } finally {
      setSaving(false);
    }
  }

  async function changeStatus(task: Task, status: TaskStatus) {
    setError("");
    setPendingTaskId(task.id);
    // Show the new status at once; the server's answer replaces it, a failure reloads.
    setTasks((current) =>
      current.map((item) => (item.id === task.id ? { ...item, status } : item)),
    );

    try {
      const data = await request<{ task: Task }>(`/api/tasks/${task.id}/status`, {
        method: "PATCH",
        body: JSON.stringify({
          expectedVersion: task.version,
          status,
        }),
      });

      setTasks((current) =>
        current.map((item) => (item.id === task.id ? data.task : item)),
      );
      setToast(`Status set to ${status}`);
    } catch (err) {
      setError(
        err instanceof RequestError && err.status === 409
          ? `“${task.title}” was changed somewhere else. You're now seeing the latest version, so try again.`
          : err instanceof Error
            ? err.message
            : "Could not update task.",
      );
      await loadWorkspace();
    } finally {
      setPendingTaskId("");
    }
  }

  const heading = selectedProject?.name ?? "All tasks";

  return (
    <main className="workspace">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          <span className="brand-name">ChatLedger</span>
        </div>

        <button
          className={`nav-item ${selectedProjectId === "all" ? "active" : ""}`}
          aria-current={selectedProjectId === "all" ? "page" : undefined}
          onClick={() => selectProject("all")}
        >
          <span className="nav-label">All tasks</span>
          <span className="nav-count">{tasks.length}</span>
        </button>

        <div className="section-heading">
          <span>Projects</span>
          <button
            className="text-button"
            aria-expanded={showProjectForm}
            onClick={() => setShowProjectForm(!showProjectForm)}
          >
            {showProjectForm ? "Cancel" : "+ New project"}
          </button>
        </div>

        {showProjectForm && (
          <form className="sidebar-form" onSubmit={createProject}>
            <label className="visually-hidden" htmlFor="project-name">
              Project name
            </label>
            <input
              id="project-name"
              autoFocus
              placeholder="Project name"
              value={projectName}
              onChange={(event) => setProjectName(event.target.value)}
              required
            />
            {showProjectDescription ? (
              <>
                <label className="visually-hidden" htmlFor="project-description">
                  Description
                </label>
                <input
                  id="project-description"
                  autoFocus
                  placeholder="What is this project about?"
                  value={projectDescription}
                  onChange={(event) => setProjectDescription(event.target.value)}
                />
              </>
            ) : (
              <button
                type="button"
                className="text-button"
                onClick={() => setShowProjectDescription(true)}
              >
                + Add description
              </button>
            )}
            <button className="primary-button" disabled={saving}>
              {saving ? "Creating…" : "Create project"}
            </button>
          </form>
        )}

        <nav className="project-nav" aria-label="Projects">
          {projects.map((project) => (
            <button
              key={project.id}
              className={`nav-item ${
                selectedProjectId === project.id ? "active" : ""
              }`}
              aria-current={selectedProjectId === project.id ? "page" : undefined}
              onClick={() => selectProject(project.id)}
              title={project.name}
            >
              <span
                className="project-dot"
                style={{ "--hue": projectHue(project.id) } as React.CSSProperties}
              />
              <span className="nav-label">{project.name}</span>
              <span className="nav-count">
                {tasks.filter((task) => task.project_id === project.id).length}
              </span>
            </button>
          ))}
          {projects.length === 0 && !loading && !loadFailed && !showProjectForm && (
            <p className="sidebar-empty">
              Projects group related tasks. Create one to get started.
            </p>
          )}
        </nav>

        <div className="sidebar-bottom">
          <span className={`connection-dot ${loadFailed ? "offline" : ""}`} />
          {authFailed
            ? "Local API rejected access"
            : loadFailed
              ? "Can't reach local server"
              : "Saved on this computer"}
        </div>
      </aside>

      <section className="main-panel">
        <div className="content">
          <header className="page-heading">
            <div className="page-title">
              <h1>{heading}</h1>
              {selectedProject?.description && (
                <p className="page-description">{selectedProject.description}</p>
              )}
            </div>
            <button
              className="secondary-button"
              onClick={refresh}
              disabled={refreshing}
              title="Reload projects and tasks from the server"
            >
              <span className={refreshing ? "spin" : ""} aria-hidden="true">
                ↻
              </span>
              {refreshing ? "Refreshing…" : "Refresh"}
            </button>
          </header>

          {!loading && visibleTasks.length > 0 && (
            <section className="balance" aria-label="Task status summary">
              <div className="balance-bar" aria-hidden="true">
                {statusCounts.map(({ status, count }) => (
                  <span
                    key={status}
                    className={`balance-segment tone-${slug(status)}`}
                    style={{ flexGrow: count }}
                  />
                ))}
              </div>
              <p className="balance-summary">
                <strong>{openCount}</strong> open
                <span className="balance-sep" />
                <strong>{doneCount}</strong> done
                <span className="balance-sep" />
                <strong>{projects.length}</strong>{" "}
                {projects.length === 1 ? "project" : "projects"}
              </p>
              <ul className="balance-legend">
                {statusCounts.map(({ status, count }) => (
                  <li key={status}>
                    <span className={`legend-swatch tone-${slug(status)}`} />
                    {status} <strong>{count}</strong>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {error && (
            <div className="error-banner" role="alert">
              <span>{error}</span>
              <div className="error-actions">
                {loadFailed && (
                  <button
                    className="secondary-button"
                    onClick={refresh}
                  >
                    Try again
                  </button>
                )}
                <button className="text-button" onClick={() => setError("")}>
                  Dismiss
                </button>
              </div>
            </div>
          )}

          <form className="task-form" onSubmit={createTask}>
            <div className="quick-add">
              <label className="visually-hidden" htmlFor="task-title">
                Task title
              </label>
              <input
                id="task-title"
                ref={taskInputRef}
                placeholder={
                  selectedProject
                    ? `Add a task to ${selectedProject.name}…`
                    : "Add a task… what needs to get done?"
                }
                value={taskTitle}
                onChange={(event) => setTaskTitle(event.target.value)}
                required
              />
              <button className="primary-button" disabled={saving}>
                {saving ? "Saving…" : "Add task"}
              </button>
            </div>
            <button
              type="button"
              className="text-button details-toggle"
              aria-expanded={showTaskDetails}
              aria-controls="task-details"
              onClick={() => setShowTaskDetails(!showTaskDetails)}
            >
              <span className="chevron" aria-hidden="true" />
              {showTaskDetails
                ? "Hide details"
                : "More details: description, project, priority"}
            </button>
            {showTaskDetails && (
              <div className="task-details" id="task-details">
                <label className="field">
                  Description
                  <textarea
                    placeholder="Context, links, or acceptance notes (optional)"
                    value={taskDescription}
                    onChange={(event) => setTaskDescription(event.target.value)}
                    rows={3}
                  />
                </label>
                <div className="form-row">
                  <label className="field">
                    Project
                    <select
                      value={taskProjectId}
                      onChange={(event) => setTaskProjectId(event.target.value)}
                    >
                      <option value="">No project</option>
                      {projects.map((project) => (
                        <option key={project.id} value={project.id}>
                          {project.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    Priority
                    <select
                      value={taskPriority}
                      onChange={(event) => setTaskPriority(event.target.value)}
                    >
                      <option value="low">Low</option>
                      <option value="medium">Medium</option>
                      <option value="high">High</option>
                      <option value="urgent">Urgent</option>
                    </select>
                  </label>
                </div>
              </div>
            )}
          </form>

          {loading ? (
            <div className="task-list" aria-busy="true" aria-label="Loading tasks">
              {[0, 1, 2].map((row) => (
                <div className="task-row skeleton" key={row}>
                  <span className="skeleton-line" />
                  <span className="skeleton-line short" />
                </div>
              ))}
            </div>
          ) : visibleTasks.length === 0 ? (
            loadFailed ? null : (
              <div className="empty-state">
                {selectedProject ? (
                  <>
                    <h2>Nothing in {selectedProject.name} yet</h2>
                    <p>
                      Add the first task above. It will be filed under this
                      project automatically.
                    </p>
                  </>
                ) : (
                  <>
                    <h2>Your ledger is empty</h2>
                    <p>
                      Add a task above to record your next step, or create a
                      project to group related work.
                    </p>
                  </>
                )}
                <div className="empty-actions">
                  <button className="primary-button" onClick={startTask}>
                    Add a task
                  </button>
                  {!selectedProject && (
                    <button
                      className="secondary-button"
                      onClick={() => setShowProjectForm(true)}
                    >
                      New project
                    </button>
                  )}
                </div>
              </div>
            )
          ) : (
            <ul className="task-list" aria-label={`Tasks in ${heading}`}>
              {visibleTasks.map((task) => {
                const pending = pendingTaskId === task.id;
                const projectName =
                  selectedProjectId === "all" && task.project_id
                    ? projectNames.get(task.project_id)
                    : undefined;
                return (
                  <li
                    className={`task-row ${pending ? "pending" : ""}`}
                    key={task.id}
                    aria-busy={pending}
                  >
                    <span
                      className={`task-status-mark tone-${slug(task.status)}`}
                      aria-hidden="true"
                    >
                      {task.status === "Done" ? "✓" : ""}
                    </span>
                    <div className="task-copy">
                      <h3
                        className={
                          task.status === "Done" || task.status === "Cancelled"
                            ? "completed-title"
                            : ""
                        }
                      >
                        {task.title}
                      </h3>
                      {task.description && <p>{task.description}</p>}
                      <div className="task-metadata">
                        <span className={`priority priority-${task.priority}`}>
                          {task.priority}
                        </span>
                        {projectName && (
                          <span className="task-project">
                            <span
                              className="project-dot"
                              style={
                                {
                                  "--hue": projectHue(task.project_id!),
                                } as React.CSSProperties
                              }
                            />
                            {projectName}
                          </span>
                        )}
                        <span
                          className="task-date"
                          title={`Revision ${task.version}, updated ${new Date(
                            task.updated_at,
                          ).toLocaleString()}`}
                        >
                          Updated {formatDate(task.updated_at)}
                        </span>
                      </div>
                    </div>
                    <label className="task-actions">
                      <span className="visually-hidden">
                        Status for {task.title}
                      </span>
                      <select
                        className={`status-select tone-${slug(task.status)}`}
                        value={task.status}
                        disabled={pending}
                        onChange={(event) =>
                          void changeStatus(
                            task,
                            event.target.value as TaskStatus,
                          )
                        }
                      >
                        {statuses.map((status) => (
                          <option key={status} value={status}>
                            {status}
                          </option>
                        ))}
                      </select>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>

      <div className="toast-region" role="status" aria-live="polite">
        {toast && <div className="toast">{toast}</div>}
      </div>
    </main>
  );
}
