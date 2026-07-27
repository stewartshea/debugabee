import { bootstrapOctokit } from "../github/auth.ts";
import { parseConfig } from "../config/schema.ts";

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

async function callOpenRouter(
  systemPrompt: string,
  userPrompt: string,
): Promise<string> {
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
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      temperature: 0.2,
      max_tokens: 4096,
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`OpenRouter API error ${response.status}: ${body.slice(0, 500)}`);
  }

  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = data.choices?.[0]?.message?.content;
  if (content === undefined) throw new Error("OpenRouter returned empty response");
  return content;
}

async function fetchPRDiff(
  octokit: Awaited<ReturnType<typeof bootstrapOctokit>>,
  owner: string,
  repo: string,
  number: number,
): Promise<string> {
  const response = await octokit.request(
    "GET /repos/{owner}/{repo}/pulls/{pull_number}",
    {
      owner,
      repo,
      pull_number: number,
      headers: { accept: "application/vnd.github.v3.diff" },
    },
  );
  return response.data as unknown as string;
}

async function updatePRDescription(
  octokit: Awaited<ReturnType<typeof bootstrapOctokit>>,
  owner: string,
  repo: string,
  number: number,
  status: string,
): Promise<void> {
  const { data: pr } = await octokit.pulls.get({ owner, repo, pull_number: number });
  const body = pr.body ?? "";
  const marker = "<!-- debugabee-status -->";
  const statusBlock = `${marker}\n> 🔍 **debugabee Review**: ${status}`;

  const newBody = body.includes(marker)
    ? body.replace(new RegExp(`${marker}[\\s\\S]*?(?=\\n<!--|$)`), statusBlock.split(marker)[1]!)
    : `${statusBlock}\n\n${body}`;

  await octokit.pulls.update({ owner, repo, pull_number: number, body: newBody });
}

interface Finding {
  path: string;
  line: number;
  severity: "critical" | "warn" | "info";
  category: string;
  title: string;
  explanation: string;
  recommendation: string;
}

async function main(): Promise<void> {
  console.log("[debugabee] Review job starting...");

  const owner = env("DEBUGABEE_PR_OWNER");
  const repo = env("DEBUGABEE_PR_REPO");
  const prNumber = Number.parseInt(env("DEBUGABEE_PR_NUMBER"), 10);
  const headSha = env("DEBUGABEE_PR_HEAD_SHA");
  const title = env("DEBUGABEE_PR_TITLE");
  const body = envOrNull("DEBUGABEE_PR_BODY") ?? "";
  const baseRef = env("DEBUGABEE_PR_BASE_REF");
  const headRef = env("DEBUGABEE_PR_HEAD_REF");

  const octokit = await bootstrapOctokit();

  await updatePRDescription(octokit, owner, repo, prNumber, "in progress...");

  console.log(`[debugabee] Fetching diff for ${owner}/${repo}#${prNumber}`);
  const diff = await fetchPRDiff(octokit, owner, repo, prNumber);

  if (diff.length === 0) {
    console.log("[debugabee] Empty diff — nothing to review");
    await updatePRDescription(octokit, owner, repo, prNumber, "✅ no changes to review");
    return;
  }

  const config = parseConfig("");
  const globalInstructions = config.instructions.length > 0
    ? `\nProject instructions: ${config.instructions}`
    : "";

  const systemPrompt =
    "You are debugabee, an expert code reviewer. Analyze GitHub PR diffs and return a structured review as JSON only. " +
    "Focus on logic bugs, security issues, edge cases, and code quality. Skip formatting, naming, and style.";

  const userPrompt = `Review this PR diff for ${owner}/${repo}#${prNumber} (${baseRef}...${headRef}).

PR: ${title}
${body ? `Description: ${body.slice(0, 500)}` : ""}${globalInstructions}

Find up to 8 highest-impact issues. Return a JSON object with this exact schema:

{
  "summary": "<one-paragraph summary of the review, max 200 words>",
  "findings": [
    {
      "path": "<file path from diff>",
      "line": <line number in new file>,
      "severity": "critical" | "warn" | "info",
      "category": "logic" | "security" | "edge_case" | "code_quality",
      "title": "<short title, ≤80 chars>",
      "explanation": "<why this is a problem, ≤3 sentences>",
      "recommendation": "<concrete fix, ≤3 sentences>"
    }
  ]
}

Return ONLY the JSON object, no other text.

[DIFF]
${diff.slice(0, 20000)}`;

  console.log(`[debugabee] Sending ${diff.length} chars of diff to LLM`);
  const rawResponse = await callOpenRouter(systemPrompt, userPrompt);

  let findings: Finding[] = [];
  let summary = "Review complete.";

  try {
    const jsonMatch = rawResponse.match(/\{[\s\S]*\}/);
    if (jsonMatch !== null) {
      const parsed = JSON.parse(jsonMatch[0]) as {
        summary?: string;
        findings?: Finding[];
      };
      summary = parsed.summary ?? summary;
      findings = (parsed.findings ?? []).filter(
        (f) =>
          typeof f.path === "string" &&
          typeof f.line === "number" &&
          typeof f.severity === "string",
      );
    }
  } catch {
    summary = rawResponse.slice(0, 500);
  }

  if (findings.length > 0) {
    const severityEmoji: Record<string, string> = {
      critical: "🔴",
      warn: "🟡",
      info: "🔵",
    };

    const reviewComments = findings.map((f) => {
      const emoji = severityEmoji[f.severity] ?? "⚪";
      return {
        path: f.path,
        line: f.line,
        side: "RIGHT" as const,
        body: `**${emoji} ${f.title}** [${f.category}]\n\n${f.explanation}\n\n**Fix:** ${f.recommendation}`,
      };
    });

    await octokit.pulls.createReview({
      owner,
      repo,
      pull_number: prNumber,
      commit_id: headSha,
      event: "COMMENT",
      comments: reviewComments,
    });

    console.log(`[debugabee] Posted ${findings.length} review comments`);
  }

  const severityCounts: Record<string, number> = {};
  for (const f of findings) {
    severityCounts[f.severity] = (severityCounts[f.severity] ?? 0) + 1;
  }

  const verdict = findings.length === 0
    ? "✅ no issues found"
    : `found ${findings.length} issue${findings.length === 1 ? "" : "s"}`;

  const counts = Object.entries(severityCounts)
    .map(([sev, count]) => `${sev}: ${count}`)
    .join(", ");

  await octokit.issues.createComment({
    owner,
    repo,
    issue_number: prNumber,
    body: [
      "<!-- debugabee-summary -->",
      `## debugabee Review: ${verdict}`,
      "",
      `**Commit:** ${headSha.slice(0, 7)}`,
      counts.length > 0 ? `**Breakdown:** ${counts}` : "",
      "",
      summary,
    ].join("\n"),
  });

  await updatePRDescription(octokit, owner, repo, prNumber, verdict);

  const reviewLabel = process.env["REVIEW_COMPLETE_LABEL"] ?? "review-complete";
  const inProgressLabel = process.env["REVIEW_IN_PROGRESS_LABEL"] ?? "review-in-progress";

  try {
    await octokit.issues.removeLabel({ owner, repo, issue_number: prNumber, name: inProgressLabel });
  } catch { /* ignore */ }

  await octokit.issues.addLabels({ owner, repo, issue_number: prNumber, labels: [reviewLabel] });

  console.log(`[debugabee] Review complete for ${owner}/${repo}#${prNumber}`);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("[debugabee] Review job failed:", err);
    process.exit(1);
  });
}