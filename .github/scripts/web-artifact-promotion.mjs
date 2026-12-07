import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { REQUIRED_QUEUE_BROWSER_JOBS } from "./web-queue-gate.mjs";

async function hasBrowserProof(run, api) {
  const page = await api(
    `/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`,
  );
  if (
    !Array.isArray(page.jobs) ||
    page.jobs.length !== page.total_count ||
    page.jobs.length > 100
  )
    return false;

  return REQUIRED_QUEUE_BROWSER_JOBS.every((name) => {
    const matching = page.jobs.filter((job) => job.name === name);
    if (matching.length !== 1) return false;
    const [job] = matching;
    return (
      job.run_id === run.id &&
      job.run_attempt === run.run_attempt &&
      job.status === "completed" &&
      job.conclusion === "success"
    );
  });
}

export async function selectPromotion(env, api) {
  if (env.GITHUB_EVENT_NAME !== "push" || env.GITHUB_REF !== "refs/heads/main")
    return null;
  if (
    !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA ?? "") ||
    !/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY ?? "")
  ) {
    throw new Error("Invalid promotion identity");
  }
  const runs = await api(
    `/actions/workflows/web.yml/runs?event=merge_group&head_sha=${env.GITHUB_SHA}&status=success&per_page=100`,
  );
  for (const run of runs.workflow_runs ?? []) {
    if (
      run.event !== "merge_group" ||
      run.status !== "completed" ||
      run.conclusion !== "success" ||
      run.head_sha !== env.GITHUB_SHA ||
      run.repository?.full_name !== env.GITHUB_REPOSITORY ||
      run.path !== ".github/workflows/web.yml" ||
      !Number.isSafeInteger(run.id) ||
      run.id < 1 ||
      !Number.isSafeInteger(run.run_attempt) ||
      run.run_attempt < 1
    )
      continue;
    const artifacts = await api(
      `/actions/runs/${run.id}/artifacts?per_page=100`,
    );
    const prefix = `transit-web-${env.GITHUB_SHA}-production-${run.run_attempt}-`;
    const matches = (artifacts.artifacts ?? []).filter(
      (artifact) =>
        artifact.expired === false &&
        Number.isSafeInteger(artifact.id) &&
        artifact.id > 0 &&
        typeof artifact.name === "string" &&
        artifact.name.startsWith(prefix) &&
        /^[a-f0-9]{64}$/.test(artifact.name.slice(prefix.length)),
    );
    if (matches.length === 1 && (await hasBrowserProof(run, api)))
      return {
        artifact_id: String(matches[0].id),
        run_id: String(run.id),
        producer_attempt: String(run.run_attempt),
        manifest_sha256: matches[0].name.slice(prefix.length),
      };
  }
  return null;
}

// The staging deployment re-publishes the sealed build it verified and served, named
// transit-web-release-<sha>-<producer run>-<producer attempt>-<manifest sha256>, so a person can
// promote that exact build to production after the producer's short-lived artifact expires.
export const RELEASE_PREFIX = "transit-web-release-";

export async function selectRelease(env, api) {
  const sha = env.TRANSIT_SOURCE_SHA ?? "";
  if (
    !/^[a-f0-9]{40}$/.test(sha) ||
    !/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY ?? "")
  )
    throw new Error("Invalid release identity");
  // A push deploys staging; a dispatch on main does too (the cutover, a recovery redeploy).
  // Only those two events on main run the staging deployment that publishes a release build.
  const runs = await api(
    `/actions/workflows/web.yml/runs?branch=main&head_sha=${sha}&per_page=100`,
  );
  const pushes = (runs.workflow_runs ?? [])
    .filter(
      (run) =>
        ["push", "workflow_dispatch"].includes(run.event) &&
        run.head_branch === "main" &&
        run.head_sha === sha &&
        run.path === ".github/workflows/web.yml" &&
        run.repository?.full_name === env.GITHUB_REPOSITORY &&
        Number.isSafeInteger(run.id) &&
        run.id > 0,
    )
    .sort((a, b) => b.id - a.id);
  const pattern = new RegExp(
    `^${RELEASE_PREFIX}${sha}-([1-9][0-9]*)-([1-9][0-9]*)-([a-f0-9]{64})$`,
  );
  for (const run of pushes) {
    const artifacts = await api(`/actions/runs/${run.id}/artifacts?per_page=100`);
    const matches = (artifacts.artifacts ?? []).filter(
      (artifact) =>
        artifact.expired === false &&
        Number.isSafeInteger(artifact.id) &&
        artifact.id > 0 &&
        artifact.workflow_run?.id === run.id &&
        artifact.workflow_run?.head_sha === sha &&
        pattern.test(artifact.name ?? ""),
    );
    if (matches.length !== 1) continue;
    const [, producerRun, producerAttempt, manifest] = matches[0].name.match(pattern);
    return {
      artifact_id: String(matches[0].id),
      run_id: String(run.id),
      producer_run_id: producerRun,
      producer_attempt: producerAttempt,
      manifest_sha256: manifest,
    };
  }
  throw new Error(
    `No staging-verified build of ${sha} on main. Promote a commit that staging has served.`,
  );
}

function githubApi(env, fetcher) {
  return async (path) => {
    const response = await fetcher(
      `https://api.github.com/repos/${env.GITHUB_REPOSITORY}${path}`,
      {
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
        headers: {
          Authorization: `Bearer ${env.GH_TOKEN}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      },
    );
    if (!response.ok)
      throw new Error(`Artifact lookup HTTP ${response.status}`);
    return response.json();
  };
}

function emit(path, outputs) {
  appendFileSync(
    path,
    Object.entries(outputs)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(""),
  );
}

export async function release(env = process.env, fetcher = fetch) {
  const selected = await selectRelease(env, githubApi(env, fetcher));
  emit(env.GITHUB_OUTPUT, selected);
  return selected;
}

export async function main(env = process.env, fetcher = fetch) {
  const api = githubApi(env, fetcher);
  let selected;
  try {
    selected = await selectPromotion(env, api);
  } catch {
    // Lookup failure cannot authorize an artifact. Build the current source instead.
    console.log(
      "No verified queue artifact available; building this source revision.",
    );
  }
  const outputs = { promoted: String(Boolean(selected)), ...selected };
  emit(env.GITHUB_OUTPUT, outputs);
  return outputs;
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  if (process.argv[2] === "release") await release();
  else await main();
}
