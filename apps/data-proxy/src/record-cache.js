import { serviceDate } from "./question-params.js";

const DAY = 86_400_000;
const purgeKey = (city) => `purges/v1/${city}.json`;
const revisionPattern = /^[0-9a-f-]{36}$/i;

export function recordDays(from, to) {
  const start = serviceDate(from);
  const length = (serviceDate(to) - start) / DAY + 1;
  if (!(length >= 1 && length <= 400)) return [];
  return Array.from({ length }, (_, index) => new Date(start + index * DAY).toISOString().slice(0, 10));
}

export async function readPurgeState(bucket, city) {
  const object = await bucket.get(purgeKey(city));
  if (!object) return { days: {}, etag: null };
  const days = await object.json();
  if (!days || typeof days !== "object" || Array.isArray(days) ||
      Object.entries(days).some(([day, revision]) =>
        !Number.isFinite(serviceDate(day)) || typeof revision !== "string" || !revisionPattern.test(revision))) {
    throw new Error("Invalid cache purge state");
  }
  return { days, etag: object.etag };
}

export function receiptScope(from, to, receipts, purges) {
  const days = recordDays(from, to);
  if (!receipts && !days.some((day) => Object.hasOwn(purges, day))) return null;
  return JSON.stringify(days.map((day) => [receipts?.[day] ?? null, purges[day] ?? null]));
}

export async function hasEngineBearer(request, token) {
  const header = request.headers.get("authorization");
  if (!token || !header) return false;
  const encoder = new TextEncoder();
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("raw", encoder.encode(token), algorithm, false, ["sign", "verify"]);
  const expected = await crypto.subtle.sign(algorithm, key, encoder.encode(`Bearer ${token}`));
  return crypto.subtle.verify(algorithm, key, expected, encoder.encode(header));
}

export async function purgeRecord(request, env, publicCities) {
  const reply = (status, body, headers = {}) => Response.json(body, {
    status, headers: { "cache-control": "no-store", ...headers },
  });
  if (request.method !== "POST") return reply(405, { message: "use POST" }, { allow: "POST" });
  if (!await hasEngineBearer(request, env.TRANSIT1_ENGINE_ACCESS_TOKEN)) {
    return reply(401, { message: "unauthorized" });
  }
  const { searchParams: params } = new URL(request.url);
  const [city, from, to] = ["city", "from", "to"].map((name) => params.get(name));
  const days = from && to ? recordDays(from, to) : [];
  if (params.size !== 3 || !city || !publicCities?.has(city) || !days.length) {
    return reply(400, { message: "provide a public city and an ordered date range of at most 400 days" });
  }
  const bucket = env.QUESTION_ANSWERS;
  if (!bucket) return reply(503, { message: "shared answer cache unavailable" });
  const revision = crypto.randomUUID();
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const saved = await readPurgeState(bucket, city);
      const updated = { ...saved.days, ...Object.fromEntries(days.map((day) => [day, revision])) };
      const result = await bucket.put(purgeKey(city), JSON.stringify(updated), {
        onlyIf: saved.etag ? { etagMatches: saved.etag } : { etagDoesNotMatch: "*" },
        httpMetadata: { contentType: "application/json" },
      });
      if (result) return reply(200, { city, from, to, days: days.length, revision });
    }
    return reply(409, { message: "concurrent purge, try again" });
  } catch {
    return reply(503, { message: "shared answer cache unavailable" });
  }
}
