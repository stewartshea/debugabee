import { bootstrapOctokit } from "../github/auth.ts";
import { buildReviewPrompt } from "./prompt.ts";
import { parseConfig } from "../config/schema.ts";
import { PullRequestSchema } from "./spawn.ts";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const MODEL = process.env["DEBUGABEE_MODEL"] ?? "deepseek/deepseek-v4-flash";

function env(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`Missing required env var: ${name}`);
  }
  return value;
}

function envOrNull(name: string): string | null {
  const value = process.env[name];
  return value !== undefined && value.trim() !== "" ? value : null;
}

async function callOpenRouter(prompt: string): Promise<string> {
  const apiKey = env("OPENROUTER_API_KEY");
  const response = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        {
          role: "system",
          content:
            "You are debugabee, an expert code reviewer. You are running inside a CI pipeline. " +
            "You have access to git, the filesystem, and the GitHub API. " +
            "Execute the review pipeline described in the user message step by step.",
        },
        { role: "user", content: prompt },
      ],
      temperature: 0.2,
      max_tokens: 4096,
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `OpenRouter API error ${response.status}: ${body.slice(0, 500)}`,
    );
  }

  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };

  const content = data.choices?.[0]?.message?.content;
  if (content === undefined) {
    throw new Error("OpenRouter returned empty response");
  }
  return content;
}

async function postPRComment(
  octokit: Awaited<ReturnType<typeof bootstrapOctokit>>,
  owner: string,
  repo: string,
  number: number,
  body: string,
): Promise<void> {
  await octokit.issues.createComment({
    owner,
    repo,
    issue_number: number,
    body,
  });
}

async function main(): Promise<void> {
  console.log("[debugabee] Review job starting...");

  const owner = env("DEBUGABEE_PR_OWNER");
  const repo = env("DEBUGABEE_PR_REPO");
  const prNumber = Number.parseInt(env("DEBUGABEE_PR_NUMBER"), 10);
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error(`Invalid DEBUGABEE_PR_NUMBER: ${env("DEBUGABEE_PR_NUMBER")}`);
  }

  const pr = PullRequestSchema.parse({
    owner,
    repo,
    number: prNumber,
    title: env("DEBUGABEE_PR_TITLE"),
    body: envOrNull("DEBUGABEE_PR_BODY"),
    baseRef: env("DEBUGABEE_PR_BASE_REF"),
    headRef: env("DEBUGABEE_PR_HEAD_REF"),
    headSha: env("DEBUGABEE_PR_HEAD_SHA"),
    labels: [],
  });

  const config = parseConfig("");
  const prompt = buildReviewPrompt({
    owner: pr.owner,
    repo: pr.repo,
    prNumber: pr.number,
    baseRef: pr.baseRef,
    headRef: pr.headRef,
    headSha: pr.headSha,
    title: pr.title,
    body: pr.body ?? "",
    config,
  });

  console.log(
    `[debugabee] Reviewing ${owner}/${repo}#${prNumber} (${pr.headSha.slice(0, 7)})`,
  );

  const reviewText = await callOpenRouter(prompt);

  const octokit = await bootstrapOctokit();

  const summaryHeader = `<!-- debugabee-summary -->\n## debugabee Review\n\n**Commit:** ${pr.headSha}\n\n${reviewText}`;

  await postPRComment(octokit, owner, repo, prNumber, summaryHeader);

  const reviewLabel = process.env["REVIEW_COMPLETE_LABEL"] ?? "review-complete";
  const inProgressLabel = process.env["REVIEW_IN_PROGRESS_LABEL"] ?? "review-in-progress";

  try {
    await octokit.issues.removeLabel({
      owner,
      repo,
      issue_number: prNumber,
      name: inProgressLabel,
    });
  } catch {
    // Label may not exist — that's fine.
  }

  await octokit.issues.addLabels({
    owner,
    repo,
    issue_number: prNumber,
    labels: [reviewLabel],
  });

  console.log(`[debugabee] Review complete for ${owner}/${repo}#${prNumber}`);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("[debugabee] Review job failed:", err);
    process.exit(1);
  });
}