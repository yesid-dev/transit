/** The value a test expects to be there; a missing one fails the test and says what was missing. */
export function defined<T>(value: T | undefined, what = 'an expected value'): T {
	if (value === undefined) throw new Error(`Missing ${what}`);
	return value;
}
