// src/subagent/spawn.ts
// Subagent spawning + Redis-backed session tracking.
//
// Given a PullRequest and resolved DebugabeeConfig, `spawnReview` starts an
// opencode subagent via `task()`, records the session in Redis with a
// 7-day TTL, and labels the PR `review-in-progress`. Existing sessions on
// the same commit are deduped to keep spawns idempotent.
//
// `checkSessionStatus` reads the persisted session and, when it is still
// running, asks opencode for the task's current state via `session_info`.
// Completed / failed transitions are written back to Redis. Failed sessions
// have their retryCount incremented (up to MAX_RETRIES) so the watcher —
// which owns the PR / config context this function does not have — can
// decide whether to re-invoke `spawnReview`.
//
// Networked side effects (Redis, GitHub label API, task spawn) are wrapped
// in try/catch so a partial outage never brings down the watcher. The
// public surface is intentionally small — all business rules live here,
// all coordination lives in the watcher.

import { z } from "zod";
import { Redis } from "ioredis";

import type { DebugabeeConfig } from "../config/schema.ts";
import { getAuthenticatedOctokit } from "../github/auth.ts";
import { buildReviewPrompt } from "./prompt.ts";

// ---------------------------------------------------------------------------
// Opencode runtime globals
// ---------------------------------------------------------------------------
//
// `task()` and `session_info()` are provided by the opencode process this
// code runs inside. We declare their minimal shape so TypeScript type-
// checks call sites without pulling in an SDK we do not own.

declare global {
  function task(params: {
    category: string;
    load_skills: readonly string[];
    run_in_background: boolean;
    prompt: string;
  }): Promise<{ sessionId: string; backgroundTaskId?: string }>;

  function session_info(sessionId: string): Promise<{
    status?: "running" | "completed" | "failed";
    findingsCount?: number;
    error?: string;
  }>;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Maximum re-spawn attempts before checkSessionStatus stops retrying. */
export const MAX_RETRIES = 3;

/** Redis TTL for session state — 7 days matches the design doc retention. */
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;

// ---------------------------------------------------------------------------
// PullRequest — defensive schema for the watcher → spawner boundary
// ---------------------------------------------------------------------------

export const PullRequestSchema = z.object({
  owner: z.string().min(1),
  repo: z.string().min(1),
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullable(),
  baseRef: z.string().min(1),
  headRef: z.string().min(1),
  headSha: z.string().min(1),
  labels: z.array(z.string()),
});

export type PullRequest = z.infer<typeof PullRequestSchema>;

// ---------------------------------------------------------------------------
// SessionState — the persisted-in-Redis payload
// ---------------------------------------------------------------------------

export interface SessionState {
  sessionId: string;
  backgroundTaskId?: string;
  status: "running" | "completed" | "failed";
  startedAt: string;
  commit: string;
  prNumber: number;
  owner: string;
  repo: string;
  findingsCount?: number;
  retryCount: number;
  error?: string;
}

const SessionStateSchema = z.object({
  sessionId: z.string().min(1),
  backgroundTaskId: z.string().min(1).optional(),
  status: z.enum(["running", "completed", "failed"]),
  startedAt: z.string().min(1),
  commit: z.string().min(1),
  prNumber: z.number().int().positive(),
  owner: z.string().min(1),
  repo: z.string().min(1),
  findingsCount: z.number().int().nonnegative().optional(),
  retryCount: z.number().int().nonnegative(),
  error: z.string().optional(),
});

/**
 * Redis key format: `debugabee:pr:{owner}/{repo}/{number}`. Stable so any
 * tool (redis-cli, dashboards) can look up sessions by PR coordinates.
 */
export function sessionKey(owner: string, repo: string, number: number): string {
  return `debugabee:pr:${owner}/${repo}/${number}`;
}

function toSessionState(raw: z.infer<typeof SessionStateSchema>): SessionState {
  return {
    sessionId: raw.sessionId,
    status: raw.status,
    startedAt: raw.startedAt,
    commit: raw.commit,
    prNumber: raw.prNumber,
    owner: raw.owner,
    repo: raw.repo,
    retryCount: raw.retryCount,
    ...(raw.backgroundTaskId !== undefined ? { backgroundTaskId: raw.backgroundTaskId } : {}),
    ...(raw.findingsCount !== undefined ? { findingsCount: raw.findingsCount } : {}),
    ...(raw.error !== undefined ? { error: raw.error } : {}),
  };
}

// ---------------------------------------------------------------------------
// Redis I/O helpers — all failures logged and swallowed at the boundary
// ---------------------------------------------------------------------------

function connectRedis(redisUrl: string): Redis {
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

  const redis = new Redis(redisUrl, {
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

async function readSession(redis: Redis, key: string): Promise<SessionState | null> {
  const raw = await redis.get(key);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.warn(`[debugabee] Corrupt session state JSON at ${key}:`, err);
    return null;
  }
  const result = SessionStateSchema.safeParse(parsed);
  if (!result.success) {
    console.warn(`[debugabee] Session state schema mismatch at ${key}:`, result.error);
    return null;
  }
  return toSessionState(result.data);
}

async function tryReadSession(redis: Redis, key: string): Promise<SessionState | null> {
  try {
    return await readSession(redis, key);
  } catch (err) {
    console.warn(`[debugabee] Redis read failed for ${key}:`, err);
    return null;
  }
}

async function writeSession(redis: Redis, key: string, state: SessionState): Promise<void> {
  await redis.set(key, JSON.stringify(state), "EX", SESSION_TTL_SECONDS);
}

// ---------------------------------------------------------------------------
// GitHub label helpers — failures are logged, never propagated
// ---------------------------------------------------------------------------

async function labelInProgress(pr: PullRequest): Promise<void> {
  try {
    const octokit = await getAuthenticatedOctokit();
    await octokit.issues.addLabels({
      owner: pr.owner,
      repo: pr.repo,
      issue_number: pr.number,
      labels: ["review-in-progress"],
    });
  } catch (err) {
    console.warn(
      `[debugabee] Failed to add review-in-progress label on ${pr.owner}/${pr.repo}#${pr.number}:`,
      err,
    );
  }
}

// ---------------------------------------------------------------------------
// spawnReview — the public spawn entrypoint
// ---------------------------------------------------------------------------

/**
 * Start a review subagent for `pr`, persist its session to Redis, and
 * label the PR `review-in-progress`.
 *
 * Idempotency rules (all keyed on `debugabee:pr:{owner}/{repo}/{number}`):
 *   - same commit + status="completed" → return existing sessionId, no spawn
 *   - same commit + status="running"   → return existing sessionId, no spawn
 *   - same commit + status="failed" + retryCount >= MAX_RETRIES → return
 *     existing sessionId, no spawn (give up)
 *   - same commit + status="failed" + retryCount <  MAX_RETRIES → spawn
 *     fresh; retryCount is incremented from the existing value
 *   - different commit → spawn fresh, retryCount resets to 0
 *   - no existing session → spawn fresh, retryCount = 0
 *
 * Redis and GitHub label failures are logged but do NOT abort the spawn —
 * the subagent runs regardless; the watcher retries labelling on next poll.
 */
export async function spawnReview(
  pr: PullRequest,
  config: DebugabeeConfig,
  redisUrl: string,
): Promise<string> {
  const validated = PullRequestSchema.parse(pr);
  const key = sessionKey(validated.owner, validated.repo, validated.number);
  const redis = connectRedis(redisUrl);

  try {
    const existing = await tryReadSession(redis, key);

    if (existing !== null && existing.commit === validated.headSha) {
      if (existing.status !== "failed") return existing.sessionId;
      if (existing.retryCount >= MAX_RETRIES) return existing.sessionId;
    }

    const prompt = buildReviewPrompt({
      owner: validated.owner,
      repo: validated.repo,
      prNumber: validated.number,
      baseRef: validated.baseRef,
      headRef: validated.headRef,
      headSha: validated.headSha,
      title: validated.title,
      body: validated.body ?? "",
      config,
    });

    const spawned = await task({
      category: "unspecified-high",
      load_skills: [],
      run_in_background: true,
      prompt,
    });

    const retryCount =
      existing !== null && existing.commit === validated.headSha
        ? existing.retryCount + 1
        : 0;

    const state: SessionState = {
      sessionId: spawned.sessionId,
      status: "running",
      startedAt: new Date().toISOString(),
      commit: validated.headSha,
      prNumber: validated.number,
      owner: validated.owner,
      repo: validated.repo,
      retryCount,
      ...(spawned.backgroundTaskId !== undefined
        ? { backgroundTaskId: spawned.backgroundTaskId }
        : {}),
    };

    try {
      await writeSession(redis, key, state);
    } catch (err) {
      console.warn(`[debugabee] Redis write failed for ${key}:`, err);
    }

    await labelInProgress(validated);

    return spawned.sessionId;
  } finally {
    redis.disconnect();
  }
}

// ---------------------------------------------------------------------------
// checkSessionStatus — poll the running subagent and reconcile Redis state
// ---------------------------------------------------------------------------

/**
 * Read the persisted session for `sessionKeyArg` and, if still `running`,
 * ask opencode for the task's current status via `session_info`.
 * Completed / failed transitions are written back to Redis so subsequent
 * polls short-circuit.
 *
 * Retry semantics: when opencode reports "failed" and `retryCount <
 * MAX_RETRIES`, retryCount is incremented and the state is written with
 * `status: "failed"`. The watcher inspects retryCount to decide whether
 * to invoke `spawnReview` again with the fresh PR / config context this
 * function does not have. Once retryCount hits MAX_RETRIES the state
 * stays failed permanently.
 *
 * Returns `null` when no session exists or the Redis read fails.
 */
export async function checkSessionStatus(
  sessionKeyArg: string,
  redisUrl: string,
): Promise<SessionState | null> {
  const redis = connectRedis(redisUrl);

  try {
    const state = await tryReadSession(redis, sessionKeyArg);
    if (state === null) return null;
    if (state.status !== "running") return state;

    let info: Awaited<ReturnType<typeof session_info>>;
    try {
      info = await session_info(state.sessionId);
    } catch (err) {
      console.warn(`[debugabee] session_info failed for ${state.sessionId}:`, err);
      return state;
    }

    if (info.status === undefined || info.status === "running") {
      return state;
    }

    const nextRetryCount =
      info.status === "failed" && state.retryCount < MAX_RETRIES
        ? state.retryCount + 1
        : state.retryCount;

    const nextFindingsCount =
      info.findingsCount !== undefined ? info.findingsCount : state.findingsCount;

    const updated: SessionState = {
      sessionId: state.sessionId,
      status: info.status,
      startedAt: state.startedAt,
      commit: state.commit,
      prNumber: state.prNumber,
      owner: state.owner,
      repo: state.repo,
      retryCount: nextRetryCount,
      ...(state.backgroundTaskId !== undefined
        ? { backgroundTaskId: state.backgroundTaskId }
        : {}),
      ...(nextFindingsCount !== undefined ? { findingsCount: nextFindingsCount } : {}),
      ...(info.error !== undefined ? { error: info.error } : {}),
    };

    try {
      await writeSession(redis, sessionKeyArg, updated);
    } catch (err) {
      console.warn(`[debugabee] Redis write failed for ${sessionKeyArg}:`, err);
    }

    return updated;
  } finally {
    redis.disconnect();
  }
}
