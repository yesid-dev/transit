import { defineCopy, type Locale } from '#lib/i18n/copy.ts';
import { liveMapStatusCopy } from '#lib/live/livePresentation.copy.ts';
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
		speed: 'Speed',
		waits: 'Extra wait',
	},
	fr: {
		stops: 'Arrêts en retard',
		corridors: 'Retard à l’horaire',
		'clear-run': 'Ralentissements',
		speed: 'Vitesse',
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
		stops: 'Part des passages enregistrés qui étaient en retard',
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
		speed: 'Speed in view',
		waits: 'Extra wait in view',
	},
	fr: {
		stops: 'Arrêts en retard en vue',
		corridors: 'Retards à l’horaire en vue',
		'clear-run': 'Ralentissements en vue',
		speed: 'Vitesses en vue',
		waits: 'Attentes en plus en vue',
	},
};

/** Late stops rows show stop codes, so the answer and the list name the line when there is one. */
export const lateStopsCopy: Record<
	Locale,
	{
		answer: (stop: string | null, name: string, line: string | null) => string;
		list: (line: string) => string;
	}
> = {
	en: {
		answer: (stop, name, line) =>
			`is the highest late share of recorded stop arrivals in view${line ? `: line ${line} at` : ', at'} stop ${stop}, ${name}.`,
		list: (line) => `${recordLayerListLabels.en.stops}, line ${line}`,
	},
	fr: {
		answer: (stop, name, line) =>
			`est la part de passages enregistrés en retard la plus élevée en vue${line ? `\u00a0: ligne ${line} à` : ', à'} l’arrêt ${stop}, ${name}.`,
		list: (line) => `${recordLayerListLabels.fr.stops}, ligne ${line}`,
	},
};

const NB = '\u00a0';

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
		liveLoading: 'Loading live vehicles…',
		switchingCity: 'Loading map…',
		recordLoading: 'Loading the Record map…',
		threeDBuilding: 'Building 3D view…',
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
		entityVehicle: 'Vehicle',
		entityStop: 'Stop',
		legendTitle: 'Show',
		legend: {
			title: 'Legend',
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
		...liveMapStatusCopy.en,
		motion: {
			label: 'Position',
			setting: 'Estimated positions',
			smooth: 'Estimated',
			raw: 'Reported',
			toSmooth: 'Animate estimated positions between reports',
			hintSmooth: 'Show where vehicles should be now, not where they last reported',
			unavailable: 'Estimated positions are unavailable with reduced motion enabled.',
			paused: 'Estimated positions are paused while live updates are paused.',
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
		liveLoading: 'Chargement des véhicules en direct…',
		switchingCity: 'Chargement de la carte…',
		recordLoading: 'Chargement de la carte du bilan…',
		threeDBuilding: 'Préparation de la vue 3D…',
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
		entityVehicle: 'Véhicule',
		entityStop: 'Arrêt',
		legendTitle: 'Afficher',
		legend: {
			title: 'Légende',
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
		...liveMapStatusCopy.fr,
		motion: {
			label: 'Position',
			setting: 'Positions estimées',
			smooth: 'Estimées',
			raw: 'Signalées',
			toSmooth: 'Animer les positions estimées entre les relevés',
			hintSmooth:
				'Montrer où les véhicules devraient être maintenant, plutôt que leur dernière position transmise',
			unavailable: 'Les positions estimées sont indisponibles avec les animations réduites.',
			paused: 'Les positions estimées sont en pause quand les mises à jour sont suspendues.',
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
