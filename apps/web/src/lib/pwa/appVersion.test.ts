import { describe, expect, it, vi } from 'vitest';
import config from '../../../kit.config.js';
import {
	claimFreshnessReload,
	createFreshnessOnNavigate,
	decideFreshnessReload,
	navigateDocument,
	VERSION_POLL_INTERVAL_MS,
} from './appVersion';

async function expectPending(value: unknown) {
	expect(value).toBeInstanceOf(Promise);
	const settled = vi.fn();
	void (value as Promise<unknown>).then(settled, settled);
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(settled).not.toHaveBeenCalled();
}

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
		await expectPending(pending);
		expect(replace).toHaveBeenCalledExactlyOnceWith(destination.href);
		expect(fallback).not.toHaveBeenCalled();
	});

	it('does not loop on the same address within the poll window when the version check stays stale', async () => {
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
		await expectPending(handler({ willUnload: false, type: 'link', to: { url: destination } }));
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
		await expectPending(handler({ willUnload: false, type: 'link', to: { url: destination } }));
		expect(replace).toHaveBeenCalledTimes(2);
	});

	it('drops chosen map place params from transit:version-reload while navigating to the full address', async () => {
		let clock = 10_000;
		const replace = vi.fn();
		const fallback = vi.fn(() => 'transition');
		const stored = new Map<string, string>();
		const storage = {
			getItem: (key: string) => stored.get(key) ?? null,
			setItem: (key: string, value: string) => {
				stored.set(key, value);
			},
		};
		const handler = createFreshnessOnNavigate({
			hasNewVersion: () => true,
			replace,
			fallback,
			currentOrigin: () => 'https://transit.test',
			now: () => clock,
			storage,
		});

		const withPlace = new URL(
			'https://transit.test/map?provider=stm&route=24&near=45.525686%2C-73.594764&nearLabel=123+Main+St&nearPrecision=address#panel',
		);
		await expectPending(handler({ willUnload: false, type: 'link', to: { url: withPlace } }));
		expect(replace).toHaveBeenCalledExactlyOnceWith(withPlace.href);
		expect(JSON.parse(stored.get('transit:version-reload') ?? 'null')).toEqual({
			url: 'https://transit.test/map?provider=stm&route=24#panel',
			at: 10_000,
		});

		// After clearing the chosen place, the once-a-minute guard still matches the reduced address.
		clock += 10_000;
		const cleared = new URL('https://transit.test/map?provider=stm&route=24#panel');
		expect(handler({ willUnload: false, type: 'link', to: { url: cleared } })).toBe('transition');
		expect(replace).toHaveBeenCalledOnce();
		expect(fallback).toHaveBeenCalledOnce();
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

		// Reading window.sessionStorage itself throws SecurityError when site storage is blocked.
		const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
		Object.defineProperty(globalThis, 'sessionStorage', {
			configurable: true,
			get() {
				throw new DOMException('storage disabled', 'SecurityError');
			},
		});
		try {
			expect(claimFreshnessReload('https://transit.test/lines/24', { now: 5_000 })).toBe(false);
			const guarded = createFreshnessOnNavigate({
				hasNewVersion: () => true,
				replace,
				fallback,
				currentOrigin: () => 'https://transit.test',
				now: () => 5_000,
			});
			expect(
				guarded({
					willUnload: false,
					type: 'link',
					to: { url: new URL('https://transit.test/lines/24') },
				}),
			).toBe('transition');
			expect(replace).not.toHaveBeenCalled();
		} finally {
			if (originalStorage) {
				Object.defineProperty(globalThis, 'sessionStorage', originalStorage);
			} else {
				delete (globalThis as Record<string, unknown>).sessionStorage;
			}
		}
	});
});

describe('navigateDocument', () => {
	function makeTarget(href: string) {
		const calls: string[] = [];
		const target = {
			location: {
				href,
				assign: vi.fn((url: string) => {
					calls.push(`assign:${url}`);
				}),
				replace: vi.fn((url: string) => {
					calls.push(`replace:${url}`);
				}),
				reload: vi.fn(() => {
					calls.push('reload');
				}),
			},
			history: {
				pushState: vi.fn((_state: unknown, _title: string, url?: string | URL | null) => {
					calls.push(`pushState:${String(url)}`);
				}),
				replaceState: vi.fn((_state: unknown, _title: string, url?: string | URL | null) => {
					calls.push(`replaceState:${String(url)}`);
				}),
			},
		};
		return { target, calls };
	}

	it('reloads instead of scrolling when targeting the same address with a fragment', () => {
		const assignCase = makeTarget('https://transit.test/metrics#about-transit');
		navigateDocument('https://transit.test/metrics#about-transit', 'assign', assignCase.target);
		expect(assignCase.calls).toEqual(['reload']);

		const replaceCase = makeTarget('https://transit.test/metrics#about-transit');
		navigateDocument('https://transit.test/metrics#about-transit', 'replace', replaceCase.target);
		expect(replaceCase.calls).toEqual([
			'replaceState:https://transit.test/metrics#about-transit',
			'reload',
		]);
	});

	it('updates the fragment first and then reloads when only the fragment differs', () => {
		const assignCase = makeTarget('https://transit.test/metrics#live-positions');
		navigateDocument('https://transit.test/metrics#about-transit', 'assign', assignCase.target);
		expect(assignCase.calls).toEqual([
			'pushState:https://transit.test/metrics#about-transit',
			'reload',
		]);

		const replaceCase = makeTarget('https://transit.test/metrics');
		navigateDocument('https://transit.test/metrics#about-transit', 'replace', replaceCase.target);
		expect(replaceCase.calls).toEqual([
			'replaceState:https://transit.test/metrics#about-transit',
			'reload',
		]);
	});

	it('assigns or replaces normally when moving to another page or query', () => {
		const assignCase = makeTarget('https://transit.test/lines');
		navigateDocument('https://transit.test/metrics#about-transit', 'assign', assignCase.target);
		expect(assignCase.calls).toEqual(['assign:https://transit.test/metrics#about-transit']);

		const replaceCase = makeTarget('https://transit.test/lines?provider=demo');
		navigateDocument('https://transit.test/lines/24?provider=demo', 'replace', replaceCase.target);
		expect(replaceCase.calls).toEqual(['replace:https://transit.test/lines/24?provider=demo']);
	});
});
