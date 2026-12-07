// Chooses the commit a production data proxy promotion deploys, and proves staging ran its code.
//
//   node proxy-promotion.mjs   (TRANSIT_PROMOTE_REF, TRANSIT_PROMOTE_SOURCE=proxy|web, GH_TOKEN)
//     Writes sha=<commit> to GITHUB_OUTPUT, or fails.
//
// A named commit must be on main. A blank one is the commit the staging proxy last deployed, or,
// when the web is promoted with it (source web), the commit the staging site serves, so the pair
// matches what staging runs together. Either way a successful staging proxy deployment on main
// must have run the same proxy code: a deploy of a commit between the last change to the proxy's
// paths and the promoted commit.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEPLOY_TARGETS, liveSha } from "./deploy-scope.mjs";

const WORKFLOW = ".github/workflows/deploy-data-proxy.yml";
const SHA = /^[a-f0-9]{40}$/;

/**
 * The proxy's paths, as the staging deploy workflow triggers on them. Every entry of the push
 * paths: list is read, double-quoted, single-quoted or bare; anything else fails, so a path can
 * never be dropped from the proof without notice.
 */
export function proxyPaths(workflow) {
  const lines = workflow.replace(/\r/g, "").split("\n");
  const at = lines.findIndex((line) => /^ {4}paths:\s*(?:#.*)?$/.test(line));
  if (at < 0) throw new Error(`No paths in ${WORKFLOW}`);
  const paths = [];
  for (const raw of lines.slice(at + 1)) {
    const line = raw.replace(/(?:^|\s)#.*$/, "");
    if (line.trim() === "") continue;
    if (!/^ {6}/.test(line)) break;
    const entry = line.match(/^ {6}- (?:"([^"]+)"|'([^']+)'|([^\s"'][^\s]*))\s*$/);
    const path = entry?.[1] ?? entry?.[2] ?? entry?.[3];
    if (!path || path.startsWith("!"))
      throw new Error(`Unreadable path entry in ${WORKFLOW}: ${raw.trim()}`);
    paths.push(path);
  }
  if (paths.length === 0) throw new Error(`No paths in ${WORKFLOW}`);
  return paths;
}

// Newest first by run id, as selectRelease orders web runs; the API order is not relied on.
function successfulStagingRuns(page, repository) {
  return (page.workflow_runs ?? []).filter(
    (run) =>
      run.event === "push" &&
      run.head_branch === "main" &&
      run.status === "completed" &&
      run.conclusion === "success" &&
      run.path === WORKFLOW &&
      run.repository?.full_name === repository &&
      SHA.test(run.head_sha ?? "") &&
      Number.isSafeInteger(run.id) &&
      run.id > 0,
  ).sort((a, b) => b.id - a.id);
}

export async function resolveProxyPromotion(env, { cwd = process.cwd(), api, fetcher = fetch } = {}) {
  const requested = env.TRANSIT_PROMOTE_REF ?? "";
  if (requested !== "" && !SHA.test(requested))
    throw new Error("Promote a full 40-character commit SHA, or leave it blank for staging");
  if (!["proxy", "web"].includes(env.TRANSIT_PROMOTE_SOURCE))
    throw new Error("Invalid promotion source");
  if (!/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY ?? ""))
    throw new Error("Invalid repository");
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const ancestor = (older, newer) => {
    try {
      git("merge-base", "--is-ancestor", older, newer);
      return true;
    } catch {
      return false;
    }
  };
  git("fetch", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main");
  const runs = successfulStagingRuns(
    await api(`/actions/workflows/deploy-data-proxy.yml/runs?branch=main&event=push&status=success&per_page=100`),
    env.GITHUB_REPOSITORY,
  ).filter((run) => ancestor(run.head_sha, "refs/remotes/origin/main"));

  let sha = requested;
  if (!sha && env.TRANSIT_PROMOTE_SOURCE === "web") sha = await liveSha(DEPLOY_TARGETS.staging, fetcher);
  // The staging proxy serves what its newest successful deploy run put there.
  if (!sha && env.TRANSIT_PROMOTE_SOURCE === "proxy") sha = runs[0]?.head_sha;
  if (!sha) throw new Error("Staging does not report a commit; name the commit to promote");
  if (!ancestor(sha, "refs/remotes/origin/main")) throw new Error(`${sha} is not a commit on main`);

  const pathspecs = proxyPaths(readFileSync(resolve(cwd, WORKFLOW), "utf8")).map((path) => `:(glob)${path}`);
  const changed = git("log", "-1", "--format=%H", sha, "--", ...pathspecs);
  if (!SHA.test(changed)) throw new Error(`No proxy change at or before ${sha}`);
  const ran = runs.some((run) => ancestor(changed, run.head_sha) && ancestor(run.head_sha, sha));
  if (!ran)
    throw new Error(
      `Staging never deployed the proxy code of ${sha} (last changed in ${changed}); promote a commit staging has run`,
    );
  return sha;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const api = async (path) => {
    const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}${path}`, {
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: {
        Authorization: `Bearer ${process.env.GH_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!response.ok) throw new Error(`Staging proxy lookup HTTP ${response.status}`);
    return response.json();
  };
  const sha = await resolveProxyPromotion(process.env, {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    api,
  });
  appendFileSync(process.env.GITHUB_OUTPUT, `sha=${sha}\n`);
}
