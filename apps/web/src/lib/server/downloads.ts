import { z } from 'zod';
import {
	DOWNLOAD_DAY_REASONS,
	DOWNLOAD_DAY_STATUSES,
	type CityId,
	type DownloadDayListing,
	type DownloadLicence,
	type DownloadListedFile,
	type DownloadRangeListing,
	type LocalizedText,
} from '../../../../../contracts/v2.ts';
import { cityIdSchema } from '#lib/schemas/types.ts';
import { query } from './engine.ts';
import { cityQuestion, QUESTION_ORIGIN } from './engineQuestion.ts';
import { CITY_ID_SEGMENT } from '#lib/engine/cityId.ts';
import { addIsoDays } from '#lib/record/selection.ts';
import type { DateWindow } from '#lib/record/window.ts';

const bilingual = z.object({ en: z.string(), fr: z.string() }) satisfies z.ZodType<LocalizedText>;
const links = z.object({ en: z.url(), fr: z.url() }) satisfies z.ZodType<LocalizedText>;
const fileUrl = z
	.string()
	.regex(new RegExp(String.raw`^/v2/(?:${CITY_ID_SEGMENT})/download/[\d-]+/[\w.]+\?version=\d+$`))
	.transform((path) => new URL(path, QUESTION_ORIGIN).href);
const listedFile = z.object({
	name: z.string(),
	byte_size: z.int().positive(),
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
	url: fileUrl,
}) satisfies z.ZodType<DownloadListedFile>;
const downloadLicence = z.object({
	name: bilingual,
	checked_on: z.iso.date(),
	attribution: bilingual,
	url: links,
	changes: bilingual,
	non_endorsement: bilingual,
	limits: bilingual,
	contact: z.email(),
}) satisfies z.ZodType<DownloadLicence>;
const listing = z.object({
	city: cityIdSchema(),
	service_date: z.iso.date(),
	cleaning_version: z.string(),
	status: z.enum(DOWNLOAD_DAY_STATUSES),
	reason: z.enum(DOWNLOAD_DAY_REASONS).optional(),
	alerts_not_tracked: z.boolean(),
	files: z.array(listedFile),
	readme_url: fileUrl.nullable(),
	licence: downloadLicence,
}) satisfies z.ZodType<DownloadDayListing>;

export type DownloadListing = DownloadDayListing;

const rangeListing = z.object({
	city: cityIdSchema(),
	from: z.iso.date(),
	to: z.iso.date(),
	cleaning_version: z.string(),
	unavailable: z.boolean(),
	days: z.array(listing),
}) satisfies z.ZodType<DownloadRangeListing>;

const _exactDownloadListing: z.infer<typeof listing> = {} as DownloadDayListing;
const _exactDownloadRange: z.infer<typeof rangeListing> = {} as DownloadRangeListing;

export function getDownloadListing(city: CityId, date: string | null, visitorIp?: string | null) {
	return query(
		{
			...cityQuestion(city, '/download'),
			parameters: date ? { date } : {},
		},
		listing,
		visitorIp,
	);
}

export function getDownloadRange(city: CityId, window: DateWindow, visitorIp?: string | null) {
	return query(
		{
			...cityQuestion(city, '/download'),
			parameters: { from: window.from, to: window.to },
		},
		rangeListing,
		visitorIp,
	);
}

export function downloadWindow(period: DateWindow): DateWindow {
	return { from: period.from, to: period.to };
}

async function getDownloadWindowByDay(
	city: CityId,
	days: readonly string[],
	visitorIp?: string | null,
) {
	const results = await Promise.all(days.map((day) => getDownloadListing(city, day, visitorIp)));
	const listings = results.flatMap((result, i) =>
		result.kind === 'answer' &&
		!result.lastGood &&
		result.answer.city === city &&
		result.answer.service_date === days[i]
			? [result.answer]
			: [],
	);
	return {
		kind: results.every(({ kind }) => kind === 'busy' || kind === 'timeout')
			? ('busy' as const)
			: ('answer' as const),
		listings,
		unavailable: listings.length < days.length,
		busy: results.some(({ kind }) => kind === 'busy'),
	};
}

export async function getDownloadWindow(
	city: CityId,
	window: DateWindow,
	visitorIp?: string | null,
) {
	const days: string[] = [];
	for (let day = window.from; day <= window.to; day = addIsoDays(day, 1)) days.push(day);
	if (days.length <= 1) return getDownloadWindowByDay(city, days, visitorIp);

	const result = await getDownloadRange(city, window, visitorIp);
	if (result.kind === 'busy' || result.kind === 'timeout') {
		return { kind: 'busy' as const, listings: [], unavailable: true, busy: true };
	}
	if (result.kind === 'unreachable' && result.status === 400) {
		return getDownloadWindowByDay(city, days.slice(-31), visitorIp);
	}
	if (result.kind !== 'answer' || result.lastGood || result.answer.city !== city) {
		return { kind: 'answer' as const, listings: [], unavailable: true, busy: false };
	}
	const expected = new Set(days);
	const listings = result.answer.days.filter(
		(day) => day.city === city && expected.has(day.service_date),
	);
	return {
		kind: 'answer' as const,
		listings,
		unavailable: result.answer.unavailable || listings.length < days.length,
		busy: false,
	};
}
