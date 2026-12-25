import { defineCopy, type Locale } from '#lib/i18n/copy.ts';
import { usesNeutralLabels } from '#lib/providers/neutralLabels.ts';
import { PRODUCT_NAME, REPOSITORY_URL } from '#lib/site/deployment.ts';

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

export interface RoadmapNetworkLabel {
	readonly city: string;
	readonly operator: string;
}

export interface RoadmapNetwork {
	readonly id: string;
	readonly labels: Readonly<Record<Locale, RoadmapNetworkLabel>>;
}

export interface RoadmapNetworks {
	readonly publicCount: number;
	readonly capturingLicensed: readonly RoadmapNetwork[];
	readonly capturingPending: readonly RoadmapNetwork[];
}

export interface RoadmapEntry {
	readonly id: string;
	readonly state: RoadmapState;
	readonly title: Readonly<Record<Locale, string>>;
	readonly description: Readonly<Record<Locale, string>>;
	readonly screens?: readonly RoadmapScreen[];
}

function formatNetworkName({ city, operator }: RoadmapNetworkLabel): string {
	if (operator.toLocaleLowerCase('fr').includes(city.toLocaleLowerCase('fr'))) {
		return operator;
	}
	return operator.includes('(') ? `${operator}, ${city}` : `${operator} (${city})`;
}

function joinList(items: readonly string[], locale: Locale): string {
	if (items.length <= 1) return items[0] ?? '';
	const sep = locale === 'fr' ? ' et ' : ' and ';
	return `${items.slice(0, -1).join(', ')}${sep}${items.at(-1)}`;
}

export function roadmapEntries(networks: RoadmapNetworks): readonly RoadmapEntry[] {
	const upcoming: RoadmapEntry[] = [];
	if (networks.capturingLicensed.length > 0) {
		const count = networks.capturingLicensed.length;
		const listEn = joinList(
			networks.capturingLicensed.map((n) => formatNetworkName(n.labels.en)),
			'en',
		);
		const listFr = joinList(
			networks.capturingLicensed.map((n) => formatNetworkName(n.labels.fr)),
			'fr',
		);
		upcoming.push({
			id: 'next-networks',
			state: 'in-progress',
			title: {
				en: count === 1 ? 'One more network, coming next' : `${count} more networks, coming next`,
				fr: count === 1 ? 'Un autre réseau, bientôt' : `${count} autres réseaux, bientôt`,
			},
			description: {
				en:
					count === 1
						? `${listEn} is recording privately while we finish the last checks. It goes public with its live map, its record and its downloads.`
						: `${listEn} are recording privately while we finish the last checks. Each one goes public with its live map, its record and its downloads.`,
				fr:
					count === 1
						? `${listFr} enregistre déjà ses données en privé pendant les dernières vérifications. Il sera publié avec sa carte en direct, son bilan et ses téléchargements.`
						: `${listFr} enregistrent déjà leurs données en privé pendant les dernières vérifications. Chacun sera publié avec sa carte en direct, son bilan et ses téléchargements.`,
			},
		});
	}
	if (networks.capturingPending.length > 0) {
		const count = networks.capturingPending.length;
		const listEn = joinList(
			networks.capturingPending.map((n) => formatNetworkName(n.labels.en)),
			'en',
		);
		const listFr = joinList(
			networks.capturingPending.map((n) => formatNetworkName(n.labels.fr)),
			'fr',
		);
		upcoming.push({
			id: 'pending-networks',
			state: 'in-progress',
			title: {
				en: count === 1 ? 'One more Canadian network' : `${count} more Canadian networks`,
				fr: count === 1 ? 'Un autre réseau canadien' : `${count} autres réseaux canadiens`,
			},
			description: {
				en:
					count === 1
						? `One network is recording privately while we ask its operator to confirm that its data may be reused: ${listEn}. It goes public once its operator says yes.`
						: `${count} networks across Ontario, Alberta and Québec are recording privately while we ask each operator to confirm that its data may be reused: ${listEn}. Each one goes public once its operator says yes.`,
				fr:
					count === 1
						? `Un réseau enregistre déjà ses données en privé pendant que nous demandons à sa société de transport de confirmer la réutilisation de ses données\u00a0: ${listFr}. Il sera publié dès qu’elle dira oui.`
						: `${count} réseaux en Ontario, en Alberta et au Québec enregistrent déjà leurs données en privé pendant que nous demandons à chaque société de transport de confirmer la réutilisation de ses données\u00a0: ${listFr}. Chacun sera publié dès qu’elle dira oui.`,
			},
		});
	}
	const inProgressIndex = ROADMAP_ENTRIES.findIndex((entry) => entry.state === 'in-progress');
	if (inProgressIndex < 0) return [...ROADMAP_ENTRIES, ...upcoming];
	return [
		...ROADMAP_ENTRIES.slice(0, inProgressIndex),
		...upcoming,
		...ROADMAP_ENTRIES.slice(inProgressIndex),
	];
}

export const roadmapTitle = {
	en: 'Roadmap',
	fr: 'Feuille de route',
} satisfies Readonly<Record<Locale, string>>;

export const ROADMAP_STATES: readonly RoadmapState[] = ['done', 'in-progress', 'next'];

export const roadmapCopy = defineCopy({
	en: {
		introduction: `What ${PRODUCT_NAME} does today, what is being built and what comes next.`,
		states: {
			done: 'Available now',
			'in-progress': 'In progress',
			next: 'Next',
		},
		screensLabel: 'Open',
		contributeHeading: 'Follow or contribute',
		follow: {
			before: `${PRODUCT_NAME} is open source. Follow the work or suggest an idea on `,
			repository: 'GitHub',
			between: ', or write to us through the ',
			contact: 'contact link',
			after: '.',
		},
	},
	fr: {
		introduction: `Ce que ${PRODUCT_NAME} fait aujourd’hui, ce qui est en cours et ce qui suit.`,
		states: {
			done: 'Disponible maintenant',
			'in-progress': 'En cours',
			next: 'À venir',
		},
		screensLabel: 'Ouvrir',
		contributeHeading: 'Suivre ou contribuer',
		follow: {
			before: `${PRODUCT_NAME} est un logiciel libre. Suivez le travail ou proposez une idée sur `,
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
			en: `One definition for every number, how many of each day’s service hours ${PRODUCT_NAME} received data for, whether missing data comes from vehicles that did not report or from a feed that was unavailable, checks on reported vehicle positions, cleaned files to download, one catalog for querying every published day with your own tools, queries you can run in your browser, and a public API for live arrivals at several stops at once.`,
			fr: `Une seule définition pour chaque chiffre, la part des heures de service de chaque jour pour lesquelles ${PRODUCT_NAME} a reçu des données, l’origine des données manquantes (véhicules qui n’ont rien transmis ou flux indisponible), la vérification des positions signalées par les véhicules, des fichiers nettoyés à télécharger, un catalogue pour interroger tous les jours publiés avec vos propres outils, des requêtes à lancer dans votre navigateur et une API publique des passages en direct à plusieurs arrêts à la fois.`,
		},
		screens: ['metrics', 'status', 'download'],
	},
	{
		id: 'whose-gap',
		state: 'done',
		title: {
			en: 'Says whose gap it is',
			fr: 'Dit à qui revient chaque lacune',
		},
		description: {
			en: `When live data is late or missing, ${PRODUCT_NAME} says why: the agency published data that could not be read, its feed did not answer, or ${PRODUCT_NAME} fell behind. Each agency’s feeds are also checked every day against the open standard.`,
			fr: `Quand des données en direct sont en retard ou absentes, ${PRODUCT_NAME} dit pourquoi\u00a0: la société de transport a publié des données illisibles, son flux n’a pas répondu, ou ${PRODUCT_NAME} a pris du retard. Les flux de chaque société sont aussi vérifiés chaque jour par rapport à la norme ouverte.`,
		},
		screens: ['map', 'status'],
	},
	{
		id: 'canada',
		state: 'done',
		title: {
			en: '45 transit networks, from coast to coast',
			fr: '45 réseaux de transport, d’un océan à l’autre',
		},
		description: {
			en: 'Three networks came first. 42 more now have their live map, their diagnostics, their notices where published and a daily record that began on their first full day and grows every day.',
			fr: 'Trois réseaux ont été les premiers. 42 autres ont maintenant leur carte en direct, leurs diagnostics, leurs avis lorsqu’ils sont publiés et un bilan quotidien qui a commencé à leur première journée complète et s’allonge chaque jour.',
		},
		screens: ['overview', 'map', 'download'],
	},
	{
		id: 'steadier',
		state: 'in-progress',
		title: {
			en: 'A steadier site',
			fr: 'Un site plus solide',
		},
		description: {
			en: `Riders now read ${PRODUCT_NAME} every day, so new work is tried on a preview site first and reaches this one only once it has been checked. We are also tidying the code so that each number is computed in one place.`,
			fr: `Des usagers consultent maintenant ${PRODUCT_NAME} chaque jour\u00a0: les changements sont donc d’abord testés sur un site d’aperçu et n’arrivent ici qu’une fois vérifiés. Nous mettons aussi de l’ordre dans le code pour que chaque chiffre soit calculé à un seul endroit.`,
		},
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

export const NEUTRAL_ROADMAP_DESCRIPTIONS: Readonly<
	Partial<Record<string, Readonly<Record<Locale, string>>>>
> = {
	rankings: {
		en: 'Lines, stops, trips and vehicles ranked across the dates you choose, each with the count it rests on, and a report you can print or cite.',
		fr: 'Les lignes, arrêts, trajets et véhicules classés aux dates choisies, chacun avec le décompte sur lequel il repose, et un rapport à imprimer ou à citer.',
	},
};

export function roadmapEntryDescription(
	entry: RoadmapEntry,
	locale: Locale,
	providerId?: string | null,
): string {
	if (usesNeutralLabels(providerId)) {
		const neutral = NEUTRAL_ROADMAP_DESCRIPTIONS[entry.id];
		if (neutral) return neutral[locale];
	}
	return entry.description[locale];
}

export const roadmapLinks = {
	contact: { en: 'https://yesid.dev/contact', fr: 'https://yesid.dev/fr/contact' },
	code: REPOSITORY_URL,
} as const;
