import { readFileSync } from 'node:fs';

export const fixture = (name: string) =>
	JSON.parse(readFileSync(new URL(`./${name}.json`, import.meta.url), 'utf8'));
export const epoch = Date.parse(fixture('departures').generated_utc);
export const line = fixture('routes-index').routes[0].id;
export const stop = Object.keys(fixture('departures').stops)[0];

/** The screens the layout grid draws; `leave-screen.spec.ts` leaves each of them. */
export const pages = [
	'/',
	'/map?provider=stm&vehicle=layout-bus',
	'/lines',
	'/stops',
	'/stops?q=Fixture',
	`/stops?route=${line}`,
	`/lines/${line}`,
	`/lines/${line}?tab=detail`,
	`/stop/${stop}`,
	`/stop/${stop}?tab=detail`,
	'/network',
	'/rankings',
	'/alerts',
	'/receipt',
	'/receipt?date=2026-08-30',
	'/status',
	'/vehicle/40061?frameMode=live',
	`/search?q=${encodeURIComponent(fixture('stops-index').stops[0].name)}`,
];
