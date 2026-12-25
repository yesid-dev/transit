import type { Locale } from '#lib/i18n/index.ts';
import type {
	FeedValidationStatus,
	RealtimeNotice,
	ScheduleNotice,
} from '#lib/schemas/feed_validation.ts';
import { healthFeedName, noLiveFeedToCheck, type AgencyName } from '#lib/site/presenter.ts';
import { PRODUCT_NAME } from '#lib/site/deployment.ts';

type Copy = Record<Locale, string>;

/** Each state of a check as a mark and a word, never a colour alone. */
export const FEED_AUDIT_STATES: Record<FeedValidationStatus, Copy & { glyph: string }> = {
	ok: { glyph: '●', en: 'Checked', fr: 'Vérifié' },
	unavailable: { glyph: '□', en: 'Unavailable', fr: 'Indisponible' },
	failed: { glyph: '×', en: 'Failed', fr: 'Échec' },
};

const NO_RESULT: Copy = {
	en: 'This check has no result for now.',
	fr: 'Cette vérification n’a pas de résultat pour le moment.',
};
const REPORT_UNREADABLE: Copy = {
	en: 'The validator’s report could not be read.',
	fr: 'Le rapport du validateur n’a pas pu être lu.',
};
const VALIDATOR_STOPPED: Copy = {
	en: 'The validator stopped before it finished.',
	fr: 'Le validateur s’est arrêté avant de terminer.',
};
const REASONS: Record<string, Copy> = {
	skipped: {
		en: 'This part of the audit was not run.',
		fr: 'Cette partie de l’audit n’a pas été exécutée.',
	},
	no_schedule_edition: {
		en: `${PRODUCT_NAME} has no timetable file to check for this date.`,
		fr: `${PRODUCT_NAME} n’a aucun fichier d’horaire à vérifier pour cette date.`,
	},
	no_recent_polls: {
		en: 'No file received in the last 24 hours was available to check.',
		fr: 'Aucun fichier reçu au cours des 24 dernières heures n’était disponible pour la vérification.',
	},
	validator_timeout: {
		en: 'The validator ran out of time before it finished.',
		fr: 'Le validateur a manqué de temps avant de terminer.',
	},
	validator_failed: VALIDATOR_STOPPED,
	validator_not_started: VALIDATOR_STOPPED,
	report_missing: REPORT_UNREADABLE,
	report_unreadable: REPORT_UNREADABLE,
	results_missing: REPORT_UNREADABLE,
	results_unreadable: REPORT_UNREADABLE,
};
const REASON_FAMILIES: [prefix: string, copy: Copy][] = [
	['validator_exit_', VALIDATOR_STOPPED],
	[
		'validator_out_of_memory',
		{
			// name-grammar
			en: `${PRODUCT_NAME}’s checker ran out of memory on these files. This is a limit on ${PRODUCT_NAME}’s side, not a fault in the feed.`,
			fr: `Le vérificateur de ${PRODUCT_NAME} a manqué de mémoire avec ces fichiers. C’est une limite de ${PRODUCT_NAME}, pas un défaut du flux.`,
		},
	],
	[
		'validator_rejected_input',
		{
			en: 'The validator could not read one of the published files, so this check has no result.',
			fr: 'Le validateur n’a pas pu lire l’un des fichiers publiés\u00a0; cette vérification n’a donc pas de résultat.',
		},
	],
	[
		'schedule_archive_',
		{
			en: 'The published timetable file could not be read.',
			fr: 'Le fichier d’horaire publié n’a pas pu être lu.',
		},
	],
];

/** The version when it reads as a version number; a build's commit hash is not shown. */
export const validatorVersion = (version: string | null) =>
	version && /^v?\d+(?:\.\d+)+(?:[-+][\w.-]+)?$/u.test(version) ? version : null;

/** Why a check has no counts, in plain words. An unknown reason reads as no result, never as its code. */
export function feedAuditReason(
	error: string | null,
	locale: Locale,
	agency: AgencyName | null = null,
): string {
	if (error === 'no_realtime_feeds') return noLiveFeedToCheck(agency, locale);
	const copy =
		(error && Object.hasOwn(REASONS, error) ? REASONS[error] : undefined) ??
		REASON_FAMILIES.find(([prefix]) => error?.startsWith(prefix))?.[1] ??
		NO_RESULT;
	return copy[locale];
}

/** The reader's name for a feed family; null for a family this page does not know. */
export function feedFamilyName(family: string, locale: Locale): string | null {
	if (family === 'service_alerts') return healthFeedName('alerts', locale);
	if (family === 'trip_updates' || family === 'vehicle_positions')
		return healthFeedName(family, locale);
	return null;
}

/** A timetable rule's code as words: `expired_calendar` reads "Expired calendar". */
export function ruleCodeLabel(code: string): string {
	const words = code.replaceAll('_', ' ').trim();
	return words.charAt(0).toUpperCase() + words.slice(1);
}

const SAMPLE_FIELDS = 6;
const SAMPLES_SHOWN = 3;

/** One reported rule, the same shape for the timetable and the live feeds. */
export interface AuditNotice {
	code: string;
	severity: 'ERROR' | 'WARNING' | 'INFO';
	/** The validator's own English name for the rule. */
	title: string;
	description: string | null;
	total: number;
	/** The feed families that reported it, by their reader's name. */
	families: string[];
	samples: string[];
	rulesUrl: string | null;
	/** Transit's own capture interval explains this finding. */
	intervalNote: boolean;
}

export function scheduleAuditNotices(
	notices: readonly ScheduleNotice[],
	locale: Locale,
): AuditNotice[] {
	return notices.map((notice) => ({
		code: notice.code,
		severity: notice.severity,
		title: ruleCodeLabel(notice.code),
		description: null,
		total: notice.total_notices,
		families: [],
		samples: notice.samples
			.slice(0, SAMPLES_SHOWN)
			.map((sample) => scheduleSampleText(sample, locale))
			.filter(Boolean),
		rulesUrl: notice.rules_url,
		intervalNote: false,
	}));
}

export function realtimeAuditNotices(
	notices: readonly RealtimeNotice[],
	locale: Locale,
): AuditNotice[] {
	return notices.map((notice) => ({
		code: notice.code,
		severity: notice.severity,
		title: notice.title || notice.code,
		description: notice.description || null,
		total: notice.total_occurrences,
		families: notice.families.flatMap((family) => feedFamilyName(family, locale) ?? []),
		samples: notice.samples.slice(0, SAMPLES_SHOWN),
		rulesUrl: notice.rules_url,
		intervalNote: notice.capture_interval_note,
	}));
}

/**
 * One sample the validator kept, as a short line of named values instead of raw JSON. The field
 * names are the validator's own, spaced out: `csvRowNumber` reads "csv row number".
 */
export function scheduleSampleText(
	sample: Record<string, string | number | boolean | null>,
	locale: Locale,
): string {
	const fields = Object.entries(sample).filter(([, value]) => value !== null && value !== '');
	const colon = locale === 'fr' ? '\u00a0:' : ':';
	const shown = fields.slice(0, SAMPLE_FIELDS).map(([key, value]) => {
		const name = key
			.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
			.replaceAll('_', ' ')
			.toLowerCase();
		return `${name}${colon} ${value}`;
	});
	return [...shown, ...(fields.length > SAMPLE_FIELDS ? ['…'] : [])].join(' · ');
}
