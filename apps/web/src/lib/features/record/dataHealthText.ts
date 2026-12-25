import type { Locale } from '#lib/i18n/index.ts';
import type { TableHealth } from '#lib/server/engine.ts';
import { choose } from './recordText.ts';
import { PRODUCT_NAME } from '#lib/site/deployment.ts';

const tables: Record<string, [string, string]> = {
	stop_events: ['Stop arrivals', 'Passages aux arrêts'],
	trip_days: ['Trips run each day', 'Trajets effectués par jour'],
	scheduled_stop_times: ['Timetable', 'Horaire'],
	vehicle_positions: ['Vehicle positions', 'Positions des véhicules'],
	feed_polls: ['Feed checks', 'Vérifications des flux'],
	alerts: ['Service alerts', 'Avis de service'],
	prediction_samples: ['Arrival predictions', 'Prévisions d’arrivée'],
	segment_runs: ['Travel between stops', 'Parcours entre les arrêts'],
};

const states: Record<TableHealth['status'], [string, string]> = {
	present: ['Present', 'Présent'],
	missing: ['Missing', 'Manquant'],
	incomplete: ['Incomplete', 'Incomplet'],
	not_measured: ['Not measured', 'Non mesuré'],
	not_tracked: [`${PRODUCT_NAME} did not track this`, `${PRODUCT_NAME} n’a pas suivi cette donnée`],
};

const reasons: Record<string, [string, string]> = {
	no_manifest: ['No file list for that day', 'Aucune liste de fichiers pour ce jour'],
	invalid_manifest: ['File list unreadable', 'Liste de fichiers illisible'],
	file_missing: ['File missing', 'Fichier manquant'],
	size_mismatch: [
		'File size differs from the file list',
		'La taille du fichier diffère de la liste de fichiers',
	],
	no_raw_captures: [
		`${PRODUCT_NAME} received no source data`,
		`${PRODUCT_NAME} n’a reçu aucune donnée source`,
	],
	no_schedule_edition: ['No schedule edition', 'Aucune édition de l’horaire'],
	schedule_archive_unreadable: [
		`${PRODUCT_NAME} could not read the archived timetable`,
		`${PRODUCT_NAME} n’a pas pu lire l’horaire archivé`,
	],
};

export function healthReason(reason: string | undefined, locale: Locale) {
	const known = reason && Object.hasOwn(reasons, reason) ? reasons[reason] : undefined;
	return known
		? choose(locale, ...known)
		: choose(
				locale,
				`${PRODUCT_NAME} cannot tell why`,
				`${PRODUCT_NAME} ne peut pas en déterminer la raison`,
			);
}

export function tableName(table: string, locale: Locale) {
	const known = Object.hasOwn(tables, table) ? tables[table] : undefined;
	return known ? choose(locale, ...known) : table;
}

export function healthReading(cell: TableHealth | undefined, locale: Locale, dayReason?: string) {
	if (!cell) return choose(locale, 'Unknown', 'Inconnu');
	const state = choose(locale, ...states[cell.status]);
	const reason = cell.reason ?? dayReason;
	if (!reason) return state;
	const detail = healthReason(reason, locale);
	return `${state} (${detail})`;
}
