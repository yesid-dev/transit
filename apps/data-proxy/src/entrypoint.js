import { WorkerEntrypoint } from "cloudflare:workers";
import { isDownloadPath, serveDownload } from "./downloads.js";
import { isOpenDataPath, serveOpenData } from "./open-data.js";
import { probeEngine, serveBoundQuestion } from "./questions.js";
import publicAssets from "./.generated-public-cities.json";
import worker from "./worker.js";

const publicCities = new Set(publicAssets.cities);
const retiredBasemaps = new Map(Object.entries(publicAssets.retiredBasemaps));

export default {
  fetch(request, env, ctx) {
    return worker.fetch(request, env, ctx, publicCities, retiredBasemaps, publicAssets.defaultCity);
  },
};

// Only a service binding can reach this named entrypoint.
export class Questions extends WorkerEntrypoint {
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/v2/health") {
      return probeEngine(this.env, request.signal);
    }
    if (isDownloadPath(pathname)) {
      return serveDownload(request, this.env, this.ctx, request.headers.get("x-transit-visitor-ip"));
    }
    if (isOpenDataPath(pathname)) {
      return serveOpenData(
        request,
        this.env,
        this.ctx,
        publicCities,
        request.headers.get("x-transit-visitor-ip"),
      );
    }
    return serveBoundQuestion(request, this.env, this.ctx, publicCities);
  }
}
