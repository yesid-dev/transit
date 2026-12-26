import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DEPLOY_TARGETS } from "./deploy-scope.mjs";

const read = (app) =>
  readFileSync(new URL(`../../apps/${app}/wrangler.toml`, import.meta.url), "utf8");
const web = read("web");
const proxy = read("data-proxy");

// Enough TOML for these files: the key = "string" lines of one table ("" is the top level).
function table(config, name) {
  const lines = config.split("\n");
  const start = name === "" ? 0 : lines.indexOf(`[${name}]`) + 1;
  assert.ok(start > 0 || name === "", `Missing [${name}]`);
  const entries = {};
  for (const line of lines.slice(start)) {
    if (/^\[/.test(line)) break;
    const match = line.match(/^([A-Za-z_]\w*) = "([^"]*)"$/);
    if (match) entries[match[1]] = match[2];
  }
  return entries;
}

// The lines of every entry of one array of tables, without comments.
function entries(config, header) {
  const found = config.split(`\n${header}\n`).slice(1);
  assert.ok(found.length, `Missing ${header}`);
  return found.map((after) =>
    after
      .split(/\n\[|\n\n/)[0]
      .split("\n")
      .filter((line) => line && !line.startsWith("#"))
      .join("\n"),
  );
}

const entry = (config, header) => entries(config, header)[0];
const limiters = (config, header) =>
  entries(config, header).map((text) => text.match(/namespace_id = "(\d+)"/)?.[1]);
const limits = (config, header) =>
  entries(config, header).map((text) => text.replace(/namespace_id = "\d+"\n/, ""));

test("staging web is the production Worker's settings with only its own differences", () => {
  const production = table(web, "vars");
  const staging = table(web, "env.staging.vars");
  // Not indexed, no production analytics, a visible preview notice, and its own proxy address.
  const differences = {
    PUBLIC_INDEXING: "false",
    PUBLIC_PLAUSIBLE_DOMAIN: "",
    PUBLIC_SITE_STAGE: "staging",
    QUESTION_PROXY_ORIGIN: DEPLOY_TARGETS.staging.dataOrigin,
  };
  assert.deepEqual(staging, { ...production, ...differences });
  assert.equal(production.PUBLIC_SITE_STAGE, undefined);
  assert.equal(production.QUESTION_PROXY_ORIGIN, undefined);
  assert.equal(production.PUBLIC_INDEXING, "true");
  // Canonical links and the public data address stay the production ones on both sites.
  assert.equal(staging.PUBLIC_SITE_ORIGIN, DEPLOY_TARGETS.production.origin);
});

test("each web Worker keeps its own name, address, rate limiter and proxy", () => {
  assert.equal(table(web, "").name, DEPLOY_TARGETS.production.worker);
  assert.equal(table(web, "env.staging").name, DEPLOY_TARGETS.staging.worker);
  const routes = web.split("\nroutes = [\n")[1].split("\n]")[0];
  assert.match(routes, /pattern = "transit\.yesid\.dev\/\*", zone_name = "yesid\.dev"/);
  assert.match(routes, /pattern = "transitstats\.ca\/\*", zone_name = "transitstats\.ca"/);
  // `wrangler dev` takes its host name from the first route, and the old one redirects.
  assert.match(routes.match(/pattern = "([^"]+)"/)[1], /^transitstats\.ca\/\*$/);
  assert.doesNotMatch(routes, /transit1|custom_domain/);
  assert.match(
    web,
    /\[env\.staging\]\nname = "transit-web-staging"\nroutes = \[\{ pattern = "transit1\.yesid\.dev", custom_domain = true \}\]\n/,
  );
  assert.notDeepEqual(limiters(web, "[[ratelimits]]"), limiters(web, "[[env.staging.ratelimits]]"));
  assert.equal(
    entry(web, "[[services]]"),
    'binding = "QUESTION_PROXY"\nservice = "transit-data-proxy"\nentrypoint = "Questions"',
  );
  assert.equal(
    entry(web, "[[env.staging.services]]"),
    'binding = "QUESTION_PROXY"\nservice = "transit-data-proxy-staging"\nentrypoint = "Questions"',
  );
});

test("the staging proxy shares the Engine and live origin but no cache, store or limiter", () => {
  assert.equal(table(proxy, "").name, "transit-data-proxy");
  assert.equal(table(proxy, "env.staging").name, "transit-data-proxy-staging");
  const productionVars = table(proxy, "vars");
  const stagingVars = table(proxy, "env.staging.vars");
  assert.equal(productionVars.CLOUDFLARE_ACCOUNT_ID, table(proxy, "").account_id);
  assert.deepEqual(stagingVars, {
    ...productionVars,
    PROXY_USAGE_DATASET: "transit_data_proxy_usage_staging",
  });
  assert.notEqual(stagingVars.PROXY_USAGE_DATASET, productionVars.PROXY_USAGE_DATASET);
  assert.equal(
    entry(proxy, "[[analytics_engine_datasets]]"),
    `binding = "PROXY_USAGE"\ndataset = "${productionVars.PROXY_USAGE_DATASET}"`,
  );
  assert.equal(
    entry(proxy, "[[env.staging.analytics_engine_datasets]]"),
    `binding = "PROXY_USAGE"\ndataset = "${stagingVars.PROXY_USAGE_DATASET}"`,
  );
  assert.equal(entry(proxy, "[triggers]"), 'crons = ["17 5 * * *"]');
  assert.equal(entry(proxy, "[env.staging.triggers]"), entry(proxy, "[triggers]"));
  const required = (header) => proxy.split(`\n${header}\nrequired = [\n`)[1].split("\n]")[0];
  assert.equal(required("[env.staging.secrets]"), required("[secrets]"));
  assert.match(
    proxy,
    /\[env\.staging\]\nname = "transit-data-proxy-staging"\nroutes = \[\{ pattern = "data1\.yesid\.dev", custom_domain = true \}\]\n/,
  );
  assert.equal(`https://${proxy.match(/pattern = "(data1\.yesid\.dev)"/)[1]}`, DEPLOY_TARGETS.staging.dataOrigin);
  assert.equal(entry(proxy, "[[services]]"), entry(proxy, "[[env.staging.services]]"));
  assert.match(entry(proxy, "[[r2_buckets]]"), /bucket_name = "transit-question-answers"$/);
  assert.match(entry(proxy, "[[env.staging.r2_buckets]]"), /bucket_name = "transit-question-answers-staging"$/);
  // No namespace id: Wrangler provisions a separate namespace for each Worker.
  assert.equal(entry(proxy, "[[env.staging.kv_namespaces]]"), 'binding = "QUESTION_LAST_GOOD"');
  const namespaces = [
    ...limiters(proxy, "[[ratelimits]]"),
    ...limiters(proxy, "[[env.staging.ratelimits]]"),
    ...limiters(web, "[[ratelimits]]"),
    ...limiters(web, "[[env.staging.ratelimits]]"),
  ];
  assert.ok(namespaces.every(Boolean));
  assert.equal(new Set(namespaces).size, namespaces.length);
  assert.deepEqual(limits(proxy, "[[env.staging.ratelimits]]"), limits(proxy, "[[ratelimits]]"));
});
