import { intl, type Locale } from '#lib/i18n/index.ts';
import type { PublicCity } from '#lib/schemas/providers.ts';
import type { ScheduleDiff } from '#lib/server/engine.ts';
import { choose, tally } from '#lib/features/record/recordText.ts';
import { recordStart } from '#lib/site/frameState.ts';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

export function isIsoDate(value: string | null | undefined): value is string {
	if (!value || !ISO_DATE.test(value)) return false;
	const parsed = Date.parse(`${value}T00:00:00Z`);
	return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

export function shiftIsoDate(day: string, days: number): string {
	const parsed = Date.parse(`${day}T00:00:00Z`);
	return new Date(parsed + days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Default comparison pair: latest closed service day against the same weekday 28 or 7 days earlier,
 * falling back to 1 day earlier when history is shorter, or null if fewer than two dates exist.
 */
export function defaultScheduleDiffDates(
	provider: Pick<PublicCity, 'record_from' | 'record_through'> | null | undefined,
): { before: string; after: string } | null {
	const after = provider?.record_through;
	if (!isIsoDate(after)) return null;
	const floor = recordStart(provider);
	if (floor && floor >= after) return null;
	for (const offset of [28, 7, 1]) {
		const candidate = shiftIsoDate(after, -offset);
		if (!floor || candidate >= floor) return { before: candidate, after };
	}
	return floor && floor < after ? { before: floor, after } : null;
}

export function parseScheduleDiffQuery(
	searchParams: URLSearchParams,
	provider: Pick<PublicCity, 'record_from' | 'record_through'> | null | undefined,
): {
	before: string | null;
	after: string | null;
	line: string | null;
	direction: '0' | '1' | null;
} {
	const defaults = defaultScheduleDiffDates(provider);
	const rawBefore = searchParams.get('before');
	const rawAfter = searchParams.get('after');
	const before = isIsoDate(rawBefore) ? rawBefore : (defaults?.before ?? null);
	const after = isIsoDate(rawAfter) ? rawAfter : (defaults?.after ?? null);
	const rawLine = searchParams.get('line')?.trim() || null;
	const rawDirection = searchParams.get('direction');
	const direction = rawLine && (rawDirection === '0' || rawDirection === '1') ? rawDirection : null;
	return { before, after, line: rawLine, direction };
}

export function scheduleDiffStatusLabel(
	status: ScheduleDiff['lines'][number]['status'],
	locale: Locale,
): string {
	const labels: Record<typeof status, [string, string]> = {
		added: ['Added', 'Ajouté'],
		removed: ['Removed', 'Supprimé'],
		increased: ['More trips', 'En hausse'],
		decreased: ['Fewer trips', 'En baisse'],
		unchanged: ['Unchanged', 'Inchangé'],
	};
	return choose(locale, ...labels[status]);
}

export function scheduleDiffDayType(
	dayType: ScheduleDiff['before_day']['day_type'],
	locale: Locale,
): string {
	const labels: Record<typeof dayType, [string, string]> = {
		weekday: ['Weekday', 'Semaine'],
		saturday: ['Saturday', 'Samedi'],
		sunday: ['Sunday', 'Dimanche'],
	};
	return choose(locale, ...labels[dayType]);
}

export function formatSignedInt(value: number, locale: Locale): string {
	if (value === 0) return '0';
	return intl.number(locale, { maximumFractionDigits: 0, signDisplay: 'exceptZero' }).format(value);
}

export function formatSignedHours(value: number | null, locale: Locale): string {
	if (value === null) return choose(locale, 'Unknown', 'Inconnu');
	if (Math.abs(value) < 0.05) return choose(locale, '0 h', '0\u00a0h');
	const formatted = intl
		.number(locale, {
			minimumFractionDigits: 1,
			maximumFractionDigits: 1,
			signDisplay: 'exceptZero',
		})
		.format(value);
	return choose(locale, `${formatted} h`, `${formatted}\u00a0h`);
}

export function formatHours(value: number | null, locale: Locale): string {
	if (value === null) return choose(locale, 'Unknown', 'Inconnu');
	const formatted = intl
		.number(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 })
		.format(value);
	return choose(locale, `${formatted} h`, `${formatted}\u00a0h`);
}

export function formatFrequencyPerHour(value: number, locale: Locale): string {
	const formatted = intl
		.number(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 })
		.format(value);
	return choose(locale, `${formatted}/h`, `${formatted}/h`);
}

export function formatGapMinutes(seconds: number | null, count: number, locale: Locale): string {
	if (count <= 0) return choose(locale, 'Not scheduled', 'Non prévu');
	if (seconds === null) return choose(locale, 'First departure', 'Premier départ');
	const minutes = Math.round((seconds / 60) * 10) / 10;
	const formatted = intl.number(locale, { maximumFractionDigits: 1 }).format(minutes);
	return choose(locale, `${formatted} min`, `${formatted}\u00a0min`);
}

export function formatEditionNotice(answer: ScheduleDiff, locale: Locale): string {
	if (answer.same_schedule_edition === null) return '';
	const sameDayType = answer.before_day.day_type === answer.after_day.day_type;
	if (answer.same_schedule_edition) {
		return sameDayType
			? choose(
					locale,
					'Both dates use the exact same published GTFS timetable edition and day type.',
					'Les deux dates utilisent exactement la même édition d’horaire GTFS et le même type de jour.',
				)
			: choose(
					locale,
					'Both dates use the same GTFS timetable edition; differences reflect different day types.',
					'Les deux dates utilisent la même édition d’horaire GTFS\u202f; les écarts reflètent des types de jour différents.',
				);
	}
	return sameDayType
		? choose(
				locale,
				'Different published GTFS timetable editions on the same day type.',
				'Éditions d’horaire GTFS différentes pour le même type de jour.',
			)
		: choose(
				locale,
				'Different GTFS timetable editions and different day types.',
				'Éditions d’horaire GTFS différentes et types de jour différents.',
			);
}

const DAY_REASON_COPY: Record<string, [string, string]> = {
	no_manifest: ['not built yet', 'pas encore construit'],
	invalid_manifest: ['receipt unreadable', 'reçu illisible'],
	file_missing: ['schedule file missing', 'fichier d’horaire manquant'],
	size_mismatch: ['schedule file incomplete', 'fichier d’horaire incomplet'],
	no_raw_captures: ['no raw capture archive', 'aucune archive de capture'],
	no_schedule_edition: ['no GTFS timetable archived', 'aucun horaire GTFS archivé'],
	schedule_archive_unreadable: ['GTFS timetable unreadable', 'horaire GTFS illisible'],
};

export function formatDayReceiptStatus(day: ScheduleDiff['before_day'], locale: Locale): string {
	const dayType = scheduleDiffDayType(day.day_type, locale);
	if (day.status === 'present') {
		return choose(
			locale,
			`${day.service_date} (${dayType}): timetable present`,
			`${day.service_date} (${dayType})\u00a0: horaire présent`,
		);
	}
	const reasonPair = day.reason ? DAY_REASON_COPY[day.reason] : undefined;
	const detail = reasonPair
		? choose(locale, ...reasonPair)
		: day.status === 'missing'
			? choose(locale, 'not built yet', 'pas encore construit')
			: day.status === 'incomplete'
				? choose(locale, 'incomplete build', 'construction incomplète')
				: choose(locale, 'not measured', 'non mesuré');
	return choose(
		locale,
		`${day.service_date} (${dayType}): ${detail}`,
		`${day.service_date} (${dayType})\u00a0: ${detail}`,
	);
}

export function formatTripsDeltaPct(pct: number | null, locale: Locale): string | null {
	if (pct === null) return null;
	return intl
		.number(locale, {
			style: 'percent',
			maximumFractionDigits: 1,
			signDisplay: 'exceptZero',
		})
		.format(pct);
}

export function formatCountSummary(before: number, after: number, locale: Locale): string {
	return `${tally(before, locale)} -> ${tally(after, locale)}`;
}
