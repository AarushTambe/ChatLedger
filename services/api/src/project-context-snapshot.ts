import type { TaskStatus } from "./tasks-repository";

const statuses: readonly TaskStatus[] = [
  "Proposed", "Open", "In Progress", "Blocked", "Done", "Cancelled",
];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function object(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Invalid ${field}.`);
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, pattern: RegExp, field: string): string {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new Error(`Invalid ${field}.`);
  }
  return value;
}

function label(value: unknown, field: string): string {
  const result = string(value, /\S/, field);
  if (result.length > 160) throw new Error(`Invalid ${field}.`);
  return result;
}

function utc(value: unknown, field: string): string {
  const raw = string(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, field);
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== raw) {
    throw new Error(`Invalid ${field}.`);
  }
  return raw;
}

export function createProjectContextSnapshot(input: unknown) {
  const source = object(input, "snapshot export input");
  const project = object(source.project, "project");
  const projectId = string(source.projectId, uuid, "projectId");
  const ownerId = string(project.user_id, uuid, "project.user_id");
  if (project.id !== projectId) throw new Error("Export project does not match projectId.");
  if (source.tasks !== null && !Array.isArray(source.tasks)) {
    throw new Error("Expected an array of task rows or null when tasks are unavailable.");
  }
  const seen = new Set<string>();
  const tasks = Array.from(source.tasks ?? [], (value, index) => {
    const field = `tasks[${index}]`;
    const task = object(value, field);
    const id = string(task.id, uuid, `${field}.id`);
    if (task.user_id !== ownerId || task.project_id !== projectId) {
      throw new Error(`Invalid owner or project for ${field}.`);
    }
    if (seen.has(id)) throw new Error(`Duplicate task ID at ${field}.`);
    seen.add(id);
    const status = statuses.find((candidate) => candidate === task.status);
    if (!status || typeof task.version !== "number" ||
        !Number.isSafeInteger(task.version) || task.version < 1) {
      throw new Error(`Invalid status or version for ${field}.`);
    }
    return {
      id,
      projectId,
      title: task.title,
      status,
      version: task.version,
      updatedAt: utc(task.updated_at, `${field}.updated_at`),
    };
  });
  tasks.sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  });
  const items = tasks.slice(0, 20).map((task, index) => ({
    ...task,
    title: label(task.title, `selected task ${index + 1} title`),
  }));

  return {
    schemaVersion: 1 as const,
    source: "chatledger" as const,
    capturedAt: utc(source.capturedAt, "capturedAt"),
    project: {
      id: projectId,
      name: label(project.name, "project.name"),
      updatedAt: utc(project.updated_at, "project.updated_at"),
    },
    tasks: source.tasks === null
      ? { status: "unavailable" as const, items: [] }
      : { status: "available" as const, items },
  };
}
