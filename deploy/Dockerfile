# debugabee watcher — long-running Bun process.
# Polls GitHub for review-worthy PRs and spawns opencode subagents.
FROM oven/bun:1-alpine

WORKDIR /app

# git for cloning target repos; github-cli for `gh` auth/API operations.
RUN apk add --no-cache git github-cli

# Install production dependencies first (better layer caching).
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile

# Application source.
COPY src/ ./src/

# Bot identity for any git operations the watcher or its subagents perform.
RUN git config --global user.email "debugabee[bot]@users.noreply.github.com" \
    && git config --global user.name "debugabee[bot]"

ENTRYPOINT ["bun", "run", "src/watcher/index.ts"]
