// src/github/auth.ts
// GitHub App authentication.
//
// Loads GITHUB_APP_ID / GITHUB_APP_PRIVATE_KEY / GITHUB_APP_INSTALLATION_ID
// from the environment and produces an installation-authenticated Octokit
// that transparently refreshes its installation access token via createAppAuth.
//
// Auth flow (design doc §3): appId + privateKey → JWT → installation ID
// → installation token → Octokit. Token refresh is handled internally by
// @octokit/auth-app; callers reuse the returned Octokit for its lifetime.

import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";

/** Raised when GitHub App credentials are missing, malformed, or unusable. */
export class GitHubAuthError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "GitHubAuthError";
  }
}

interface GitHubAppCredentials {
  readonly appId: number;
  readonly privateKey: string;
  readonly installationId: number;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    throw new GitHubAuthError(
      `Missing required environment variable: ${name}. ` +
        "Set it to configure GitHub App authentication.",
    );
  }
  return value;
}

function parsePositiveInt(name: string, raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new GitHubAuthError(
      `Invalid ${name}: expected a positive integer, got ${JSON.stringify(raw)}.`,
    );
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new GitHubAuthError(
      `Invalid ${name}: expected a positive safe integer, got ${JSON.stringify(raw)}.`,
    );
  }
  return parsed;
}

export function normalizePrivateKey(raw: string): string {
  // Env-injected PEM keys frequently arrive with literal `\n` escape sequences
  // (Kubernetes Secrets exposed via env, .env files, most CI providers). When
  // real newlines are already present we leave the string untouched.
  const key = raw.includes("\\n") ? raw.replace(/\\n/g, "\n") : raw;
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(key)) {
    throw new GitHubAuthError(
      "GITHUB_APP_PRIVATE_KEY is not a PEM-encoded private key " +
        "(missing '-----BEGIN … PRIVATE KEY-----' header).",
    );
  }
  return key;
}

function loadCredentials(): GitHubAppCredentials {
  const appId = parsePositiveInt("GITHUB_APP_ID", requireEnv("GITHUB_APP_ID"));
  const privateKey = normalizePrivateKey(requireEnv("GITHUB_APP_PRIVATE_KEY"));
  const installationId = parsePositiveInt(
    "GITHUB_APP_INSTALLATION_ID",
    requireEnv("GITHUB_APP_INSTALLATION_ID"),
  );
  return { appId, privateKey, installationId };
}

/**
 * Create an installation-authenticated Octokit.
 *
 * The returned client transparently refreshes its installation access token
 * via @octokit/auth-app — callers reuse a single instance for the lifetime of
 * the process. Reads GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, and
 * GITHUB_APP_INSTALLATION_ID from process.env and throws GitHubAuthError if
 * any are missing or malformed.
 */
export function createOctokit(): Promise<Octokit> {
  const { appId, privateKey, installationId } = loadCredentials();
  return Promise.resolve(
    new Octokit({
      authStrategy: createAppAuth,
      auth: { appId, privateKey, installationId },
    }),
  );
}

/**
 * Discover the installation ID for this App via `GET /app/installations`.
 *
 * The caller supplies an *app-level* (JWT-only) Octokit — one built with
 * `{ authStrategy: createAppAuth, auth: { appId, privateKey } }` and NO
 * `installationId`. Returns the numeric ID of the first (only) installation.
 *
 * Intended as a bootstrap helper for one-time setup before
 * GITHUB_APP_INSTALLATION_ID is known; production callers should read the ID
 * from environment configuration and pass it into `createOctokit()`.
 */
export async function getInstallationId(appOctokit: Octokit): Promise<number> {
  const { data: installations } = await appOctokit.request(
    "GET /app/installations",
  );
  const first = installations[0];
  if (first === undefined) {
    throw new GitHubAuthError(
      "GitHub App has no installations. " +
        "Install the App on an organization or user account first.",
    );
  }
  return first.id;
}

/**
 * Full end-to-end auth flow used by watcher and subagent code paths:
 *
 *   env vars → credentials → JWT → installation token → Octokit
 *
 * Currently an alias for `createOctokit()`; exposed under this name because
 * the design doc and downstream call sites reference `getAuthenticatedOctokit`.
 */
export function getAuthenticatedOctokit(): Promise<Octokit> {
  return createOctokit();
}

/**
 * Bootstrap an installation-authenticated Octokit without requiring
 * GITHUB_APP_INSTALLATION_ID in the environment.
 *
 *   appId + privateKey → JWT → app-level Octokit → discover installation
 *   → installation token → Octokit
 *
 * Used by the watcher at startup — reads GITHUB_APP_ID and
 * GITHUB_APP_PRIVATE_KEY from process.env, auto-discovers the
 * installation ID via GET /app/installations, then returns a fully
 * authenticated Octokit. Throws GitHubAuthError if credentials are
 * missing or the App has no installations.
 */
export async function bootstrapOctokit(): Promise<Octokit> {
  const appId = parsePositiveInt("GITHUB_APP_ID", requireEnv("GITHUB_APP_ID"));
  const privateKey = normalizePrivateKey(requireEnv("GITHUB_APP_PRIVATE_KEY"));

  const appOctokit = new Octokit({
    authStrategy: createAppAuth,
    auth: { appId, privateKey },
  });

  const installationId = await getInstallationId(appOctokit);
  console.log(
    `[debugabee] Discovered GitHub App installation ${installationId}`,
  );

  return new Octokit({
    authStrategy: createAppAuth,
    auth: { appId, privateKey, installationId },
  });
}
