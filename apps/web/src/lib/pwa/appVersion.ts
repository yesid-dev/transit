export const VERSION_POLL_INTERVAL_MS = 60_000;
const VERSION_RELOAD_KEY = 'transit:version-reload';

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
	return typeof sessionStorage === 'undefined' ? undefined : sessionStorage;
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
	try {
		const raw = storage.getItem(VERSION_RELOAD_KEY);
		const last = raw ? (JSON.parse(raw) as { url?: unknown; at?: unknown }) : null;
		if (
			last?.url === href &&
			typeof last.at === 'number' &&
			now - last.at < VERSION_POLL_INTERVAL_MS
		) {
			return false;
		}
		storage.setItem(VERSION_RELOAD_KEY, JSON.stringify({ url: href, at: now }));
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
