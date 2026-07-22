// src/subagent/prompt.ts
// Pure prompt builders for the debugabee review subagent.
//
// This module has NO runtime side effects: no filesystem access, no network,
// no logging, no globals mutated. Every export is a total function that
// takes typed params and returns a string. The subagent (and any per-chunk
// LLM caller) consumes these strings directly.
//
// The templates below implement Section 5 of docs/design/architecture.md
// verbatim — heading names, ordering, and the JSON output schema are
// load-bearing for the downstream posting logic (fingerprint dedup, sticky
// summary, neutral-only CI check).
//
// allow: SIZE_OK — file is ~270 pure LOC but ~170 of those are the two
// mandatory prompt templates (Section 5 of the design doc, replicated
// verbatim). Only ~100 lines are actual TypeScript logic. The templates
// are pure data and cannot be split without losing the 1:1 mapping to
// the design spec.

import type { DebugabeeConfig, PathInstruction } from "../config/schema.ts";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Params for the master subagent prompt. The subagent drives the entire
 * pipeline (clone → diff → chunk → review → comment) using its tool
 * suite; the prompt supplies the PR coordinates and resolved config.
 */
export interface PromptParams {
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly baseRef: string;
  readonly headRef: string;
  readonly headSha: string;
  readonly title: string;
  readonly body: string;
  readonly config: DebugabeeConfig;
  /**
   * Optional override for `config.instructions`. When provided, this
   * string REPLACES (does not append to) the global instructions block —
   * used by the watcher when injecting run-specific guidance that isn't
   * in the checked-in `.debugabee.yml`.
   */
  readonly configInstructions?: string;
}

/**
 * Params for a per-hunk review prompt. Callers pre-compute the merged
 * instructions string (via `resolveInstructionsForPath`) before invoking
 * this builder so the chunk prompt stays free of config plumbing.
 */
export interface ChunkPromptParams {
  readonly filePath: string;
  readonly language: string;
  readonly hunk: string;
  /**
   * The function / class / module scope surrounding the hunk, extracted
   * by the subagent so the reviewer sees enclosing state. Rendered
   * verbatim; omit when unavailable.
   */
  readonly enclosingContext?: string;
  /**
   * Callers of the changed symbol — used to reason about cross-boundary
   * impact. Rendered verbatim; omit when unavailable.
   */
  readonly callerContext?: string;
  /**
   * Instructions to inject into this chunk's review. Callers can build
   * this string with `resolveInstructionsForPath(config, filePath)`.
   */
  readonly instructions?: string;
}

// ---------------------------------------------------------------------------
// Internal: glob matching (self-contained so this module stays a pure
// leaf; the identical algorithm lives in `src/config/schema.ts` for the
// risk scorer).
// ---------------------------------------------------------------------------

function globToRegex(glob: string): RegExp {
  const DOUBLE_STAR = "\x00DOUBLE_STAR\x00";
  const SINGLE_STAR = "\x00SINGLE_STAR\x00";
  const QMARK = "\x00QMARK\x00";

  const withPlaceholders = glob
    .replace(/\*\*/g, DOUBLE_STAR)
    .replace(/\*/g, SINGLE_STAR)
    .replace(/\?/g, QMARK);

  const escaped = withPlaceholders.replace(/[.+^${}()|[\]\\/]/g, "\\$&");

  const pattern = escaped
    .split(DOUBLE_STAR).join(".*")
    .split(SINGLE_STAR).join("[^/]*")
    .split(QMARK).join("[^/]");

  return new RegExp(`^${pattern}$`);
}

// ---------------------------------------------------------------------------
// Path instruction resolution
// ---------------------------------------------------------------------------

/**
 * Return the subset of `config.path_instructions` whose glob matches the
 * given file path. Order is preserved from the config so callers can
 * concatenate deterministically.
 *
 * PURE FUNCTION.
 */
export function matchingPathInstructions(
  config: DebugabeeConfig,
  filePath: string,
): readonly PathInstruction[] {
  const matches: PathInstruction[] = [];
  for (const rule of config.path_instructions) {
    if (globToRegex(rule.path).test(filePath)) {
      matches.push(rule);
    }
  }
  return matches;
}

/**
 * Merge `config.instructions` (global) with any matching entries from
 * `config.path_instructions` into a single string suitable for
 * `buildChunkPrompt({ instructions })`. Returns `""` when nothing matches
 * and no global instructions exist.
 *
 * PURE FUNCTION.
 */
export function resolveInstructionsForPath(
  config: DebugabeeConfig,
  filePath: string,
): string {
  const sections: string[] = [];

  const global = config.instructions.trim();
  if (global.length > 0) {
    sections.push(`Global project instructions:\n${global}`);
  }

  for (const rule of matchingPathInstructions(config, filePath)) {
    const body = rule.instructions.trim();
    if (body.length === 0) continue;
    sections.push(`Path-scoped instructions (\`${rule.path}\`):\n${body}`);
  }

  return sections.join("\n\n");
}

// ---------------------------------------------------------------------------
// Prompt formatting helpers (pure string transforms)
// ---------------------------------------------------------------------------

function indent(text: string, prefix: string): string {
  if (text.length === 0) return prefix;
  return text.split("\n").map(line => `${prefix}${line}`).join("\n");
}

function renderGlobalInstructions(
  config: DebugabeeConfig,
  override: string | undefined,
): string {
  const raw = (override ?? config.instructions).trim();
  return raw.length === 0 ? "(none — apply the built-in review rules only)" : raw;
}

function renderPathInstructionsBlock(
  pathInstructions: readonly PathInstruction[],
): string {
  if (pathInstructions.length === 0) return "(none)";
  return pathInstructions
    .map(pi => {
      const body = pi.instructions.trim();
      const rendered = body.length === 0 ? "(empty)" : body;
      return `- Path glob: \`${pi.path}\`\n  Instructions:\n${indent(rendered, "    ")}`;
    })
    .join("\n");
}

function renderOptionalContextBlock(
  heading: string,
  language: string,
  content: string | undefined,
): string {
  if (content === undefined) return "";
  const trimmed = content.trim();
  if (trimmed.length === 0) return "";
  return `${heading}:\n\`\`\`${language}\n${trimmed}\n\`\`\`\n\n`;
}

// ---------------------------------------------------------------------------
// buildReviewPrompt — the master pipeline prompt for the subagent
// ---------------------------------------------------------------------------

/**
 * Build the full multi-step review prompt handed to the opencode
 * subagent. The subagent uses its tool suite (git, filesystem, Octokit)
 * to execute the pipeline described inline.
 *
 * PURE FUNCTION — no I/O.
 */
export function buildReviewPrompt(params: PromptParams): string {
  const {
    owner,
    repo,
    prNumber,
    baseRef,
    headRef,
    headSha,
    title,
    body,
    config,
    configInstructions,
  } = params;

  const maxFindings = config.max_findings;
  const chunkSize = config.chunk_size;
  const globalBlock = renderGlobalInstructions(config, configInstructions);
  const pathBlock = renderPathInstructionsBlock(config.path_instructions);
  const bodyBlock = body.trim().length === 0 ? "(none)" : body;

  return `[TASK]: Review PR #${prNumber} in ${owner}/${repo}. The PR changes are from ${baseRef} to ${headRef} (commit ${headSha}).

[EXPECTED OUTCOME]:
- Clone the repo at the PR head ref
- Read .debugabee.yml if it exists (for project-specific review rules)
- Compute git diff ${baseRef}...${headRef}
- For each changed file, expand context to enclosing functions (read the full file, find the function containing the changed lines)
- Apply risk-based prioritization:
  * auth/** | session/** | login/** → CRITICAL (review first)
  * **/database/** | **/migrations/** → HIGH
  * **/payment/** | **/billing/** → HIGH
  * **/config/** | **/secrets/** → MEDIUM
  * Everything else → NORMAL
- Split large diffs into ~${chunkSize} token chunks, reviewing CRITICAL/HIGH chunks first
- For each chunk, review for:
  1. LOGIC BUGS: null/unwrap, off-by-one, race conditions, incorrect conditionals, missing error handling, async/await mistakes
  2. SECURITY: injection (SQL/XSS/command), auth bypass, hardcoded secrets, unsafe eval/exec, path traversal, missing input validation
  3. EDGE CASES: boundary conditions, unexpected input, overflow/underflow, empty/null states
  4. CODE QUALITY: dead code, redundant checks, overly complex conditionals, potential memory leaks

[MUST DO]:
- Only comment on code EXPLICITLY shown in the diff
- Quote the exact line(s) as evidence for each finding
- Limit to ${maxFindings} highest-impact findings total across all chunks
- Skip: formatting, naming preferences, style nitpicks, documentation typos
- Severity: critical (likely bug/security exploit), warn (potential issue), info (observation)
- Use exactly these category labels on every finding: logic, security, edge_case, code_quality
- Generate a SHA-256 fingerprint for each finding as:
    fingerprint = sha256(filepath + "\\n" + line_start + "\\n" + line_end + "\\n" + category + "\\n" + title)
  Emit the fingerprint as lowercase hexadecimal.
- Before posting ANY comment, fetch ALL existing debugabee review comments on this PR (list review comments and issue comments; search each body for the marker \`<!-- debugabee-fp:\`)
- Skip any finding whose fingerprint already appears in an existing comment — idempotent re-runs must produce zero new comments

[MUST NOT DO]:
- Do NOT comment on code outside the diff
- Do NOT suggest formatting changes or style preferences
- Do NOT review test files unless the PR specifically changes test logic
- Do NOT review markdown, lockfiles, or generated files
- Do NOT post duplicate findings (check fingerprints)
- Do NOT block or fail the PR — ALWAYS use the neutral or success CI conclusion, NEVER failure

[POSTING RESULTS]:
After the review is complete, perform ALL four steps below, in order:

1. Post inline comments via the GitHub Pull Request Review API
   (\`POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews\` with a
   populated \`comments[]\` array). Each inline comment body MUST use
   this exact format:

   \`\`\`
   <!-- debugabee-fp:{fingerprint} -->
   {severity_emoji} **{title}** [{category}]

   {explanation}

   **Evidence:** \`{code_quote}\`

   **Fix:** {recommendation}
   \`\`\`

   Severity → emoji mapping (use ONLY these three glyphs):
     🔴  critical
     🟡  warn
     🔵  info

2. Post or update the sticky summary comment.
   Search PR-level issue comments for a body containing
   \`<!-- debugabee-summary -->\` and PATCH that comment in place
   (\`PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}\`);
   otherwise create a new issue comment
   (\`POST /repos/{owner}/{repo}/issues/{issue_number}/comments\`).
   Format the body EXACTLY as:

   \`\`\`
   <!-- debugabee-summary -->
   ## debugabee Review

   **Commit:** ${headSha}
   **Verdict:** {clean | N issues found}

   | Severity | Count |
   |----------|-------|
   | 🔴 Critical | {n_critical} |
   | 🟡 Warning | {n_warn} |
   | 🔵 Info | {n_info} |

   ### Findings

   | File | Line | Severity | Title |
   |------|------|----------|-------|
   {table_rows}
   \`\`\`

3. Set the CI check status via the GitHub Checks API
   (\`POST /repos/{owner}/{repo}/check-runs\`):
     - \`name\`:       "debugabee Review"
     - \`head_sha\`:   ${headSha}
     - \`status\`:     "completed"
     - \`conclusion\`: "success" when zero NEW findings were posted, otherwise "neutral"
     - NEVER use \`conclusion: "failure"\` — debugabee is advisory only

4. Update PR labels:
     - Remove: "review-in-progress"
     - Add:    "review-complete"
   If any step above fails after ${maxFindings > 0 ? "the review LLM produced findings" : "the LLM ran"}, add the "needs-human" label instead of "review-complete" and log the error to the session output.

[CONTEXT]:
- PR:            ${owner}/${repo}#${prNumber}
- Base:          ${baseRef}
- Head:          ${headRef} (${headSha})
- PR Title:      ${title}
- PR Description:
${indent(bodyBlock, "    ")}

[CONFIG] (resolved from .debugabee.yml — apply these instructions in addition to the built-in review rules):

Global instructions:
${globalBlock}

Path-specific instructions (apply each block ONLY to files whose path matches its glob):
${pathBlock}
`;
}

// ---------------------------------------------------------------------------
// buildChunkPrompt — a single-hunk review prompt
// ---------------------------------------------------------------------------

/**
 * Build the review prompt for a single diff hunk. The consumer (a
 * per-chunk LLM caller) expects a JSON response matching the schema
 * embedded in the prompt; fingerprints are computed by the caller from
 * the returned findings, NOT by the model.
 *
 * PURE FUNCTION — no I/O.
 */
export function buildChunkPrompt(params: ChunkPromptParams): string {
  const { filePath, language, hunk, enclosingContext, callerContext, instructions } = params;

  const instructionsBlock =
    instructions !== undefined && instructions.trim().length > 0
      ? `[PROJECT INSTRUCTIONS] (apply in addition to the built-in review rules):\n${instructions.trim()}\n\n`
      : "";

  const enclosingBlock = renderOptionalContextBlock(
    "[ENCLOSING CONTEXT] (the function/class/module surrounding the change)",
    language,
    enclosingContext,
  );

  const callerBlock = renderOptionalContextBlock(
    "[CALLER CONTEXT] (upstream callers of the changed symbol)",
    language,
    callerContext,
  );

  return `[TASK]: Review this single diff hunk in \`${filePath}\` for bugs. Return findings as JSON only.

[EXPECTED OUTCOME]: Identify real defects in the diff. Focus on the four review categories below and skip everything else.

Review the hunk for:
  1. LOGIC BUGS       (category: "logic")        — null/unwrap, off-by-one, race conditions, incorrect conditionals, missing error handling, async/await mistakes
  2. SECURITY         (category: "security")     — injection (SQL/XSS/command), auth bypass, hardcoded secrets, unsafe eval/exec, path traversal, missing input validation
  3. EDGE CASES       (category: "edge_case")    — boundary conditions, unexpected input, overflow/underflow, empty/null states
  4. CODE QUALITY     (category: "code_quality") — dead code, redundant checks, overly complex conditionals, potential memory leaks

[MUST DO]:
- Only report findings for lines that appear in the [DIFF HUNK] block below
- Quote the exact line(s) as \`code_quote\`
- Use ONLY these severity values: "critical" (likely bug/security exploit), "warn" (potential issue), "info" (observation)
- Use ONLY these category values: "logic", "security", "edge_case", "code_quality"
- \`line_start\` and \`line_end\` are 1-based line numbers in the NEW version of the file (the "+" side of the diff)
- Return an empty \`findings\` array when nothing worth reporting exists — do NOT invent issues to fill space

[MUST NOT DO]:
- Do NOT comment on code outside the [DIFF HUNK]
- Do NOT flag formatting, naming, or style preferences
- Do NOT flag documentation typos
- Do NOT emit a \`fingerprint\` field — the caller computes SHA-256(filepath + "\\n" + line_start + "\\n" + line_end + "\\n" + category + "\\n" + title)
- Do NOT wrap the JSON in prose, markdown fences, or explanations — output raw JSON only

[POSTING RESULTS]: Return a single JSON object with this exact schema (no other keys):

\`\`\`json
{
  "findings": [
    {
      "title": "<short human-readable title, ≤ 80 chars>",
      "category": "logic" | "security" | "edge_case" | "code_quality",
      "severity": "critical" | "warn" | "info",
      "line_start": <integer, 1-based line in the new file>,
      "line_end":   <integer, 1-based line in the new file, ≥ line_start>,
      "code_quote": "<exact line(s) from the diff, verbatim>",
      "explanation": "<why this is a problem, ≤ 3 sentences>",
      "recommendation": "<concrete fix, ≤ 3 sentences>"
    }
  ]
}
\`\`\`

The downstream posting logic renders each finding into an inline comment
using the severity emoji map (🔴 critical / 🟡 warn / 🔵 info) and the
fingerprint marker \`<!-- debugabee-fp:{fingerprint} -->\` for dedup.

[CONTEXT]:
- File:     \`${filePath}\`
- Language: ${language}

${instructionsBlock}${enclosingBlock}${callerBlock}[DIFF HUNK]:
\`\`\`diff
${hunk}
\`\`\`
`;
}
