import { expect, it } from 'vitest';
import {
	closedTrendPoints,
	isClosedDay,
	recordClosedThrough,
	trendClosedThrough,
} from './closedWindow';

it('drops the open day and unfinished buckets', () => {
	const points = [
		'2026-10-01',
		'2026-11-01',
		'2026-11-02',
		'2026-11-09',
		'2026-11-10',
		'2026-11-11',
	].map((date) => ({ date }));
	expect(closedTrendPoints(points, 'day', '2026-11-10')).toEqual(points.slice(0, -1));
	expect(closedTrendPoints(points.slice(2, 4), 'week', '2026-11-10')).toEqual([points[2]]);
	expect(closedTrendPoints(points.slice(0, 2), 'month', '2026-11-10')).toEqual([points[0]]);
});

it('treats every day as open when no anchor exists', () => {
	expect(isClosedDay('2026-11-10', null)).toBe(false);
	expect(closedTrendPoints([{ date: '2026-11-10' }], 'day', null)).toEqual([]);
	expect(recordClosedThrough(null)).toBeNull();
});

it('treats the newest daily date as open without a record anchor', () => {
	expect(trendClosedThrough(null, [])).toBeNull();
	expect(trendClosedThrough(null, [{ date: '2026-03-01' }, { date: '2026-02-27' }])).toBe(
		'2026-02-28',
	);
	expect(
		closedTrendPoints(
			[{ date: '2026-03-01' }],
			'day',
			trendClosedThrough(null, [{ date: '2026-03-01' }]),
		),
	).toEqual([]);
});
