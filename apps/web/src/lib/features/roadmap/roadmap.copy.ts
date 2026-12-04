import { defineCopy } from '#lib/i18n/copy.ts';
import type { Locale } from '#lib/i18n/config.ts';

export type RoadmapState = 'done' | 'in-progress' | 'next';

/** The screens an entry links to, by their menu key; the page resolves labels and paths. */
export type RoadmapScreen =
	| 'overview'
	| 'map'
	| 'network'
	| 'alerts'
	| 'lines'
	| 'stops'
	| 'vehicles'
	| 'blocks'
	| 'search'
	| 'hotspots'
	| 'repeatOffenders'
	| 'receipt'
	| 'scheduleChanges'
	| 'fleetSupply'
	| 'metrics'
	| 'status'
	| 'download';

interface RoadmapEntry {
	readonly id: string;
	readonly state: RoadmapState;
	readonly title: Readonly<Record<Locale, string>>;
	readonly description: Readonly<Record<Locale, string>>;
	readonly screens?: readonly RoadmapScreen[];
}

export const roadmapTitle = {
	en: 'Roadmap',
	fr: 'Feuille de route',
} satisfies Readonly<Record<Locale, string>>;

export const ROADMAP_STATES: readonly RoadmapState[] = ['done', 'in-progress', 'next'];

export const roadmapCopy = defineCopy({
	en: {
		introduction:
			'What Transit does today, what is being built and what comes next. No dates are promised.',
		states: {
			done: 'Available now',
			'in-progress': 'In progress',
			next: 'Next',
		},
		screensLabel: 'Open',
		contributeHeading: 'Follow or contribute',
		follow: {
			before: 'Transit is open source. Follow the work or suggest an idea on ',
			repository: 'GitHub',
			between: ', or write to us through the ',
			contact: 'contact link',
			after: '.',
		},
	},
	fr: {
		introduction:
			'Ce que Transit fait aujourd’hui, ce qui est en cours et ce qui suit. Aucune date n’est promise.',
		states: {
			done: 'Disponible maintenant',
			'in-progress': 'En cours',
			next: 'À venir',
		},
		screensLabel: 'Ouvrir',
		contributeHeading: 'Suivre ou contribuer',
		follow: {
			before: 'Transit est un logiciel libre. Suivez le travail ou proposez une idée sur ',
			repository: 'GitHub',
			between: ', ou écrivez-nous par le ',
			contact: 'lien de contact',
			after: '.',
		},
	},
});

export const ROADMAP_ENTRIES: readonly RoadmapEntry[] = [
	{
		id: 'right-now',
		state: 'done',
		title: {
			en: 'The network right now',
			fr: 'Le réseau en ce moment',
		},
		description: {
			en: 'Where each vehicle is, how late it runs and the agency’s notices, as its live feed reports them.',
			fr: 'Où se trouve chaque véhicule, son retard et les avis de service de la société de transport, tels que son flux en direct les donne.',
		},
		screens: ['overview', 'map', 'network', 'alerts'],
	},
	{
		id: 'record',
		state: 'done',
		title: {
			en: 'Every line, stop and vehicle, on the dates you choose',
			fr: 'Chaque ligne, chaque arrêt et chaque véhicule, aux dates de votre choix',
		},
		description: {
			en: 'How each one performed over one day or up to a full year of the record, and what is happening there now. The record grows every day.',
			fr: 'Ce que chacun a donné sur une journée ou jusqu’à une année complète du bilan, et ce qui s’y passe maintenant. Le bilan s’allonge chaque jour.',
		},
		screens: ['lines', 'stops', 'vehicles', 'search'],
	},
	{
		id: 'rankings',
		state: 'done',
		title: {
			en: 'Rankings and a daily report',
			fr: 'Des classements et un rapport quotidien',
		},
		description: {
			en: 'The lines, stops, trips and vehicles that do worst over the dates you choose, each with the count it rests on, and a report you can print or cite.',
			fr: 'Les lignes, arrêts, trajets et véhicules les moins fiables aux dates choisies, chacun avec le décompte sur lequel il repose, et un rapport à imprimer ou à citer.',
		},
		screens: ['hotspots', 'repeatOffenders', 'receipt'],
	},
	{
		id: 'diagnostics',
		state: 'done',
		title: {
			en: 'Operational diagnostics',
			fr: 'Diagnostics d’exploitation',
		},
		description: {
			en: 'Compare published timetables across dates, check active vehicles against planned trips, inspect daily vehicle shifts and blocks, and test custom on-time thresholds.',
			fr: 'Comparez les horaires publiés entre deux dates, confrontez les véhicules actifs aux trajets prévus, suivez les quarts et blocs quotidiens et testez d’autres seuils de ponctualité.',
		},
		screens: ['scheduleChanges', 'fleetSupply', 'blocks', 'network'],
	},
	{
		id: 'open-data',
		state: 'done',
		title: {
			en: 'Open about its own numbers',
			fr: 'Transparent sur ses propres chiffres',
		},
		description: {
			en: 'One definition for every number, daily service hours covered, bus-silent vs. feed-down missing-data trends, vehicle position checks, cleaned files, a Frozen DuckLake catalog, an in-browser SQL explorer, and a public multi-stop live arrivals API.',
			fr: 'Une seule définition pour chaque chiffre, les heures de service couvertes par jour, les tendances de données manquantes (véhicule muet vs flux indisponible), la vérification des positions GPS, les fichiers nettoyés, un catalogue DuckLake figé, un explorateur SQL dans le navigateur et une API publique d’arrivées en direct multi-arrêts.',
		},
		screens: ['metrics', 'status', 'download'],
	},
	{
		id: 'gatineau',
		state: 'done',
		title: {
			en: 'Gatineau',
			fr: 'Gatineau',
		},
		description: {
			en: 'Gatineau is live alongside Montreal and Ottawa, with its own daily record, live map, diagnostics and cleaned downloads.',
			fr: 'Gatineau est en ligne aux côtés de Montréal et d’Ottawa, avec son bilan quotidien, sa carte en direct, ses diagnostics et ses téléchargements nettoyés.',
		},
		screens: ['overview', 'map', 'download'],
	},
	{
		id: 'new-cities',
		state: 'next',
		title: {
			en: 'More cities',
			fr: 'D’autres villes',
		},
		description: {
			en: 'Any transit agency that publishes its timetable and live data in the standard open formats (GTFS and GTFS-Realtime) can be added.',
			fr: 'Toute société de transport qui publie ses horaires et ses données en direct dans les formats ouverts standards (GTFS et GTFS-Realtime) pourra être ajoutée.',
		},
	},
];

export const roadmapLinks = {
	contact: { en: 'https://yesid.dev/contact', fr: 'https://yesid.dev/fr/contact' },
	code: 'https://github.com/yesid-dev/transit',
} as const;
