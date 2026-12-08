import { z } from 'zod';
import type {
	CityCatalog,
	CityId,
	LineId,
	LocalizedText,
	NameSeparators,
	PublicCity,
	PublicCityDownloadLicence,
	PublicProvider,
} from '../../../../../contracts/v2.ts';
import { CITY_ID } from '../engine/cityId.ts';
import { cityIdSchema, lineIdSchema, payloadEnvelopeFields } from './types';

export type { CityCatalog, CityId, LineId, NameSeparators, PublicCity, PublicProvider };

const bilingual = z.object({ en: z.string(), fr: z.string() }) satisfies z.ZodType<LocalizedText>;
const providerId = cityIdSchema(z.string().regex(CITY_ID));
const label = z.object({
	city: z.string().min(1),
	operator: z.string().min(1),
	// French only (declarations refuse it in English): the city after a noun, with its preposition
	// and article ("du Grand Montréal"). Optional: an Engine released before the field omits it.
	city_of: z.string().min(1).optional(),
});
const nameLanguage = z.enum(['en', 'fr']);
const nameSeparator = z.string().regex(/^\S+$/u);
const nameSeparators = z
	.object({
		ends: nameSeparator,
		languages: nameSeparator.optional(),
		language_order: z.tuple([nameLanguage, nameLanguage]).optional(),
	})
	.refine(({ ends, languages, language_order }) => {
		if ((languages === undefined) !== (language_order === undefined)) return false;
		if (languages === undefined || language_order === undefined) return true;
		return ends !== languages && language_order[0] !== language_order[1];
	}) satisfies z.ZodType<NameSeparators>;
const bounds = z
	.tuple([z.number(), z.number(), z.number(), z.number()])
	.refine(
		([west, south, east, north]) =>
			-180 <= west && west < east && east <= 180 && -90 <= south && south < north && north <= 90,
	);

export const PublicProviderSchema = z.object({
	id: providerId,
	labels: z.object({ en: label, fr: label }),
	fit_bounds: bounds.nullable().optional(),
	max_bounds: bounds.nullable().optional(),
	geocode_context: z.string().nullable().optional(),
	posters_url: z.string().nullable().optional(),
	alert_links: z.object({ en: z.url().optional(), fr: z.url().optional() }),
	inputs: z.record(z.string(), z.boolean()),
}) satisfies z.ZodType<PublicProvider>;

const publicCityDownloadLicence = z.object({
	checked_on: z.iso.date().optional(),
	source_date_required: z.boolean().optional(),
	attribution: bilingual,
	name: bilingual.optional(),
	url: z.object({ en: z.url(), fr: z.url() }).optional(),
	limits: bilingual.optional(),
	non_endorsement: bilingual.optional(),
	source: bilingual.optional(),
}) satisfies z.ZodType<PublicCityDownloadLicence>;

export const PublicCitySchema = PublicProviderSchema.extend({
	name_separators: nameSeparators.optional(),
	timezone: z.string().min(1),
	record_through: z.iso.date().nullable().optional(),
	bounds: bounds.nullable(),
	basemap_v2_url: z.string().nullable().optional(),
	attribution: z.string().nullable().optional(),
	download_licence: publicCityDownloadLicence.nullable().optional(),
	live_source_lag_seconds: z.int().nonnegative().optional(),
	/** Declared capture spacing after which a missing reading counts as a gap. */
	max_gap_seconds: z.int().positive().optional(),
	/** Vehicle position fields the agency explicitly omits from its GTFS-RT feed. */
	unpublished_vehicle_fields: z.array(z.string().min(1)).optional(),
	/** Declared first day of the city's record. */
	record_from: z.iso.date().nullable().optional(),
	lines_without_live_data: z.array(
		z.object({
			route_types: z.array(z.int()),
			route_ids: z.array(lineIdSchema()),
			// The agency's own words for the gap; older catalogs omit them.
			labels: z
				.object({
					en: z.object({ short: z.string(), long: z.string() }),
					fr: z.object({ short: z.string(), long: z.string() }),
				})
				.partial()
				.optional(),
		}),
	),
}) satisfies z.ZodType<PublicCity>;

export const PublicProviderCatalogSchema = z
	.object({
		...payloadEnvelopeFields(),
		schema_version: z.literal(1).default(1),
		generated_utc: z.iso.datetime(),
		default_provider: providerId,
		providers: z.array(PublicProviderSchema).min(1),
	})
	.refine(({ default_provider, providers }) => {
		const ids = new Set(providers.map(({ id }) => id));
		return ids.size === providers.length && ids.has(default_provider);
	}, 'Catalog providers must be unique and include the default');
export const CityCatalogSchema = z
	.object({
		default_provider: providerId,
		providers: z.array(PublicCitySchema).min(1),
		cleaning_version: z.int().nonnegative().optional(),
	})
	.refine(({ default_provider, providers }) => {
		const ids = new Set(providers.map(({ id }) => id));
		return ids.size === providers.length && ids.has(default_provider);
	}, 'Catalog providers must be unique and include the default') satisfies z.ZodType<CityCatalog>;

const _exactPublicProvider: z.infer<typeof PublicProviderSchema> = {} as PublicProvider;
const _exactPublicCity: z.infer<typeof PublicCitySchema> = {} as PublicCity;
const _exactCityCatalog: z.infer<typeof CityCatalogSchema> = {} as CityCatalog;

export type PublicProviderCatalog = z.infer<typeof PublicProviderCatalogSchema>;
