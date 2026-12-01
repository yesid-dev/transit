const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "Content-Range, Content-Length, Accept-Ranges, ETag, Date",
};

const PREFLIGHT_HEADERS = {
  ...CORS_HEADERS,
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "If-None-Match, If-Modified-Since, Range",
  "access-control-max-age": "86400",
};

export function exposedCorsHeaders(...extra) {
  return {
    ...CORS_HEADERS,
    "access-control-expose-headers": [CORS_HEADERS["access-control-expose-headers"], ...extra].join(", "),
  };
}

export function noStoreHeaders(headers = {}, { cors = true } = {}) {
  return {
    ...(cors ? CORS_HEADERS : null),
    "cache-control": "no-store",
    ...headers,
  };
}

export function preflightResponse(headers = {}) {
  return new Response(null, {
    status: 204,
    headers: { ...PREFLIGHT_HEADERS, ...headers },
  });
}

export function noStoreResponse(body, { status = 200, headers = {}, cors = true } = {}) {
  return new Response(body, {
    status,
    headers: noStoreHeaders(headers, { cors }),
  });
}

export function noStoreJson(body, { status = 200, headers = {}, cors = true } = {}) {
  return Response.json(body, {
    status,
    headers: noStoreHeaders(headers, { cors }),
  });
}

export function jsonMessage(status, message, { headers = {}, cors = true } = {}) {
  return noStoreJson({ message }, { status, headers, cors });
}
