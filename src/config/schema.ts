// src/config/schema.ts
// Zod schemas + risk scoring for the .debugabee.yml project config.
// This file is a PURE parsing + computation module: no filesystem I/O,
// no network, no logging. The caller reads the YAML string and hands it in.

import { z } from "zod";
import { parse as parseYaml } from "yaml";

// ---------------------------------------------------------------------------
// Sub-schemas
// ---------------------------------------------------------------------------

/**
 * Path-scoped review instructions. When a changed file matches `path`
 * (glob), the subagent is given `instructions` in addition to the global
 * `instructions` block.
 */
export const PathInstructionSchema = z.object({
  path: z.string().min(1),
  instructions: z.string(),
});

/**
 * LLM / provider configuration. All fields are optional in the YAML —
 * defaults match the "VALUE" tier used by the review subagent per the
 * cost model in the design doc.
 */
export const LLMConfigSchema = z.object({
  provider: z.string().default("openrouter"),
  model: z.string().default("deepseek-v4-flash"),
  temperature: z.number().min(0).max(2).default(0.2),
  max_tokens: z.number().int().positive().default(4096),
  timeout_seconds: z.number().int().positive().default(120),
});

/**
 * Weighted glob pattern used by the risk scorer. Higher weight = higher
 * intrinsic risk (auth code > billing code > config code > everything else).
 */
export const RiskPathPatternSchema = z.object({
  pattern: z.string().min(1),
  weight: z.number().nonnegative(),
});

/**
 * Priority thresholds — the numeric score is mapped to a priority level
 * by comparing against these cutoffs (critical highest, low fallthrough).
 */
export const RiskThresholdsSchema = z.object({
  critical: z.number().default(90),
  high: z.number().default(60),
  medium: z.number().default(30),
});

/**
 * Risk configuration:
 *   score(file) = max(weight for each matching path_pattern)
 *               + lines_changed * lines_changed_bonus
 *               + added_lines   * added_lines_bonus
 *
 * The mapping from score to priority uses `thresholds`.
 *
 * Defaults mirror the risk table in Section 5 of the design doc:
 *   auth / session / login       → critical (weight 100)
 *   database / migrations        → high     (weight 70)
 *   payment / billing            → high     (weight 70)
 *   config / secrets             → medium   (weight 40)
 *   everything else              → low      (weight 0)
 */
export const RiskConfigSchema = z.object({
  path_patterns: z
    .array(RiskPathPatternSchema)
    .default([
      { pattern: "**/auth/**", weight: 100 },
      { pattern: "**/session/**", weight: 100 },
      { pattern: "**/login/**", weight: 100 },
      { pattern: "**/database/**", weight: 70 },
      { pattern: "**/migrations/**", weight: 70 },
      { pattern: "**/payment/**", weight: 70 },
      { pattern: "**/billing/**", weight: 70 },
      { pattern: "**/config/**", weight: 40 },
      { pattern: "**/secrets/**", weight: 40 },
    ]),
  lines_changed_bonus: z.number().nonnegative().default(0.1),
  added_lines_bonus: z.number().nonnegative().default(0.15),
  thresholds: RiskThresholdsSchema.default({}),
});

// ---------------------------------------------------------------------------
// Top-level schema
// ---------------------------------------------------------------------------

/**
 * `.debugabee.yml` schema. Every field has a sensible default, so an empty
 * or missing file parses cleanly to `DEFAULT_CONFIG`.
 */
export const DebugabeeConfigSchema = z.object({
  // --- Triggers (watcher-side) -------------------------------------------
  auto_review: z.boolean().default(true),
  review_drafts: z.boolean().default(false),
  require_label: z.boolean().default(false),
  require_comment: z.boolean().default(false),

  // --- Scope --------------------------------------------------------------
  paths_ignore: z
    .array(z.string())
    .default([
      "**/*.md",
      "**/*.lock",
      "docs/**",
      "*.png",
      "**/*.generated.*",
    ]),
  paths_only: z.array(z.string()).default([]),

  // --- Review behavior (subagent-side) -----------------------------------
  max_findings: z.number().int().positive().default(12),
  chunk_size: z.number().int().positive().default(8000),
  fail_on: z.enum(["never"]).default("never"),
  min_severity: z.enum(["info", "warn", "critical"]).default("info"),

  // --- Instructions -------------------------------------------------------
  instructions: z.string().default(""),
  path_instructions: z.array(PathInstructionSchema).default([]),

  // --- LLM ----------------------------------------------------------------
  llm: LLMConfigSchema.default({}),

  // --- Risk scoring -------------------------------------------------------
  risk: RiskConfigSchema.default({}),
});

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type DebugabeeConfig = z.infer<typeof DebugabeeConfigSchema>;
export type PathInstruction = z.infer<typeof PathInstructionSchema>;
export type LLMConfig = z.infer<typeof LLMConfigSchema>;
export type RiskConfig = z.infer<typeof RiskConfigSchema>;
export type RiskPathPattern = z.infer<typeof RiskPathPatternSchema>;
export type RiskThresholds = z.infer<typeof RiskThresholdsSchema>;

/**
 * Discrete priority buckets produced by `riskScore`.
 * Ordered highest → lowest: critical > high > medium > low.
 */
export type Priority = "critical" | "high" | "medium" | "low";

// ---------------------------------------------------------------------------
// Default config (frozen)
// ---------------------------------------------------------------------------

/**
 * The result of parsing an empty YAML document — every field at its default.
 * Consumers should treat this as immutable.
 */
export const DEFAULT_CONFIG: DebugabeeConfig = Object.freeze(
  DebugabeeConfigSchema.parse({}),
) as DebugabeeConfig;

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/**
 * Parse a `.debugabee.yml` string into a typed, defaulted config.
 *
 * Gracefully returns `DEFAULT_CONFIG` when the input is:
 *   - `""` (missing file, read as empty)
 *   - whitespace-only
 *   - a YAML document that parses to `null` or `undefined`
 *
 * Any other malformed YAML or schema violation throws — the caller decides
 * whether to fall back to defaults or surface the error to the user.
 */
export function parseConfig(yamlString: string): DebugabeeConfig {
  if (typeof yamlString !== "string" || yamlString.trim().length === 0) {
    return DEFAULT_CONFIG;
  }

  const raw: unknown = parseYaml(yamlString);
  if (raw === null || raw === undefined) {
    return DEFAULT_CONFIG;
  }

  return DebugabeeConfigSchema.parse(raw);
}

// ---------------------------------------------------------------------------
// Glob matching (internal)
// ---------------------------------------------------------------------------

/**
 * Convert a shell-style glob to a `RegExp` anchored to the full string.
 *
 * Supported tokens:
 *   `**`  → matches any number of characters including `/` (recursive)
 *   `*`   → matches any character except `/`
 *   `?`   → matches a single character except `/`
 *
 * All other regex metacharacters are escaped so the pattern behaves as a
 * literal path fragment.
 */
function globToRegex(glob: string): RegExp {
  const DOUBLE_STAR = "\x00DOUBLE_STAR\x00";
  const SINGLE_STAR = "\x00SINGLE_STAR\x00";
  const QMARK = "\x00QMARK\x00";

  // 1. Substitute wildcards with placeholders so escaping doesn't touch them.
  const withPlaceholders = glob
    .replace(/\*\*/g, DOUBLE_STAR)
    .replace(/\*/g, SINGLE_STAR)
    .replace(/\?/g, QMARK);

  // 2. Escape all remaining regex metacharacters.
  const escaped = withPlaceholders.replace(/[.+^${}()|[\]\\/]/g, "\\$&");

  // 3. Substitute placeholders back to their regex equivalents.
  const pattern = escaped
    .split(DOUBLE_STAR)
    .join(".*")
    .split(SINGLE_STAR)
    .join("[^/]*")
    .split(QMARK)
    .join("[^/]");

  return new RegExp(`^${pattern}$`);
}

// ---------------------------------------------------------------------------
// Risk scoring
// ---------------------------------------------------------------------------

/**
 * Compute the review-priority bucket for a changed file.
 *
 * PURE FUNCTION — no I/O, no logging, no globals read. Given identical
 * arguments it returns identical output.
 *
 * Algorithm:
 *   1. Find the *maximum* weight across all `config.risk.path_patterns`
 *      whose glob matches `filePath`.
 *   2. Add `linesChanged * lines_changed_bonus`.
 *   3. Add `addedLines   * added_lines_bonus`.
 *   4. Map the resulting score against `config.risk.thresholds`.
 *
 * @param config       Parsed `.debugabee.yml` (or `DEFAULT_CONFIG`).
 * @param filePath     Repository-relative path, e.g. `src/auth/session.ts`.
 * @param linesChanged Total diff hunk lines (added + removed).
 * @param addedLines   Only the added lines (subset of `linesChanged`).
 */
export function riskScore(
  config: DebugabeeConfig,
  filePath: string,
  linesChanged: number,
  addedLines: number,
): Priority {
  const { risk } = config;

  // (1) Take the maximum matching path weight — one strong signal beats
  //     many weak ones.
  let pathWeight = 0;
  for (const { pattern, weight } of risk.path_patterns) {
    if (globToRegex(pattern).test(filePath) && weight > pathWeight) {
      pathWeight = weight;
    }
  }

  // (2)+(3) Additive size bonuses. Clamped to non-negative inputs so a
  //         miscount can't push a low-risk file into critical.
  const safeChanged = Number.isFinite(linesChanged) && linesChanged > 0 ? linesChanged : 0;
  const safeAdded = Number.isFinite(addedLines) && addedLines > 0 ? addedLines : 0;

  const score =
    pathWeight +
    safeChanged * risk.lines_changed_bonus +
    safeAdded * risk.added_lines_bonus;

  // (4) Threshold mapping. `if` cascade on numeric thresholds is not
  //     variant discrimination — it's an ordered numeric bucket.
  const { critical, high, medium } = risk.thresholds;
  if (score >= critical) return "critical";
  if (score >= high) return "high";
  if (score >= medium) return "medium";
  return "low";
}
