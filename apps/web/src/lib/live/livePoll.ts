import { livePause } from './livePause.ts';

export function canPoll(): boolean {
	const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
	const online = typeof navigator === 'undefined' || navigator.onLine !== false;
	return visible && online;
}

export function watchPollLifecycle(onChange: () => void): () => void {
	const unlistenPause = livePause.listen(onChange);
	if (typeof document !== 'undefined') {
		document.addEventListener('visibilitychange', onChange);
	}
	if (typeof window !== 'undefined') {
		window.addEventListener('online', onChange);
		window.addEventListener('offline', onChange);
	}
	return () => {
		unlistenPause();
		if (typeof document !== 'undefined') {
			document.removeEventListener('visibilitychange', onChange);
		}
		if (typeof window !== 'undefined') {
			window.removeEventListener('online', onChange);
			window.removeEventListener('offline', onChange);
		}
	};
}

export function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
	signal?.throwIfAborted();
	return new Promise<void>((resolve, reject) => {
		const finish = () => {
			signal?.removeEventListener('abort', abort);
			resolve();
		};
		const abort = () => {
			clearTimeout(timer);
			reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
		};
		const timer = setTimeout(finish, ms);
		signal?.addEventListener('abort', abort, { once: true });
	});
}

/**
 * The wait a Retry-After header asks for, given in whole seconds or as an HTTP date. Null when there
 * is none to read. It is not capped: each caller bounds the wait it honours.
 */
export function retryAfterMs(header: string | null): number | null {
	const value = header?.trim() ?? '';
	if (/^\d+$/.test(value)) {
		const ms = Number(value) * 1_000;
		return Number.isSafeInteger(ms) ? ms : null;
	}
	// An HTTP date starts with its weekday. Date.parse alone also reads "-1" or "1.5" as a date.
	const at = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/.test(value) ? Date.parse(value) : Number.NaN;
	return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}
