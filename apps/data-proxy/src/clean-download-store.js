import { formatRangeHeader, parseContentRange } from "./http-range.js";

const R2_ENDPOINT = /^(?:https:\/\/)?((?:[a-z0-9-]+\.)+r2\.cloudflarestorage\.com)\/?$/i;
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const SIGNING_ALGORITHM = "AWS4-HMAC-SHA256";
const SIGNING_REGION = "auto";
const SIGNING_SERVICE = "s3";
const HMAC_ALGO = { name: "HMAC", hash: "SHA-256" };
const encoder = new TextEncoder();

let cachedSigningKey;

function hex(bytes) {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function importHmacKey(bytes) {
  return crypto.subtle.importKey("raw", bytes, HMAC_ALGO, false, ["sign"]);
}

async function hmacBytes(keyBytes, message) {
  const cryptoKey = await importHmacKey(keyBytes);
  return crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(message));
}

function dailySigningKey(secretAccessKey, day, region = SIGNING_REGION, service = SIGNING_SERVICE) {
  if (
    cachedSigningKey?.day !== day ||
    cachedSigningKey.region !== region ||
    cachedSigningKey.service !== service ||
    cachedSigningKey.secretAccessKey !== secretAccessKey
  ) {
    const entry = {
      day,
      region,
      service,
      secretAccessKey,
      ready: (async () => {
        const dateKey = await hmacBytes(encoder.encode(`AWS4${secretAccessKey}`), day);
        const regionKey = await hmacBytes(dateKey, region);
        const serviceKey = await hmacBytes(regionKey, service);
        const signingKey = await hmacBytes(serviceKey, "aws4_request");
        return importHmacKey(signingKey);
      })().catch((error) => {
        if (cachedSigningKey === entry) cachedSigningKey = undefined;
        throw error;
      }),
    };
    cachedSigningKey = entry;
  }
  return cachedSigningKey.ready;
}

export class CleanObjectChanged extends Error {}

// Sign a bodyless S3 request with a fixed service and region. R2 paths have no query.
async function signedHeaders(url, method, headers, accessKeyId, secretAccessKey) {
  const timestamp = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = timestamp.slice(0, 8);
  const scope = `${day}/${SIGNING_REGION}/${SIGNING_SERVICE}/aws4_request`;
  headers.set("x-amz-content-sha256", EMPTY_SHA256);
  headers.set("x-amz-date", timestamp);

  // Headers iterates in lexical order. Host is signed using the URL's outgoing host.
  const canonicalHeaders = [["host", url.host], ...headers];
  const names = canonicalHeaders.map(([name]) => name).join(";");
  const request = [
    method, url.pathname, "", ...canonicalHeaders.map(([name, value]) => `${name}:${value}`),
    "", names, EMPTY_SHA256,
  ].join("\n");
  const digest = hex(await crypto.subtle.digest("SHA-256", encoder.encode(request)));
  const toSign = [SIGNING_ALGORITHM, timestamp, scope, digest].join("\n");
  const signingKey = await dailySigningKey(secretAccessKey, day);
  const signature = hex(await crypto.subtle.sign("HMAC", signingKey, encoder.encode(toSign)));
  headers.set("authorization",
    `${SIGNING_ALGORITHM} Credential=${accessKeyId}/${scope}, SignedHeaders=${names}, Signature=${signature}`,
  );
  return headers;
}

export function cleanStorage(env) {
  const accessKeyId = env.TRANSIT1_R2_READ_ACCESS_KEY_ID;
  const secretAccessKey = env.TRANSIT1_R2_READ_SECRET_ACCESS_KEY;
  const endpoint = R2_ENDPOINT.exec(env.TRANSIT1_R2_ENDPOINT ?? "");
  if (!accessKeyId || !secretAccessKey || !endpoint) return null;

  const root = `https://${endpoint[1]}/transit-clean/`;

  async function request(method, key, headers = new Headers(), signal) {
    const path = key.split("/").map(encodeURIComponent).join("/");
    const url = new URL(root + path);
    return fetch(url, {
      method,
      headers: await signedHeaders(url, method, headers, accessKeyId, secretAccessKey),
      // Use manual redirects so signed headers are never forwarded across hosts.
      redirect: "manual",
      cache: "no-store",
      signal,
    });
  }

  async function read(method, key, range, ifMatch) {
    const last = range ? range.offset + range.length - 1 : null;
    const headers = new Headers();
    if (range) headers.set("range", formatRangeHeader(range.offset, range.length));
    if (ifMatch) headers.set("if-match", ifMatch);
    const response = await request(method, key, headers);
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (response.status === 412 && ifMatch) {
      await response.body?.cancel();
      throw new CleanObjectChanged("Clean storage object changed");
    }

    const contentLength = response.headers.get("content-length");
    const length = contentLength === null ? NaN : Number(contentLength);
    const parsedRange = range ? parseContentRange(response.headers.get("content-range")) : null;
    const validRange = !range || (
      parsedRange !== null &&
      parsedRange.start === range.offset &&
      parsedRange.end === last &&
      length === range.length
    );
    const size = range ? parsedRange?.size : length;
    if (response.status !== (range ? 206 : 200) || !validRange || !Number.isSafeInteger(size) || size <= 0) {
      await response.body?.cancel();
      throw new Error("Invalid response from clean R2 storage");
    }

    return { size, etag: response.headers.get("etag"), body: response.body, json: () => response.json() };
  }

  return {
    request,
    get: (key, options) => read("GET", key, options?.range, options?.ifMatch),
    head: (key) => read("HEAD", key),
  };
}
