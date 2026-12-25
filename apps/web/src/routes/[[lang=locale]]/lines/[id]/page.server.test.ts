import { beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
	ctx: { fetch: vi.fn(), providerId: 'octranspo', manifest: { provider: 'octranspo' } },
	getRoute: vi.fn(),
	getRecordAnswer: vi.fn(),
}));

vi.mock('#lib/server/engine.ts', () => ({ getRecordAnswer: harness.getRecordAnswer }));

vi.mock('#lib/providers/repositories/static.ts', () => ({
	getRoute: (...args: unknown[]) => harness.getRoute(...args),
}));

import { render, waitFor } from '@testing-library/svelte';
import LineScheduleCard from '#lib/features/lines/LineScheduleCard.svelte';
import { plannedInterval, towardReading } from '#lib/site/presenter.ts';
import { READY_WAIT_MS } from '#lib/server/readyAnswers.ts';
import { rememberRequestEdition } from '#lib/server/timetable.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import { load } from './+page.server';

function event(id = '24'): Parameters<typeof load>[0] {
	return {
		params: { id },
		url: new URL(`https://transit.yesid.dev/lines/${id}`),
		fetch: vi.fn(),
		platform: undefined,
		parent: async () => ({
			v1: { manifest: harness.ctx.manifest },
			providerId: harness.ctx.providerId,
			provider: {
				inputs: { vehicle_positions: true, trip_updates: true },
				lines_without_live_data: [],
				timezone: 'America/Toronto',
			},
			lang: 'en',
			schedule: { routes: [{ id: '24', short: '24', long: 'Sherbrooke' }], stops: [] },
		}),
		request: new Request(`https://transit.yesid.dev/lines/${id}`),
	} as unknown as Parameters<typeof load>[0];
}

function archive(cells: unknown[]) {
	return {
		kind: 'answer',
		answer: { form: 'series', cells, evidence: { days_included: ['2026-11-15'] } },
	};
}

beforeEach(() => {
	harness.getRoute.mockReset().mockResolvedValue(null);
	harness.getRecordAnswer.mockReset().mockResolvedValue({ kind: 'unconfigured' });
});

describe('Line Record and Schedule on transit1', () => {
	it('distinguishes unknown lines from lines in the archive', async () => {
		harness.getRecordAnswer.mockResolvedValueOnce(archive([]));
		await expect(load(event('unknown'))).rejects.toMatchObject({ status: 404 });
		harness.getRecordAnswer.mockResolvedValueOnce(archive([{ key: { line: 'retired' } }]));
		expect(await load(event('retired'))).toMatchObject({
			seed: { id: 'retired' },
			outsideCurrentTimetable: true,
		});
	});

	it('draws the page at once for a line nothing has confirmed yet, and waits for it', async () => {
		harness.getRecordAnswer.mockResolvedValueOnce({ kind: 'unreachable' });
		const data = await load(framed('', 'unconfirmed'));
		expect(data).toMatchObject({
			seed: { id: 'unconfirmed' },
			confirming: { from: '2026-11-08', to: '2026-11-14', identity: expect.any(Promise) },
		});
		await expect(data?.confirming?.identity).resolves.toEqual({ kind: 'busy' });
		await data?.record?.sections[0]?.answer;
		// Its readings wait for the line: only its identity was asked.
		expect(harness.getRecordAnswer).toHaveBeenCalledOnce();
	});

	it.each([
		['no complete day to ask about', { record_from: '2099-01-01', record_through: null }, null],
		[
			'only days below their coverage floor',
			{ record_from: '2026-11-01', record_through: '2026-11-15' },
			{ days_included: [], days_excluded_low_coverage: ['2026-11-15'], days_pending: [] },
		],
	])(
		'answers 404 for a line outside the timetable of a city with %s',
		async (_, record, evidence) => {
			const request = event('9999');
			const boot = await request.parent();
			const provider = { ...boot.provider, ...record };
			Object.assign(request, { parent: async () => ({ ...boot, provider }) });
			if (evidence)
				harness.getRecordAnswer.mockResolvedValueOnce({
					kind: 'answer',
					answer: { form: 'series', cells: [], evidence },
				});
			await expect(load(request)).rejects.toMatchObject({
				status: 404,
				body: { code: 'LINE_NOT_FOUND' },
			});
			expect(harness.getRecordAnswer).toHaveBeenCalledTimes(evidence ? 1 : 0);
		},
	);

	it.each(['record', 'live'])(
		'draws the %s page when the city’s timetable has not been read',
		async (mode) => {
			const request = framed('&frameMode=' + mode);
			const boot = await request.parent();
			const late = Promise.withResolvers<ScheduleEdition | null>();
			Object.assign(request, { parent: async () => ({ ...boot, schedule: null }) });
			rememberRequestEdition(request.request, null, () => late.promise);
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			const loading = load(request);
			await vi.advanceTimersByTimeAsync(1500 + READY_WAIT_MS);
			const data = await loading;
			vi.useRealTimers();
			expect(data).toMatchObject({ seed: { id: '24' }, outsideCurrentTimetable: false });
			late.resolve({
				date: '2026-11-14',
				routes: [{ id: '24', short: '24', long: 'Sherbrooke', type: 3 }],
				stops: [],
			});
			// The browser loads the page again, now with the line's names and stops.
			await expect(data?.confirming?.identity).resolves.toEqual({
				kind: 'answer',
				answer: { state: 'available', refresh: true },
			});
			expect(await data?.capture).toBeNull();
			expect(harness.getRecordAnswer).not.toHaveBeenCalled();
			expect(request.fetch).not.toHaveBeenCalled();
		},
	);

	it('asks the readings of a line the Record confirms when the timetable never comes', async () => {
		harness.getRecordAnswer.mockResolvedValueOnce(archive([{ key: { line: '24' } }]));
		const request = framed();
		const boot = await request.parent();
		Object.assign(request, { parent: async () => ({ ...boot, schedule: null }) });
		const data = await load(request);
		expect(data?.confirming).toBeUndefined();
		expect(data?.record?.sections[0]?.answer).toEqual({ kind: 'unconfigured' });
	});

	const dates = 'recordFrom=2026-11-08&recordTo=2026-11-14';
	function framed(query = '', id = '24') {
		const request = event(id);
		Object.assign(request, {
			url: new URL(`https://transit1.yesid.dev/lines/${id}?${dates}${query}`),
		});
		return request;
	}

	it('streams scoped sections independently, including when snapshot boot fails', async () => {
		const request = framed('&direction=1');
		const boot = await request.parent();
		Object.assign(request, {
			parent: async () => ({ ...boot, v1: null }),
		});
		harness.getRecordAnswer.mockImplementationOnce(() => new Promise(() => {}));
		const data = await load(request);
		expect(harness.getRecordAnswer).not.toHaveBeenCalledWith(
			{ path: '/measure', parameters: { measure: 'on_time', group: 'line', line: '24' } },
			expect.anything(),
		);
		expect(data?.record).toMatchObject({ direction: '1', city: 'octranspo' });
		expect(data?.record?.sections.map(({ section }: { section: string }) => section)).toEqual([
			'punctuality',
			'daily',
			'hourly',
			'directions',
			'stops',
			'waiting',
			'offered',
			'delivery',
			'late',
			'crowding',
			'alerts',
			'frequency',
			'boundaries',
		]);
		const period = expect.objectContaining({
			from: '2026-11-08',
			to: '2026-11-14',
			city: 'octranspo',
		});
		expect(harness.getRecordAnswer).toHaveBeenCalledWith(
			{
				path: '/measure',
				parameters: { measure: 'punctuality', group: 'stop', line: '24', direction: '1' },
			},
			period,
		);
		expect(harness.getRecordAnswer).toHaveBeenCalledWith(
			{
				path: '/ranking',
				parameters: { measure: 'late', kind: 'departure', line: '24', limit: '8', direction: '1' },
			},
			period,
		);
		expect(harness.getRecordAnswer).toHaveBeenCalledWith(
			{ path: '/measure', parameters: { measure: 'alert_counts', line: '24', alert_details: '1' } },
			period,
		);
		expect(harness.getRecordAnswer).toHaveBeenCalledWith(
			{ path: '/measure', parameters: { measure: 'punctuality', group: 'direction', line: '24' } },
			period,
		);
		expect(harness.getRecordAnswer).toHaveBeenCalledWith(
			{ path: '/measure', parameters: { measure: 'waiting_and_gaps', line: '24', direction: '1' } },
			period,
		);
		expect(harness.getRecordAnswer).toHaveBeenCalledWith(
			{
				path: '/measure',
				parameters: { measure: 'scheduled_frequency', group: 'hour', line: '24', direction: '1' },
			},
			period,
		);
		expect(await data?.record?.sections.at(-1)?.answer).toEqual({ kind: 'unconfigured' });
		expect(harness.getRoute).not.toHaveBeenCalled();
	});

	it('redirects the old Schedule URL with its choices before requesting answers', async () => {
		await expect(load(framed('&tab=schedule&direction=1&dayType=sunday'))).rejects.toMatchObject({
			status: 308,
			location: `/lines/24?${dates}&direction=1&dayType=sunday&frameMode=record#schedule`,
		});
		expect(harness.getRecordAnswer).not.toHaveBeenCalled();
	});

	it('streams capture, predictions and the schedule without requesting a legacy route', async () => {
		const request = framed('&frameMode=live');
		vi.mocked(request.fetch).mockImplementation(() => new Promise(() => {}));
		const data = await load(request);
		expect(data?.frameLive).toBe(true);
		expect(data?.capture).toBeInstanceOf(Promise);
		expect(data?.trips).toBeInstanceOf(Promise);
		expect(data?.record?.sections.map(({ section }: { section: string }) => section)).toEqual([
			'punctuality',
			'frequency',
			'boundaries',
		]);
		expect(vi.mocked(request.fetch).mock.calls.map(([url]) => url)).toEqual([
			'/api/live?city=octranspo',
			'/api/live-trips?city=octranspo&line=24',
		]);
		expect(harness.getRoute).not.toHaveBeenCalled();
	});

	it('keeps old live addresses and only reads the selected mode', async () => {
		await expect(load(framed('&tab=detail'))).rejects.toMatchObject({
			status: 308,
			location: `/lines/24?${dates}&frameMode=live`,
		});
		expect(harness.getRecordAnswer).not.toHaveBeenCalled();
	});

	it('loads historical readings for a line outside the current timetable', async () => {
		const request = framed('&frameMode=record');
		request.params.id = 'seasonal';
		harness.getRecordAnswer.mockResolvedValueOnce(archive([{ key: { line: 'seasonal' } }]));
		const data = await load(request);
		expect(data?.outsideCurrentTimetable).toBe(true);
		expect(data?.record?.line).toBe('seasonal');
		expect(harness.getRecordAnswer).toHaveBeenCalledWith(
			{
				path: '/measure',
				parameters: { measure: 'punctuality', group: 'stop', line: 'seasonal' },
			},
			expect.objectContaining({ from: '2026-11-08', to: '2026-11-14' }),
		);
		expect(request.fetch).not.toHaveBeenCalled();
	});

	it('returns a Live state for an archived line after only its identity lookup', async () => {
		const request = framed('&frameMode=live');
		request.params.id = 'seasonal';
		harness.getRecordAnswer.mockResolvedValueOnce(archive([{ key: { line: 'seasonal' } }]));
		expect(await load(request)).toMatchObject({
			frameLive: true,
			outsideCurrentTimetable: true,
			capture: null,
			trips: null,
			record: null,
		});
		expect(request.fetch).not.toHaveBeenCalled();
		expect(harness.getRecordAnswer).toHaveBeenCalledOnce();
	});
});

describe('Line Live Schedule card', () => {
	const weekday = {
		period_text: { en: 'Morning peak', fr: 'Pointe du matin' },
		start_hour: 6,
		end_hour: 9,
		day_type: 'weekday',
		days: 5,
		scheduled_trips: 105,
		scheduled_clock_hours: 15,
		scheduled_frequency: 7,
	};
	const measured = { state: 'measured', state_text: { en: '', fr: '' } };
	const evidence = { counts: {}, days_included: ['2026-11-09'] };
	const toward = (rate: number) => ({ ...weekday, scheduled_frequency: rate });

	beforeEach(() => {
		harness.getRecordAnswer.mockImplementation(async ({ parameters }) => {
			if (parameters.measure === 'scheduled_frequency' && parameters.group === 'direction')
				return {
					kind: 'answer',
					answer: {
						form: 'series',
						coverage_note: null,
						evidence,
						cells: [0, 1].map((direction) => ({
							...measured,
							key: { direction },
							value: {},
							evidence: { ...evidence, periods: [toward(direction === 0 ? 4 : 3)] },
						})),
					},
				};
			if (parameters.measure === 'scheduled_frequency')
				return {
					kind: 'answer',
					answer: {
						...measured,
						form: 'measure',
						coverage_note: null,
						value: { scheduled_frequency: 7 },
						evidence: { ...evidence, periods: [weekday] },
					},
				};
			if (parameters.measure === 'service_delivered')
				return {
					kind: 'answer',
					answer: { form: 'series', coverage_note: null, evidence, cells: [] },
				};
			return { kind: 'unconfigured' };
		});
	});

	it.each(['en', 'fr'] as const)(
		'reads the planned frequency toward the busier terminus (%s)',
		async (locale) => {
			const url = new URL(
				'https://transit1.yesid.dev/lines/24?recordFrom=2026-11-08&recordTo=2026-11-14&frameMode=live',
			);
			const request = event('24');
			Object.assign(request, { url });
			const data = await load(request);
			const { container } = render(LineScheduleCard, {
				record: data!.record!,
				locale,
				url,
				headsigns: { 0: 'Tunney’s Pasture', 1: 'Blair' },
			});
			const expected = `${plannedInterval(4, locale)} ${towardReading('Tunney’s Pasture', locale, undefined, false)}`;
			await waitFor(() =>
				expect(container.querySelector('#frequency')).toHaveTextContent(expected),
			);
			expect(container.querySelector('#frequency')).not.toHaveTextContent(
				locale === 'fr' ? 'Inconnu' : 'Unknown',
			);
		},
	);
});
