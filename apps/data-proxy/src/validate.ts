import type {
  LocalizedText,
  ProviderDownloadLicence,
  PublicCityCatalog,
  PublicCityProvider,
  StretchReceipts,
} from "./types.ts";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isRecord(value)) return false;
  for (const entry of Object.values(value)) {
    if (typeof entry !== "string") return false;
  }
  return true;
}

function isLocalizedText(value: unknown): value is LocalizedText {
  return isRecord(value) && typeof value.en === "string" && typeof value.fr === "string";
}

function isProviderDownloadLicence(value: unknown): value is ProviderDownloadLicence {
  return (
    isRecord(value) &&
    typeof value.checked_on === "string" &&
    (value.source_date_required === undefined || typeof value.source_date_required === "boolean") &&
    isLocalizedText(value.name) &&
    isLocalizedText(value.attribution) &&
    isLocalizedText(value.url) &&
    isLocalizedText(value.limits) &&
    isLocalizedText(value.non_endorsement) &&
    isLocalizedText(value.source)
  );
}

function parseStretchReceipts(value: unknown): StretchReceipts | undefined {
  if (!isRecord(value)) return undefined;
  if (!isStringRecord(value.days) || !isStringRecord(value.months)) return undefined;
  return { days: value.days, months: value.months };
}

function parseProvider(value: unknown): PublicCityProvider | null {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.timezone !== "string") {
    return null;
  }
  const provider: PublicCityProvider = {
    ...value,
    id: value.id,
    timezone: value.timezone,
  };
  if (value.basemap_url !== undefined) {
    provider.basemap_url = typeof value.basemap_url === "string" || value.basemap_url === null
      ? value.basemap_url
      : null;
  }
  if (value.basemap_v2_url !== undefined) {
    provider.basemap_v2_url = typeof value.basemap_v2_url === "string" || value.basemap_v2_url === null
      ? value.basemap_v2_url
      : null;
  }
  if (value.record_through !== undefined) {
    provider.record_through = typeof value.record_through === "string" || value.record_through === null
      ? value.record_through
      : null;
  }
  if (value.record_receipts !== undefined) {
    provider.record_receipts = isStringRecord(value.record_receipts) ? value.record_receipts : undefined;
  }
  if (value.stretch_receipts !== undefined) {
    provider.stretch_receipts = parseStretchReceipts(value.stretch_receipts);
  }
  if (value.download_licence !== undefined) {
    provider.download_licence = value.download_licence === null
      ? null
      : isProviderDownloadLicence(value.download_licence)
        ? value.download_licence
        : undefined;
  }
  if (value.inputs !== undefined) {
    if (isRecord(value.inputs)) {
      provider.inputs = {
        ...value.inputs,
        ...(typeof value.inputs.i3_alerts === "boolean" ? { i3_alerts: value.inputs.i3_alerts } : {}),
        ...(typeof value.inputs.service_alerts === "boolean" ? { service_alerts: value.inputs.service_alerts } : {}),
      };
    } else {
      provider.inputs = undefined;
    }
  }
  return provider;
}

/**
 * Parse and validate the fields of `/v2/cities` that the proxy reads, preserving passthrough
 * properties so `/v2/cities` forwards the full catalog unchanged.
 */
export function parsePublicCityCatalog(raw: string): PublicCityCatalog | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.providers)) return null;
  const providers: PublicCityProvider[] = [];
  for (const entry of parsed.providers) {
    const provider = parseProvider(entry);
    if (!provider) return null;
    providers.push(provider);
  }
  if (
    parsed.cleaning_version !== undefined &&
    typeof parsed.cleaning_version !== "string" &&
    typeof parsed.cleaning_version !== "number"
  ) {
    return null;
  }
  if (parsed.answer_revision !== undefined && typeof parsed.answer_revision !== "string") {
    return null;
  }
  if (parsed.default_provider !== undefined && typeof parsed.default_provider !== "string") {
    return null;
  }
  if (parsed.record_receipts_revision !== undefined && typeof parsed.record_receipts_revision !== "string") {
    return null;
  }
  return {
    ...parsed,
    ...(parsed.cleaning_version !== undefined ? { cleaning_version: parsed.cleaning_version } : {}),
    ...(parsed.answer_revision !== undefined ? { answer_revision: parsed.answer_revision } : {}),
    ...(parsed.default_provider !== undefined ? { default_provider: parsed.default_provider } : {}),
    ...(parsed.record_receipts_revision !== undefined
      ? { record_receipts_revision: parsed.record_receipts_revision }
      : {}),
    providers,
  };
}
