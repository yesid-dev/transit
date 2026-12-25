import { defineCopy, type Locale } from '#lib/i18n/copy.ts';
import { PRODUCT_NAME } from '#lib/site/deployment.ts';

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
			id: 'dec-25-networks',
			state: 'in-progress',
			title: {
				en:
					count === 1
						? 'One more licensed network (target: December 25, 2026)'
						: `${count} more licensed networks (target: December 25, 2026)`,
				fr:
					count === 1
						? 'Un nouveau réseau sous licence ouverte (cible\u00a0: 25 décembre 2026)'
						: `${count} nouveaux réseaux sous licence ouverte (cible\u00a0: 25 décembre 2026)`,
			},
			description: {
				en: `${count === 1 ? 'One network' : `${count} networks`} with confirmed open-data licences ${count === 1 ? 'is' : 'are'} recording privately to build an initial week of history before going public with live maps, historical records and downloadable Parquet files: ${listEn}.`,
				fr: `${count === 1 ? 'Un réseau disposant' : `${count} réseaux disposant`} d’une licence de données ouvertes confirmée ${count === 1 ? 'enregistre' : 'enregistrent'} déjà leurs données en privé pour bâtir une première semaine d’historique avant d’être publiés avec leur carte en direct, leur bilan et leurs fichiers Parquet téléchargeables\u00a0: ${listFr}.`,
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
			id: 'jan-8-networks',
			state: 'in-progress',
			title: {
				en:
					count === 1
						? 'One more Canadian network (target: January 8, 2027)'
						: `${count} more Canadian networks (target: January 8, 2027)`,
				fr:
					count === 1
						? 'Un autre réseau canadien (cible\u00a0: 8 janvier 2027)'
						: `${count} autres réseaux canadiens (cible\u00a0: 8 janvier 2027)`,
			},
			description: {
				en: `${count === 1 ? 'One additional network is' : `${count} additional networks across Ontario, Alberta and Québec are`} recording privately while we confirm open-data licences with each transit operator: ${listEn}. Any network without a confirmed open-data licence at launch will still publish its live map and reliability record, with a clear no-redistribution notice on its download page until a licence is published.`,
				fr: `${count === 1 ? 'Un réseau supplémentaire enregistre' : `${count} réseaux supplémentaires en Ontario, en Alberta et au Québec enregistrent`} déjà leurs données en privé pendant que nous confirmons leurs licences de données ouvertes auprès de chaque société de transport\u00a0: ${listFr}. Tout réseau sans licence ouverte confirmée au lancement aura tout de même sa carte en direct et son bilan de fiabilité, avec un avis transparent de non-redistribution sur sa page de téléchargement en attendant une licence.`,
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
		introduction: `What ${PRODUCT_NAME} does today, what is being built and what comes next. Target launch dates depend on feed checks.`,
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
		introduction: `Ce que ${PRODUCT_NAME} fait aujourd’hui, ce qui est en cours et ce qui suit. Les dates visées dépendent de la vérification des flux.`,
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
			// name-grammar
			en: `When live data is late or missing, ${PRODUCT_NAME} says why: the agency published data that could not be read, its feed did not answer, or ${PRODUCT_NAME} itself fell behind. Each agency’s feeds are also checked every day against the open standard.`,
			fr: `Quand des données en direct sont en retard ou absentes, ${PRODUCT_NAME} dit pourquoi\u00a0: la société de transport a publié des données illisibles, son flux n’a pas répondu, ou ${PRODUCT_NAME} a pris du retard. Les flux de chaque société sont aussi vérifiés chaque jour par rapport à la norme ouverte.`,
		},
		screens: ['map', 'status'],
	},
	{
		id: 'canada',
		state: 'done',
		title: {
			en: '39 transit networks, from coast to coast',
			fr: '39 réseaux de transport, d’un océan à l’autre',
		},
		description: {
			en: 'Three networks came first. 36 more now have their live map, their diagnostics, their notices where published and a daily record that began on their first full day and grows every day.',
			fr: 'Trois réseaux ont été les premiers. 36 autres ont maintenant leur carte en direct, leurs diagnostics, leurs avis lorsqu’ils sont publiés et un bilan quotidien qui a commencé à leur première journée complète et s’allonge chaque jour.',
		},
		screens: ['overview', 'map', 'download'],
	},
	{
		id: 'steadier',
		state: 'in-progress',
		title: {
			// name-grammar
			en: `A steadier ${PRODUCT_NAME}`,
			// name-grammar
			fr: `Un ${PRODUCT_NAME} plus solide`,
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

export const roadmapLinks = {
	contact: { en: 'https://yesid.dev/contact', fr: 'https://yesid.dev/fr/contact' },
	code: 'https://github.com/yesid-dev/transit',
} as const;
