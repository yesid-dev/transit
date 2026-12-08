import type { Locale } from '#lib/i18n/index.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import type { V1Context } from '#lib/live/boot.ts';
import { OCCUPANCY_LABELS, SEVERITY_LABELS, STATUS_LABELS } from '#lib/providers/enumLabels.ts';
import { ManifestSchema } from '#lib/schemas/manifest.ts';
import type { PublicCity } from '#lib/schemas/providers.ts';
import { QUESTION_ORIGIN } from '#lib/server/engineQuestion.ts';

const BASEMAP_PATH = /^\/v2\/([^/]+)\/basemap\/[a-zA-Z0-9_-]+\.pmtiles$/;

function trustedBasemapUrl(
	raw: string | null | undefined,
	cityId: string,
	allowedOrigin: string,
): string | null {
	if (!raw) return null;
	// A local preview gateway serves the tile path from the page's own origin.
	if (raw.startsWith('/') && !raw.startsWith('//')) {
		const match = BASEMAP_PATH.exec(raw);
		return match?.[1] === cityId ? match[0] : null;
	}
	try {
		const expected = new URL(allowedOrigin);
		if (expected.protocol !== 'https:' || expected.username || expected.password) return null;
		const parsed = new URL(raw);
		if (
			parsed.origin !== expected.origin ||
			parsed.username ||
			parsed.password ||
			parsed.search ||
			parsed.hash
		)
			return null;
		const match = BASEMAP_PATH.exec(parsed.pathname);
		return match?.[1] === cityId ? `${expected.origin}${match[0]}` : null;
	} catch {
		return null;
	}
}

export function captureContext(
	provider: PublicCity,
	lang: Locale,
	schedule: ScheduleEdition | null,
	dataOrigin = QUESTION_ORIGIN,
): V1Context {
	const entries = (prefix: string, values: Record<string, string>) =>
		Object.entries(values).map(([key, value]) => [`${prefix}.${key}`, value]);
	const labels = Object.fromEntries([
		...entries('status', STATUS_LABELS[lang]),
		...entries('severity', SEVERITY_LABELS[lang]),
		...entries('occupancy', OCCUPANCY_LABELS[lang]),
	]);
	// The public proxy names its own origin (production or staging); a local preview gateway
	// serves the same path from the page's origin.
	const basemap = trustedBasemapUrl(provider.basemap_v2_url, provider.id, dataOrigin);
	const position = provider.inputs.vehicle_positions === true;
	return {
		lang,
		provider,
		labels,
		manifest: ManifestSchema.parse({
			provider: provider.id,
			display_name: provider.labels[lang].operator,
			city: provider.labels[lang].city,
			tz: provider.timezone,
			bbox: provider.bounds ?? provider.fit_bounds ?? [],
			attribution: provider.attribution ?? '',
			basemap,
			dataset_version: schedule?.date ?? 'unavailable',
			labels,
			files: {
				live: {
					generated_utc: '1970-01-01T00:00:00Z',
					ttl_s: 20,
					source_lag_s: provider.live_source_lag_seconds ?? 0,
				},
				static: { generated_utc: schedule ? `${schedule.date}T00:00:00Z` : null },
			},
			surfaces: [],
			capabilities: {
				live_map: position ? 'enabled' : 'unavailable',
				network_health: position ? 'enabled' : 'unavailable',
				lookups: schedule ? 'enabled' : 'unavailable',
				reliability: 'enabled',
				accountability:
					provider.inputs.i3_alerts || provider.inputs.service_alerts ? 'enabled' : 'unavailable',
				data_trust: 'enabled',
			},
		}),
	};
}
