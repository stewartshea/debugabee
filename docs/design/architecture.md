# debugabee — Design Document v2

## 1. Overview

**debugabee** replaces Cursor's Bugbot for automated PR code review. It's a **GitHub App** — install once at the org level, works across all repos. No per-repo configuration, no workflow files to maintain.

The entire review pipeline (clone → diff → analyze → comment) runs as an **opencode subagent**. This gives the agent direct tool access to git, GitHub API, and filesystem — no custom integrations needed.

**Pattern**: Follows `runwhen/codebundle-farm` architecture: watcher polls for work → spawns agent jobs → agent handles full workflow.

**Key decisions** (user-confirmed):
- **Deployment**: GitHub App, not GitHub Action — install once, works everywhere
- **Execution**: opencode subagent for the full pipeline — clone, diff, review, comment
- **Language**: TypeScript with Bun runtime (watcher + shared libraries)
- **LLM provider**: OpenRouter (via opencode, budget-governed by omo)
- **Fail mode**: Never block — advisory-only, `neutral` CI check
- **Naming**: `debugabee` (matches repo), bot identity: `debugabee[bot]`

---

## 2. Architecture

```
                          GitHub (org)
                    ┌─────────────────────┐
                    │  debugabee GitHub App │
                    │  Installed: org-wide  │
                    │  Webhooks: PR events  │
                    └──────────┬──────────┘
                               │ pull_request.opened
                               │ pull_request.synchronize
                               │ pull_request.labeled
                               │ issue_comment.created
                               ▼
┌──────────────────────────────────────────────────────────────┐
│  Watcher (TypeScript + Bun, long-running)                     │
│                                                               │
│  ┌─────────────────────────────────────────────────────────┐ │
│  │ Poll Loop (every 30s)                                    │ │
│  │                                                          │ │
│  │  1. Fetch PRs with "debugabee-review" label (new/updated)│ │
│  │  2. Fetch PRs with @debugabee review comment (unread)    │ │
│  │  3. Check Redis: debugabee:pr:{owner}/{repo}/{n}         │ │
│  │     → Skip if already reviewed or in-progress            │ │
│  │  4. Claim: add "review-in-progress" label                │ │
│  │  5. Spawn opencode subagent via task()                    │ │
│  │  6. Track session ID in Redis                             │ │
│  └─────────────────────────────────────────────────────────┘ │
│                                                               │
│  Redis State:                                                 │
│    debugabee:pr:{owner}/{repo}/{n} → {                        │
│      session_id: "ses_abc123",                                │
│      status: "running" | "completed" | "failed",              │
│      started_at: "2026-07-21T10:00:00Z",                     │
│      commit: "a1b2c3d...",                                   │
│      findings_count: 3,                                      │
│      retry_count: 0                                          │
│    }                                                          │
└──────────────────────────────────────────────────────────────┘
                               │
                               │ task(category="unspecified-high", ...)
                               ▼
┌──────────────────────────────────────────────────────────────┐
│  opencode Subagent (per PR, ephemeral)                       │
│                                                               │
│  Tools available: git, GitHub API (Octokit), filesystem       │
│                                                               │
│  Pipeline:                                                    │
│  ┌─────────────────────────────────────────────────────────┐ │
│  │ 1. Clone repo (gh repo clone) at PR head SHA            │ │
│  │ 2. Read .debugabee.yml config (if exists)               │ │
│  │ 3. git diff base...head                                 │ │
│  │ 4. Expand context (AST enclosing functions)             │ │
│  │ 5. Risk-score files, chunk into ~8K token windows       │ │
│  │ 6. For each chunk: review via LLM (OpenRouter)          │ │
│  │ 7. Merge findings, fingerprint, dedup                   │ │
│  │ 8. Fetch existing debugabee comments on PR              │ │
│  │ 9. Post inline comments (GitHub Review API)             │ │
│  │ 10. Post/update sticky summary comment                  │ │
│  │ 11. Set CI check: success (clean) / neutral (issues)    │ │
│  │ 12. Update labels: remove review-in-progress,           │ │
│  │     add review-complete (or needs-human if failed)      │ │
│  └─────────────────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────────────┘
```

### Why Not GitHub Action

| Concern | GitHub Action | GitHub App (this design) |
|---------|--------------|--------------------------|
| **Per-repo setup** | Must add workflow to every repo | Install App once at org level |
| **Permission model** | `GITHUB_TOKEN` scoped to repo | App has org-wide permissions, token per installation |
| **Identity** | `github-actions[bot]` | `debugabee[bot]` — clean separation |
| **Fork PRs** | Restricted by repo settings | Can handle with read-only token |
| **State** | No persistent state | Redis-backed session tracking |
| **Retries** | Must re-trigger workflow | Watcher handles retries naturally |
| **Concurrency** | Concurrency groups per workflow | Redis-backed dedup across all repos |

### Why opencode Subagent (Not Direct LLM Calls)

| Concern | Direct LLM API | opencode Subagent |
|---------|---------------|-------------------|
| **Tool access** | Must build git, GitHub, filesystem integrations | Built-in: clone repos, read files, call APIs |
| **Multi-step workflows** | Must orchestrate in code | Agent reasons through pipeline naturally |
| **Budget governance** | Must track tokens manually | omo handles OpenRouter tier mapping |
| **Model flexibility** | Hardcoded model selection | omo routes to appropriate tier |
| **Code to maintain** | CLI binary + API clients + git wrappers | Just the watcher + subagent prompt |

---

## 3. GitHub App Setup

### App Identity

```
Name: debugabee
Homepage URL: https://github.com/stewartshea/debugabee
Webhook URL: https://debugabee.example.com/webhook (or smee.io for dev)
Webhook secret: (generated)
```

### Permissions

| Permission | Level | Why |
|-----------|-------|-----|
| **Pull requests** | Read & Write | Read PR metadata + diff, post inline reviews/comments |
| **Issues** | Read & Write | Post comments (handled via PR reviews, but needed for issue_comment webhook) |
| **Contents** | Read | Clone repos, read files |
| **Checks** | Read & Write | Set CI check status (success/neutral) |
| **Metadata** | Read | List repos (required for all Apps) |

### Events Subscribed

| Event | Purpose |
|-------|---------|
| `pull_request.opened` | New PR → trigger review |
| `pull_request.synchronize` | New commits pushed → re-review |
| `pull_request.labeled` | `debugabee-review` label added → trigger |
| `issue_comment.created` | `@debugabee review` comment → trigger |

### Authentication Flow

Following codebundle-farm's pattern (`creator/github_client.py`):

```
1. App stores: GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY (K8s Secret / env vars)
2. Generate JWT signed with private key (RS256, 10 min validity)
3. POST /app/installations → get installation_id
4. POST /app/installations/{id}/access_tokens → get installation token (1 hour)
5. Use installation token for all GitHub API calls
6. Auto-refresh when < 5 min remaining
```

**TypeScript implementation** (watcher uses this):
```typescript
// lib/github-auth.ts
import { createAppAuth } from "@octokit/auth-app";

const auth = createAppAuth({
  appId: process.env.GITHUB_APP_ID!,
  privateKey: process.env.GITHUB_APP_PRIVATE_KEY!,
  installationId: process.env.GITHUB_APP_INSTALLATION_ID!,
});

// Auto-refreshing Octokit instance
const octokit = new Octokit({ authStrategy: createAppAuth, auth });
```

### Installation

Developer installs the App from GitHub Marketplace or direct App URL:
1. Click "Install" → select org
2. Choose "All repositories" or select specific repos
3. GitHub sends installation webhook → watcher stores installation ID
4. Ready — no per-repo configuration needed

---

## 4. Watcher

The watcher is a long-running TypeScript/Bun process. It replaces the need for per-repo GitHub Actions.

### Poll Loop

```
Every 30 seconds:

1. QUERY: Find actionable PRs
   ├── PRs with "debugabee-review" label, not "review-in-progress" or "review-complete"
   └── PRs with @debugabee review comment (via issue_comment.created webhook, stored in Redis)

2. For each candidate PR:
   ├── Check Redis: debugabee:pr:{owner}/{repo}/{number}
   │   ├── Exists + same commit SHA → skip (already reviewed)
   │   ├── Exists + different SHA → allow (new commits)
   │   └── Missing → allow (new review)
   ├── Claim: add "review-in-progress" label
   ├── Spawn opencode subagent
   └── Store session in Redis
```

### Subagent Spawning

```typescript
// watcher/spawn.ts
import { task } from "opencode"; // opencode task() API

export async function spawnReview(pr: PullRequest): Promise<string> {
  const sessionKey = `debugabee:pr:${pr.owner}/${pr.repo}/${pr.number}`;
  
  // Check/claim in Redis
  const existing = await redis.get(sessionKey);
  if (existing && existing.commit === pr.headSha && existing.status === "completed") {
    return existing.sessionId; // Already reviewed
  }
  
  // Spawn opencode subagent
  const result = await task({
    category: "unspecified-high",
    load_skills: [],
    run_in_background: true,  // Fire and forget — watcher checks status later
    prompt: buildReviewPrompt(pr),
  });
  
  // Store in Redis
  await redis.set(sessionKey, {
    sessionId: result.sessionId,
    backgroundTaskId: result.backgroundTaskId,
    status: "running",
    startedAt: new Date().toISOString(),
    commit: pr.headSha,
    prNumber: pr.number,
    owner: pr.owner,
    repo: pr.repo,
  });
  
  return result.sessionId;
}
```

### Status Checks (Completing the Loop)

The watcher also checks on in-progress sessions:

```
Every 60 seconds:

1. Find Redis keys with status="running"
2. For each, check opencode session status via session_info()
3. If completed:
   ├── Fetch findings from subagent output
   ├── Update Redis: status="completed", findings_count=N
   ├── Remove "review-in-progress" label
   └── Add "review-complete" label
4. If failed:
   ├── Increment retry_count
   ├── If retry_count < 3: re-spawn subagent
   └── If retry_count >= 3: label "needs-human", log error
```

### Label State Machine

```
[PR opened/updated]
    │
    ▼
[debugabee-review label added]
    │
    ▼
[review-in-progress]  ← Watcher claimed this PR
    │
    ├── Success ──→ [review-complete]  ← Findings posted
    │
    └── Failed ──→ retry < 3: re-spawn
                   retry >= 3: [needs-human]  ← Escalated
```

### Concurrency

- **Max concurrent reviews**: Configurable (default: 5). Watcher tracks active sessions in Redis and won't exceed.
- **Per-PR dedup**: Redis key ensures no duplicate reviews of same commit.
- **Same PR, new commits**: Different commit SHA → allowed (re-review).
- **Force re-review**: Remove `review-complete` label + Redis key → watcher picks it up.

---

## 5. opencode Subagent — Review Prompt

The watcher builds a structured prompt that the opencode subagent executes. The subagent has full tool access — it can `git clone`, read files, call GitHub API, etc.

### Prompt Template

```
[TASK]: Review PR #{prNumber} in {owner}/{repo}. The PR changes are from
{baseRef} to {headRef} (commit {headSha}). 

[EXPECTED OUTCOME]: 
- Clone the repo at the PR head ref
- Read .debugabee.yml if it exists (for project-specific review rules)
- Compute git diff {baseRef}...{headRef}
- For each changed file, expand context to enclosing functions (read the full file, 
  find the function containing the changed lines)
- Apply risk-based prioritization:
  * auth/** | session/** | login/** → CRITICAL (review first)
  * **/database/** | **/migrations/** → HIGH
  * **/payment/** | **/billing/** → HIGH
  * **/config/** | **/secrets/** → MEDIUM
  * Everything else → NORMAL
- Split large diffs into ~8000 token chunks, reviewing CRITICAL/HIGH chunks first
- For each chunk, review for:
  1. LOGIC BUGS: null/unwrap, off-by-one, race conditions, incorrect conditionals, 
     missing error handling, async/await mistakes
  2. SECURITY: injection (SQL/XSS/command), auth bypass, hardcoded secrets, 
     unsafe eval/exec, path traversal, missing input validation
  3. EDGE CASES: boundary conditions, unexpected input, overflow/underflow, 
     empty/null states
  4. CODE QUALITY: dead code, redundant checks, overly complex conditionals, 
     potential memory leaks

[MUST DO]:
- Only comment on code EXPLICITLY shown in the diff
- Quote the exact line(s) as evidence for each finding
- Limit to 12 highest-impact findings total across all chunks
- Skip: formatting, naming preferences, style nitpicks, documentation typos
- Severity: critical (likely bug/security exploit), warn (potential issue), 
  info (observation)
- Generate a SHA-256 fingerprint for each finding: 
  hash(filepath + line_start + line_end + category + title)
- Before posting ANY comment, fetch ALL existing debugabee comments on this PR 
  (search for "<!-- debugabee-fp:" marker)
- Skip any finding whose fingerprint matches an existing comment

[MUST NOT DO]:
- Do NOT comment on code outside the diff
- Do NOT suggest formatting changes or style preferences
- Do NOT review test files unless the PR specifically changes test logic
- Do NOT review markdown, lockfiles, or generated files
- Do NOT post duplicate findings (check fingerprints)
- Do NOT block or fail the PR — ALWAYS use neutral/success CI status

[POSTING RESULTS]:
After review is complete:
1. Post inline comments via GitHub Pull Request Review API. Each comment format:
   ```
   <!-- debugabee-fp:{fingerprint} -->
   🔴 **{title}** [{category}]
   
   {explanation}
   
   **Evidence:** `{code_quote}`
   
   **Fix:** {recommendation}
   ```

2. Post/update a sticky summary comment (find existing by marker 
   "<!-- debugabee-summary -->", edit it; otherwise create new). Format:
   ```
   <!-- debugabee-summary -->
   ## debugabee Review
   
   **Commit:** {headSha}
   **Verdict:** {clean | N issues found}
   
   | Severity | Count |
   |----------|-------|
   | 🔴 Critical | {n} |
   | 🟡 Warning | {n} |
   | 🔵 Info | {n} |
   
   ### Findings
   
   | File | Line | Severity | Title |
   |------|------|----------|-------|
   {table_rows}
   ```

3. Set CI check status via GitHub Checks API:
   - Name: "debugabee Review"
   - Conclusion: "success" (no issues) or "neutral" (issues found)
   - NEVER "failure" — debugabee is advisory only

4. Update PR labels:
   - Remove: "review-in-progress"
   - Add: "review-complete"

[CONTEXT]:
- PR: {owner}/{repo}#{prNumber}
- Base: {baseRef}  Head: {headRef} ({headSha})
- PR Title: {title}
- PR Description: {body}

[CONFIG] (.debugabee.yml, if exists — apply these instructions):
{configInstructions}
```

### What the Subagent Does (Tools Used)

| Step | Tool | Why |
|------|------|-----|
| Clone repo | `bash: gh repo clone {owner}/{repo}` | Get full codebase at PR head |
| Read config | `read: .debugabee.yml` | Project-specific review rules |
| Compute diff | `bash: git diff {base}...{head}` | What changed |
| Expand context | `read: src/file.ts` (full file) | Find enclosing functions |
| Risk-score files | Internal reasoning | Prioritize critical code |
| Review each chunk | LLM call (via OpenRouter) | Find bugs |
| Fingerprint findings | Internal computation | Dedup key |
| Fetch existing comments | GitHub API: `pulls.listReviewComments` | Dedup check |
| Post inline comments | GitHub API: `pulls.createReview` | Per-line findings |
| Post/update summary | GitHub API: `issues.createComment` / `updateComment` | Overview |
| Set CI check | GitHub API: `checks.create` | Status badge |
| Update labels | GitHub API: `issues.addLabels` / `removeLabel` | State machine |

---

## 6. Configuration: `.debugabee.yml`

Same schema as v1, but now read by the subagent during the review pipeline.

```yaml
# .debugabee.yml — project-level review configuration

# Triggers (watcher-side)
auto_review: true                   # Review on every PR open/update
review_drafts: false                # Skip draft PRs
require_label: false                # Only review when "debugabee-review" label is present
require_comment: false              # Only review when @debugabee review is commented

# Scope
paths_ignore:
  - "**/*.md"
  - "**/*.lock"
  - "docs/**"
  - "*.png"
  - "**/*.generated.*"

# Review behavior (subagent-side)
max_findings: 12                    # Hard cap per review
chunk_size: 8000                    # Token budget per chunk
fail_on: "never"                    # Advisory-only (only supported mode)

# Custom instructions (injected into subagent prompt)
instructions: |
  We use Result<T, E> for error handling — never throw.
  Database queries must use parameterized queries.
  API handlers must validate input with Zod schemas.

# Path-specific instructions
path_instructions:
  - path: src/api/**
    instructions: |
      Check for:
      - Missing input validation
      - Inconsistent error response shapes
      - Unhandled promise rejections
```

---

## 7. Deployment

### Option A: Kubernetes (Recommended, Following codebundle-farm)

```
┌─────────────────────────────────────────────┐
│  Namespace: debugabee                        │
│                                              │
│  ┌────────────────────────────────────────┐ │
│  │ Deployment: watcher (1 replica)         │ │
│  │ Image: debugabee-watcher:latest         │ │
│  │ Env:                                    │ │
│  │   GITHUB_APP_ID                         │ │
│  │   GITHUB_APP_PRIVATE_KEY (secret)       │ │
│  │   GITHUB_APP_INSTALLATION_ID            │ │
│  │   REDIS_URL                             │ │
│  │   OPENROUTER_API_KEY (secret)           │ │
│  │   MAX_CONCURRENT_REVIEWS=5              │ │
│  │   POLL_INTERVAL_SECONDS=30              │ │
│  └────────────────────────────────────────┘ │
│                                              │
│  ┌────────────────────────────────────────┐ │
│  │ Redis (for session state)               │ │
│  │ Key pattern: debugabee:pr:*             │ │
│  │ TTL: 7 days                             │ │
│  └────────────────────────────────────────┘ │
└─────────────────────────────────────────────┘
```

**Dockerfile**:
```dockerfile
FROM oven/bun:1-alpine

# Install git + gh CLI
RUN apk add --no-cache git github-cli

# Install debugabee watcher
COPY package.json bun.lock ./
RUN bun install --production
COPY src/ ./src/

# Git config for bot identity
RUN git config --global user.email "debugabee[bot]@users.noreply.github.com" \
    && git config --global user.name "debugabee[bot]"

ENTRYPOINT ["bun", "run", "src/watcher/index.ts"]
```

### Option B: Lightweight (Single VM / Fly.io)

For teams without Kubernetes, the watcher can run as a single process on any host with Bun + Redis. No jobs/K8s needed — the watcher just calls `task()` which spawns opencode subagents on the host.

### Secret Requirements

| Secret | Purpose |
|--------|---------|
| `GITHUB_APP_ID` | GitHub App numeric ID |
| `GITHUB_APP_PRIVATE_KEY` | PEM private key for JWT signing |
| `GITHUB_APP_INSTALLATION_ID` | Installation ID (from webhook or manual setup) |
| `OPENROUTER_API_KEY` | OpenRouter API key for LLM calls |
| `REDIS_URL` | Redis connection string |

---

## 8. Technology Choices

| Component | Choice | Rationale |
|-----------|--------|-----------|
| **Watcher runtime** | TypeScript + Bun | Same language as the rest. Fast startup. Native Octokit support. |
| **GitHub API** | `@octokit/app` + `@octokit/rest` | App auth + REST API. Handles JWT generation, token refresh, pagination. |
| **Agent runtime** | opencode subagent (`unspecified-high`) | Full tool access (git, filesystem, GitHub API). Budget-governed via omo. |
| **LLM provider** | OpenRouter (via opencode) | Tiered pricing. Budget governance via omo. Model flexibility. |
| **State store** | Redis | Lightweight session tracking. TTL-based cleanup. Same pattern as codebundle-farm. |
| **Diff parsing** | `git diff` (shelled out by subagent) | Don't re-implement. Standard format. |
| **AST parsing** | tree-sitter (used by subagent) | Multi-language. Well-maintained npm packages. |
| **Config** | `.debugabee.yml` (YAML) | Version-controlled with repo. Read by subagent during review. |
| **Deployment** | Kubernetes Deployment + Redis | Following codebundle-farm pattern. Also works on single VM. |

---

## 9. MVP Scope vs. Future

### MVP (Phase 1)

| Component | Effort | Notes |
|-----------|--------|-------|
| GitHub App registration + manifest | 0.5 day | One-time setup |
| Watcher: Redis + poll loop + Octokit auth | 2 days | Core orchestration |
| Watcher: subagent spawning via `task()` | 1 day | opencode integration |
| Subagent review prompt template | 1 day | The prompt IS the product |
| `.debugabee.yml` config schema (Zod) | 0.5 day | Validation |
| subagent: inline comments + summary + CI check | 1.5 days | GitHub Review API |
| subagent: fingerprinting + dedup | 0.5 day | Prevents duplicate comments |
| Docker image + K8s deployment manifests | 1 day | Following codebundle-farm |
| Integration test (fixture repo + fake PR) | 1 day | End-to-end |

**Total MVP: ~9 days**

### What We DON'T Build (vs v1)

Removed from scope by the GitHub App approach:
- ❌ Per-repo GitHub Action workflow files
- ❌ `debugabee review` CLI binary
- ❌ `--local` mode (use opencode directly for local review)
- ❌ `--dry-run` mode (test on a fixture repo instead)
- ❌ `bun install -g debugabee` distribution
- ❌ `oven-sh/setup-bun` action dependency

### Phase 2 (After Validation)

| Feature | Reason |
|---------|--------|
| Judge model (FP reduction) | Second LLM pass verifies findings before posting |
| Caller/callee impact slicing | Cross-boundary bug detection |
| Knowledge base (vector DB) | Learns from resolved/ignored findings |
| Conversational review (@debugabee explain this) | Interactive Q&A on findings |
| Autofix (push fix commits to PR branch) | Bugbot's most differentiated feature |
| Multi-agent pipeline (security specialist, logic specialist) | Higher quality per concern |
| Web UI dashboard | Review history, team analytics, rule management |
| Webhook-native (no polling) | Replace poll loop with GitHub webhook events |

---

## 10. Bugbot Parity Checklist

| Bugbot Feature | debugabee MVP | Gap |
|---------------|-------------|-----|
| Auto-trigger on PR open/update | ✅ (watcher polls) | Bugbot uses webhooks; debugabee polls |
| Manual comment trigger | ✅ (`@debugabee review`) | — |
| Inline comments at line position | ✅ (Review API) | — |
| CI check status | ✅ (neutral-only) | Bugbot can fail; debugabee never blocks |
| Logic bugs | ✅ | — |
| Security vulnerabilities | ✅ | — |
| Edge cases | ✅ | — |
| Code quality | ✅ (configurable) | Bugbot has more categories |
| Project rules (.cursor/BUGBOT.md) | ✅ (`.debugabee.yml`) | Different format, same function |
| Path-specific instructions | ✅ | — |
| Autofix (push to branch) | ❌ (Phase 2) | High complexity |
| "Fix in Cursor" button | ❌ (N/A) | Cursor-specific |
| Install once, works everywhere | ✅ (GitHub App) | Bugbot is also an App |
| No per-repo config needed | ✅ (`.debugabee.yml` optional) | — |
| Bitbucket/GitLab support | ❌ | GitHub only MVP |
| Analytics dashboard | ❌ (Phase 2) | — |
| Judge model | ❌ (Phase 2) | Adds ~20% token cost |

**Parity score: ~60% of Bugbot's features in MVP. 85% of daily value.**

---

## 11. Cost Model

| Activity | Tier | Model | Est. Cost |
|----------|------|-------|-----------|
| MVP development | STANDARD | `deepseek-v4-pro` | $0.50-$1.50 per implementation task |
| Architecture/design | PREMIUM | `kimi-k3` | Up to $8 |
| Each PR review (runtime) | VALUE | `deepseek-v4-flash` via OpenRouter | ~$0.02-0.05 per PR |
| Watcher operation | N/A | TypeScript process | ~$20-40/month (K8s pod + Redis) |

**Monthly operating cost (100 PRs/month): ~$22-45 total (compute + tokens).**

---

## 12. Design Principles

1. **Never block**: debugabee is advisory. It informs, never gates merging.
2. **Install once, review everywhere**: GitHub App at org level. No per-repo setup.
3. **The subagent IS the product**: The review prompt + opencode tool access = the entire pipeline. The watcher is just a scheduler.
4. **GitHub-native state**: Labels track review progress. Redis for session dedup. No custom database.
5. **opencode for everything**: No custom git wrappers, no API clients beyond Octokit. The subagent uses opencode's built-in tool suite.
6. **Config-over-code**: Review behavior driven by `.debugabee.yml`. Teams tune their own rules.

---

## 13. Confirmed Decisions

| # | Question | Decision |
|---|----------|----------|
| 1 | **Deployment** | GitHub App (not Action) — following codebundle-farm pattern |
| 2 | **Execution** | opencode subagent for full pipeline (not just LLM call) |
| 3 | **Language** | TypeScript with Bun runtime |
| 4 | **LLM provider** | OpenRouter via opencode (budget-governed by omo) |
| 5 | **Fail mode** | Never block — advisory-only |
| 6 | **Naming** | `debugabee` (bot: `debugabee[bot]`) |
| 7 | **Architecture reference** | `runwhen/codebundle-farm` — watcher + agent spawn pattern |
| 8 | **State management** | Redis for session tracking, GitHub labels for workflow state |