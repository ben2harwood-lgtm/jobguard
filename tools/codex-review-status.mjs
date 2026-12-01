// Turns the Codex review summary comment into a commit status named "codex-review".
// Codex posts its verdict as an issue comment, not a check, so branch protection and
// auto-merge cannot see it. This reads the machine-readable state line Codex writes
// (codex-review-state:v1 {...}) and sets the status on the exact commit Codex reviewed.
// A clean review sets success only on that commit; any new push needs its own review.
import { pathToFileURL } from "node:url";

export const STATUS_CONTEXT = "codex-review";
export const CODEX_BOT = "chatgpt-codex-connector[bot]";

const ENTITIES = { "&#123;": "{", "&#125;": "}", "&quot;": '"', "&#34;": '"', "&lt;": "<", "&gt;": ">", "&amp;": "&" };

export function decodeEntities(text) {
  return text.replace(/&#123;|&#125;|&quot;|&#34;|&lt;|&gt;|&amp;/g, (m) => ENTITIES[m]);
}

// Returns null when the comment carries no usable state, otherwise { sha, state, description }.
export function parseCodexState(body) {
  if (typeof body !== "string") return null;
  const text = decodeEntities(body);
  const marker = text.indexOf("codex-review-state:v1");
  if (marker === -1) return null;
  const start = text.indexOf("{", marker);
  const end = text.indexOf("-->", marker);
  if (start === -1 || end === -1 || start > end) return null;
  let parsed;
  try {
    parsed = JSON.parse(text.slice(start, end).trim());
  } catch {
    return null;
  }
  const review = parsed?.code_review;
  if (!review || typeof review.commit_sha !== "string" || !/^[0-9a-f]{40}$/.test(review.commit_sha)) return null;
  const sha = review.commit_sha;
  const security = parsed?.security_review;
  if (security?.commit_sha === sha && (security.has_any_findings === true || security.has_unresolved_findings === true)) {
    return { sha, state: "failure", description: "Codex security review has findings at this commit" };
  }
  if (review.status !== "completed") {
    return { sha, state: "pending", description: "Codex review not finished for this commit" };
  }
  if (review.has_any_findings === false && review.has_unresolved_findings === false) {
    return { sha, state: "success", description: "Codex review clean at this commit" };
  }
  return { sha, state: "failure", description: "Codex review has findings at this commit" };
}

const API_HEADERS = (token) => ({
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
});

async function main() {
  const { COMMENT_ID, GITHUB_REPOSITORY, GITHUB_TOKEN, PR_URL } = process.env;
  if (!/^[0-9]+$/.test(COMMENT_ID ?? "")) throw new Error("COMMENT_ID must be a numeric comment id.");
  // Event order is not guaranteed, so never trust the event's frozen body: read the comment
  // as it is now, inside the serialized job, and publish that.
  const current = await fetch(`https://api.github.com/repos/${GITHUB_REPOSITORY}/issues/comments/${COMMENT_ID}`, {
    headers: API_HEADERS(GITHUB_TOKEN),
  });
  if (!current.ok) throw new Error(`Reading comment ${COMMENT_ID} failed: ${current.status} ${await current.text()}`);
  const comment = await current.json();
  if (comment?.user?.login !== CODEX_BOT) {
    console.log(`Ignored: comment author ${comment?.user?.login} is not ${CODEX_BOT}.`);
    return;
  }
  const result = parseCodexState(comment.body);
  if (!result) {
    console.log("Ignored: no codex-review-state:v1 line with a full commit sha.");
    return;
  }
  const response = await fetch(`https://api.github.com/repos/${GITHUB_REPOSITORY}/statuses/${result.sha}`, {
    method: "POST",
    headers: API_HEADERS(GITHUB_TOKEN),
    body: JSON.stringify({ state: result.state, context: STATUS_CONTEXT, description: result.description, target_url: PR_URL || undefined }),
  });
  if (!response.ok) {
    throw new Error(`Setting ${STATUS_CONTEXT} on ${result.sha} failed: ${response.status} ${await response.text()}`);
  }
  console.log(`Set ${STATUS_CONTEXT}=${result.state} on ${result.sha}.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
