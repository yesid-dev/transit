import { flushSync } from 'svelte';
import { expect, it } from 'vitest';
import { arrival } from './arrival.svelte.ts';

const settle = async () => {
	await new Promise((resolve) => setTimeout(resolve));
	flushSync();
};

it('has nothing until the value arrives, and null when it fails', async () => {
	const [first, second] = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
	let awaited = $state.raw<string | Promise<string>>(first.promise);
	let value!: ReturnType<typeof arrival<string>>;
	const stop = $effect.root(() => {
		value = arrival(() => awaited);
	});
	flushSync();
	expect(value()).toBeUndefined();

	// A newer value takes over: the older one no longer counts when it arrives.
	awaited = second.promise;
	flushSync();
	first.resolve('old');
	await settle();
	expect(value()).toBeUndefined();
	second.resolve('new');
	await settle();
	expect(value()?.value).toBe('new');

	awaited = Promise.reject(new Error('offline'));
	await settle();
	expect(value()).toMatchObject({ value: null });
	awaited = 'already here';
	expect(value()).toEqual({ value: 'already here' });
	stop();
});
