import { evidenceUuid } from "./task-run-evidence-format";

const hash = /^[0-9a-f]{64}$/;
const reasonPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const idempotencyPattern = /^[A-Za-z0-9_-]{16,128}$/;
export const MAX_PREREQUISITES = 16;

export type AttemptRole = "project-worker" | "checkpoint-handoff";
export type AttemptState = "running" | "cleanup-required" | "verified" | "failed" | "cancelled";
export type TransitionState = Exclude<AttemptState, "running">;

export interface AttemptAdmission {
  attemptId: string;
  repositoryId: string;
  role: AttemptRole;
  sourceRevision: string;
  profileSha256: string;
  protectedInputsSha256: string;
  approvalSha256: string;
  workflowId: string | null;
  workflowTaskId: string | null;
  retryOfAttemptId: string | null;
  // Sorted by taskId then attemptId so replays compare independent of request order.
  prerequisites: { taskId: string; attemptId: string }[];
}

export interface AttemptTransition {
  expectedVersion: number;
  state: TransitionState;
  reasonCode: string | null;
  evidenceSha256: string | null;
}

const admissionFields = new Set([
  "attemptId", "repositoryId", "role", "sourceRevision", "profileSha256", "protectedInputsSha256", "approvalSha256",
  "workflowId", "workflowTaskId", "retryOfAttemptId", "prerequisites",
]);
const transitionFields = new Set(["expectedVersion", "state", "reasonCode", "evidenceSha256"]);

function record(value: unknown, allowed: Set<string>) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const body = value as Record<string, unknown>;
  return Object.keys(body).every((key) => allowed.has(key)) ? body : undefined;
}

const isHash = (value: unknown): value is string => typeof value === "string" && hash.test(value);

// Omitted and null both mean "absent"; anything else must be a valid UUID.
function optionalUuid(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return evidenceUuid(value);
}

function optionalMatch(value: unknown, pattern: RegExp): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}

export function parseAttemptAdmission(value: unknown): AttemptAdmission | undefined {
  const body = record(value, admissionFields);
  if (!body) return;
  const attemptId = evidenceUuid(body.attemptId);
  const repositoryId = evidenceUuid(body.repositoryId);
  const workflowId = optionalUuid(body.workflowId);
  const workflowTaskId = optionalUuid(body.workflowTaskId);
  const retryOfAttemptId = optionalUuid(body.retryOfAttemptId);
  const { role, sourceRevision, profileSha256, protectedInputsSha256, approvalSha256 } = body;
  if (!attemptId || !repositoryId || workflowId === undefined || workflowTaskId === undefined ||
      retryOfAttemptId === undefined || retryOfAttemptId === attemptId ||
      (workflowId === null) !== (workflowTaskId === null) ||
      (role !== "project-worker" && role !== "checkpoint-handoff") ||
      !isHash(sourceRevision) || !isHash(profileSha256) || !isHash(protectedInputsSha256) || !isHash(approvalSha256)) return;

  const rawPrerequisites = body.prerequisites ?? [];
  if (!Array.isArray(rawPrerequisites) || rawPrerequisites.length > MAX_PREREQUISITES) return;
  const prerequisites: AttemptAdmission["prerequisites"] = [];
  const seen = new Set<string>();
  for (const item of rawPrerequisites) {
    const ref = record(item, new Set(["taskId", "attemptId"]));
    const taskId = evidenceUuid(ref?.taskId);
    const prerequisiteAttemptId = evidenceUuid(ref?.attemptId);
    if (!taskId || !prerequisiteAttemptId || prerequisiteAttemptId === attemptId) return;
    const id = taskId + "/" + prerequisiteAttemptId;
    if (seen.has(id)) return;
    seen.add(id);
    prerequisites.push({ taskId, attemptId: prerequisiteAttemptId });
  }
  prerequisites.sort((a, b) => a.taskId.localeCompare(b.taskId) || a.attemptId.localeCompare(b.attemptId));

  return {
    attemptId, repositoryId, role, sourceRevision, profileSha256, protectedInputsSha256, approvalSha256,
    workflowId, workflowTaskId, retryOfAttemptId, prerequisites,
  };
}

export function parseAttemptTransition(value: unknown): AttemptTransition | undefined {
  const body = record(value, transitionFields);
  if (!body) return;
  const { expectedVersion, state } = body;
  const reasonCode = optionalMatch(body.reasonCode, reasonPattern);
  const evidenceSha256 = optionalMatch(body.evidenceSha256, hash);
  if (!Number.isSafeInteger(expectedVersion) || (expectedVersion as number) < 1 ||
      (state !== "cleanup-required" && state !== "verified" && state !== "failed" && state !== "cancelled") ||
      reasonCode === undefined || evidenceSha256 === undefined) return;
  return { expectedVersion: expectedVersion as number, state, reasonCode, evidenceSha256 };
}
