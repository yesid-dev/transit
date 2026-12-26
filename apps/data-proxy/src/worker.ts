import { serveCleanBasemap } from "./basemap.ts";
import type { ProxyContext } from "./context.ts";
import { exposedCorsHeaders, noStoreResponse, preflightResponse } from "./cors.ts";
import { isDownloadPath, serveDownload } from "./downloads.ts";
import { isTimeoutError, tagFailureReason } from "./failure-reason.ts";
import { serveLiveKpis } from "./live-kpis.ts";
import { isOpenDataPath, serveOpenData } from "./open-data.ts";
import { CITY_ID_SEGMENT } from "./question-catalogue.ts";
import { serveQuestion, serveWarmQuestion, WARM_ROUTE_PREFIX } from "./questions.ts";
import { purgeRecord } from "./record-cache.ts";
import { serveAdminUsage } from "./usage.ts";

const DOWNLOADS = "https://transitstats.ca/download";
const BASEMAP_PATH = new RegExp(
  String.raw`^/v2/(${CITY_ID_SEGMENT})/basemap/([a-zA-Z0-9_-]+\.pmtiles)$`,
);

export default {
  async fetch(request: Request, ctx: ProxyContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/v2/admin/usage") return serveAdminUsage(request, ctx);
    if (pathname === "/v2/admin/purge-record") return purgeRecord(request, ctx);
    if (pathname.startsWith(WARM_ROUTE_PREFIX)) return serveWarmQuestion(request, ctx);
    if (pathname === "/api/v1/kpis") return serveLiveKpis(request, ctx);
    if (isDownloadPath(pathname)) return serveDownload(request, ctx);
    if (isOpenDataPath(pathname)) return serveOpenData(request, ctx);
    const basemap = BASEMAP_PATH.exec(pathname);
    if (pathname.startsWith("/v2/") && !basemap) return serveQuestion(request, ctx);

    const legacy = /^\/(?:data\/|api\/)?v1(?:\/|$)/;
    let legacyPath = pathname;
    try {
      legacyPath = decodeURIComponent(pathname);
    } catch {
      // A malformed suffix still belongs to its literal retirement namespace.
    }
    if (legacy.test(legacyPath)) {
      const bookmark = pathname.startsWith("/data/") ? pathname.slice("/data".length) : pathname;
      const tile = ctx.retiredBasemaps.get(bookmark);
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
      const city = basemap[1];
      const file = basemap[2];
      if (!city || !file || !ctx.publicCities.has(city)) return noStoreResponse(null, { status: 404 });
      let response: Response | null;
      try {
        response = await serveCleanBasemap(request, ctx, city, file);
      } catch (error) {
        request.signal.throwIfAborted();
        return tagFailureReason(
          noStoreResponse(null, {
            status: 503,
            headers: { ...exposedCorsHeaders("Retry-After"), "retry-after": "30" },
          }),
          isTimeoutError(error) ? "timeout" : "storage",
        );
      }
      if (!response) return noStoreResponse(null, { status: 404 });
      for (const [name, value] of Object.entries(exposedCorsHeaders("X-Transit-Source", "X-Transit-Cache"))) {
        response.headers.set(name, value);
      }
      response.headers.set("x-transit-source", "clean");
      return response;
    }

    return noStoreResponse(null, { status: 404 });
  },
};
