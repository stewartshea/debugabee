// test/integration.test.ts
//
// End-to-end integration tests for the debugabee watcher pipeline.
//
// Coverage:
//   1. Config schema parsing + risk scoring (pure)
//   2. Prompt builders (pure)
//   3. GitHub App auth error surface (env-var driven, no network)
//   4. Watcher entrypoint import smoke test
//   5. Session state machine transitions (Redis mocked at the module
//      boundary via `mock.module("ioredis", ...)` so tests never touch a
//      real Redis)
//
// Design constraints:
//   - No real GitHub API, no real Redis, no real LLM calls
//   - ioredis is replaced with a Map-backed in-memory fake matching the
//     narrow subset spawn.ts relies on (`get`, `set` with EX+TTL,
//     `disconnect`)
//   - The opencode runtime globals (`task`, `session_info`) are declared
//     by spawn.ts and installed on `globalThis` by the tests that need
//     them
//
// verbatimModuleSyntax: type-only symbols use `import type`.

import { describe, test, expect, beforeEach, afterEach, mock } from "bun:test";

// -----------------------------------------------------------------------------
// Mock ioredis at the module boundary. This must run before any test that
// imports spawn.ts touches Redis — bun's `mock.module` updates live ES module
// bindings, so `import { Redis } from "ioredis"` inside spawn.ts sees the
// fake at call time.
// -----------------------------------------------------------------------------

const redisStore = new Map<string, string>();

mock.module("ioredis", () => ({
  Redis: class FakeRedis {
    constructor(_url?: string, _opts?: unknown) {}
    on(_event: string, _listener: (...args: unknown[]) => void): this {
      return this;
    }
    async get(key: string): Promise<string | null> {
      return redisStore.get(key) ?? null;
    }
    async set(
      key: string,
      value: string,
      _mode?: string,
      _ttlSeconds?: number,
    ): Promise<"OK"> {
      redisStore.set(key, value);
      return "OK";
    }
    disconnect(): void {
      // no-op: nothing to tear down for the in-memory fake
    }
  },
}));

// -----------------------------------------------------------------------------
// Project imports (evaluated after the mock.module call is hoisted alongside
// other top-level statements — bun replaces the ioredis binding for all
// callers).
// -----------------------------------------------------------------------------

import {
  parseConfig,
  DEFAULT_CONFIG,
  DebugabeeConfigSchema,
  riskScore,
} from "../src/config/schema.ts";
import type { DebugabeeConfig } from "../src/config/schema.ts";

import {
  buildReviewPrompt,
  buildChunkPrompt,
  resolveInstructionsForPath,
} from "../src/subagent/prompt.ts";

import { getAuthenticatedOctokit, GitHubAuthError } from "../src/github/auth.ts";

import {
  checkSessionStatus,
  sessionKey,
  MAX_RETRIES,
} from "../src/subagent/spawn.ts";
import type { SessionState } from "../src/subagent/spawn.ts";

// -----------------------------------------------------------------------------
// Test helpers
// -----------------------------------------------------------------------------

interface SessionInfoResult {
  status?: "running" | "completed" | "failed";
  findingsCount?: number;
  error?: string;
}

type SessionInfoFn = (sessionId: string) => Promise<SessionInfoResult>;

interface GlobalWithSessionInfo {
  session_info?: SessionInfoFn;
}

function installSessionInfo(fn: SessionInfoFn): void {
  (globalThis as unknown as GlobalWithSessionInfo).session_info = fn;
}

function uninstallSessionInfo(): void {
  delete (globalThis as unknown as GlobalWithSessionInfo).session_info;
}

function writeFakeSession(key: string, state: SessionState): void {
  redisStore.set(key, JSON.stringify(state));
}

function readFakeSession(key: string): SessionState | null {
  const raw = redisStore.get(key);
  if (raw === undefined) return null;
  return JSON.parse(raw) as SessionState;
}

// =============================================================================
// 1. Config schema
// =============================================================================

describe("config: parseConfig", () => {
  test("valid YAML returns the merged config", () => {
    const yaml = `
max_findings: 20
instructions: "Focus on security-critical paths only"
`;
    const cfg = parseConfig(yaml);
    expect(cfg.max_findings).toBe(20);
    expect(cfg.instructions).toBe("Focus on security-critical paths only");
    // Untouched fields fall through to defaults.
    expect(cfg.auto_review).toBe(true);
    expect(cfg.chunk_size).toBe(DEFAULT_CONFIG.chunk_size);
  });

  test("empty string returns DEFAULT_CONFIG", () => {
    expect(parseConfig("")).toEqual(DEFAULT_CONFIG);
  });

  test("whitespace-only string returns DEFAULT_CONFIG", () => {
    expect(parseConfig("   \n\t  ")).toEqual(DEFAULT_CONFIG);
  });

  test("malformed YAML throws", () => {
    // Unclosed flow mapping — the YAML parser rejects this.
    expect(() => parseConfig("key: { unclosed: value")).toThrow();
  });

  test("YAML that violates the zod schema throws", () => {
    // max_findings must be a positive integer.
    expect(() => parseConfig("max_findings: -5")).toThrow();
  });
});

describe("config: riskScore", () => {
  test("src/auth/** with 100+ lines changed maps to critical", () => {
    // Default risk config: `**/auth/**` weight 100, plus size bonuses.
    // score = 100 + 120 * 0.1 + 60 * 0.15 = 121 → critical (>= 90).
    const priority = riskScore(DEFAULT_CONFIG, "src/auth/session.ts", 120, 60);
    expect(priority).toBe("critical");
  });

  test("utils/helpers.ts with 5 lines maps to low", () => {
    // No path match, tiny diff. score = 5 * 0.1 + 5 * 0.15 = 1.25 → low.
    const priority = riskScore(DEFAULT_CONFIG, "utils/helpers.ts", 5, 5);
    expect(priority).toBe("low");
  });
});

// =============================================================================
// 2. Prompt builders
// =============================================================================

describe("prompt: buildReviewPrompt", () => {
  const baseParams = {
    owner: "acme",
    repo: "widgets",
    prNumber: 42,
    baseRef: "main",
    headRef: "feature/x",
    headSha: "deadbeefcafe1234",
    title: "Add x",
    body: "Fixes #10",
    config: DEFAULT_CONFIG,
  };

  test("emits every load-bearing section header", () => {
    const out = buildReviewPrompt(baseParams);
    expect(out).toContain("[TASK]");
    expect(out).toContain("[EXPECTED OUTCOME]");
    expect(out).toContain("[MUST DO]");
    expect(out).toContain("[MUST NOT DO]");
    expect(out).toContain("[POSTING RESULTS]");
    expect(out).toContain("[CONTEXT]");
    expect(out).toContain("[CONFIG]");
    // PR coordinates are injected verbatim.
    expect(out).toContain("acme/widgets");
    expect(out).toContain("#42");
    expect(out).toContain("deadbeefcafe1234");
  });

  test("includes config.instructions verbatim in the CONFIG block", () => {
    const marker = "MARKER_XYZ_never_flag_typos_in_generated_code";
    const cfg: DebugabeeConfig = DebugabeeConfigSchema.parse({
      instructions: marker,
    });
    const out = buildReviewPrompt({ ...baseParams, config: cfg });
    expect(out).toContain(marker);
    expect(out).toContain("Global instructions:");
  });

  test("configInstructions override replaces config.instructions", () => {
    const cfg: DebugabeeConfig = DebugabeeConfigSchema.parse({
      instructions: "GLOBAL_FALLBACK_TEXT",
    });
    const out = buildReviewPrompt({
      ...baseParams,
      config: cfg,
      configInstructions: "PER_RUN_OVERRIDE_TEXT",
    });
    expect(out).toContain("PER_RUN_OVERRIDE_TEXT");
    expect(out).not.toContain("GLOBAL_FALLBACK_TEXT");
  });
});

describe("prompt: buildChunkPrompt", () => {
  test("emits a JSON-shaped chunk review prompt with all context slots", () => {
    const out = buildChunkPrompt({
      filePath: "src/api/users.ts",
      language: "typescript",
      hunk: "@@ -1,1 +1,2 @@\n-const a = 1;\n+const a = 2;\n+const b = 3;",
    });
    expect(out).toContain("[TASK]");
    expect(out).toContain("[DIFF HUNK]");
    expect(out).toContain("src/api/users.ts");
    expect(out).toContain("typescript");
    // JSON schema tokens the downstream parser depends on.
    expect(out).toContain('"findings"');
    expect(out).toContain('"category"');
    expect(out).toContain('"severity"');
    expect(out).toContain('"line_start"');
    expect(out).toContain('"line_end"');
  });

  test("optional context blocks appear only when supplied", () => {
    const withoutCtx = buildChunkPrompt({
      filePath: "a.ts",
      language: "typescript",
      hunk: "+ok",
    });
    const withCtx = buildChunkPrompt({
      filePath: "a.ts",
      language: "typescript",
      hunk: "+ok",
      enclosingContext: "function foo() { return 1; }",
      callerContext: "foo();",
      instructions: "Watch for null derefs",
    });

    expect(withoutCtx).not.toContain("[ENCLOSING CONTEXT]");
    expect(withoutCtx).not.toContain("[CALLER CONTEXT]");
    expect(withoutCtx).not.toContain("[PROJECT INSTRUCTIONS]");

    expect(withCtx).toContain("[ENCLOSING CONTEXT]");
    expect(withCtx).toContain("[CALLER CONTEXT]");
    expect(withCtx).toContain("[PROJECT INSTRUCTIONS]");
    expect(withCtx).toContain("Watch for null derefs");
    expect(withCtx).toContain("function foo() { return 1; }");
  });
});

describe("prompt: resolveInstructionsForPath", () => {
  const cfg: DebugabeeConfig = DebugabeeConfigSchema.parse({
    instructions: "GLOBAL_RULE_ALPHA",
    path_instructions: [
      { path: "src/api/**", instructions: "API_RULE_BETA" },
      { path: "src/db/**", instructions: "DB_RULE_GAMMA" },
    ],
  });

  test("matching glob adds its scoped block on top of the global block", () => {
    const merged = resolveInstructionsForPath(cfg, "src/api/users.ts");
    expect(merged).toContain("GLOBAL_RULE_ALPHA");
    expect(merged).toContain("API_RULE_BETA");
    expect(merged).not.toContain("DB_RULE_GAMMA");
  });

  test("non-matching path returns only the global block", () => {
    const merged = resolveInstructionsForPath(cfg, "src/utils/foo.ts");
    expect(merged).toContain("GLOBAL_RULE_ALPHA");
    expect(merged).not.toContain("API_RULE_BETA");
    expect(merged).not.toContain("DB_RULE_GAMMA");
  });

  test("empty config with no matches returns empty string", () => {
    const empty: DebugabeeConfig = DebugabeeConfigSchema.parse({});
    expect(resolveInstructionsForPath(empty, "anywhere.ts")).toBe("");
  });
});

// =============================================================================
// 3. GitHub App auth — env-var driven, no network
// =============================================================================

describe("github/auth: getAuthenticatedOctokit", () => {
  const KEYS = [
    "GITHUB_APP_ID",
    "GITHUB_APP_PRIVATE_KEY",
    "GITHUB_APP_INSTALLATION_ID",
  ] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    // Snapshot + strip App creds so tests start from a known-empty state.
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of KEYS) {
      const v = saved[k];
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  });

  test("throws GitHubAuthError when GITHUB_APP_ID is missing", () => {
    // loadCredentials throws SYNCHRONOUSLY before Promise.resolve is called,
    // so calling the function throws — no await needed.
    expect(() => getAuthenticatedOctokit()).toThrow(GitHubAuthError);
    expect(() => getAuthenticatedOctokit()).toThrow(/GITHUB_APP_ID/);
  });

  test("throws GitHubAuthError when GITHUB_APP_PRIVATE_KEY is missing", () => {
    process.env["GITHUB_APP_ID"] = "12345";
    expect(() => getAuthenticatedOctokit()).toThrow(GitHubAuthError);
    expect(() => getAuthenticatedOctokit()).toThrow(/GITHUB_APP_PRIVATE_KEY/);
  });
});

// =============================================================================
// 4. Watcher entrypoint smoke test
// =============================================================================

describe("watcher: module smoke", () => {
  test("importing the watcher entrypoint does not throw", async () => {
    // Variable specifier: the watcher entrypoint has no exports yet, so
    // a literal `import("../src/watcher/index.ts")` fails strict TS with
    // "not a module". A variable specifier sidesteps that check.
    const watcherSpecifier = "../src/watcher/index.ts";
    const mod: unknown = await import(watcherSpecifier);
    expect(mod).toBeDefined();
  });
});

// =============================================================================
// 5. Session state machine — running → completed / failed / needs-human
// =============================================================================

describe("subagent: SessionState transitions", () => {
  const REDIS_URL = "redis://fake:6379";
  const owner = "acme";
  const repo = "widgets";
  const prNumber = 7;
  const key = sessionKey(owner, repo, prNumber);

  beforeEach(() => {
    redisStore.clear();
  });

  afterEach(() => {
    uninstallSessionInfo();
    redisStore.clear();
  });

  function runningState(overrides?: Partial<SessionState>): SessionState {
    return {
      sessionId: "ses_abc123",
      status: "running",
      startedAt: "2026-07-21T00:00:00.000Z",
      commit: "deadbeef",
      prNumber,
      owner,
      repo,
      retryCount: 0,
      ...overrides,
    };
  }

  test("running → completed when session_info reports completed", async () => {
    writeFakeSession(key, runningState());
    installSessionInfo(async () => ({
      status: "completed",
      findingsCount: 3,
    }));

    const result = await checkSessionStatus(key, REDIS_URL);

    expect(result).not.toBeNull();
    expect(result?.status).toBe("completed");
    expect(result?.findingsCount).toBe(3);
    expect(result?.retryCount).toBe(0);

    // State is persisted so subsequent polls short-circuit.
    const persisted = readFakeSession(key);
    expect(persisted?.status).toBe("completed");
    expect(persisted?.findingsCount).toBe(3);
  });

  test("running → failed increments retryCount while below MAX_RETRIES", async () => {
    writeFakeSession(key, runningState({ retryCount: 1 }));
    installSessionInfo(async () => ({ status: "failed", error: "boom" }));

    const result = await checkSessionStatus(key, REDIS_URL);

    expect(result?.status).toBe("failed");
    expect(result?.retryCount).toBe(2);
    expect(result?.retryCount).toBeLessThan(MAX_RETRIES);
    expect(result?.error).toBe("boom");

    const persisted = readFakeSession(key);
    expect(persisted?.status).toBe("failed");
    expect(persisted?.retryCount).toBe(2);
  });

  test("running → failed pins retryCount at MAX_RETRIES (needs-human)", async () => {
    writeFakeSession(key, runningState({ retryCount: MAX_RETRIES }));
    installSessionInfo(async () => ({ status: "failed", error: "give up" }));

    const result = await checkSessionStatus(key, REDIS_URL);

    expect(result?.status).toBe("failed");
    // At MAX_RETRIES the watcher owns the escalation — checkSessionStatus
    // MUST NOT increment further so retryCount >= MAX_RETRIES is stable.
    expect(result?.retryCount).toBe(MAX_RETRIES);
    expect(result?.retryCount).toBeGreaterThanOrEqual(MAX_RETRIES);

    const persisted = readFakeSession(key);
    expect(persisted?.status).toBe("failed");
    expect(persisted?.retryCount).toBe(MAX_RETRIES);
  });

  test("returns null when no session exists for the key", async () => {
    const result = await checkSessionStatus(key, REDIS_URL);
    expect(result).toBeNull();
  });

  test("session_info still running keeps existing state unchanged", async () => {
    writeFakeSession(key, runningState({ retryCount: 1 }));
    installSessionInfo(async () => ({ status: "running" }));

    const result = await checkSessionStatus(key, REDIS_URL);

    expect(result?.status).toBe("running");
    expect(result?.retryCount).toBe(1);
  });
});
