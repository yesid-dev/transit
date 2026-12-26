import { cityPickerCopy } from '#lib/components/shell/cityPicker.copy.ts';
import { frenchAgency, publishesInEnglishOnly, type AgencyName } from '#lib/site/presenter.ts';
import { PRODUCT_NAME } from '#lib/site/deployment.ts';

/** The French source line, saying so when the agency writes in English only. */
function frenchSource(source: string, agency: AgencyName) {
	return agency.englishOnly ? `${source} ${publishesInEnglishOnly(agency)}` : source;
}

export const overviewCopy = {
	en: {
		title: (city: string, _cityOf?: string | null) => `${city} network`,
		intro: (cities: string | null) =>
			`${PRODUCT_NAME} is an independent public record of the service transit agencies actually deliver, built from their own open data. ${cities ? `It covers ${cities} today, and more cities are coming. ` : ''}It is not a trip planner.`,
		// A long catalog is counted in the sentence; the names open below it.
		covered: (cities: number, provinces: number | null) =>
			`${cityPickerCopy.en.cities(cities)}${provinces ? ` in ${provinces} ${provinces === 1 ? 'province' : 'provinces'}` : ''}`,
		seeMore: 'See more',
		seeLess: 'See less',
		seeAbout: ' about the cities covered',
		record: 'Record',
		unavailable: 'Unavailable',
		live: 'Live now',
		onTime: 'On time',
		answer: 'of recorded stop arrivals were on time.',
		trend: 'On-time share by day',
		fullRecord: 'Read the full record of the network',
		rankings: 'Lowest on-time lines and stops',
		rankingIntro:
			'The lowest on-time shares among lines and stops with enough stop arrivals to judge.',
		allRankings: 'See every position in the rankings',
		about: 'About these figures',
		aboutLive: 'About live figures',
		liveShows: 'What live shows',
		liveScope: `Vehicles that reported a position in the data ${PRODUCT_NAME} last received.`,
		liveStatus: 'How a vehicle gets its status',
		liveDefinition:
			'At its last report: early is more than 1 minute ahead, late is more than 5 minutes behind, on time is between the two.',
		liveFeeds: (agency: AgencyName) => `GTFS-Realtime feeds published by ${agency.name}.`,
		dataHealth: 'Data health',
		liveUnavailable: 'Live numbers unavailable',
		period: 'Period',
		counted: 'Counted',
		observed: 'Observed',
		means: 'On time means',
		definition:
			'Between 1 minute early and 5 minutes late, counted at each scheduled stop of each trip.',
		methodRow: 'Method',
		method: 'How we measure',
		errorRow: 'Seen an error?',
		source: 'Source',
		feeds: (agency: AgencyName) => `GTFS and GTFS-Realtime feeds published by ${agency.name}.`,
		recordStart: (date: string) => `The record starts ${date}.`,
		observedShare: (share: string, scheduled?: string) =>
			scheduled === '1'
				? `${share} of the 1 scheduled stop arrival has a reading.`
				: `${share} of ${scheduled ? scheduled + ' ' : ''}scheduled stop arrivals have a reading. The rest are left out, never counted as on time.`,
		reporting: 'vehicles are reporting now.',
		reportingOne: 'vehicle is reporting now.',
		reportingLast: 'vehicles in the last report.',
		reportingLastOne: 'vehicle in the last report.',
		silent: 'Scheduled trips with no vehicle reporting',
		alerts: 'Notices in effect now',
		lateLines: 'Lines with the most vehicles late now',
		openMap: 'Open the live map',
		readAlerts: 'Read the notices',
		early: 'Early',
		late: 'Late',
		previous: (days: string) => `Against the ${days} before`,
		previousFile: 'Previous period',
		comparisonUnavailable: 'Comparison unavailable',
		previousWeekday: 'Same weekday last week',
		downloadRankings: 'Lowest on-time lines and stops: lines',
		downloadStops: 'Lowest on-time lines and stops: stops',
		contribute: {
			title: 'Help keep the record honest',
			lead: `${PRODUCT_NAME} gets better when more people check it, and you don’t need to write code to help.`,
			error: 'Spot a number that looks wrong? Tell us which page and which date.',
			cite: 'Use the figures in your reporting, your research or your questions to the agency, and cite them.',
			citeLink: 'Download the data',
			code: 'The code is open. Read it, report a problem or improve it on GitHub.',
			codeLink: `${PRODUCT_NAME} on GitHub`,
			city: 'Want your city here? Any agency that openly publishes its timetable and live vehicle positions can be added.',
			cityLink: 'Suggest a city',
			thanks: 'Every careful look makes the record more useful to the next rider. Thank you.',
		},
	},
	fr: {
		// The declared form carries the article ("du Grand Montréal"); without it no article is
		// guessed, and the name follows a colon.
		title: (city: string, cityOf?: string | null) =>
			cityOf ? `Réseau ${cityOf}` : `Réseau\u00a0: ${city}`,
		intro: (cities: string | null) =>
			`${PRODUCT_NAME} dresse un bilan public et indépendant du service réellement offert, à partir des données ouvertes des sociétés de transport. ${cities ? `Il couvre ${cities} aujourd’hui, et d’autres villes suivront. ` : ''}Ce n’est pas un planificateur de trajets.`,
		// French: 0 and 1 are singular.
		covered: (cities: number, provinces: number | null) =>
			`${cityPickerCopy.fr.cities(cities)}${provinces ? ` dans ${provinces} ${provinces <= 1 ? 'province' : 'provinces'}` : ''}`,
		seeMore: 'Voir plus',
		seeLess: 'Voir moins',
		seeAbout: ' sur les villes couvertes',
		record: 'Bilan',
		unavailable: 'Indisponible',
		live: 'En direct',
		onTime: 'À l’heure',
		answer: 'des passages enregistrés aux arrêts étaient à l’heure.',
		trend: 'Part à l’heure par jour',
		fullRecord: 'Lire le bilan complet du réseau',
		rankings: 'Lignes et arrêts les moins ponctuels',
		rankingIntro:
			'Les plus faibles parts à l’heure parmi les lignes et les arrêts qui comptent assez de passages pour conclure.',
		allRankings: 'Voir toutes les positions du classement',
		about: 'À propos de ces chiffres',
		aboutLive: 'À propos des chiffres en direct',
		liveShows: 'Ce que montre le direct',
		liveScope: 'Les véhicules ayant transmis leur position dans les dernières données reçues.',
		liveStatus: 'Comment est déterminé l’état d’un véhicule',
		liveDefinition:
			'Au dernier relevé\u00a0: le véhicule est en avance de plus d’une minute, en retard de plus de 5 minutes ou à l’heure entre les deux.',
		liveFeeds: (agency: AgencyName) =>
			frenchSource(`Flux GTFS-Realtime publiés ${frenchAgency(agency).by}.`, agency),
		dataHealth: 'Santé des données',
		liveUnavailable: 'Chiffres en direct indisponibles',
		period: 'Période',
		counted: 'Ce qui est compté',
		observed: 'Ce qui est observé',
		means: 'À l’heure signifie',
		definition:
			'Entre 1 minute d’avance et 5 minutes de retard, à chaque arrêt prévu de chaque trajet.',
		methodRow: 'Méthode',
		method: 'Comment on mesure',
		errorRow: 'Vous avez vu une erreur\u00a0?',
		source: 'Source',
		feeds: (agency: AgencyName) =>
			frenchSource(`Flux GTFS et GTFS-Realtime publiés ${frenchAgency(agency).by}.`, agency),
		recordStart: (date: string) => `Le bilan commence le ${date}.`,
		observedShare: (share: string, scheduled?: string) =>
			scheduled === '1'
				? `${share} du seul passage prévu a un relevé.`
				: `${share} des ${scheduled ? scheduled + ' ' : ''}passages prévus aux arrêts ont un relevé. Les autres sont exclus et ne sont jamais comptés comme étant à l’heure.`,
		reporting: 'véhicules transmettent leur position.',
		reportingOne: 'véhicule transmet sa position.',
		reportingLast: 'véhicules dans le dernier relevé.',
		reportingLastOne: 'véhicule dans le dernier relevé.',
		silent: 'Trajets prévus sans véhicule signalé',
		alerts: 'Avis en vigueur en ce moment',
		lateLines: 'Lignes avec le plus de véhicules en retard',
		openMap: 'Ouvrir la carte en direct',
		readAlerts: 'Consulter les avis',
		early: 'En avance',
		late: 'En retard',
		previous: (days: string) => `Par rapport aux ${days} précédents`,
		previousFile: 'Période précédente',
		comparisonUnavailable: 'Comparaison indisponible',
		previousWeekday: 'Même jour de la semaine précédente',
		downloadRankings: 'Lignes et arrêts les moins ponctuels\u00a0: lignes',
		downloadStops: 'Lignes et arrêts les moins ponctuels\u00a0: arrêts',
		contribute: {
			title: 'Aidez à garder le bilan honnête',
			lead: `${PRODUCT_NAME} s’améliore quand plus de gens le vérifient, et nul besoin de savoir programmer pour aider.`,
			error: 'Un chiffre vous semble faux\u00a0? Dites-nous sur quelle page et à quelle date.',
			cite: 'Utilisez les chiffres dans vos articles, vos recherches ou vos questions à la société de transport, et citez-les.',
			citeLink: 'Télécharger les données',
			code: 'Le code est ouvert. Consultez-le, signalez un problème ou améliorez-le sur GitHub.',
			codeLink: `${PRODUCT_NAME} sur GitHub`,
			city: 'Vous voulez votre ville ici\u00a0? Toute société de transport qui publie ouvertement ses horaires et la position de ses véhicules en direct peut être ajoutée.',
			cityLink: 'Proposer une ville',
			thanks:
				'Chaque regard attentif rend le bilan plus utile pour la prochaine personne qui l’utilise. Merci.',
		},
	},
} as const;
