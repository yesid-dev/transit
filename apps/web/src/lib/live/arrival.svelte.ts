import { isSettled, type Awaitable } from '#lib/site/ready.ts';

/**
 * A streamed value, for a screen that stays drawn while it waits: undefined on its way, then its
 * value, or null if it failed. An `{#await}` block draws the screen again when the value arrives.
 */
export function arrival<T>(
	read: () => Awaitable<T>,
): () => { readonly value: T | null } | undefined {
	let last = $state.raw<{ of: Awaitable<T>; value: T | null }>();
	const current = $derived.by(() => {
		const awaited = read();
		if (isSettled(awaited)) return { value: awaited };
		return last?.of === awaited ? last : undefined;
	});
	$effect(() => {
		const awaited = read();
		if (isSettled(awaited)) return;
		let active = true;
		const arrive = (value: T | null) => {
			if (active) last = { of: awaited, value };
		};
		awaited.then(arrive, () => arrive(null));
		return () => {
			active = false;
		};
	});
	return () => current;
}
