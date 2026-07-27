import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const NAMESPACE =
  process.env["DEBUGABEE_NAMESPACE"] ??
  readFileOrNull("/var/run/secrets/kubernetes.io/serviceaccount/namespace") ??
  "debugabee";

function readFileOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
}

function k8sToken(): string | null {
  return readFileOrNull(
    "/var/run/secrets/kubernetes.io/serviceaccount/token",
  );
}

function k8sCA(): string | null {
  return readFileOrNull(
    "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt",
  );
}

function k8sBaseUrl(): string {
  const host =
    process.env["KUBERNETES_SERVICE_HOST"] ?? "kubernetes.default.svc";
  const port = process.env["KUBERNETES_SERVICE_PORT"] ?? "443";
  return `https://${host}:${port}`;
}

async function k8sRequest(
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  const url = `${k8sBaseUrl()}${path}`;
  const token = k8sToken();
  const ca = k8sCA();

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (token !== null) {
    headers["Authorization"] = `Bearer ${token}`;
  }

  const init: RequestInit & { tls?: { ca?: string } } = {
    method,
    headers,
  };

  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }

  if (ca !== null) {
    init.tls = { ca };
  }

  return fetch(url, init);
}

export interface K8sJobSpec {
  readonly prOwner: string;
  readonly prRepo: string;
  readonly prNumber: number;
  readonly baseRef: string;
  readonly headRef: string;
  readonly headSha: string;
  readonly title: string;
  readonly body: string;
}

export function buildJobName(prNumber: number): string {
  const suffix = randomUUID().split("-")[0]!;
  return `debugabee-review-${prNumber}-${suffix}`;
}

function buildJobManifest(
  name: string,
  spec: K8sJobSpec,
): Record<string, unknown> {
  const image =
    process.env["DEBUGABEE_IMAGE"] ?? "ghcr.io/stewartshea/debugabee:latest";

  const prEnv = [
    { name: "DEBUGABEE_PR_OWNER", value: spec.prOwner },
    { name: "DEBUGABEE_PR_REPO", value: spec.prRepo },
    { name: "DEBUGABEE_PR_NUMBER", value: String(spec.prNumber) },
    { name: "DEBUGABEE_PR_BASE_REF", value: spec.baseRef },
    { name: "DEBUGABEE_PR_HEAD_REF", value: spec.headRef },
    { name: "DEBUGABEE_PR_HEAD_SHA", value: spec.headSha },
    { name: "DEBUGABEE_PR_TITLE", value: spec.title },
    { name: "DEBUGABEE_PR_BODY", value: spec.body },
    { name: "PYTHONUNBUFFERED", value: "1" },
  ];

  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: {
      name,
      namespace: NAMESPACE,
      labels: {
        app: "debugabee-review",
        "debugabee-pr": String(spec.prNumber),
        "debugabee-owner": spec.prOwner,
        "debugabee-repo": spec.prRepo,
      },
    },
    spec: {
      ttlSecondsAfterFinished: 3600,
      backoffLimit: 1,
      template: {
        spec: {
          restartPolicy: "Never",
          serviceAccountName: "debugabee-agent",
          containers: [
            {
              name: "review",
              image,
              command: ["bun", "run", "src/subagent/review-job.ts"],
              envFrom: [
                { configMapRef: { name: "debugabee-env" } },
                { secretRef: { name: "debugabee-agent-secrets" } },
              ],
              env: prEnv,
              resources: {
                requests: { cpu: "500m", memory: "512Mi" },
                limits: { cpu: "2", memory: "2Gi" },
              },
            },
          ],
        },
      },
    },
  };
}

export async function createReviewJob(
  name: string,
  spec: K8sJobSpec,
): Promise<void> {
  const manifest = buildJobManifest(name, spec);
  const response = await k8sRequest(
    "POST",
    `/apis/batch/v1/namespaces/${NAMESPACE}/jobs`,
    manifest,
  );

  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `Failed to create review Job ${name}: ${response.status} ${body.slice(0, 500)}`,
    );
  }
}

export interface JobSummary {
  name: string;
  active: number;
  succeeded: number;
  failed: number;
}

export async function listReviewJobs(): Promise<JobSummary[]> {
  const labelSelector = "app=debugabee-review";
  const response = await k8sRequest(
    "GET",
    `/apis/batch/v1/namespaces/${NAMESPACE}/jobs?labelSelector=${encodeURIComponent(labelSelector)}`,
  );

  if (!response.ok) {
    console.warn(
      `[debugabee] Failed to list review Jobs: ${response.status}`,
    );
    return [];
  }

  const data = (await response.json()) as {
    items?: Array<{
      metadata?: { name?: string };
      status?: { active?: number; succeeded?: number; failed?: number };
    }>;
  };

  return (data.items ?? []).map((item) => ({
    name: item.metadata?.name ?? "unknown",
    active: item.status?.active ?? 0,
    succeeded: item.status?.succeeded ?? 0,
    failed: item.status?.failed ?? 0,
  }));
}

export async function getJobStatus(
  name: string,
): Promise<"active" | "succeeded" | "failed" | "not-found"> {
  const response = await k8sRequest(
    "GET",
    `/apis/batch/v1/namespaces/${NAMESPACE}/jobs/${name}`,
  );

  if (response.status === 404) return "not-found";
  if (!response.ok) return "active";

  const data = (await response.json()) as {
    status?: { active?: number; succeeded?: number; failed?: number };
  };

  if (data.status?.succeeded !== undefined && data.status.succeeded > 0) {
    return "succeeded";
  }
  if (data.status?.failed !== undefined && data.status.failed > 0) {
    return "failed";
  }
  return "active";
}