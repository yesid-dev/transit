import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

const { ENGINE_URL, TRANSIT1_ENGINE_ACCESS_TOKEN: token } = process.env;
const city = process.env.SMOKE_CITY || "stm";
const day = process.env.SMOKE_DATE || "2026-11-15";
assert.match(ENGINE_URL ?? "", /^https:\/\/transit-engine\.[a-z0-9-]+\.workers\.dev$/);
assert.ok(token, "Missing engine access token");
assert.match(city, /^[a-z0-9][a-z0-9_-]{0,63}$/);
assert.match(day, /^\d{4}-\d{2}-\d{2}$/);

const query = new URLSearchParams({ city, from: day, to: day });
const url = `${ENGINE_URL}/data-health?${query}`;
const options = { redirect: "error" };
// A new workers.dev route can return 404 while it propagates.
const routeDeadline = performance.now() + 60_000;
for (const [target, headers] of [
  [url, {}],
  [`${ENGINE_URL}/healthz`, { Authorization: "Bearer invalid" }],
]) {
  let response;
  do {
    response = await fetch(target, { ...options, headers, signal: AbortSignal.timeout(10_000) });
    if (response.status !== 404 || performance.now() >= routeDeadline) break;
    await response.body?.cancel();
    await delay(1_000);
  } while (true);
  assert.equal(response.status, 401, "The Worker must refuse unauthorized requests");
  await response.body?.cancel();
}

const seconds = (since) => ((performance.now() - since) / 1000).toFixed(2);

/** Ask until the server answers: a Container may refuse or fail while Cloudflare provisions it. */
async function answer(target, deadline, headers = {}) {
  const { pathname } = new URL(target);
  while (true) {
    let problem;
    try {
      const response = await fetch(target, {
        ...options,
        headers: { Authorization: `Bearer ${token}`, ...headers },
        signal: AbortSignal.timeout(Math.min(60_000, Math.max(20_000, deadline - performance.now()))),
      });
      // The body may break off as well, so it is read inside the loop.
      if (response.status === 200) return await response.json();
      await response.body?.cancel();
      problem = `status ${response.status}`;
      if (response.status < 500 && response.status !== 429) deadline = 0;
    } catch (error) {
      problem = error.name;
    }
    assert.ok(performance.now() < deadline, `${pathname} must answer 200 with JSON, last seen: ${problem}`);
    await delay(2_000);
  }
}

async function checkCleanDay(deadline, headers) {
  const body = await answer(url, deadline, headers);
  assert.equal(body.city, city);
  assert.equal(body.days?.length, 1, "Expected exactly one day in data health");
  assert.equal(body.days[0].service_date, day);
  assert.equal(body.days[0].status, "present", `Clean day ${city} ${day} must be present`);
}

let started = performance.now();
await checkCleanDay(started + 300_000);
console.log(`Private access verified. ${city} ${day} present in ${seconds(started)} s including any provisioning retries.`);
const main = await answer(`${ENGINE_URL}/healthz`, performance.now() + 30_000);

// The backup Container answers visitors only while the VM is down, so ask it by name.
const backup = { "x-transit-ask-backup": "1" };
started = performance.now();
const deadline = started + 360_000;
const { boot_id: bootId } = await answer(`${ENGINE_URL}/healthz`, deadline, backup);
assert.ok(bootId && bootId !== main.boot_id, "The backup must be another server than the main one");
console.log(`The backup answers after ${seconds(started)} s, its start included.`);
started = performance.now();
await checkCleanDay(deadline, backup);
const record = await answer(`${ENGINE_URL}/measure?${query}&measure=on_time`, deadline, backup);
assert.equal(record.measure, "on_time");
assert.equal(record.evidence?.city, city);
assert.equal(record.evidence?.start_date, day);
assert.equal(record.state, "measured", "The backup must read the day's data, not only its manifest");
console.log(`The backup read ${city} ${day} from storage and answered a question in ${seconds(started)} s.`);
