import { serveCleanBasemap } from "./basemap.ts";
import { exposedCorsHeaders, noStoreResponse, preflightResponse } from "./cors.ts";
import { isDownloadPath, serveDownload } from "./downloads.ts";
import { serveLiveKpis } from "./live-kpis.ts";
import { isOpenDataPath, serveOpenData } from "./open-data.ts";
import { serveQuestion, serveWarmQuestion, WARM_ROUTE_PREFIX } from "./questions.ts";
import { purgeRecord } from "./record-cache.ts";
import type { ProxyContext, ProxyEnv } from "./types.ts";

const DOWNLOADS = "https://transit.yesid.dev/download";

export default {
  async fetch(
    request: Request,
    env: ProxyEnv,
    ctx?: ProxyContext,
    publicCities?: Set<string>,
    retiredBasemaps?: Map<string, string>,
    defaultCity?: string,
  ): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/v2/admin/purge-record") return purgeRecord(request, env, publicCities);
    if (pathname.startsWith(WARM_ROUTE_PREFIX)) return serveWarmQuestion(request, env, ctx, publicCities);
    if (pathname === "/api/v1/kpis") return serveLiveKpis(request, env, ctx, publicCities, defaultCity);
    if (isDownloadPath(pathname)) return serveDownload(request, env, ctx);
    if (isOpenDataPath(pathname)) return serveOpenData(request, env, ctx, publicCities);
    const basemap = /^\/v2\/([a-z0-9][a-z0-9_-]{0,63})\/basemap\/([a-zA-Z0-9_-]+\.pmtiles)$/.exec(pathname);
    if (pathname.startsWith("/v2/") && !basemap) return serveQuestion(request, env, ctx, publicCities);

    const legacy = /^\/(?:data\/|api\/)?v1(?:\/|$)/;
    let legacyPath = pathname;
    try {
      legacyPath = decodeURIComponent(pathname);
    } catch {
      // A malformed suffix still belongs to its literal retirement namespace.
    }
    if (legacy.test(legacyPath)) {
      const bookmark = pathname.startsWith("/data/") ? pathname.slice("/data".length) : pathname;
      const tile = retiredBasemaps?.get(bookmark);
      if (tile && request.method === "OPTIONS") {
        return preflightResponse();
      }
      if (tile && (request.method === "GET" || request.method === "HEAD")) {
        return noStoreResponse(null, { status: 308, headers: { location: tile } });
      }
      return noStoreResponse(
        request.method === "HEAD" ? null : `This data endpoint has retired. Downloads: ${DOWNLOADS}\n`,
        { status: 410, headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    if (request.method === "OPTIONS") {
      return preflightResponse();
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return noStoreResponse(null, { status: 405, headers: { allow: "GET, HEAD, OPTIONS" } });
    }
    if (basemap) {
      const [, city, file] = basemap;
      if (!publicCities?.has(city)) return noStoreResponse(null, { status: 404 });
      let response: Response | null;
      try {
        response = await serveCleanBasemap(request, env, city, file);
      } catch {
        request.signal.throwIfAborted();
        return noStoreResponse(null, {
          status: 503,
          headers: { ...exposedCorsHeaders("Retry-After"), "retry-after": "30" },
        });
      }
      if (!response) return noStoreResponse(null, { status: 404 });
      for (const [name, value] of Object.entries(exposedCorsHeaders("X-Transit-Source"))) {
        response.headers.set(name, value);
      }
      response.headers.set("x-transit-source", "clean");
      return response;
    }

    return noStoreResponse(null, { status: 404 });
  },
};
