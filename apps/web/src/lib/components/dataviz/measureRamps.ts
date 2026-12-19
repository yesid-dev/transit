/** Ordered five-step CVD-safe spectrum shared by Record layers, heatmaps, and live crowding. */
export const measureRamps = {
	crowding: [
		'var(--chart-severity-0)',
		'var(--chart-severity-1)',
		'var(--chart-severity-2)',
		'var(--chart-severity-3)',
		'var(--chart-severity-4)',
	] as const,
};

export const measureRampInk = [
	'var(--chart-severity-ink-0)',
	'var(--chart-severity-ink-1)',
	'var(--chart-severity-ink-2)',
	'var(--chart-severity-ink-3)',
	'var(--chart-severity-ink-4)',
] as const;
