import { browser } from '$app/env';
import { getV1Runtime } from '#lib/live/runtime.ts';

export function noteServerTime(response: Pick<Response, 'ok' | 'headers'>): void {
	if (!browser || !response.ok) return;
	const dateHeader = response.headers.get('date');
	if (!dateHeader) return;
	const dateMs = Date.parse(dateHeader);
	if (Number.isNaN(dateMs)) return;
	const age = response.headers.get('age')?.trim() ?? '0';
	// A cached response is valid data, but its Date/Age pair is not a fresh clock sample.
	if (!/^\d+$/.test(age) || Number(age) !== 0) return;
	getV1Runtime().clock.noteServerEpochMs(dateMs);
}
