export interface ClosedAvailabilityIndex {
	readonly families?: readonly {
		readonly family: string;
		readonly last_available_date?: string | null;
	}[];
}

export function recordClosedThrough(index: ClosedAvailabilityIndex | null): string | null {
	for (const family of ['network', 'lines', 'hotspots']) {
		const date = index?.families?.find((row) => row.family === family)?.last_available_date;
		if (date) return date;
	}
	return null;
}

export function isClosedDay(date: string, closedThrough: string | null): boolean {
	return closedThrough != null && date <= closedThrough;
}

export function closedTrendPoints<T extends { readonly date: string }>(
	points: readonly T[],
	grain: 'day' | 'week' | 'month',
	closedThrough: string | null,
): readonly T[] {
	return points.filter((point) => {
		const end = new Date(`${point.date}T00:00:00Z`);
		if (grain === 'week') end.setUTCDate(end.getUTCDate() + 6);
		if (grain === 'month') end.setUTCMonth(end.getUTCMonth() + 1, 0);
		return isClosedDay(end.toISOString().slice(0, 10), closedThrough);
	});
}

export function trendClosedThrough(
	index: ClosedAvailabilityIndex | null,
	series: readonly { readonly date: string }[],
): string | null {
	const anchor = recordClosedThrough(index);
	if (anchor) return anchor;
	const newest = series
		.map((p) => p.date)
		.sort()
		.at(-1);
	if (!newest) return null;
	const day = new Date(newest + 'T00:00:00Z');
	day.setUTCDate(day.getUTCDate() - 1);
	return day.toISOString().slice(0, 10);
}
