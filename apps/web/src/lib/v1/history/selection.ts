export function strictIsoDate(value: unknown): value is string {
	if (typeof value !== 'string') return false;
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (!match) return false;

	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	if (year === 0) return false;
	const candidate = new Date(0);
	candidate.setUTCHours(0, 0, 0, 0);
	candidate.setUTCFullYear(year, month - 1, day);
	return (
		candidate.getUTCFullYear() === year &&
		candidate.getUTCMonth() === month - 1 &&
		candidate.getUTCDate() === day
	);
}

export function addIsoDays(date: string, days: number): string {
	if (!strictIsoDate(date) || !Number.isInteger(days)) {
		throw new RangeError('addIsoDays requires a real ISO date and an integer day count');
	}

	const candidate = new Date(`${date}T00:00:00.000Z`);
	candidate.setUTCDate(candidate.getUTCDate() + days);
	return candidate.toISOString().slice(0, 10);
}
