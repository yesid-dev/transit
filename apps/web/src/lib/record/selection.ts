import {
	validBlockId,
	validLineId,
	validVehicleId,
	type BlockId,
	type LineId,
	type VehicleId,
} from '../../../../../contracts/v2.ts';
import type { FleetSupplyStep } from '#lib/engine/questionCatalogue.ts';
import type { Locale } from '#lib/i18n/config.ts';
import { localizeHref } from '#lib/i18n/routing.ts';
import type { PublicCity } from '#lib/schemas/providers.ts';
import { foldSearchText } from '#lib/search/normalize.ts';
import type { BlocksSelector } from '#lib/server/engineQuestion.ts';
import { recordStart } from '#lib/site/frameState.ts';

const INVALID_SCHEDULE_ID_CHARS = /[^\S ]|\p{C}/u;

export function strictIsoDate(value: unknown): value is string {
	if (typeof value !== 'string') return false;
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (!match) return false;

	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	if (year === 0) return false;
	const candidate = new Date(0);
	candidate.setUTCHours(0, 0, 0, 0);
	candidate.setUTCFullYear(year, month - 1, day);
	return (
		candidate.getUTCFullYear() === year &&
		candidate.getUTCMonth() === month - 1 &&
		candidate.getUTCDate() === day
	);
}

export function addIsoDays(date: string, days: number): string {
	if (!strictIsoDate(date) || !Number.isInteger(days)) {
		throw new RangeError('addIsoDays requires a real ISO date and an integer day count');
	}

	const candidate = new Date(`${date}T00:00:00.000Z`);
	candidate.setUTCDate(candidate.getUTCDate() + days);
	return candidate.toISOString().slice(0, 10);
}

/** Shift a valid ISO date by `days`, returning null if the input is invalid or out of bounds. */
export function stepIsoDate(
	date: string | null | undefined,
	days: number,
	bounds?: { min?: string; max?: string },
): string | null {
	if (!strictIsoDate(date) || !Number.isInteger(days)) return null;
	const shifted = addIsoDays(date, days);
	if (bounds?.min && shifted < bounds.min) return null;
	if (bounds?.max && shifted > bounds.max) return null;
	return shifted;
}

export function isValidScheduleId(value: string | null | undefined): value is string {
	if (!value) return false;
	const trimmed = value.trim();
	return trimmed.length > 0 && trimmed.length <= 256 && !INVALID_SCHEDULE_ID_CHARS.test(trimmed);
}

export function resolveRecordDate(
	rawDate: string | null | undefined,
	provider: Pick<PublicCity, 'record_through'> | null | undefined,
): string | null {
	if (strictIsoDate(rawDate)) return rawDate;
	return strictIsoDate(provider?.record_through) ? provider.record_through : null;
}

export interface RecordToolContext {
	locale: Locale;
	city: string;
	origin?: string;
}

export function recordToolHref(
	path: string,
	{ locale, city, origin = 'https://transit.local' }: RecordToolContext,
	params: Readonly<Record<string, string | null | undefined>>,
): string {
	const target = new URL(localizeHref(path, locale, city), origin);
	for (const [key, value] of Object.entries(params)) {
		if (value) target.searchParams.set(key, value);
	}
	return `${target.pathname}${target.search}`;
}

export interface FleetSupplySelection {
	date: string | null;
	step: FleetSupplyStep;
}

export function readFleetSupplySelection(
	searchParams: URLSearchParams,
	provider: Pick<PublicCity, 'record_through'> | null | undefined,
): FleetSupplySelection {
	const date = resolveRecordDate(searchParams.get('date'), provider);
	const step: FleetSupplyStep = searchParams.get('step') === '15' ? 15 : 60;
	return { date, step };
}

export function fleetSupplyHref(
	selection: { date: string; step: FleetSupplyStep | `${FleetSupplyStep}` },
	context: RecordToolContext,
): string {
	const step = selection.step === 15 || selection.step === '15' ? '15' : undefined;
	return recordToolHref('/fleet-supply', context, { date: selection.date, step });
}

export type BlockLookupMode = 'line' | 'vehicle' | 'block';

export interface BlocksSelection {
	date: string | null;
	mode: BlockLookupMode;
	block: BlockId | null;
	vehicle: VehicleId | null;
	line: LineId | null;
	invalidSelector: boolean;
}

export function blocksSelector(
	selection: Pick<BlocksSelection, 'block' | 'vehicle' | 'line'>,
): BlocksSelector | null {
	if (selection.block) return { block: selection.block };
	if (selection.vehicle) return { vehicle: selection.vehicle };
	if (selection.line) return { line: selection.line };
	return null;
}

export function readBlocksSelection(
	searchParams: URLSearchParams,
	provider: Pick<PublicCity, 'record_through'> | null | undefined,
): BlocksSelection {
	const date = resolveRecordDate(searchParams.get('date'), provider);
	const rawBlock = searchParams.get('block')?.trim() || null;
	const rawVehicle = searchParams.get('vehicle')?.trim() || null;
	const rawLine = searchParams.get('line')?.trim() || null;

	if (rawBlock) {
		const valid = validBlockId(rawBlock);
		return {
			date,
			mode: 'block',
			block: valid ? rawBlock : null,
			vehicle: null,
			line: null,
			invalidSelector: !valid,
		};
	}
	if (rawVehicle) {
		const valid = validVehicleId(rawVehicle);
		return {
			date,
			mode: 'vehicle',
			block: null,
			vehicle: valid ? rawVehicle : null,
			line: null,
			invalidSelector: !valid,
		};
	}
	if (rawLine) {
		const valid = validLineId(rawLine);
		return {
			date,
			mode: 'line',
			block: null,
			vehicle: null,
			line: valid ? rawLine : null,
			invalidSelector: !valid,
		};
	}
	return { date, mode: 'line', block: null, vehicle: null, line: null, invalidSelector: false };
}

export function blocksHref(
	selection: {
		date: string;
		block?: string | null;
		vehicle?: string | null;
		line?: string | null;
	},
	context: RecordToolContext,
): string {
	const params: Record<string, string | null | undefined> = { date: selection.date };
	if (selection.block) params.block = selection.block;
	else if (selection.vehicle) params.vehicle = selection.vehicle;
	else if (selection.line) params.line = selection.line;
	return recordToolHref('/blocks', context, params);
}

export interface ScheduleDiffSelection {
	before: string | null;
	after: string | null;
	line: LineId | null;
	direction: '0' | '1' | null;
}

/**
 * Default comparison pair: latest closed service day against the same weekday 28 or 7 days earlier,
 * falling back to 1 day earlier when history is shorter, or null if fewer than two dates exist.
 */
export function defaultScheduleDiffDates(
	provider: Pick<PublicCity, 'record_from' | 'record_through'> | null | undefined,
): { before: string; after: string } | null {
	const after = provider?.record_through;
	if (!strictIsoDate(after)) return null;
	const floor = recordStart(provider);
	if (floor && floor >= after) return null;
	for (const offset of [28, 7, 1]) {
		const candidate = addIsoDays(after, -offset);
		if (!floor || candidate >= floor) return { before: candidate, after };
	}
	return floor && floor < after ? { before: floor, after } : null;
}

export function readScheduleDiffSelection(
	searchParams: URLSearchParams,
	provider: Pick<PublicCity, 'record_from' | 'record_through'> | null | undefined,
): ScheduleDiffSelection {
	const defaults = defaultScheduleDiffDates(provider);
	const rawBefore = searchParams.get('before');
	const rawAfter = searchParams.get('after');
	const before = strictIsoDate(rawBefore) ? rawBefore : (defaults?.before ?? null);
	const after = strictIsoDate(rawAfter) ? rawAfter : (defaults?.after ?? null);
	const rawLine = searchParams.get('line')?.trim() || null;
	const line = validLineId(rawLine) ? rawLine : null;
	const rawDirection = searchParams.get('direction');
	const direction = line && (rawDirection === '0' || rawDirection === '1') ? rawDirection : null;
	return { before, after, line, direction };
}

export function scheduleDiffHref(
	selection: {
		before: string;
		after: string;
		line?: string | null;
		direction?: 'all' | '0' | '1' | null;
	},
	context: RecordToolContext,
): string {
	const params: Record<string, string | null | undefined> = {
		before: selection.before,
		after: selection.after,
	};
	if (selection.line) {
		params.line = selection.line;
		if (selection.direction === '0' || selection.direction === '1') {
			params.direction = selection.direction;
		}
	}
	return recordToolHref('/schedule-changes', context, params);
}

export interface RouteChoice {
	id: string;
	short?: string | null;
	long?: string | null;
}

export interface RouteChoiceOption {
	value: string;
	label: string;
	glyph: string;
	search: string;
}

export function routeChoiceOptions(
	routes: readonly RouteChoice[],
	readName: (name: string, locale: Locale) => string,
	locale: Locale,
): RouteChoiceOption[] {
	return routes.map((route) => {
		const code = route.short?.trim() || route.id;
		const name = route.long ? readName(route.long, locale) : '';
		return {
			value: route.id,
			label: name && name !== code ? `${code} ${name}` : code,
			glyph: code,
			search: foldSearchText(`${route.id} ${code} ${name}`),
		};
	});
}
