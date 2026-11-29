import type { Snippet } from 'svelte';

export interface AboutRailContext {
	active: () => boolean;
	renderInline?: () => boolean;
	register: (card: Snippet) => () => void;
}

export const aboutRailContext = Symbol('about figures rail');
