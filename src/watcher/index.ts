import { Redis } from "ioredis";
import type { Octokit } from "@octokit/rest";
import { bootstrapOctokit } from "../github/auth.ts";
import { sessionKey } from "../subagent/spawn.ts";
import {
  createReviewJob,
  buildJobName,
  getJobStatus,
  type K8sJobSpec,
} from "../k8s/client.ts";

const REDIS_URL =
  process.env["REDIS_URL"] ?? "redis://localhost:6379";
const POLL_INTERVAL_MS =
  (Number.parseInt(process.env["POLL_INTERVAL_SECONDS"] ?? "30", 10) || 30) * 1000;
const MAX_CONCURRENT =
  Number.parseInt(process.env["MAX_CONCURRENT_REVIEWS"] ?? "5", 10) || 5;
const REVIEW_LABEL =
  process.env["REVIEW_LABEL"] ?? "debugabee-review";
const REVIEW_IN_PROGRESS_LABEL =
  process.env["REVIEW_IN_PROGRESS_LABEL"] ?? "review-in-progress";
const NEEDS_HUMAN_LABEL =
  process.env["NEEDS_HUMAN_LABEL"] ?? "needs-human";

interface WatcherSession {
  jobName: string;
  commit: string;
  status: "running" | "completed" | "failed";
  startedAt: string;
  retryCount: number;
}

function connectRedis(): Redis {
  const sentinelHost = process.env["REDIS_HOST"];
  const sentinelPort = Number.parseInt(process.env["REDIS_PORT"] ?? "26379", 10);
  const masterName = process.env["REDIS_MASTER_NAME"] ?? "mymaster";

  if (sentinelHost !== undefined && sentinelHost.length > 0) {
    const redis = new Redis({
      sentinels: [{ host: sentinelHost, port: sentinelPort || 26379 }],
      name: masterName,
      maxRetriesPerRequest: 3,
      enableOfflineQueue: false,
      lazyConnect: true,
    });
    redis.on("error", (err) => {
      if (process.env["LOG_LEVEL"] === "DEBUG") {
        console.warn("[debugabee] Redis error:", err.message);
      }
    });
    return redis;
  }

  const redis = new Redis(REDIS_URL, {
    maxRetriesPerRequest: 3,
    enableOfflineQueue: false,
    lazyConnect: true,
  });
  redis.on("error", (err) => {
    if (process.env["LOG_LEVEL"] === "DEBUG") {
      console.warn("[debugabee] Redis error:", err.message);
    }
  });
  return redis;
}

async function readSession(
  redis: Redis,
  key: string,
): Promise<WatcherSession | null> {
  try {
    const raw = await redis.get(key);
    if (raw === null) return null;
    return JSON.parse(raw) as WatcherSession;
  } catch {
    return null;
  }
}

async function writeSession(
  redis: Redis,
  key: string,
  session: WatcherSession,
): Promise<void> {
  try {
    await redis.set(
      key,
      JSON.stringify(session),
      "EX",
      60 * 60 * 24 * 7,
    );
  } catch (err) {
    console.warn(`[debugabee] Redis write failed for ${key}:`, err);
  }
}

interface PRInfo {
  owner: string;
  repo: string;
  number: number;
  title: string;
  body: string | null;
  baseRef: string;
  headRef: string;
  headSha: string;
}

async function searchReviewPRs(
  octokit: Octokit,
): Promise<PRInfo[]> {
  const q = `is:pr is:open label:${REVIEW_LABEL}`;
  const { data: search } = await octokit.request("GET /search/issues", {
    q,
    sort: "updated" as const,
    order: "desc" as const,
    per_page: 30,
  });

  const prs: PRInfo[] = [];
  for (const item of search.items) {
    const repoFull = item.repository_url.split("/repos/")[1];
    if (repoFull === undefined) continue;
    const [owner, repo] = repoFull.split("/");
    if (owner === undefined || repo === undefined) continue;

    const { data: pr } = await octokit.rest.pulls.get({
      owner,
      repo,
      pull_number: item.number,
    });

    prs.push({
      owner,
      repo,
      number: item.number,
      title: item.title,
      body: pr.body ?? null,
      baseRef: pr.base.ref,
      headRef: pr.head.ref,
      headSha: pr.head.sha,
    });
  }

  return prs;
}

async function addLabel(
  octokit: Octokit,
  owner: string,
  repo: string,
  number: number,
  label: string,
): Promise<void> {
  try {
    await octokit.issues.addLabels({
      owner,
      repo,
      issue_number: number,
      labels: [label],
    });
  } catch (err) {
    console.warn(
      `[debugabee] Failed to add label ${label} on ${owner}/${repo}#${number}:`,
      err,
    );
  }
}

async function removeLabel(
  octokit: Octokit,
  owner: string,
  repo: string,
  number: number,
  label: string,
): Promise<void> {
  try {
    await octokit.issues.removeLabel({
      owner,
      repo,
      issue_number: number,
      name: label,
    });
  } catch {
    // Label may not exist — that's fine.
  }
}

async function spawnJob(
  pr: PRInfo,
): Promise<string> {
  const jobName = buildJobName(pr.number);
  const jobSpec: K8sJobSpec = {
    prOwner: pr.owner,
    prRepo: pr.repo,
    prNumber: pr.number,
    baseRef: pr.baseRef,
    headRef: pr.headRef,
    headSha: pr.headSha,
    title: pr.title,
    body: pr.body ?? "",
  };

  await createReviewJob(jobName, jobSpec);
  console.log(
    `[debugabee] Created review Job ${jobName} for ${pr.owner}/${pr.repo}#${pr.number}`,
  );
  return jobName;
}

async function processPR(
  octokit: Octokit,
  redis: Redis,
  pr: PRInfo,
  runningCount: number,
): Promise<number> {
  if (runningCount >= MAX_CONCURRENT) return runningCount;

  const key = sessionKey(pr.owner, pr.repo, pr.number);
  const existing = await readSession(redis, key);

  if (existing !== null) {
    if (existing.commit === pr.headSha) {
      if (existing.status === "running" || existing.status === "completed") {
        return runningCount;
      }
      if (
        existing.status === "failed" &&
        existing.retryCount >= 3
      ) {
        return runningCount;
      }
    }
  }

  const retryCount =
    existing !== null && existing.commit === pr.headSha
      ? existing.retryCount + 1
      : 0;

  try {
    const jobName = await spawnJob(pr);

    await addLabel(octokit, pr.owner, pr.repo, pr.number, REVIEW_IN_PROGRESS_LABEL);

    const session: WatcherSession = {
      jobName,
      commit: pr.headSha,
      status: "running",
      startedAt: new Date().toISOString(),
      retryCount,
    };
    await writeSession(redis, key, session);

    return runningCount + 1;
  } catch (err) {
    console.error(
      `[debugabee] Failed to spawn review for ${pr.owner}/${pr.repo}#${pr.number}:`,
      err,
    );

    const session: WatcherSession = {
      jobName: "",
      commit: pr.headSha,
      status: "failed",
      startedAt: new Date().toISOString(),
      retryCount: retryCount + 1,
    };
    await writeSession(redis, key, session);

    if (retryCount + 1 >= 3) {
      console.warn(
        `[debugabee] ${pr.owner}/${pr.repo}#${pr.number} failed ${retryCount + 1} times — adding ${NEEDS_HUMAN_LABEL}`,
      );
      await addLabel(octokit, pr.owner, pr.repo, pr.number, NEEDS_HUMAN_LABEL);
    }

    return runningCount;
  }
}

async function reconcileRunningSessions(
  redis: Redis,
  octokit: Octokit,
): Promise<void> {
  let cursor = "0";
  const keys: string[] = [];

  do {
    const [nextCursor, batch] = await redis.scan(
      cursor,
      "MATCH",
      "debugabee:pr:*",
      "COUNT",
      50,
    );
    cursor = nextCursor;
    keys.push(...batch);
  } while (cursor !== "0");

  for (const key of keys) {
    const session = await readSession(redis, key);
    if (session === null || session.status !== "running") continue;

    const jobName = session.jobName;
    if (jobName.length === 0) {
      session.status = "failed";
      await writeSession(redis, key, session);
      continue;
    }

    try {
      const status = await getJobStatus(jobName);
      if (status === "succeeded") {
        session.status = "completed";
        await writeSession(redis, key, session);
        console.log(`[debugabee] Job ${jobName} completed`);
      } else if (status === "failed") {
        session.status = "failed";
        session.retryCount += 1;
        await writeSession(redis, key, session);

        if (session.retryCount >= 3) {
          const parts = key.replace("debugabee:pr:", "").split("/");
          const owner = parts[0];
          const repo = parts[1];
          const number = Number.parseInt(parts[2] ?? "0", 10);
          if (owner !== undefined && repo !== undefined && number > 0) {
            console.warn(
              `[debugabee] Job ${jobName} failed ${session.retryCount} times — adding ${NEEDS_HUMAN_LABEL}`,
            );
            await addLabel(octokit, owner, repo, number, NEEDS_HUMAN_LABEL);
          }
        }
      } else if (status === "not-found") {
        session.status = "failed";
        await writeSession(redis, key, session);
      }
    } catch (err) {
      console.warn(`[debugabee] Failed to check job ${jobName}:`, err);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  console.log("debugabee watcher starting...");

  const redis = connectRedis();

  let octokit: ReturnType<typeof bootstrapOctokit> extends Promise<infer T> ? T : never;
  while (true) {
    try {
      octokit = await bootstrapOctokit();
      console.log("[debugabee] GitHub App authenticated");
      break;
    } catch (err) {
      console.error("[debugabee] Auth failed, retrying in 30s:", err);
      await sleep(30_000);
    }
  }

  console.log(
    `[debugabee] Polling every ${POLL_INTERVAL_MS / 1000}s, max ${MAX_CONCURRENT} concurrent reviews`,
  );

  let reconcileCounter = 0;

  while (true) {
    try {
      const prs = await searchReviewPRs(octokit);
      console.log(
        `[debugabee] Found ${prs.length} PR(s) with label ${REVIEW_LABEL}`,
      );

      let runningCount = 0;
      for (const pr of prs) {
        runningCount = await processPR(octokit, redis, pr, runningCount);
        if (runningCount >= MAX_CONCURRENT) break;
      }

      reconcileCounter++;
      if (reconcileCounter % 5 === 0) {
        await reconcileRunningSessions(redis, octokit);
        reconcileCounter = 0;
      }
    } catch (err) {
      console.error("[debugabee] Poll iteration failed:", err);
    }

    await sleep(POLL_INTERVAL_MS);
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("[debugabee] Watcher crashed:", err);
    process.exit(1);
  });
}