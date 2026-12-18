import { readdir, readFile, writeFile } from "node:fs/promises";
import { publicBasemapUrl } from "../src/basemap.ts";

export function buildPublicAssets(declarations, defaultCity) {
  const cities = [];
  const openDataCities = [];
  const retiredBasemaps = {};

  for (const [id, declaration] of declarations) {
    if (declaration.stage !== "public") continue;

    cities.push(id);
    if (declaration.licence?.review === "accepted" && Boolean(declaration.download_licence)) {
      openDataCities.push(id);
    }
    const legacy = declaration.map?.basemap_url;
    const target = publicBasemapUrl(id, legacy);
    if (target) retiredBasemaps[legacy.slice("/data".length)] = target;
  }

  if (!cities.includes(defaultCity)) throw new Error("Default city must be a public provider");
  return { cities, openDataCities, defaultCity, retiredBasemaps };
}

if (import.meta.main) {
  const directory = new URL("../../db/config/providers/", import.meta.url);
  const files = (await readdir(directory)).filter((name) => name.endsWith(".yaml")).sort();
  const declarations = await Promise.all(files.map(async (file) => [
    file.slice(0, -".yaml".length),
    Bun.YAML.parse(await readFile(new URL(file, directory), "utf8")),
  ]));
  const defaultCity = (await readFile(new URL("default-city.txt", directory), "utf8")).trim();
  await writeFile(new URL("../src/.generated-public-cities.json", import.meta.url),
    JSON.stringify(buildPublicAssets(declarations, defaultCity)));
}
