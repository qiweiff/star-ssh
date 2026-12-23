import { describe, expect, it, vi } from "vitest";
import { mergeUpdate } from "./nginx-merge.mjs";

const repo = "owner/repo";
const base = "a".repeat(40);
const head = "b".repeat(40);
const tree = "c".repeat(40);
const merged = "d".repeat(40);
const branch = "feature/nginx-1.31.12";
const proposal = { GITHUB_REPOSITORY: repo, GITHUB_SHA: base, PR_HEAD: head, PR_TREE: tree,
  PR_NUMBER: "27", APP_SLUG: "nginx-updater", BRANCH: branch };

function setup() {
  const pr = { user: { type: "Bot", login: "nginx-updater[bot]" }, state: "open", merged: false,
    draft: true, commits: 1, changed_files: 1,
    head: { sha: head, ref: branch, repo: { full_name: repo } },
    base: { sha: base, ref: "main", repo: { full_name: repo } } };
  const run = { id: 43, head_sha: head, head_branch: branch, head_repository: { full_name: repo },
    event: "pull_request", pull_requests: [{ number: 27, head: { sha: head }, base: { sha: base } }],
    status: "completed", conclusion: "success" };
  const jobs = ["go", "desktop", "frontend"].map(name =>
    ({ name, head_sha: head, status: "completed", conclusion: "success" }));
  const candidate = { tree: { sha: tree }, parents: [{ sha: base }] };
  const result = structuredClone(candidate);
  const ready = vi.fn(() => { pr.draft = false; });
  const merge = vi.fn(() => ({ merged: true, sha: merged }));
  const sleep = vi.fn(() => { throw new Error("unexpected wait"); });
  const api = (path, body) => {
    switch (path) {
      case "git/commits/" + head: return candidate;
      case "git/commits/" + merged: return result;
      case "pulls/27": return pr;
      case "actions/workflows/ci.yml/runs?event=pull_request&head_sha=" + head: return { workflow_runs: [run] };
      case "actions/runs/43/jobs?per_page=100": return { jobs };
      case "pulls/27/merge": return merge(body);
      default: throw new Error("Unexpected GitHub request: " + path);
    }
  };
  return { pr, run, jobs, candidate, result, ready, merge, sleep,
    start: () => mergeUpdate(proposal, api, ready, sleep) };
}

describe("Nginx-only automatic merge", () => {
  it("waits for the exact PR, then checks the post-merge tree", async () => {
    const t = setup();
    t.run.status = "in_progress";
    t.sleep.mockImplementationOnce(() => {
      expect(t.ready).not.toHaveBeenCalled();
      expect(t.merge).not.toHaveBeenCalled();
      t.run.status = "completed";
    });
    await expect(t.start()).resolves.toBe(merged);
    expect(t.ready).toHaveBeenCalledWith("27");
    expect(t.merge).toHaveBeenCalledWith({ sha: head, merge_method: "squash" });
  });

  it.each([
    ["another author", t => { t.pr.user.login = "other[bot]"; }],
    ["fork", t => { t.pr.head.repo.full_name = "fork/repo"; }],
    ["different branch", t => { t.pr.head.ref = "feature/other"; }],
    ["head moved", t => { t.pr.head.sha = merged; }],
    ["main moved", t => { t.pr.base.sha = merged; }],
    ["closed PR", t => { t.pr.state = "closed"; }],
    ["extra file", t => { t.pr.changed_files = 2; }],
    ["different change", t => { t.candidate.tree.sha = merged; }],
    ["unexpected parent", t => { t.candidate.parents.push({ sha: head }); }],
    ["another PR", t => { t.run.pull_requests[0].number++; }],
    ["another CI commit", t => { t.run.head_sha = merged; }],
    ["approval required", t => { t.run.status = "action_required"; }],
    ["failed run", t => { t.run.conclusion = "failure"; }],
    ["missing check", t => { t.jobs.pop(); }],
    ["duplicate check", t => { t.jobs.push(t.jobs[0]); }],
    ["skipped check", t => { t.jobs[1].conclusion = "skipped"; }],
    ["stale check", t => { t.jobs[2].head_sha = base; }],
  ])("does not mark ready or merge on %s", async (_, change) => {
    const t = setup();
    change(t);
    await expect(t.start()).rejects.toThrow();
    expect(t.ready).not.toHaveBeenCalled();
    expect(t.merge).not.toHaveBeenCalled();
  });

  it("rechecks the PR after marking it ready", async () => {
    const t = setup();
    t.ready.mockImplementation(() => { t.pr.draft = false; t.pr.head.sha = merged; });
    await expect(t.start()).rejects.toThrow("changed");
    expect(t.merge).not.toHaveBeenCalled();
  });

  it("cannot publish an unexpected merge result", async () => {
    const t = setup();
    t.result.tree.sha = head;
    await expect(t.start()).rejects.toThrow("tested change");
  });
});
