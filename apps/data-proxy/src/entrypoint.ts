import { WorkerEntrypoint } from "cloudflare:workers";
import { isDownloadPath, serveDownload } from "./downloads.ts";
import { isOpenDataPath, serveOpenData } from "./open-data.ts";
import { probeEngine, serveBoundQuestion } from "./questions.ts";
import publicAssets from "./.generated-public-cities.json";
import worker from "./worker.ts";

const publicCities = new Set<string>(publicAssets.cities);
const retiredBasemaps = new Map<string, string>(Object.entries(publicAssets.retiredBasemaps));

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return worker.fetch(request, env, ctx, publicCities, retiredBasemaps, publicAssets.defaultCity);
  },
};

// Only a service binding can reach this named entrypoint.
export class Questions extends WorkerEntrypoint<Env> {
  fetch(request: Request): Promise<Response> {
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
