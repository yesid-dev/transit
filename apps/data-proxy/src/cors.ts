export type HeaderRecord = Record<string, string>;

const EXPOSED_DEFAULT = "Content-Range, Content-Length, Accept-Ranges, ETag, Date";

const CORS_HEADERS: HeaderRecord = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": EXPOSED_DEFAULT,
};

const PREFLIGHT_HEADERS: HeaderRecord = {
  ...CORS_HEADERS,
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "If-None-Match, If-Modified-Since, Range",
  "access-control-max-age": "86400",
};

export interface NoStoreOptions {
  status?: number;
  headers?: HeaderRecord;
  cors?: boolean;
}

export function exposedCorsHeaders(...extra: string[]): HeaderRecord {
  return {
    ...CORS_HEADERS,
    "access-control-expose-headers": [EXPOSED_DEFAULT, ...extra].join(", "),
  };
}

export function noStoreHeaders(
  headers: HeaderRecord = {},
  { cors = true }: { cors?: boolean } = {},
): HeaderRecord {
  return {
    ...(cors ? CORS_HEADERS : null),
    "cache-control": "no-store",
    ...headers,
  };
}

export function preflightResponse(headers: HeaderRecord = {}): Response {
  return new Response(null, {
    status: 204,
    headers: { ...PREFLIGHT_HEADERS, ...headers },
  });
}

export function noStoreResponse(
  body: BodyInit | null,
  { status = 200, headers = {}, cors = true }: NoStoreOptions = {},
): Response {
  return new Response(body, {
    status,
    headers: noStoreHeaders(headers, { cors }),
  });
}

export function noStoreJson(
  body: unknown,
  { status = 200, headers = {}, cors = true }: NoStoreOptions = {},
): Response {
  return Response.json(body, {
    status,
    headers: noStoreHeaders(headers, { cors }),
  });
}

export function jsonMessage(
  status: number,
  message: string,
  { headers = {}, cors = true }: { headers?: HeaderRecord; cors?: boolean } = {},
): Response {
  return noStoreJson({ message }, { status, headers, cors });
}
