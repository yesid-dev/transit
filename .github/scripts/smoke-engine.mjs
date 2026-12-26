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

/** Ask until the server answers: it may return 5xx while Cloudflare provisions the Container. */
async function answer(target, headers = {}) {
  const deadline = performance.now() + 300_000;
  let response;
  do {
    response = await fetch(target, {
      ...options,
      headers: { Authorization: `Bearer ${token}`, ...headers },
      signal: AbortSignal.timeout(60_000),
    }).catch((error) => {
      if (error.name !== "TimeoutError") throw error;
    });
    if (response && response.status < 500) break;
    await response?.body?.cancel();
    if (performance.now() >= deadline) break;
    await delay(2_000);
  } while (true);
  assert.equal(response?.status, 200, `${new URL(target).pathname} must answer`);
  return response;
}

async function checkCleanDay(headers) {
  const body = await (await answer(url, headers)).json();
  assert.equal(body.city, city);
  assert.equal(body.days?.length, 1, "Expected exactly one day in data health");
  assert.equal(body.days[0].service_date, day);
  assert.equal(body.days[0].status, "present", `Clean day ${city} ${day} must be present`);
}

let started = performance.now();
await checkCleanDay();
console.log(`Private access verified. ${city} ${day} present in ${seconds(started)} s including any provisioning retries.`);

// The backup Container answers visitors only while the VM is down, so ask it by name.
const backup = { "x-transit-ask-backup": "1" };
started = performance.now();
await (await answer(`${ENGINE_URL}/healthz`, backup)).body?.cancel();
console.log(`The backup answers after ${seconds(started)} s, its start included.`);
started = performance.now();
await checkCleanDay(backup);
await (await answer(`${ENGINE_URL}/measure?${query}&measure=on_time`, backup)).body?.cancel();
console.log(`The backup read ${city} ${day} from storage and answered a question in ${seconds(started)} s.`);
