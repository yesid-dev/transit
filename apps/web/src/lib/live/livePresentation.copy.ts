import type { Locale } from '#lib/i18n/index.ts';

export const liveMapStatusCopy = {
	en: {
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
		feedNotResponding: (age: string) => `Live feed not responding. Last update ${age}.`,
		feedAgeUnknown: 'Data may be out of date.',
		feedNotRespondingShort: 'not responding',
	},
	fr: {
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
	},
} as const satisfies Record<
	Locale,
	{
		latestReport: string;
		liveUnavailable: string;
		liveNoVehicles: string;
		familyVehicles: string;
		familyTrips: string;
		familyDepartures: string;
		familyAlerts: string;
		selectedFamilyFailure: (family: string, retained: boolean) => string;
		feedNotResponding: (age: string) => string;
		feedAgeUnknown: string;
		feedNotRespondingShort: string;
	}
>;

export const liveTripStatusCopy = {
	en: {
		latestReport: 'Latest report',
		refreshUnavailable: 'Refresh unavailable',
		reportBehind: 'Report behind schedule',
		retainedReport: 'Showing the last report received. Its predictions may no longer be current.',
	},
	fr: {
		latestReport: 'Dernier rapport',
		refreshUnavailable: 'Actualisation indisponible',
		reportBehind: 'Rapport en retard',
		retainedReport:
			'Le dernier rapport reçu reste affiché. Ses prévisions peuvent ne plus être à jour.',
	},
} as const satisfies Record<
	Locale,
	{
		latestReport: string;
		refreshUnavailable: string;
		reportBehind: string;
		retainedReport: string;
	}
>;
