import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const sha = /^[a-f0-9]{40}$/;
const checks = ["frontend", "go", "desktop"];

function requireMatch(condition, message) {
  if (!condition) throw new Error(message);
}

// This job runs on the original main checkout. The candidate and its artifacts
// are never executed with the merge token.
export async function mergeUpdate(env, api, markReady, sleep = delay) {
  const { GITHUB_REPOSITORY: repo, GITHUB_SHA: base, PR_HEAD: head, PR_TREE: tree,
    PR_NUMBER: number, BRANCH: branch, APP_SLUG: app } = env;
  requireMatch(sha.test(base) && sha.test(head) && sha.test(tree) && /^[1-9]\d*$/.test(number)
    && /^feature\/nginx-\d+\.\d+\.\d+$/.test(branch) && /^[a-z0-9-]+$/.test(app ?? ""), "Invalid proposal");

  const pull = "pulls/" + number;
  async function verifyPull(draft) {
    const pr = await api(pull);
    requireMatch(pr.state === "open" && !pr.merged && pr.draft === draft && pr.commits === 1
      && pr.changed_files === 1 && pr.user.type === "Bot" && pr.user.login === app + "[bot]"
      && pr.head.repo.full_name === repo && pr.head.ref === branch && pr.head.sha === head
      && pr.base.repo.full_name === repo && pr.base.ref === "main" && pr.base.sha === base,
    "PR identity, base or candidate changed");
  }

  async function verifyTree(commit) {
    const data = await api("git/commits/" + commit);
    requireMatch(data.tree.sha === tree && data.parents.length === 1 && data.parents[0].sha === base,
      "Commit does not reproduce the tested change on the original main");
  }

  async function ciPassed() {
    const { workflow_runs: runs } = await api("actions/workflows/ci.yml/runs?event=pull_request&head_sha=" + head);
    const run = runs.find(r => r.head_sha === head && r.head_branch === branch
      && r.head_repository?.full_name === repo && r.event === "pull_request"
      && r.pull_requests.some(p => p.number === Number(number) && p.head.sha === head && p.base.sha === base));
    if (!run) return false;
    requireMatch(run.status !== "action_required", "GitHub requires approval for CI");
    if (run.status !== "completed") return false;
    requireMatch(run.conclusion === "success", "PR CI did not succeed");
    const { jobs } = await api("actions/runs/" + run.id + "/jobs?per_page=100");
    for (const name of checks) {
      const matches = jobs.filter(job => job.name === name);
      requireMatch(matches.length === 1 && matches[0].head_sha === head && matches[0].status === "completed"
        && matches[0].conclusion === "success", "Missing or unsuccessful CI job: " + name);
    }
    return true;
  }

  await verifyTree(head);
  for (let attempt = 0; ; attempt++) {
    await verifyPull(true);
    if (await ciPassed()) break;
    requireMatch(attempt < 150, "Timed out waiting for PR CI");
    await sleep(20_000);
  }

  await verifyPull(true);
  await markReady(number);
  await verifyPull(false);
  const result = await api(pull + "/merge", { sha: head, merge_method: "squash" });
  requireMatch(result.merged && sha.test(result.sha), "GitHub did not merge the tested PR");
  await verifyTree(result.sha);
  return result.sha;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const repo = process.env.GITHUB_REPOSITORY;
  const api = (path, body) => JSON.parse(execFileSync("gh", [
    "api", "repos/" + repo + "/" + path, ...(body ? ["--method", "PUT", "--input", "-"] : []),
  ], { encoding: "utf8", input: JSON.stringify(body), maxBuffer: 8 * 1024 * 1024 }));
  const ready = number => execFileSync("gh", ["pr", "ready", number, "--repo", repo], { stdio: "inherit" });
  const commit = await mergeUpdate(process.env, api, ready);
  appendFileSync(process.env.GITHUB_OUTPUT, "commit=" + commit + "\n");
}
