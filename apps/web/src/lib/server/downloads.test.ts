import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineQuestion } from './engineQuestion.ts';
import type { EngineResult } from './engineTransport.ts';

const queryMock =
	vi.fn<
		(
			question: EngineQuestion,
			schema: unknown,
			visitorIp?: string | null,
		) => Promise<EngineResult<unknown>>
	>();

vi.mock('./engine.ts', () => ({
	query: (...args: Parameters<typeof queryMock>) => queryMock(...args),
}));

import { downloadWindow, getDownloadWindow } from './downloads.ts';

const licence = {
	name: { en: 'CC BY 4.0', fr: 'CC BY 4.0' },
	checked_on: '2026-11-22',
	attribution: { en: 'Demo Transit', fr: 'Demo Transit' },
	url: { en: 'https://example.org/licence', fr: 'https://example.org/licence' },
	changes: { en: 'Modified', fr: 'Modifié' },
	non_endorsement: { en: 'Independent', fr: 'Indépendant' },
	limits: { en: 'As is', fr: 'Tel quel' },
	contact: 'contact@yesid.dev',
};

function dayListing(serviceDate: string) {
	return {
		city: 'demo',
		service_date: serviceDate,
		cleaning_version: '13',
		status: 'complete' as const,
		alerts_not_tracked: false,
		files: [
			{
				name: 'stop_events.parquet',
				byte_size: 4_800_000,
				sha256: '1'.repeat(64),
				url: `https://data.yesid.dev/v2/demo/download/${serviceDate}/stop_events.parquet?version=13`,
			},
		],
		readme_url: null,
		licence,
	};
}

describe('downloads server loader', () => {
	beforeEach(() => {
		queryMock.mockReset();
	});

	it('keeps the full selected period without 7-day slicing', () => {
		expect(downloadWindow({ from: '2026-10-13', to: '2026-11-27' })).toEqual({
			from: '2026-10-13',
			to: '2026-11-27',
		});
	});

	it('fetches multi-day download periods in one range request', async () => {
		queryMock.mockResolvedValue({
			kind: 'answer',
			answer: {
				city: 'demo',
				from: '2026-11-01',
				to: '2026-11-10',
				cleaning_version: '13',
				unavailable: false,
				days: Array.from({ length: 10 }, (_, i) =>
					dayListing(`2026-11-${String(i + 1).padStart(2, '0')}`),
				),
			},
		});

		const result = await getDownloadWindow(
			'demo',
			{ from: '2026-11-01', to: '2026-11-10' },
			'192.0.2.1',
		);

		expect(queryMock).toHaveBeenCalledTimes(1);
		expect(queryMock.mock.calls[0]?.[0]).toMatchObject({
			path: '/demo/download',
			parameters: { from: '2026-11-01', to: '2026-11-10' },
		});
		expect(result.kind).toBe('answer');
		expect(result.unavailable).toBe(false);
		expect(result.listings).toHaveLength(10);
	});

	it('falls back to per-day requests when an older proxy rejects range params with 400', async () => {
		queryMock
			.mockResolvedValueOnce({ kind: 'unreachable', status: 400 })
			.mockResolvedValueOnce({ kind: 'answer', answer: dayListing('2026-11-01') })
			.mockResolvedValueOnce({ kind: 'answer', answer: dayListing('2026-11-02') });

		const result = await getDownloadWindow('demo', { from: '2026-11-01', to: '2026-11-02' });

		expect(queryMock).toHaveBeenCalledTimes(3);
		expect(result.kind).toBe('answer');
		expect(result.unavailable).toBe(false);
		expect(result.listings.map((day) => day.service_date)).toEqual(['2026-11-01', '2026-11-02']);
	});
});
