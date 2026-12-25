declare global {
	namespace App {
		interface Error {
			message: string;
			code?:
				| 'STOP_NOT_FOUND'
				| 'LINE_NOT_FOUND'
				| 'VEHICLE_NOT_FOUND'
				| 'DEPARTURE_NOT_FOUND'
				| 'TRIP_ENDED'
				| 'TRIP_UNAVAILABLE';
			/** The ended trip's line page, when the live feed still names its line. */
			line?: string;
		}
		interface Locals {
			locale?: 'en' | 'fr';
			/** The page is sent before its subject is confirmed: its first byte must not be held back. */
			waiting?: boolean;
			approximateLocation?: import('#lib/providers/requestLocation').ApproximateLocation | null;
		}
		/** What every page receives: the root layout's city selection, plus a page's own title. */
		interface PageData {
			provider: import('#lib/schemas/providers.ts').PublicCity | null;
			providerId: import('../../contracts/v2.ts').CityId;
			routeTypes: number[];
			schedule: import('#lib/search/searchIndex.ts').ScheduleEdition | null;
			/** Pages that name themselves (a line, a stop, a vehicle) set it in their load. */
			seoTitle?: string;
		}
		interface PageState {
			/** This history entry has the phone search sheet open. */
			searchSheet?: true;
			stopsSearch?: { href: string; data: import('#lib/server/stopListing.ts').StopSearchResult };
		}
	}
}

export {};
