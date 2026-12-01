import { flushSync } from 'svelte';
import { describe, expect, it } from 'vitest';
import type { EngineResult } from '#lib/server/engine.ts';
import type { Awaitable } from '#lib/site/ready.ts';
import { createSettledAwait, createSettledReport, settleReading } from './settledRecord.svelte.ts';

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe('settledRecord helpers', () => {
	it('returns settled values synchronously and ignores stale promise resolutions', async () => {
		const first = deferred<string>();
		const second = deferred<string>();
		let current = $state<Awaitable<string> | null>('ready');
		let read!: () => string | null;

		const cleanup = $effect.root(() => {
			read = createSettledAwait(() => current);
		});
		try {
			expect(read()).toBe('ready');

			current = first.promise;
			flushSync();
			expect(read()).toBeNull();

			current = second.promise;
			flushSync();

			first.resolve('stale');
			await Promise.resolve();
			expect(read()).toBeNull();

			second.resolve('fresh');
			await second.promise;
			await Promise.resolve();
			expect(read()).toBe('fresh');
		} finally {
			cleanup();
		}
	});

	it('marks a report settled only when all answers finish without busy or timeout', async () => {
		const pending = deferred<EngineResult<number>>();
		let key = $state('a');
		let answers = $state<Awaitable<EngineResult<number>>[]>([pending.promise]);
		let ready!: () => boolean;

		const cleanup = $effect.root(() => {
			ready = createSettledReport(() => ({ key, answers }));
		});
		try {
			flushSync();
			expect(ready()).toBe(false);

			pending.resolve({ kind: 'busy' });
			await pending.promise;
			await Promise.resolve();
			await Promise.resolve();
			expect(ready()).toBe(false);

			key = 'b';
			answers = [{ kind: 'answer', answer: 42 }];
			flushSync();
			await Promise.resolve();
			await Promise.resolve();
			expect(ready()).toBe(true);
		} finally {
			cleanup();
		}
	});

	it('unwraps non-waiting readings and keeps busy or timeout promises wrapped', async () => {
		const answer = Promise.resolve<EngineResult<number>>({ kind: 'answer', answer: 7 });
		expect((await settleReading(answer)).value).toEqual({ kind: 'answer', answer: 7 });

		const busy = Promise.resolve<EngineResult<number>>({ kind: 'busy' });
		expect((await settleReading(busy)).value).toBe(busy);
	});
});
