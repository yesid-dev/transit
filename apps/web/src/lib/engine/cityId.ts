// Only the city id rule, so client code that checks a city id does not bundle the catalogue.
import { city_id } from './question-catalogue.json';

/** The one form a city id takes in a question path, as the Engine's catalogue declares it. */
export const CITY_ID = new RegExp(`^(?:${city_id})$`);

export function validCityId(id: string | null | undefined): id is string {
	return Boolean(id && CITY_ID.test(id));
}
