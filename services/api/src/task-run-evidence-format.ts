const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const hash = /^[0-9a-f]{64}$/;
const inputFields = ["runId", "mode", "outcome", "checkpointRevision", "artifactSha256"];
const managedFields = ["sourceSha256", "candidateSha256", "testSha256"];

export function evidenceUuid(value: unknown) {
  return typeof value === "string" && uuid.test(value) ? value.toLowerCase() : undefined;
}

type EvidenceIdentity = {
  runId: string;
  checkpointRevision: string;
  artifactSha256: string;
};

export type RunEvidenceInput = EvidenceIdentity & ({
  mode: "fixture" | "assisted-user-reported";
  outcome: "completed" | "failed" | "cancelled";
} | {
  mode: "managed-local-verified";
  outcome: "completed";
  sourceSha256: string;
  candidateSha256: string;
  testSha256: string;
});

function isHash(value: unknown): value is string {
  return typeof value === "string" && hash.test(value);
}

export function parseRunEvidence(value: unknown): RunEvidenceInput | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const body = value as Record<string, unknown>;
  const { mode, outcome, checkpointRevision, artifactSha256 } = body;
  const fields = mode === "managed-local-verified" ? [...inputFields, ...managedFields] : inputFields;
  if (Object.keys(body).length !== fields.length || !fields.every((key) => Object.hasOwn(body, key))) return;
  const runId = evidenceUuid(body.runId);
  if (!runId || !isHash(checkpointRevision) || !isHash(artifactSha256)) return;
  const identity = { runId, checkpointRevision, artifactSha256 };
  if (mode === "managed-local-verified") {
    const { sourceSha256, candidateSha256, testSha256 } = body;
    if (outcome !== "completed" || !isHash(sourceSha256) || !isHash(candidateSha256) || !isHash(testSha256)) return;
    return { ...identity, mode, outcome, sourceSha256, candidateSha256, testSha256 };
  }
  if ((mode !== "fixture" && mode !== "assisted-user-reported") ||
      (outcome !== "completed" && outcome !== "failed" && outcome !== "cancelled")) return;
  return { ...identity, mode, outcome };
}
