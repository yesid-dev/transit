import type { RecordState } from './recordStates';
import { FIRST_SITE_NAME, PRODUCT_NAME } from '#lib/site/deployment.ts';
import { usesNeutralLabels } from '#lib/providers/neutralLabels.ts';
import type { Locale } from '#lib/i18n/index.ts';

export const methodReferenceStates = [
	'no_live_data',
	'not_measured',
	'not_published',
	'no_information',
	'too_few_to_judge',
	'delay_unknown',
	'not_reporting',
	'not_tracked',
] as const satisfies readonly RecordState[];

export const methodCopy = {
	en: {
		intro: `${PRODUCT_NAME} pairs published schedules with live vehicle positions and trip updates at each scheduled stop. On time means 1 minute early to 5 minutes late, using the same rules on every screen and file.`,
		overview: {
			title: `How ${PRODUCT_NAME} measures service`,
			paragraphs: [
				`When trips are unconfirmed or stop counts fall below the minimum sample, ${PRODUCT_NAME} does not guess. It shows a range for unconfirmed trips, or Too few to judge when counts are too small.`,
				'On the Record page, the threshold explorer also lets you test stricter or wider early and late limits and optionally count announced cancelled stops as late, while the main figure, 1 minute early to 5 minutes late, stays separate.',
				`${PRODUCT_NAME} also separates whose gap you see. Feeds an agency does not release are marked Not published, while data ${PRODUCT_NAME} did not receive is marked Missing.`,
			],
		},
		glance: {
			title: 'At a glance',
			onTimeLabel: 'On-time window',
			onTimeValue: '1 min early to 5 min late',
			countedAtLabel: 'Counted at',
			countedAtValue: 'Each scheduled stop',
			sampleFloorLabel: 'Minimum sample',
			rankingFloorLabel: 'Line ranking floor',
			missingLabel: 'Missing data',
			missingValue: 'Never shown as zero',
			arrivalsUnit: 'stop arrivals',
			tripsUnit: 'scheduled trips',
			observedTripsUnit: 'trips',
			dataHealth: 'Data health',
			previousMethod: 'Previous method',
		},
		heading: 'The measures',
		more: 'More measures',
		counts: 'What it counts',
		exclusions: 'What it leaves out',
		limits: 'What it cannot tell',
		since: 'In use since',
		sameAs: 'The same as',
		sharedAcross: 'Shared across these measures',
		minimum: 'Minimum sample',
		rankingMinimum: 'Minimum sample for rankings',
		files: 'The columns of each CSV file and the daily source files are listed on',
		downloadPage: 'Download the data',
		dataUsers: 'For data users',
		calculation: 'How it is calculated',
		ordering: 'How rows are ordered',
		caveat: 'Caveat',
		archive: `The method of the first ${FIRST_SITE_NAME} site, until November 2026`,
		range: {
			title: 'The range on a ranking row',
			counts:
				'For shares, the range shows where the true rate would likely sit across repeated samples; for delay percentiles, it shows the rounding step of the grouped counts.',
			exclusions:
				'Each ranking sets its own minimum sample, and measures without a reliable uncertainty model show no range.',
			limits:
				'When two rows have overlapping ranges, the gap between them may be chance rather than a real difference.',
			dataUsers: {
				calculation:
					'Share rankings compute a 95% Wilson score interval from the sample size (or an effective sample size weighted by scheduled duration for service hours, and by vehicle time for occupancy). Delay and corridor percentiles use half the histogram bin width around the estimate (±7 s for 15-s delay bins and ±2 s for 5-s corridor bins).',
				ordering:
					'Worst-first share rankings sort by the cautious end of the 95% Wilson interval (the upper end for on-time and delivered shares, the lower end for early, late, cancelled, missing, bunched and full shares), while displaying the exact observed share on the row. Ties break by larger sample size, then entity ID. Excess wait, reporting-gap rates and total vehicle-minutes lost show no uncertainty range.',
				caveat:
					'Stop arrivals on the same trip, intervals from the same vehicle and trips on the same vehicle can be correlated; treat the 95% Wilson interval as a guide rather than an exact probability guarantee.',
			},
		},
		statesTitle: 'What the status labels mean',
		unknown: `Unknown. ${PRODUCT_NAME} has no reading for this figure.`,
		statesNote: 'A missing value is shown as missing, never as zero.',
		states: {
			no_live_data:
				'The agency publishes no live data for this line, such as the métro. It is shown with its schedule and left out of every rate.',
			not_measured:
				'The line or the measure exists, but the data on these dates cannot support it. It is never shown as zero.',
			not_published:
				'The agency’s published feed omits this field or signal altogether, such as GTFS block IDs on a city that does not release them.',
			no_information:
				'The timetable has the field, but its value says nothing, such as wheelchair boarding left blank for a stop. Not published means there is no field.',
			too_few_to_judge:
				'There are readings, but too few of them to say anything fair. The count and the minimum are shown.',
			delay_unknown:
				'A vehicle or a trip is there, but its delay is not known, for example a scheduled trip with no vehicle reporting.',
			not_reporting:
				'A vehicle sent no position in the last 90 seconds, or on a given day. It is not the same as out of service: the vehicle may be in the garage, or on the road with a transmitter that sends nothing.',
			not_tracked:
				'The feed gives its vehicles no stable number, so a vehicle cannot be followed from one day to the next.',
		},
		livePositions: {
			title: 'Live vehicle positions',
			intro:
				'On the live map, each vehicle comes from the agency’s live feed. Reports arrive every 20 to 60 s, not continuously, so the Position control in Map filters lets you choose how the map handles the gap between reports.',
			points: [
				{
					label: 'Reported positions (default)',
					text: 'Shows only the positions the feed actually sent. On each update, every vehicle moves directly to its latest reported location with no estimation in between.',
				},
				{
					label: 'Estimated positions',
					text: 'Projects vehicles forward along their route between reports using their last reported speed. The estimate is bounded and slows down over time, and the next real report corrects it. It is an approximation, not a GPS reading.',
				},
				{
					label: 'Vehicles that stop reporting',
					text: 'If a vehicle has not reported for more than 90 seconds, it freezes at its last known location and shows a ! mark rather than pretending it is still moving.',
				},
				{
					label: 'When estimation stops',
					text: 'Estimated positions turn off automatically when reduced motion is enabled in your device settings or while Pause live updates is on. Your preference stays saved and resumes when motion and live updates are active again.',
				},
			],
		},
		limitsTitle: 'What this record is not',
		recordLimits: [
			'Not a trip planner: it does not tell you which line to take.',
			'Not a measure of lines without live data, such as the métro or the O-Train.',
			'Not a count of riders, and not a cause of delay: neither is in the feeds.',
			'Observed times are the agency’s own predictions and positions, checked against each other, not a stopwatch at the stop.',
			'Not a comparison between cities: each agency’s feed gives its times in its own way, so the figures of two cities are not directly comparable. Each screen says how its times were observed.',
		],
		about: {
			title: `About ${PRODUCT_NAME}`,
			summary: 'Who publishes this record, how to cite it and how to report an error.',
			fields: [
				{
					label: 'Who publishes it',
					text: `Yesid Fernando Otalora, a sole proprietor in Quebec, builds and runs ${PRODUCT_NAME} as an independent public project. ${PRODUCT_NAME} is not affiliated with any transit agency.`,
				},
				{
					label: 'Why it exists',
					text: 'To keep a public record, open to checking, of the service each agency delivered, computed from the agency’s own open data.',
				},
				{
					label: 'How to cite it',
					text: 'Use Cite on any screen. It gives the dates and a link that keeps those dates.',
				},
				{
					label: 'Seen an error?',
					text: 'Write to contact@yesid.dev with the page address and the figure that looks wrong.',
					link: { href: 'mailto:contact@yesid.dev', label: 'Email contact@yesid.dev' },
				},
			],
		},
	},
	fr: {
		intro: `${PRODUCT_NAME} compare les horaires publiés avec les positions en direct des véhicules et les mises à jour des trajets à chaque arrêt prévu. À l’heure signifie de 1 minute d’avance à 5 minutes de retard, selon les mêmes règles sur chaque écran et chaque fichier.`,
		overview: {
			title: `Comment ${PRODUCT_NAME} mesure le service`,
			paragraphs: [
				`Quand des trajets ne sont pas confirmés ou que les passages sont sous l’échantillon minimal, ${PRODUCT_NAME} ne devine pas. Il affiche une plage pour les trajets non confirmés, ou Trop peu de données pour conclure.`,
				'Sur la page du bilan, l’explorateur de seuils permet aussi de tester des limites d’avance et de retard plus strictes ou plus larges et d’inclure les arrêts annulés annoncés comme en retard, tout en gardant la mesure principale de 1 minute d’avance à 5 minutes de retard bien distincte.',
				`${PRODUCT_NAME} distingue aussi l’origine de chaque manque. Ce que la société de transport ne publie pas est marqué Non publié\u00a0; ce que ${PRODUCT_NAME} n’a pas reçu est marqué Manquant.`,
			],
		},
		glance: {
			title: 'En bref',
			onTimeLabel: 'Plage à l’heure',
			onTimeValue: '1 min d’avance à 5 min de retard',
			countedAtLabel: 'Point de mesure',
			countedAtValue: 'Chaque arrêt prévu',
			sampleFloorLabel: 'Échantillon minimal',
			rankingFloorLabel: 'Classement d’une ligne',
			missingLabel: 'Données manquantes',
			missingValue: 'Jamais affichées comme zéro',
			arrivalsUnit: 'passages',
			tripsUnit: 'trajets prévus',
			observedTripsUnit: 'trajets',
			dataHealth: 'Santé des données',
			previousMethod: 'Méthode précédente',
		},
		heading: 'Les mesures',
		more: 'Autres mesures',
		counts: 'Ce que la mesure compte',
		exclusions: 'Ce que la mesure exclut',
		limits: 'Ce que la mesure ne peut pas dire',
		since: 'En vigueur depuis',
		sameAs: 'Comme pour',
		sharedAcross: 'Commun à ces mesures',
		minimum: 'Échantillon minimal',
		rankingMinimum: 'Échantillon minimal pour les classements',
		files: 'Les colonnes de chaque fichier CSV et les fichiers sources quotidiens figurent dans',
		downloadPage: 'Télécharger les données',
		dataUsers: 'Pour les utilisateurs de données',
		calculation: 'Calcul',
		ordering: 'Ordre du classement',
		caveat: 'Mise en garde',
		archive: `La méthode du premier site ${FIRST_SITE_NAME}, jusqu’en novembre 2026`,
		range: {
			title: 'L’intervalle dans un classement',
			counts:
				'Pour les parts, l’intervalle indique où la vraie valeur se situerait le plus souvent\u00a0; pour les centiles de retard, il montre la précision des tranches de calcul.',
			exclusions:
				'Chaque classement fixe son propre échantillon minimal, et les mesures sans modèle d’incertitude fiable n’affichent aucun intervalle.',
			limits:
				'Quand deux intervalles se chevauchent, l’écart observé peut être dû au hasard plutôt qu’à une différence réelle.',
			dataUsers: {
				calculation:
					'Les classements de parts calculent un intervalle de Wilson à 95\u00a0% à partir de l’effectif (ou d’un effectif pondéré par la durée prévue pour les heures de service et par le temps-véhicule pour l’occupation). Les centiles de retard et de corridor utilisent la demi-largeur de classe autour de l’estimation (±7\u00a0s pour les classes de 15\u00a0s et ±2\u00a0s pour les classes de 5\u00a0s).',
				ordering:
					'Les classements de parts trient selon la borne prudente de l’intervalle de Wilson à 95\u00a0% (borne supérieure pour les parts à l’heure et les trajets effectués\u00a0; borne inférieure pour les parts en avance, en retard, annulées, manquantes, rapprochées et pleines), tout en affichant la part observée exacte sur la ligne. Les égalités sont départagées par l’effectif décroissant, puis par l’identifiant. L’attente excédentaire, les taux d’interruptions et le total des minutes-véhicules perdues n’affichent aucun intervalle.',
				caveat:
					'Les passages aux arrêts d’un même trajet, les intervalles d’un même véhicule et les trajets d’un même véhicule peuvent être dépendants\u00a0; cet intervalle à 95\u00a0% sert de guide plutôt que de garantie exacte.',
			},
		},
		statesTitle: 'Signification des états',
		unknown: `Inconnu. ${PRODUCT_NAME} n’a pas de relevé pour ce chiffre.`,
		statesNote: 'Une valeur manquante est indiquée comme manquante, jamais comme zéro.',
		states: {
			no_live_data:
				'La société de transport ne publie aucune donnée en direct pour cette ligne, comme le métro. Son horaire est affiché et elle est exclue de tous les taux.',
			not_measured:
				'La ligne ou la mesure existe, mais les données de ces dates ne permettent pas de la calculer. Elle n’est jamais affichée comme zéro.',
			not_published:
				'Le flux de la société de transport omet ce champ ou ce signal, par exemple les identifiants de bloc GTFS qu’une ville ne diffuse pas.',
			no_information:
				'Le champ existe, mais ne dit rien. «\u00a0Non publié\u00a0»\u00a0: champ absent.',
			too_few_to_judge:
				'Il y a des relevés, mais en nombre insuffisant pour tirer une conclusion. Le nombre et le minimum sont affichés.',
			delay_unknown:
				'Le véhicule ou le trajet est présent et son retard est inconnu, par exemple lorsqu’aucun véhicule ne signale sa position pour un trajet prévu.',
			not_reporting:
				'Le véhicule n’a transmis aucune position depuis 90 secondes, ou au cours d’une journée donnée. Cela ne veut pas dire qu’il est hors service\u00a0: il peut être au garage ou rouler sans que son émetteur envoie de signal.',
			not_tracked:
				'Le flux ne fournit aucun identifiant stable pour suivre un véhicule d’un jour à l’autre.',
		},
		livePositions: {
			title: 'Positions des véhicules en direct',
			intro:
				'Sur la carte en direct, chaque véhicule provient du flux en temps réel de la société de transport. Les relevés arrivent toutes les 20 à 60\u00a0s, pas en continu\u00a0: le réglage Position dans Filtres de la carte vous laisse choisir comment la carte gère l’intervalle entre deux relevés.',
			points: [
				{
					label: 'Positions signalées (par défaut)',
					text: 'Affiche uniquement les positions réellement transmises par le flux. À chaque mise à jour, chaque véhicule passe directement à son dernier emplacement signalé, sans estimation entre les relevés.',
				},
				{
					label: 'Positions estimées',
					text: 'Projette les véhicules vers l’avant le long de leur ligne entre deux relevés selon leur dernière vitesse signalée. L’estimation est bornée et ralentit avec le temps, puis le prochain relevé réel la corrige. C’est une approximation, pas une mesure GPS.',
				},
				{
					label: 'Véhicules qui ne répondent plus',
					text: 'Si un véhicule n’a transmis aucune position depuis plus de 90 secondes, il fige à son dernier emplacement connu et affiche un «\u00a0!\u00a0» plutôt que de faire semblant qu’il avance encore.',
				},
				{
					label: 'Quand l’estimation s’arrête',
					text: 'Les positions estimées se désactivent automatiquement avec les animations réduites de votre appareil ou lorsque Suspendre les mises à jour est activé. Votre choix reste enregistré et reprend dès que les animations et les mises à jour en direct sont de nouveau actives.',
				},
			],
		},
		limitsTitle: 'Ce que ce bilan n’est pas',
		recordLimits: [
			'Pas un planificateur de trajets\u00a0: il n’indique pas quelle ligne prendre.',
			'Pas une mesure des lignes sans données en direct, comme le métro ou l’O-Train.',
			'Pas un décompte des usagers, ni une cause du retard\u00a0: ces données ne figurent pas dans les flux.',
			'Les heures observées proviennent des prévisions et des positions de la société de transport, comparées entre elles, sans chronométrage à l’arrêt.',
			'Pas une comparaison entre villes\u00a0: le flux de chaque société de transport donne ses heures à sa manière, donc les chiffres de deux villes ne sont pas directement comparables. Chaque écran indique comment ses heures ont été observées.',
		],
		about: {
			title: `À propos de ${PRODUCT_NAME}`,
			summary: 'Qui publie ce bilan, comment le citer et comment signaler une erreur.',
			fields: [
				{
					label: 'Qui le publie',
					text: `Yesid Fernando Otalora, travailleur autonome au Québec, conçoit et exploite ${PRODUCT_NAME} comme projet public indépendant. ${PRODUCT_NAME} n’est affilié à aucune société de transport.`,
				},
				{
					label: 'Pourquoi il existe',
					text: 'Pour tenir un bilan public et vérifiable du service offert par chaque société de transport, calculé à partir de ses propres données ouvertes.',
				},
				{
					label: 'Comment le citer',
					text: 'Utilisez Citer sur n’importe quel écran. La citation donne les dates et un lien qui garde ces dates.',
				},
				{
					label: 'Vous avez vu une erreur\u00a0?',
					text: 'Écrivez à contact@yesid.dev avec l’adresse de la page et le chiffre qui semble faux.',
					link: { href: 'mailto:contact@yesid.dev', label: 'Écrire à contact@yesid.dev' },
				},
			],
		},
	},
} as const;

const NEUTRAL_RANGE_ORDERING_EN =
	'Share rankings sort by the cautious end of the 95% Wilson interval (the upper end for on-time and delivered shares, the lower end for early, late, cancelled, missing, bunched and full shares), while displaying the exact observed share on the row. Ties break by larger sample size, then entity ID. Excess wait, reporting-gap rates and total vehicle-minutes lost show no uncertainty range.';

export function methodRangeOrdering(locale: Locale, providerId?: string | null): string {
	if (locale === 'en' && usesNeutralLabels(providerId)) return NEUTRAL_RANGE_ORDERING_EN;
	return methodCopy[locale].range.dataUsers.ordering;
}
