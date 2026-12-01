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

export function retryAfterMs(headers: Headers): number | null {
	const raw = headers.get('retry-after');
	if (!raw) return null;
	const seconds = Number(raw.trim());
	return Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1_000 : null;
}
