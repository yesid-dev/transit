import type { DownloadFileEntry, DownloadLicence, LocalizedText, PublicCityProvider } from "../../../contracts/v2.ts";
import { serviceDate } from "./question-params.ts";

export type { DownloadFileEntry, DownloadLicence } from "../../../contracts/v2.ts";

/** The product's public name, always in lower case, in English and French. */
const PRODUCT_NAME = "transitstats.ca";
const LANGUAGES = ["en", "fr"] as const;
const LICENCE_FIELDS = ["name", "attribution", "url", "limits", "non_endorsement", "source"] as const;

export function renderDownloadLicence(
  licence: DownloadLicence,
  requiresDate: boolean | undefined,
  sourceDate: string | undefined,
): DownloadLicence {
  if (requiresDate !== true) return licence;
  const known = typeof sourceDate === "string" && Number.isFinite(serviceDate(sourceDate));
  return {
    ...licence,
    attribution: {
      en: licence.attribution.en.replace("{source_date}", known ? sourceDate : "unknown"),
      fr: licence.attribution.fr.replace("{source_date}", known ? sourceDate : "inconnue"),
    },
  };
}

export function downloadLicence(provider: PublicCityProvider, date: string): DownloadLicence | null {
  const licence = provider.download_licence;
  if (!licence || !/^\d{4}-\d{2}-\d{2}$/.test(licence.checked_on) ||
      !LICENCE_FIELDS.every((field) => LANGUAGES.every(
        (lang) => typeof licence[field]?.[lang] === "string" && licence[field][lang].trim(),
      ))) return null;
  const { en, fr } = licence.source;
  const localized = ({ en: enText, fr: frText }: LocalizedText): LocalizedText => ({ en: enText, fr: frText });
  return {
    checked_on: licence.checked_on,
    contact: "contact@yesid.dev",
    non_endorsement: localized(licence.non_endorsement),
    name: localized(licence.name),
    attribution: localized(licence.attribution),
    url: localized(licence.url),
    limits: localized(licence.limits),
    changes: {
      en: `${PRODUCT_NAME} cleaned and derived these tables from ${en} feeds for the ${date} service day. The data was modified and is unofficial.`,
      fr: `${PRODUCT_NAME} a nettoyé et dérivé ces tables à partir des flux ${fr} pour la journée de service du ${date}. Les données ont été modifiées et sont non officielles.`,
    },
  };
}

export function downloadReadme(
  licence: DownloadLicence,
  date: string,
  version: string,
  files: DownloadFileEntry[],
): string {
  return [
    `${PRODUCT_NAME} | ${date} | Cleaning version / Version du nettoyage ${version}`,
    ...LANGUAGES.map((lang) => [
      licence.attribution[lang], licence.url[lang], licence.changes[lang],
      licence.non_endorsement[lang], licence.limits[lang],
      `${licence.name[lang]} | ${lang === "en" ? "Licence checked" : "Licence vérifiée le"} ${licence.checked_on}`,
      `${lang === "en" ? "Removal requests" : "Demandes de retrait"} | ${licence.contact}`,
    ].join("\n")),
    ["File / Fichier | Bytes / Octets | SHA-256", ...files.map(
      ({ name, byte_size, sha256 }) => `${name} | ${byte_size} | ${sha256}`,
    )].join("\n"),
  ].join("\n\n") + "\n";
}
