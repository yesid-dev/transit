import { intl, type Locale } from '#lib/i18n/index.ts';
import type { PublicCity } from '#lib/schemas/providers.ts';
import type { BlockShifts } from '#lib/server/engine.ts';
import { choose } from '#lib/features/record/recordText.ts';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const INVALID_ID_CHARS = /[^\S ]|\p{C}/u;

export type BlockLookupMode = 'line' | 'vehicle' | 'block';

export function isValidScheduleId(value: string | null | undefined): value is string {
	if (!value) return false;
	const trimmed = value.trim();
	return trimmed.length > 0 && trimmed.length <= 256 && !INVALID_ID_CHARS.test(trimmed);
}

export function isIsoDate(value: string | null | undefined): value is string {
	if (!value || !ISO_DATE.test(value)) return false;
	const parsed = Date.parse(`${value}T00:00:00Z`);
	return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

export function shiftIsoDate(day: string, days: number): string {
	const parsed = Date.parse(`${day}T00:00:00Z`);
	return new Date(parsed + days * DAY_MS).toISOString().slice(0, 10);
}

export function parseBlocksQuery(
	searchParams: URLSearchParams,
	provider: Pick<PublicCity, 'record_through'> | null | undefined,
): {
	date: string | null;
	mode: BlockLookupMode;
	block: string | null;
	vehicle: string | null;
	line: string | null;
	invalidSelector: boolean;
} {
	const rawDate = searchParams.get('date');
	const date = isIsoDate(rawDate)
		? rawDate
		: isIsoDate(provider?.record_through)
			? provider.record_through
			: null;
	const rawBlock = searchParams.get('block')?.trim() || null;
	const rawVehicle = searchParams.get('vehicle')?.trim() || null;
	const rawLine = searchParams.get('line')?.trim() || null;

	if (rawBlock) {
		const valid = isValidScheduleId(rawBlock);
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
		const valid = isValidScheduleId(rawVehicle);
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
		const valid = isValidScheduleId(rawLine);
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

export function formatDelaySeconds(seconds: number | null, locale: Locale): string {
	if (seconds === null) return choose(locale, 'Not observed', 'Non observé');
	const minutes = Math.round(seconds / 60);
	if (minutes === 0) return choose(locale, 'On time', 'À l’heure');
	const formatted = intl
		.number(locale, { maximumFractionDigits: 0, signDisplay: 'exceptZero' })
		.format(minutes);
	return choose(locale, `${formatted} min`, `${formatted}\u00a0min`);
}

export function formatDelaySpan(first: number | null, last: number | null, locale: Locale): string {
	if (first === null && last === null) return choose(locale, 'Not observed', 'Non observé');
	if (first === null) return formatDelaySeconds(last, locale);
	if (last === null || first === last) return formatDelaySeconds(first, locale);
	return `${formatDelaySeconds(first, locale)} -> ${formatDelaySeconds(last, locale)}`;
}

export function formatLayoverSeconds(seconds: number | null, locale: Locale): string {
	if (seconds === null) return choose(locale, 'No earlier trip', 'Aucun trajet précédent');
	const minutes = Math.round(seconds / 60);
	const formatted = intl.number(locale, { maximumFractionDigits: 0 }).format(minutes);
	if (minutes < 0) {
		return choose(locale, `Overlap (${formatted} min)`, `Chevauchement (${formatted}\u00a0min)`);
	}
	return choose(locale, `${formatted} min`, `${formatted}\u00a0min`);
}

export function formatTripState(state: string, locale: Locale): string {
	const labels: Record<string, [string, string]> = {
		ran: ['Ran', 'Effectué'],
		cancelled: ['Cancelled', 'Annulé'],
		missing: ['Missing', 'Manquant'],
		unconfirmed: ['Unconfirmed', 'Non confirmé'],
		not_measured: ['Not measured', 'Non mesuré'],
		added: ['Added', 'Ajouté'],
	};
	const pair = labels[state];
	return pair ? choose(locale, ...pair) : state;
}

export function formatDayType(dayType: BlockShifts['day_type'], locale: Locale): string {
	const labels: Record<typeof dayType, [string, string]> = {
		weekday: ['Weekday', 'Semaine'],
		saturday: ['Saturday', 'Samedi'],
		sunday: ['Sunday', 'Dimanche'],
	};
	return choose(locale, ...labels[dayType]);
}

const REASON_COPY: Record<string, [string, string]> = {
	requires_v13: [
		'Block IDs are not stored for this service date yet. Vehicle shift lookup by vehicle number or line is still available.',
		'Les identifiants de bloc ne sont pas encore enregistrés pour cette date de service. La recherche par numéro de véhicule ou par ligne reste disponible.',
	],
	blocks_not_published: [
		'This agency did not publish GTFS block IDs on this service date. Inspect a vehicle shift by vehicle number or line instead.',
		'Cette société de transport n’a pas publié d’identifiants de bloc GTFS à cette date de service. Inspectez plutôt un quart par numéro de véhicule ou par ligne.',
	],
	entity_not_found: [
		'No scheduled trips matched this block or vehicle on this service date.',
		'Aucun trajet prévu ne correspond à ce bloc ou véhicule à cette date de service.',
	],
	no_manifest: [
		'This service date has not been built yet.',
		'Cette date de service n’est pas encore construite.',
	],
	invalid_manifest: [
		'The clean-day receipt could not be verified.',
		'Le reçu de la journée propre n’a pas pu être vérifié.',
	],
	file_missing: [
		'One or more clean tables are missing for this service date.',
		'Une ou plusieurs tables propres manquent pour cette date de service.',
	],
	size_mismatch: [
		'A clean table for this service date is incomplete.',
		'Une table propre pour cette date de service est incomplète.',
	],
	no_raw_captures: [
		'No raw realtime captures were archived for this service date.',
		'Aucune capture brute en temps réel n’a été archivée pour cette date de service.',
	],
	no_schedule_edition: [
		'No GTFS timetable edition was archived for this service date.',
		'Aucune édition d’horaire GTFS n’a été archivée pour cette date de service.',
	],
	schedule_archive_unreadable: [
		'The archived GTFS timetable could not be read.',
		'L’horaire GTFS archivé n’a pas pu être lu.',
	],
};

export function formatBlocksReason(reason: string | null, locale: Locale): string {
	if (reason && REASON_COPY[reason]) return choose(locale, ...REASON_COPY[reason]);
	return choose(
		locale,
		'Block and shift data could not be loaded for this service date.',
		'Les données de blocs et de quarts n’ont pas pu être chargées pour cette date de service.',
	);
}

export function formatBlockTrackingBanner(
	tracking: BlockShifts['block_tracking'],
	locale: Locale,
): string | null {
	if (tracking === 'not_tracked') {
		return choose(
			locale,
			'Block IDs were not stored for this service date. Showing vehicle shifts directly.',
			'Les identifiants de bloc n’étaient pas enregistrés pour cette date de service. Affichage direct des quarts par véhicule.',
		);
	}
	if (tracking === 'not_published') {
		return choose(
			locale,
			'This agency did not publish GTFS block IDs on this service date. Showing vehicle shifts directly.',
			'Cette société de transport n’a pas publié d’identifiants de bloc GTFS à cette date de service. Affichage direct des quarts par véhicule.',
		);
	}
	return null;
}
