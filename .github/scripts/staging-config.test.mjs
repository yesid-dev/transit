import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DEPLOY_TARGETS } from "./deploy-scope.mjs";

const config = readFileSync(new URL("../../apps/web/wrangler.toml", import.meta.url), "utf8");

// Enough TOML for this file: top-level keys and the key = "string" lines of one table.
function table(name) {
  const lines = config.split("\n");
  const start = name === "" ? 0 : lines.indexOf(`[${name}]`) + 1;
  assert.ok(start > 0 || name === "", `Missing [${name}]`);
  const entries = {};
  for (const line of lines.slice(start)) {
    if (/^\[/.test(line)) break;
    const match = line.match(/^([A-Za-z_][\w]*) = "([^"]*)"$/);
    if (match) entries[match[1]] = match[2];
  }
  return entries;
}

const block = (header) => {
  const after = config.split(`\n${header}\n`)[1];
  assert.ok(after, `Missing ${header}`);
  return after.split(/\n\[/)[0];
};

test("staging is the production Worker's settings with only its own differences", () => {
  const production = table("vars");
  const staging = table("env.staging.vars");
  // Not indexed, no production analytics, and a visible preview notice.
  const differences = {
    PUBLIC_INDEXING: "false",
    PUBLIC_PLAUSIBLE_DOMAIN: "",
    PUBLIC_SITE_STAGE: "staging",
  };
  assert.deepEqual(staging, { ...production, ...differences });
  assert.equal(production.PUBLIC_SITE_STAGE, undefined);
  assert.equal(production.PUBLIC_INDEXING, "true");
  // Canonical links and the public data address stay the production ones on both sites.
  assert.equal(staging.PUBLIC_SITE_ORIGIN, DEPLOY_TARGETS.production.origin);
});

test("each Worker keeps its own name, address and rate limiter, and the same proxy binding", () => {
  assert.equal(table("").name, DEPLOY_TARGETS.production.worker);
  assert.equal(table("env.staging").name, DEPLOY_TARGETS.staging.worker);
  const routes = config.split("\nroutes = [\n")[1].split("\n]")[0];
  assert.match(routes, /pattern = "transit\.yesid\.dev\/\*", zone_name = "yesid\.dev"/);
  assert.doesNotMatch(routes, /transit1|custom_domain/);
  assert.match(
    config,
    /\[env\.staging\]\nname = "transit-web-staging"\nroutes = \[\{ pattern = "transit1\.yesid\.dev", custom_domain = true \}\]\n/,
  );
  const limiter = (header) => block(header).match(/namespace_id = "(\d+)"/)?.[1];
  assert.ok(limiter("[[ratelimits]]"));
  assert.ok(limiter("[[env.staging.ratelimits]]"));
  assert.notEqual(limiter("[[ratelimits]]"), limiter("[[env.staging.ratelimits]]"));
  const binding = (header) => block(header).replace(/\s+/g, " ").trim();
  assert.equal(binding("[[env.staging.services]]"), binding("[[services]]"));
});
