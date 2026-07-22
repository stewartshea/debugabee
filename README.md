# debugabee

GitHub App that replaces [Cursor Bugbot](https://cursor.com/bugbot) — automated PR code review. Installs once at org level, works across all repos.

**Never blocks merging** — advisory-only. Informs, never gates.

## Architecture

```
GitHub App (debugabee[bot]) — org-wide installation
       │
       ▼
┌─────────────────────────────────────┐
│  Watcher (TypeScript + Bun)         │
│  Polls GitHub for PRs, spawns       │
│  opencode subagents, tracks state   │
│  in Redis.                          │
└──────────────┬──────────────────────┘
               │
               ▼
┌─────────────────────────────────────┐
│  opencode Subagent (per PR)         │
│  Clones repo → git diff → AST       │
│  context → LLM review (OpenRouter)  │
│  → posts inline comments + summary  │
└─────────────────────────────────────┘
```

## Features

- **Install once, review everywhere** — GitHub App at org level, no per-repo workflow files
- **Multi-category review** — logic bugs, security vulnerabilities, edge cases, code quality
- **Inline comments** — exact line positions via GitHub Review API
- **Sticky summary** — single comment updated on re-reviews
- **Deduplication** — SHA-256 fingerprinting prevents duplicate comments
- **Risk-based prioritization** — auth/database/payment code reviewed first
- **Configurable** — `.debugabee.yml` per repo for custom rules
- **Advisory-only** — CI check is always `success` or `neutral`, never blocks merging

## Setup

### 1. Create GitHub App

Register a GitHub App with these permissions:

| Permission | Level | Purpose |
|-----------|-------|---------|
| Pull requests | Read & Write | Read PRs, post reviews and comments |
| Issues | Read & Write | Handle comment triggers |
| Contents | Read | Clone repos, read files |
| Checks | Read & Write | Set CI check status |

Events: `pull_request.opened`, `pull_request.synchronize`, `pull_request.labeled`, `issue_comment.created`

### 2. Deploy

```bash
# Clone and build
git clone https://github.com/stewartshea/debugabee
cd debugabee
docker build -t debugabee-watcher:latest .

# Deploy to Kubernetes
kubectl apply -f deploy/namespace.yaml
kubectl apply -f deploy/rbac.yaml
kubectl apply -f deploy/secrets.yaml
kubectl apply -f deploy/redis.yaml
kubectl apply -f deploy/opencode-config.yaml
kubectl apply -f deploy/watcher-deployment.yaml
```

Or use Flux:
```bash
# Point your Flux kustomization at deploy/
kubectl apply -k deploy/
```

### 3. Configure (Optional)

Add `.debugabee.yml` to any repo for custom review rules:

```yaml
instructions: |
  Database queries must use parameterized queries.
  All API handlers must validate input with Zod schemas.

path_instructions:
  - path: src/api/**
    instructions: |
      Check for missing input validation and
      inconsistent error response shapes.

paths_ignore:
  - "**/*.md"
  - "**/*.generated.*"

risk:
  path_patterns:
    - pattern: src/auth/**
      weight: 50
```

### 4. Trigger Reviews

- **Label**: Add `debugabee-review` label to any PR
- **Comment**: Write `@debugabee review` on a PR
- **Auto**: Set `auto_review: true` in `.debugabee.yml`

## Development

```bash
# Install dependencies
bun install

# Type check
bunx tsc --noEmit

# Run tests
bun test

# Run watcher locally
REDIS_URL=redis://localhost:6379 \
GITHUB_APP_ID=12345 \
GITHUB_APP_PRIVATE_KEY="$(cat key.pem)" \
GITHUB_APP_INSTALLATION_ID=67890 \
OPENROUTER_API_KEY=sk-or-... \
bun run dev
```

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `GITHUB_APP_ID` | Yes | GitHub App numeric ID |
| `GITHUB_APP_PRIVATE_KEY` | Yes | PEM private key |
| `GITHUB_APP_INSTALLATION_ID` | Yes | Installation ID |
| `OPENROUTER_API_KEY` | Yes | OpenRouter API key |
| `REDIS_URL` | Yes | Redis connection (e.g., `redis://redis.debugabee.svc.cluster.local:6379`) |
| `POLL_INTERVAL_SECONDS` | No | Poll interval (default: 30) |
| `MAX_CONCURRENT_REVIEWS` | No | Max concurrent reviews (default: 5) |

## Repository Structure

```
src/
├── config/schema.ts        # Zod schema for .debugabee.yml
├── github/auth.ts          # Octokit App auth (JWT → installation token)
├── subagent/prompt.ts      # Review prompt builder
├── subagent/spawn.ts       # Subagent spawner + Redis sessions
└── watcher/index.ts        # Poll loop + label state machine
deploy/                     # Flux Kustomize manifests
docs/design/                # Architecture design doc
test/                       # Integration tests
```
