const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const hash = /^[0-9a-f]{64}$/;
const inputFields = ["runId", "mode", "outcome", "checkpointRevision", "artifactSha256"];
const managedLegacyFields = [...inputFields, "sourceSha256", "candidateSha256", "testSha256"];
const managedReviewedFields = [...managedLegacyFields, "reviewContextRevision", "reviewContextAlgorithm"];
const validReviewAlgorithms = new Set(["review-context:v1", "review-context:v2"]);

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
  reviewContextRevision: string | null;
  reviewContextAlgorithm: string | null;
});

function isHash(value: unknown): value is string {
  return typeof value === "string" && hash.test(value);
}

export function parseRunEvidence(value: unknown): RunEvidenceInput | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const body = value as Record<string, unknown>;
  const { mode, outcome, checkpointRevision, artifactSha256 } = body;
  const runId = evidenceUuid(body.runId);
  if (!runId || !isHash(checkpointRevision) || !isHash(artifactSha256)) return;
  const identity = { runId, checkpointRevision, artifactSha256 };
  if (mode === "managed-local-verified") {
    const keys = Object.keys(body);
    const isLegacyShape = keys.length === managedLegacyFields.length && managedLegacyFields.every((key) => Object.hasOwn(body, key));
    const isReviewedShape = keys.length === managedReviewedFields.length && managedReviewedFields.every((key) => Object.hasOwn(body, key));
    if (!isLegacyShape && !isReviewedShape) return;
    const { sourceSha256, candidateSha256, testSha256 } = body;
    if (outcome !== "completed" || !isHash(sourceSha256) || !isHash(candidateSha256) || !isHash(testSha256)) return;
    if (isReviewedShape) {
      const { reviewContextRevision, reviewContextAlgorithm } = body;
      if (!isHash(reviewContextRevision) || typeof reviewContextAlgorithm !== "string" || !validReviewAlgorithms.has(reviewContextAlgorithm)) {
        return;
      }
      return { ...identity, mode, outcome, sourceSha256, candidateSha256, testSha256, reviewContextRevision, reviewContextAlgorithm };
    }
    return { ...identity, mode, outcome, sourceSha256, candidateSha256, testSha256, reviewContextRevision: null, reviewContextAlgorithm: null };
  }
  if (Object.keys(body).length !== inputFields.length || !inputFields.every((key) => Object.hasOwn(body, key))) return;
  if ((mode !== "fixture" && mode !== "assisted-user-reported") ||
      (outcome !== "completed" && outcome !== "failed" && outcome !== "cancelled")) return;
  return { ...identity, mode, outcome };
}
