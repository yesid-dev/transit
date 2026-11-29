import { defineCopy, type Locale } from '#lib/i18n/copy.ts';
import type { RecordMapLayer } from '#lib/site/mapFrame.ts';

export type RecordLayerKey = Exclude<RecordMapLayer, 'live'>;

export const RECORD_LAYER_KEYS: readonly RecordLayerKey[] = [
	'stops',
	'corridors',
	'clear-run',
	'speed',
	'waits',
];

export const recordLayerLabels: Record<Locale, Record<RecordLayerKey, string>> = {
	en: {
		stops: 'Late stops',
		corridors: 'Schedule delay',
		'clear-run': 'Traffic delay',
		speed: 'Clean speed',
		waits: 'Extra wait',
	},
	fr: {
		stops: 'Arrêts en retard',
		corridors: 'Retard à l’horaire',
		'clear-run': 'Ralentissements',
		speed: 'Vitesse libre',
		waits: 'Attente en plus',
	},
};

export const recordLayerTitles: Record<Locale, Record<RecordLayerKey, string>> = {
	en: {
		stops: 'Share of recorded stop arrivals that were late',
		corridors: 'Time lost between two stops, against the timetable',
		'clear-run': 'Time lost between two stops, against the fastest passes',
		speed: 'Vehicle speed between two stops when traffic is clear',
		waits: 'Extra wait at each stop',
	},
	fr: {
		stops: 'Part des passages enregistrés en retard',
		corridors: 'Temps perdu entre deux arrêts, par rapport à l’horaire',
		'clear-run': 'Temps perdu entre deux arrêts, par rapport aux passages les plus rapides',
		speed: 'Vitesse des véhicules entre deux arrêts lorsque la circulation est fluide',
		waits: 'Attente en plus à chaque arrêt',
	},
};

export const recordLayerListLabels: Record<Locale, Record<RecordLayerKey, string>> = {
	en: {
		stops: 'Late stops in view',
		corridors: 'Schedule delay in view',
		'clear-run': 'Traffic delay in view',
		speed: 'Clean speed in view',
		waits: 'Extra wait in view',
	},
	fr: {
		stops: 'Arrêts en retard en vue',
		corridors: 'Retards à l’horaire en vue',
		'clear-run': 'Ralentissements en vue',
		speed: 'Vitesses libres en vue',
		waits: 'Attentes en plus en vue',
	},
};

const NB = ' ';
const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** "une minute" or "5 minutes"; with "de", the elided "d’une minute" or "de 5 minutes". */
const frMinutes = (m: number, de?: 'de') =>
	m === 1 ? (de ? 'd’une minute' : 'une minute') : `${de ? 'de ' : ''}${m}${NB}minutes`;

export const copy = defineCopy({
	en: {
		northControl: 'Turn the map north up',
		northStatus: 'Map is north up',
		outOfServiceVehicles: 'Out-of-service vehicles',
		precision: {
			address: 'Address',
			street: 'Street',
			neighbourhood: 'Neighbourhood',
			postal: 'Postal code',
			place: 'Place',
		},
		bootHeading: 'Live map · {city}',
		mapBooting: 'Loading the live map…',
		mapImportError: 'Live map could not start · {city}.',
		mapImportRetry: 'Try live map again',
		staticNoScript: 'JavaScript is required to load the live interactive map.',
		recordPoster: {
			title: 'Record map',
			loading: 'Loading the Record map…',
			failed: 'The Record map could not load.',
			retry: 'Try again',
			noScript: 'JavaScript is required to load the interactive Record map.',
		},
		heading: 'Network map',
		mapLabel: '{city} network map with vehicle status',
		recordMapLabel: '{city} network map of the record',
		mapCanvasLabel: 'Interactive map',
		attributionToggle: 'Toggle attribution',
		mapErrorTitle: 'Map unavailable',
		mapErrorBody: 'The map could not start. Try again.',
		mapRetry: 'Retry map',
		modeStatus: 'Status',
		modeOccupancy: 'Room on board',
		modeAlerts: 'Notices',
		modeRoutes: 'Lines',
		modeStops: 'Stops',
		modeVehicles: 'Vehicles',
		modeTrips: 'Trips',
		nearMe: 'Stops near me',
		nearMeUseLocation: 'Use my location',
		nearMeSearchPlaceholder: 'Address, postal code, or coordinates',
		nearMeAddressLabel: 'Address or postal code',
		nearMeAddressHint: 'Street address or postal code',
		nearMeNotFound: (query: string) =>
			`No place found for “${query}”. Add Est or Ouest, a city or a postal code.`,
		nearMeSearchSubmit: 'Find',
		nearMeSuggestions: 'Address suggestions',
		nearMeCollectionNotice:
			'Your searches are sent to our server and the Government of Canada Geo.ca service.',
		nearMeClear: 'Clear location',
		nearMeLoading: 'Finding stops...',
		nearMeNoResults: 'No nearby stops',
		nearMeError: 'Could not find that place',
		nearMeLookupUnavailable: 'Address search is unavailable. Try again.',
		nearMeGeoDenied: 'Location permission denied',
		nearMeGeoTimeout: 'Location timed out. Try again',
		nearMeGeoUnavailable: 'Location unavailable',
		nearMeGeoInsecure: 'Location needs a secure (https) connection',
		entityBus: 'Vehicle',
		entityStop: 'Stop',
		legendTitle: 'Show',
		legend: {
			title: 'Legend',
			statusGroup: 'Colour shows vehicle status',
			crowdingGroup: 'Colour shows crowding',
			positionGroup: 'Position',
			symbolsGroup: 'Map symbols',
			// Minutes are whole and positive; `NB` keeps a number with its unit.
			moreEarly: (m: number) => `More than ${m}${NB}min early`,
			earlyToLate: (early: number, late: number) =>
				`${early}${NB}min early to ${late}${NB}min late, inclusive`,
			moreLate: (m: number) => `More than ${m}${NB}min late`,
			unknown: 'The live feed gives no delay',
			occupancy: {
				empty: 'Empty',
				many_seats: 'Many seats available',
				few_seats: 'Few seats available',
				standing: 'Standing room only',
				full: 'Full',
			},
			staleFor: (duration: string) =>
				`None for ${duration} or more. It can appear with any status.`,
			heading: 'Direction of travel',
			stop: 'Stop',
			zoomCrowdingBadges: 'Zoom in to see each vehicle’s crowding badge.',
		},
		statusHelp: 'Tick a status to show only those vehicles.',
		filterTitle: 'Filter',
		activeTitle: 'Active',
		filterClear: 'Clear',
		filterRemove: 'Remove filter:',
		vehicleLabel: 'Vehicle',
		tripLabel: 'Trip',
		alertHas: 'With notices',
		alertFilterUnavailable: 'No notices to filter.',
		alertHasAria: 'Show markers with notices',
		latestReport: 'Latest report',
		liveUnavailable: 'Live vehicle positions unavailable right now. The map and stops still work.',
		liveNoVehicles: 'No vehicles to show right now.',
		familyVehicles: 'vehicle positions',
		familyTrips: 'trip details',
		familyDepartures: 'departures',
		familyAlerts: 'notices',
		selectedFamilyFailure: (family: string, retained: boolean) =>
			retained
				? `Live data for ${family} is unavailable. Showing the last successful update.`
				: `Live data for ${family} is unavailable right now.`,
		feedNotResponding: (age) => `Live feed not responding. Last update ${age}.`,
		feedAgeUnknown: 'Data may be out of date.',
		feedNotRespondingShort: 'not responding',
		motion: {
			label: 'Position',
			setting: 'Estimated positions',
			smooth: 'Estimated',
			raw: 'Reported',
			toRaw: 'Show reported positions only',
			toSmooth: 'Animate estimated positions between reports',
			hintSmooth: 'Show where vehicles should be now, not where they last reported',
			unavailableLabel: 'Estimated unavailable',
			unavailable: 'Estimated positions are unavailable with reduced motion enabled.',
			hintRaw: 'Show where vehicles should be now, not where they last reported',
			explain: 'Method',
		},
	},
	fr: {
		northControl: 'Remettre le nord en haut',
		northStatus: 'La carte est orientée vers le nord',
		outOfServiceVehicles: 'Véhicules hors service',
		precision: {
			address: 'Adresse',
			street: 'Rue',
			neighbourhood: 'Quartier',
			postal: 'Code postal',
			place: 'Lieu',
		},
		bootHeading: 'Carte en direct · {city}',
		mapBooting: 'Chargement de la carte en direct…',
		mapImportError: 'La carte en direct n’a pas pu démarrer · {city}.',
		mapImportRetry: 'Réessayer la carte en direct',
		staticNoScript: 'JavaScript est requis pour charger la carte interactive en direct.',
		recordPoster: {
			title: 'Carte du bilan',
			loading: 'Chargement de la carte du bilan…',
			failed: 'La carte du bilan n’a pas pu se charger.',
			retry: 'Réessayer',
			noScript: 'JavaScript est requis pour charger la carte interactive du bilan.',
		},
		heading: 'Carte du réseau',
		mapLabel: 'Carte du réseau · {city}, avec l’état des véhicules',
		recordMapLabel: 'Carte du bilan du réseau · {city}',
		mapCanvasLabel: 'Carte interactive',
		attributionToggle: 'Afficher ou masquer les attributions',
		mapErrorTitle: 'Carte indisponible',
		mapErrorBody: 'La carte n’a pas pu démarrer. Réessayez.',
		mapRetry: 'Réessayer la carte',
		modeStatus: 'État',
		modeOccupancy: 'Places à bord',
		modeAlerts: 'Avis',
		modeRoutes: 'Lignes',
		modeStops: 'Arrêts',
		modeVehicles: 'Véhicules',
		modeTrips: 'Trajets',
		nearMe: 'Arrêts près de moi',
		nearMeUseLocation: 'Utiliser ma position',
		nearMeSearchPlaceholder: 'Adresse, code postal ou coordonnées',
		nearMeAddressLabel: 'Adresse ou code postal',
		nearMeAddressHint: 'Adresse ou code postal',
		nearMeNotFound: (query: string) =>
			`Aucun lieu trouvé pour «${NB}${query}${NB}». Ajoutez Est ou Ouest, une ville ou un code postal.`,
		nearMeSearchSubmit: 'Trouver',
		nearMeSuggestions: 'Suggestions d’adresses',
		nearMeCollectionNotice:
			'Vos recherches sont envoyées à notre serveur et au service Géo.ca du gouvernement du Canada.',
		nearMeClear: 'Effacer le lieu',
		nearMeLoading: 'Recherche des arrêts...',
		nearMeNoResults: 'Aucun arrêt proche',
		nearMeError: 'Lieu introuvable',
		nearMeLookupUnavailable: 'La recherche d’adresses est indisponible. Réessayez.',
		nearMeGeoDenied: 'Autorisation de localisation refusée',
		nearMeGeoTimeout: 'Délai de localisation dépassé. Réessayez',
		nearMeGeoUnavailable: 'Localisation indisponible',
		nearMeGeoInsecure: 'La localisation requiert une connexion sécurisée (https)',
		entityBus: 'Véhicule',
		entityStop: 'Arrêt',
		legendTitle: 'Afficher',
		legend: {
			title: 'Légende',
			statusGroup: 'La couleur montre la ponctualité',
			crowdingGroup: 'La couleur montre l’occupation',
			positionGroup: 'Position',
			symbolsGroup: 'Symboles de la carte',
			moreEarly: (m: number) => `Plus ${frMinutes(m, 'de')} d’avance`,
			earlyToLate: (early: number, late: number) =>
				`${capitalize(frMinutes(early, 'de'))} d’avance à ${frMinutes(late)} de retard, limites incluses`,
			moreLate: (m: number) => `Plus ${frMinutes(m, 'de')} de retard`,
			unknown: 'Le flux en direct n’indique aucun retard',
			occupancy: {
				empty: 'Vide',
				many_seats: 'Plusieurs places assises libres',
				few_seats: 'Peu de places assises libres',
				standing: 'Places debout seulement',
				full: 'Complet',
			},
			staleFor: (duration: string) =>
				`Aucune depuis ${duration} ou plus. Peut accompagner n’importe quel état.`,
			heading: 'Sens de déplacement',
			stop: 'Arrêt',
			zoomCrowdingBadges: 'Zoomez pour voir le symbole d’occupation.',
		},
		statusHelp: 'Cochez un état pour n’afficher que ces véhicules.',
		filterTitle: 'Filtrer',
		activeTitle: 'Actifs',
		filterClear: 'Effacer',
		filterRemove: 'Retirer le filtre\u00a0:',
		vehicleLabel: 'Véhicule',
		tripLabel: 'Trajet',
		alertHas: 'Avec avis',
		alertFilterUnavailable: 'Aucun avis à filtrer.',
		alertHasAria: 'Afficher les marqueurs avec avis',
		latestReport: 'Dernier rapport',
		liveUnavailable:
			'Positions des véhicules en direct indisponibles pour l’instant. La carte et les arrêts fonctionnent toujours.',
		liveNoVehicles: 'Aucun véhicule à afficher pour l’instant.',
		familyVehicles: 'les positions des véhicules',
		familyTrips: 'les détails des trajets',
		familyDepartures: 'les départs',
		familyAlerts: 'les avis',
		selectedFamilyFailure: (family: string, retained: boolean) =>
			retained
				? `Les données en direct pour ${family} sont indisponibles. La dernière mise à jour réussie reste affichée.`
				: `Les données en direct pour ${family} sont indisponibles pour l’instant.`,
		feedNotResponding: (age: string) =>
			`Le flux en direct ne répond pas. Dernière mise à jour ${age}.`,
		feedAgeUnknown: 'Les données peuvent ne plus être à jour.',
		feedNotRespondingShort: 'ne répond pas',
		motion: {
			label: 'Position',
			setting: 'Positions estimées',
			smooth: 'Estimées',
			raw: 'Signalées',
			toRaw: 'Afficher les positions signalées seulement',
			toSmooth: 'Animer les positions estimées entre les relevés',
			hintSmooth:
				'Montrer où les véhicules devraient être maintenant, plutôt que leur dernière position transmise',
			unavailableLabel: 'Estimation indisponible',
			unavailable: 'Les positions estimées sont indisponibles avec les animations réduites.',
			hintRaw:
				'Montrer où les véhicules devraient être maintenant, plutôt que leur dernière position transmise',
			explain: 'Méthode',
		},
	},
});

export type MapCopy = (typeof copy)[Locale];

export function mapCopy(locale: Locale, city: string): MapCopy {
	return Object.fromEntries(
		Object.entries(copy[locale]).map(([key, value]) => [
			key,
			typeof value === 'string' ? value.replaceAll('{city}', city) : value,
		]),
	) as MapCopy;
}
