import { describe, expect, it, vi } from 'vitest';
import config from '../../../kit.config.js';
import {
	claimFreshnessReload,
	createFreshnessOnNavigate,
	decideFreshnessReload,
	VERSION_POLL_INTERVAL_MS,
} from './appVersion';

describe('decideFreshnessReload', () => {
	it('does not reload when no new version is detected', () => {
		expect(
			decideFreshnessReload({
				hasNewVersion: false,
				willUnload: false,
				toHref: 'https://transit.yesid.dev/map',
			}),
		).toEqual({ reload: false, href: null });
	});

	it('reloads into the target on the next in-app navigation when a new version is live', () => {
		expect(
			decideFreshnessReload({
				hasNewVersion: true,
				willUnload: false,
				toHref: 'https://transit.yesid.dev/network',
			}),
		).toEqual({ reload: true, href: 'https://transit.yesid.dev/network' });
	});

	it('does not double-reload a navigation that already unloads the document', () => {
		expect(
			decideFreshnessReload({
				hasNewVersion: true,
				willUnload: true,
				toHref: 'https://example.com/elsewhere',
			}),
		).toEqual({ reload: false, href: null });
	});

	it('does not reload a leave-the-app navigation with no in-app target', () => {
		for (const toHref of [null, undefined, '']) {
			expect(decideFreshnessReload({ hasNewVersion: true, willUnload: false, toHref })).toEqual({
				reload: false,
				href: null,
			});
		}
	});
});

describe('version poll cadence contract', () => {
	it('is a positive interval (polling is armed)', () => {
		expect(VERSION_POLL_INTERVAL_MS).toBeGreaterThan(0);
	});

	it('matches kit.version.pollInterval in kit.config.js', () => {
		expect(config.version?.pollInterval).toBe(VERSION_POLL_INTERVAL_MS);
	});
});

describe('createFreshnessOnNavigate', () => {
	function memoryStorage() {
		const map = new Map<string, string>();
		return {
			getItem: (key: string) => map.get(key) ?? null,
			setItem: (key: string, value: string) => {
				map.set(key, value);
			},
		};
	}

	it('replaces location and returns a pending promise when data arrival reveals a new version', async () => {
		let updated = false;
		const replace = vi.fn();
		const fallback = vi.fn(() => 'transition');
		const storage = memoryStorage();
		const handler = createFreshnessOnNavigate({
			hasNewVersion: () => updated,
			replace,
			fallback,
			currentOrigin: () => 'https://transit.test',
			now: () => 1_000,
			storage,
		});

		const destination = new URL('https://transit.test/lines/24');
		// Before deploy: runs normal fallback (viewTransition).
		expect(handler({ willUnload: false, type: 'link', to: { url: destination } })).toBe(
			'transition',
		);
		expect(replace).not.toHaveBeenCalled();
		expect(fallback).toHaveBeenCalledOnce();

		// Deploy arrives in __data.json x-sveltekit-version before onNavigate runs.
		updated = true;
		fallback.mockClear();
		const pending = handler({ willUnload: false, type: 'link', to: { url: destination } });
		expect(pending).toBeInstanceOf(Promise);
		const settled = await Promise.race([
			Promise.resolve(pending).then(() => 'settled'),
			Promise.resolve('pending'),
		]);
		expect(settled).toBe('pending');
		expect(replace).toHaveBeenCalledExactlyOnceWith(destination.href);
		expect(fallback).not.toHaveBeenCalled();
	});

	it('does not loop on the same address within the poll window when the version check stays stale', () => {
		let clock = 10_000;
		const replace = vi.fn();
		const fallback = vi.fn(() => 'transition');
		const storage = memoryStorage();
		const handler = createFreshnessOnNavigate({
			hasNewVersion: () => true,
			replace,
			fallback,
			currentOrigin: () => 'https://transit.test',
			now: () => clock,
			storage,
		});

		const destination = new URL('https://transit.test/lines/24');
		expect(handler({ willUnload: false, type: 'link', to: { url: destination } })).toBeInstanceOf(
			Promise,
		);
		expect(replace).toHaveBeenCalledOnce();

		// Still stale 10 s later on the same URL: must not loop.
		clock += 10_000;
		expect(handler({ willUnload: false, type: 'link', to: { url: destination } })).toBe(
			'transition',
		);
		expect(replace).toHaveBeenCalledOnce();
		expect(fallback).toHaveBeenCalledOnce();

		// After the 60 s poll window passes, one fresh reload is allowed again.
		clock += VERSION_POLL_INTERVAL_MS;
		expect(handler({ willUnload: false, type: 'link', to: { url: destination } })).toBeInstanceOf(
			Promise,
		);
		expect(replace).toHaveBeenCalledTimes(2);
	});

	it('skips unloading, shallow goto, null-target, cross-origin, and blocked-storage cases', () => {
		const replace = vi.fn();
		const fallback = vi.fn(() => 'transition');
		const storage = memoryStorage();
		const handler = createFreshnessOnNavigate({
			hasNewVersion: () => true,
			replace,
			fallback,
			currentOrigin: () => 'https://transit.test',
			now: () => 5_000,
			storage,
		});

		expect(
			handler({
				willUnload: true,
				type: 'link',
				to: { url: new URL('https://transit.test/lines/24') },
			}),
		).toBe('transition');
		expect(
			handler({
				willUnload: false,
				shallow: true,
				type: 'goto',
				to: { url: new URL('https://transit.test/lines?q=a') },
			}),
		).toBe('transition');
		expect(handler({ willUnload: false, type: 'leave', to: null })).toBe('transition');
		expect(
			handler({
				willUnload: false,
				type: 'link',
				to: { url: new URL('https://other.test/lines/24') },
			}),
		).toBe('transition');
		expect(replace).not.toHaveBeenCalled();

		// Blocked storage fails closed without looping.
		const broken = {
			getItem: () => {
				throw new Error('blocked');
			},
			setItem: () => {
				throw new Error('blocked');
			},
		};
		expect(
			claimFreshnessReload('https://transit.test/lines/24', { now: 5_000, storage: broken }),
		).toBe(false);
	});
});
