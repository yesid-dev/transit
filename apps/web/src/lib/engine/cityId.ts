// Only the city id rule, so client code that checks a city id does not bundle the catalogue.
import type { CityId } from '../../../../../contracts/v2.ts';
import { city_id } from './question-catalogue.json';

export type { CityId };

/** The city id form the Engine's catalogue declares, unanchored: one segment of a path pattern. */
export const CITY_ID_SEGMENT: string = city_id;

/** The one form a city id takes in a question path. */
export const CITY_ID = new RegExp(`^(?:${CITY_ID_SEGMENT})$`);

export function validCityId(id: string | null | undefined): id is CityId {
	return Boolean(id && CITY_ID.test(id));
}

export function parseCityId(id: string): CityId {
	if (!validCityId(id)) throw new Error(`Invalid city ID: ${id}`);
	return id;
}
