import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, posix } from "node:path";
import { pathToFileURL } from "node:url";

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Measured 2-worker seconds per case [non-map, map*] from hosted CI job logs.
// Map specs boot MapLibre canvas/WebGL and take longer per case.
const PROJECT_SEC_PER_CASE = {
  http: [0.3, 0.3],
  phone: [0.6, 1.7],
  tablet: [0.6, 1.7],
  desktop: [1.1, 2.4],
  "reduced-motion": [15, 15],
  light: [2.2, 3.6],
  dark: [2.6, 4.1],
};
const DEFAULT_SEC_PER_CASE = [2, 3];
// Single-worker line-record-edition pass duration observed on hosted runners.
const SINGLE_WORKER_PRELOAD_SEC = 38;

export function groupRows(report) {
  if (report.errors?.length)
    throw new Error("E2E catalog contains Playwright load errors");
  if (report.config?.shard)
    throw new Error("Native and planned E2E sharding cannot be combined");

  const groups = new Map();
  function visit(suite) {
    for (const spec of suite.specs ?? [])
      for (const item of spec.tests ?? []) {
        const project = item.projectName;
        const file = spec.file;
        if (
          typeof project !== "string" ||
          !/^[a-z0-9-]+$/i.test(project) ||
          typeof file !== "string" ||
          file !== file.trim() ||
          posix.normalize(file) !== file ||
          file.startsWith("/") ||
          file.split("/").includes("..") ||
          /[\\:\r\n>›\x00-\x1f]/.test(file) ||
          !file.endsWith(".spec.ts")
        )
          throw new Error(`Invalid E2E spec identity: ${project} ${file}`);
        const key = `${project}\0${file}`;
        const entry = groups.get(key) ?? { project, file, cases: 0 };
        entry.cases += 1;
        groups.set(key, entry);
      }
    for (const child of suite.suites ?? []) visit(child);
  }
  for (const suite of report.suites ?? []) visit(suite);
  if (!groups.size) throw new Error("Empty E2E catalog");
  return [...groups.values()];
}

export function estimateGroupSeconds({ project, file, cases }) {
  const isMap = /(?:^|\/)map(?:[-.]|$)/.test(file);
  const [normalRate, mapRate] =
    PROJECT_SEC_PER_CASE[project] ?? DEFAULT_SEC_PER_CASE;
  return cases * (isMap ? mapRate : normalRate);
}

export function planShards(report, total, preloadShards = []) {
  if (!Number.isInteger(total) || total < 1)
    throw new Error(`Invalid shard total: ${total}`);
  const preloaded = new Set();
  for (const id of preloadShards) {
    if (!Number.isInteger(id) || id < 1 || id > total || preloaded.has(id))
      throw new Error(`Invalid preloaded shard: ${id}`);
    preloaded.add(id);
  }

  const tasks = groupRows(report)
    .map((group) => ({
      ...group,
      estimatedSec: estimateGroupSeconds(group),
    }))
    .sort(
      (a, b) =>
        b.estimatedSec - a.estimatedSec ||
        compare(a.project, b.project) ||
        compare(a.file, b.file),
    );
  if (tasks.length < total)
    throw new Error(`Fewer E2E spec groups (${tasks.length}) than shards (${total})`);

  const shards = Array.from({ length: total }, (_, index) => ({
    id: index + 1,
    estimatedSec: preloaded.has(index + 1) ? SINGLE_WORKER_PRELOAD_SEC : 0,
    cases: 0,
    groups: [],
  }));
  for (const task of tasks) {
    const bin = shards.reduce((a, b) =>
      a.estimatedSec <= b.estimatedSec ? a : b,
    );
    bin.estimatedSec += task.estimatedSec;
    bin.cases += task.cases;
    bin.groups.push(task);
  }
  for (const shard of shards) {
    if (!shard.groups.length)
      throw new Error(`E2E shard ${shard.id} received no spec groups`);
    shard.selectors = shard.groups
      .map((g) => `[${g.project}] › ${g.file}`)
      .sort(compare);
  }
  return shards;
}

export function parsePreloadArg(arg) {
  if (!arg) return [];
  return arg.split(",").map((part) => {
    if (!/^[1-9][0-9]*$/.test(part))
      throw new Error(`Invalid preloaded shard index: ${part}`);
    return Number(part);
  });
}

function main(argv) {
  const [catalogPath, outputPath, shardArg, totalArg, preloadArg] = argv;
  if (!catalogPath || !outputPath || !shardArg || !totalArg)
    throw new Error(
      "Usage: e2e-shards.mjs <catalog.json> <shard-list.txt> <shard> <total> [preload-shards]",
    );
  if (!/^[1-9][0-9]*$/.test(shardArg) || !/^[1-9][0-9]*$/.test(totalArg))
    throw new Error(`Invalid shard arguments: ${shardArg}/${totalArg}`);
  const shardId = Number(shardArg);
  const total = Number(totalArg);
  if (shardId > total)
    throw new Error(`Shard ${shardId} exceeds total ${total}`);

  const report = JSON.parse(readFileSync(catalogPath, "utf8"));
  const shards = planShards(report, total, parsePreloadArg(preloadArg));
  const selected = shards[shardId - 1];
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${selected.selectors.join("\n")}\n`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main(process.argv.slice(2));
}
