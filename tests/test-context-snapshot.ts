import assert from "node:assert/strict";
import test from "node:test";
import { createProjectContextSnapshot } from "../services/api/src/project-context-snapshot";

const uuid = (suffix: number) => `11111111-1111-4111-8111-${suffix.toString(16).padStart(12, "0")}`;
const projectId = uuid(1);
const ownerId = uuid(2);
const capturedAt = "2026-11-29T11:00:00.000Z";
const project = {
  id: projectId,
  user_id: ownerId,
  name: "Fixture project",
  updated_at: "2026-11-29T10:00:00.000Z",
  description: "Not exported",
};
const row = (n: number) => ({
  id: uuid(n),
  project_id: projectId,
  user_id: ownerId,
  title: `Task ${n}`,
  status: "Open",
  version: 2,
  updated_at: n === 30 ? "2026-11-29T10:30:00.000Z" : project.updated_at,
  acceptance_criteria: "Never exported as authority",
});

test("selects a bounded deterministic set and preserves provenance without exposing owner data", () => {
  const tasks = Array.from({ length: 25 }, (_, i) => row(30 - i));
  tasks[1].title = "a".repeat(161);
  const result = createProjectContextSnapshot({ capturedAt, projectId, project, tasks });
  assert.equal(result.capturedAt, capturedAt);
  assert.deepEqual(result.project, { id: projectId, name: project.name, updatedAt: project.updated_at });
  assert.equal(result.tasks.items.length, 20);
  assert.deepEqual(result.tasks.items.map(({ id }) => id), [uuid(30), ...Array.from({ length: 19 }, (_, i) => uuid(6 + i))]);
  assert.deepEqual(result.tasks.items[0], {
    id: uuid(30), projectId, title: "Task 30", status: "Open", version: 2,
    updatedAt: "2026-11-29T10:30:00.000Z",
  });
  assert.equal(tasks[1].id, uuid(29));
  assert.deepEqual(result, createProjectContextSnapshot({ capturedAt, projectId, project, tasks: tasks.slice().reverse() }));
});

test("rejects every mismatched or duplicate row and distinguishes unavailable from empty", () => {
  const base = { capturedAt, projectId, project };
  const tasks = Array.from({ length: 20 }, (_, i) => row(10 + i));
  for (const badRow of [{ ...row(60), user_id: uuid(3) }, { ...row(60), project_id: null }, tasks[0]]) {
    assert.throws(() => createProjectContextSnapshot({ ...base, tasks: [...tasks, badRow] }),
      /Invalid owner or project|Duplicate task ID/);
  }
  assert.throws(() => createProjectContextSnapshot(base), /array of task rows or null/);
  assert.throws(() => createProjectContextSnapshot({ ...base, tasks: [], projectId: uuid(4) }),
    /does not match/);
  assert.throws(() => createProjectContextSnapshot({ ...base, tasks: [{ ...row(10), title: "a".repeat(161) }] }),
    /selected task 1 title/);
  assert.deepEqual(createProjectContextSnapshot({ ...base, tasks: [] }).tasks, { status: "available", items: [] });
  assert.deepEqual(createProjectContextSnapshot({ ...base, tasks: null }).tasks, { status: "unavailable", items: [] });
});
