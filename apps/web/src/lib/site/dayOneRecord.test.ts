import { describe, expect, it } from 'vitest';
import {
	dayOneLiveRedirect,
	dayOneRecordNotice,
	publishesLiveFeeds,
	screenDayOneNotice,
} from './dayOneRecord.ts';

const established = {
	id: 'city-a',
	record_through: '2026-12-04',
	record_from: '2026-10-13',
	inputs: { vehicle_positions: true, trip_updates: true },
};
const dayOne = { ...established, id: 'city-b', record_through: null, record_from: '2026-12-05' };
const noLive = { ...dayOne, inputs: { vehicle_positions: false, trip_updates: false } };
const tripUpdatesOnly = { ...dayOne, inputs: { vehicle_positions: false, trip_updates: true } };

const at = (path: string) => new URL(path, 'https://transit.yesid.dev');

describe('publishesLiveFeeds', () => {
	it('needs vehicle positions or trip updates', () => {
		expect(publishesLiveFeeds(dayOne)).toBe(true);
		expect(publishesLiveFeeds(tripUpdatesOnly)).toBe(true);
		expect(publishesLiveFeeds(noLive)).toBe(false);
		expect(publishesLiveFeeds(null)).toBe(false);
	});
});

describe('dayOneLiveRedirect', () => {
	it.each([
		['/?provider=city-b', '/?provider=city-b&frameMode=live'],
		['/fr?provider=city-b', '/fr?provider=city-b&frameMode=live'],
		['/network?provider=city-b', '/network?provider=city-b&frameMode=live'],
		['/status?provider=city-b', '/status?provider=city-b&frameMode=live'],
		['/alerts?provider=city-b', '/alerts?provider=city-b&frameMode=live'],
		['/vehicles?provider=city-b', '/vehicles?provider=city-b&frameMode=live'],
		['/lines/7?provider=city-b', '/lines/7?provider=city-b&frameMode=live'],
		['/stop/52?provider=city-b', '/stop/52?provider=city-b&frameMode=live'],
	])('opens %s on Live now', (path, href) => {
		expect(dayOneLiveRedirect(at(path), dayOne)).toBe(href);
	});

	it.each([
		['an explicit Record view', '/?provider=city-b&frameMode=record'],
		['an explicit Live view', '/?provider=city-b&frameMode=live'],
		['a Line tab', '/lines/7?provider=city-b&tab=schedule'],
		['a Record-only listing', '/lines?provider=city-b'],
		['Rankings', '/rankings?provider=city-b'],
		['Download', '/download?provider=city-b'],
		['the map, which already opens on Live', '/map?provider=city-b'],
		['a reading page', '/privacy?provider=city-b'],
	])('leaves %s as asked', (_case, path) => {
		expect(dayOneLiveRedirect(at(path), dayOne)).toBeNull();
	});

	it('never reads the address hash, which a server load is not allowed to read', () => {
		// The address a server load receives throws on `hash`, as the framework's does.
		const url = at('/status?provider=city-b');
		Object.defineProperty(url, 'hash', {
			get() {
				throw new Error('url_hash_unavailable');
			},
		});
		expect(dayOneLiveRedirect(url, dayOne)).toBe('/status?provider=city-b&frameMode=live');
	});

	it('keeps a city with a complete day or omitted record_through on Record', () => {
		expect(dayOneLiveRedirect(at('/?provider=city-a'), established)).toBeNull();
		const omitted = { ...dayOne, record_through: undefined };
		expect(dayOneLiveRedirect(at('/?provider=city-b'), omitted)).toBeNull();
	});

	it('never forces Live on a city without live feeds', () => {
		expect(dayOneLiveRedirect(at('/?provider=city-b'), noLive)).toBeNull();
	});

	it('keeps Vehicles on Record when the city sends no positions or lacks stable IDs', () => {
		expect(dayOneLiveRedirect(at('/vehicles?provider=city-b'), tripUpdatesOnly)).toBeNull();
		const unstableIds = {
			...dayOne,
			inputs: { ...dayOne.inputs, stable_vehicle_ids: false },
		};
		expect(dayOneLiveRedirect(at('/vehicles?provider=city-b'), unstableIds)).toBeNull();
		expect(dayOneLiveRedirect(at('/vehicle/42?provider=city-b'), unstableIds)).toBeNull();
		expect(
			dayOneRecordNotice(at('/vehicles?provider=city-b&frameMode=record'), unstableIds, 'en')?.live,
		).toEqual({
			href: '/?provider=city-b&frameMode=live',
			label: 'View Live now',
		});
		expect(dayOneLiveRedirect(at('/?provider=city-b'), tripUpdatesOnly)).toBe(
			'/?provider=city-b&frameMode=live',
		);
	});

	it('keeps Alerts on Record when the city publishes no notices', () => {
		const silent = {
			...dayOne,
			inputs: { ...dayOne.inputs, i3_alerts: false, service_alerts: false },
		};
		expect(dayOneLiveRedirect(at('/alerts?provider=city-b'), silent)).toBeNull();
	});
});

describe('dayOneRecordNotice', () => {
	it('names the first capture day in English and French', () => {
		const url = at('/?provider=city-b&frameMode=record');
		expect(dayOneRecordNotice(url, dayOne, 'en')).toEqual({
			title: 'No full day recorded yet',
			text: 'transitstats.ca started receiving data on 5 December 2026. The first full-day record will appear after that service day closes.',
			live: { href: '/?provider=city-b&frameMode=live', label: 'View Live now' },
		});
		expect(dayOneRecordNotice(at('/fr?provider=city-b&frameMode=record'), dayOne, 'fr')).toEqual({
			title: 'Aucune journée complète pour l’instant',
			text: 'transitstats.ca reçoit des données depuis le 5 décembre 2026. Le premier bilan quotidien paraîtra après la fin de cette journée de service.',
			live: { href: '/fr?provider=city-b&frameMode=live', label: 'Voir En direct' },
		});
	});

	it('says the same without a date when the first day is not declared', () => {
		const undated = { ...dayOne, record_from: null };
		const url = at('/?provider=city-b&frameMode=record');
		expect(dayOneRecordNotice(url, undated, 'en')?.text).toBe(
			'transitstats.ca has started receiving data. The first full-day record will appear after the first service day closes.',
		);
		expect(dayOneRecordNotice(url, undated, 'fr')?.text).toBe(
			'transitstats.ca a commencé à recevoir des données. Le premier bilan quotidien paraîtra après la fin de la première journée de service.',
		);
	});

	it('is absent once the city has a complete day or when record_through is omitted', () => {
		expect(dayOneRecordNotice(at('/?provider=city-a'), established, 'en')).toBeNull();
		const omitted = { ...dayOne, record_through: undefined };
		expect(dayOneRecordNotice(at('/?provider=city-b&frameMode=record'), omitted, 'en')).toBeNull();
		expect(dayOneRecordNotice(at('/'), null, 'en')).toBeNull();
	});

	it('switches a screen with a Live view in place, keeping its other choices', () => {
		const line = at('/lines/7?provider=city-b&tab=reliability&frameMode=record&period=7-days#top');
		expect(dayOneRecordNotice(line, dayOne, 'en')?.live?.href).toBe(
			'/lines/7?provider=city-b&frameMode=live&period=7-days',
		);
		const map = at('/map?provider=city-b&frameMode=record&mapLayer=stops');
		expect(dayOneRecordNotice(map, dayOne, 'en')?.live?.href).toBe(
			'/map?provider=city-b&frameMode=live',
		);
	});

	it.each([
		['/rankings?provider=city-b', 'en', '/?provider=city-b&frameMode=live'],
		['/download?provider=city-b', 'en', '/?provider=city-b&frameMode=live'],
		['/fr/lines?provider=city-b', 'fr', '/fr?provider=city-b&frameMode=live'],
	] as const)('sends Record-only %s to the Overview in Live now', (path, locale, href) => {
		expect(dayOneRecordNotice(at(path), dayOne, locale)?.live?.href).toBe(href);
	});

	it('sends Vehicles to the Overview when the city sends no positions', () => {
		expect(
			dayOneRecordNotice(at('/vehicles?provider=city-b&frameMode=record'), tripUpdatesOnly, 'en')
				?.live?.href,
		).toBe('/?provider=city-b&frameMode=live');
	});

	it('offers no Live link for a city without live feeds', () => {
		const notice = dayOneRecordNotice(at('/?provider=city-b'), noLive, 'en');
		expect(notice?.text).toContain('transitstats.ca started receiving data on 5 December 2026.');
		expect(notice?.live).toBeNull();
	});
});

describe('screenDayOneNotice', () => {
	const recordFrame = {
		mode: 'record' as const,
		showRail: true,
		liveOnly: false,
		recordOnly: false,
		usesFrameRecord: true,
		map: false,
	};
	const url = at('/?provider=city-b&frameMode=record');

	it('shows on Record screens of a first-day city', () => {
		expect(screenDayOneNotice(url, dayOne, 'en', recordFrame)).not.toBeNull();
		expect(
			screenDayOneNotice(at('/download?provider=city-b'), dayOne, 'en', {
				...recordFrame,
				recordOnly: true,
				usesFrameRecord: false,
			}),
		).not.toBeNull();
	});

	it.each([
		['Live now', { mode: 'live' as const }],
		['a reading or error page', { showRail: false }],
		['a Live-only screen', { liveOnly: true }],
		['a screen without a Record frame', { usesFrameRecord: false }],
	])('stays hidden on %s', (_case, change) => {
		expect(screenDayOneNotice(url, dayOne, 'en', { ...recordFrame, ...change })).toBeNull();
	});

	it('stays hidden for a city with a complete day', () => {
		expect(screenDayOneNotice(url, established, 'en', recordFrame)).toBeNull();
	});

	it('stays hidden on /alerts when the agency publishes no service alerts', () => {
		const silent = {
			...dayOne,
			inputs: { ...dayOne.inputs, i3_alerts: false, service_alerts: false },
		};
		expect(
			screenDayOneNotice(at('/alerts?provider=city-b&frameMode=record'), silent, 'en', recordFrame),
		).toBeNull();
		expect(
			screenDayOneNotice(at('/alerts?provider=city-b&frameMode=record'), dayOne, 'en', recordFrame),
		).not.toBeNull();
	});
});
