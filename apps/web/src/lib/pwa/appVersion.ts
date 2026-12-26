import { clearNearTargetSearchParams } from '#lib/search/mapNear.ts';

export const VERSION_POLL_INTERVAL_MS = 60_000;
const VERSION_RELOAD_KEY = 'transit:version-reload';

/**
 * Address written to and compared against the tab's reload notes, with chosen map place parameters
 * removed so clearing a place leaves no copy behind in sessionStorage.
 */
export function reloadNoteUrl(href: string): string {
	try {
		const url = new URL(href);
		clearNearTargetSearchParams(url.searchParams);
		return url.href;
	} catch {
		return href;
	}
}

export interface FreshnessReloadDecision {
	readonly reload: boolean;
	readonly href: string | null;
}

const NO_RELOAD: FreshnessReloadDecision = { reload: false, href: null };

export function decideFreshnessReload(input: {
	hasNewVersion: boolean;
	willUnload: boolean;
	toHref: string | null | undefined;
}): FreshnessReloadDecision {
	if (!input.hasNewVersion) return NO_RELOAD;
	if (input.willUnload) return NO_RELOAD;
	if (!input.toHref) return NO_RELOAD;
	return { reload: true, href: input.toHref };
}

type ReloadStorage = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): ReloadStorage | undefined {
	try {
		return typeof sessionStorage === 'undefined' ? undefined : sessionStorage;
	} catch {
		return undefined;
	}
}

export interface DocumentNavigationTarget {
	readonly location: Pick<Location, 'href' | 'assign' | 'replace' | 'reload'>;
	readonly history?: Pick<History, 'pushState' | 'replaceState'> | null;
}

function withoutFragment(href: string): string {
	const hash = href.indexOf('#');
	return hash === -1 ? href : href.slice(0, hash);
}

/**
 * Always initiates a real document request for `href`, even when the current address
 * already matches `href` apart from a `#fragment` (where `location.assign` and
 * `location.replace` would only perform a same-document fragment scroll).
 */
export function navigateDocument(
	href: string,
	mode: 'assign' | 'replace',
	target?: DocumentNavigationTarget,
): void {
	const loc = target?.location ?? window.location;
	const hist =
		target !== undefined ? target.history : typeof history === 'undefined' ? null : history;
	if (withoutFragment(href) === withoutFragment(loc.href)) {
		if (href !== loc.href) {
			try {
				if (hist) {
					if (mode === 'replace') hist.replaceState(null, '', href);
					else hist.pushState(null, '', href);
				} else if (mode === 'replace') {
					loc.replace(href);
				} else {
					loc.assign(href);
				}
			} catch {
				// Still reload below even if history rewriting is unavailable.
			}
		} else if (mode === 'replace') {
			try {
				// Clear SvelteKit's history state so the reloaded document does not restore old scroll.
				hist?.replaceState(null, '', href);
			} catch {
				// Still reload below.
			}
		}
		loc.reload();
		return;
	}
	if (mode === 'replace') loc.replace(href);
	else loc.assign(href);
}

/**
 * Claims at most one version-mismatch document reload per address within a poll window,
 * so a stale version check or cached document cannot trap a visitor in a reload loop.
 */
export function claimFreshnessReload(
	href: string,
	options?: {
		readonly now?: number;
		readonly storage?: ReloadStorage | null;
	},
): boolean {
	const storage = options?.storage === undefined ? defaultStorage() : options.storage;
	if (!storage) return false;
	const now = options?.now ?? Date.now();
	const url = reloadNoteUrl(href);
	try {
		const raw = storage.getItem(VERSION_RELOAD_KEY);
		const last = raw ? (JSON.parse(raw) as { url?: unknown; at?: unknown }) : null;
		if (
			last?.url === url &&
			typeof last.at === 'number' &&
			now - last.at < VERSION_POLL_INTERVAL_MS
		) {
			return false;
		}
		storage.setItem(VERSION_RELOAD_KEY, JSON.stringify({ url, at: now }));
		return true;
	} catch {
		return false;
	}
}

export interface FreshnessNavigation {
	readonly willUnload: boolean;
	readonly shallow?: boolean;
	readonly type?: string;
	readonly to: { readonly url: URL } | null;
}

/**
 * Wraps the layout's `onNavigate` callback so that when SvelteKit discovers a newer deploy
 * from the `__data.json` `x-sveltekit-version` header, the tab reloads into the destination
 * before old components render the new Worker's data.
 */
export function createFreshnessOnNavigate<
	TNavigation extends FreshnessNavigation,
	TResult,
>(options: {
	readonly hasNewVersion: () => boolean;
	readonly replace: (href: string) => void;
	readonly fallback: (navigation: NoInfer<TNavigation>) => TResult;
	readonly currentOrigin?: () => string | null;
	readonly now?: () => number;
	readonly storage?: ReloadStorage | null;
}): (navigation: TNavigation) => Promise<never> | TResult {
	return (navigation) => {
		if (navigation.shallow && navigation.type === 'goto') {
			return options.fallback(navigation);
		}
		const decision = decideFreshnessReload({
			hasNewVersion: options.hasNewVersion(),
			willUnload: navigation.willUnload,
			toHref: navigation.to?.url.href ?? null,
		});
		const origin = options.currentOrigin?.();
		const sameOrigin = !origin || navigation.to?.url.origin === origin;
		if (
			decision.reload &&
			decision.href &&
			sameOrigin &&
			claimFreshnessReload(decision.href, {
				now: options.now?.(),
				storage: options.storage,
			})
		) {
			options.replace(decision.href);
			return new Promise<never>(() => {});
		}
		return options.fallback(navigation);
	};
}
