import { getContext, setContext, untrack } from 'svelte';
import { readingsAddress, type RecoveryQuery } from './recordReadings.ts';

/** One reading asked on demand may take as long as a recovered one before it counts as lost. */
const READING_REQUEST_MS = 50_000;

interface ScreenReadings {
	/** The page data the screen draws; a new one means a new cut. */
	root: () => object | null | undefined;
	/** The screen and the cut its page was asked with. */
	query: (root: object) => RecoveryQuery | null;
}

const screenKey = Symbol('record screen readings');

/** Set once by a screen that recovers its readings, so its cards can ask readings it never loads. */
export function setScreenReadings<T extends object>(
	root: () => T | null | undefined,
	query: (root: T) => RecoveryQuery | null,
) {
	// The screen passes its own page data back to its own query.
	setContext<ScreenReadings>(screenKey, { root, query: query as ScreenReadings['query'] });
}

async function readOnce(query: RecoveryQuery, path: string): Promise<unknown> {
	try {
		const response = await fetch(readingsAddress(query, [path]), {
			signal: AbortSignal.timeout(READING_REQUEST_MS),
		});
		if (!response.ok) return { kind: 'unreachable' };
		const body: unknown = await response.json();
		const result = typeof body === 'object' && body !== null ? Reflect.get(body, path) : undefined;
		return result ?? { kind: 'unreachable' };
	} catch {
		return { kind: 'unreachable' };
	}
}

/**
 * A reading the screen leaves out of its page load because few visitors open it. `ask` asks it
 * once for the cut in view (period, direction, filters), as the page would have; a new cut forgets
 * the old answer, and the next `ask` asks for the new one. `retry` asks again after a busy or lost
 * answer. `settled` is the server's answer, already checked there, for the cut in view. Off a
 * screen that recovers its readings the reading is not `available`.
 */
export function onDemandReading<T>(path: string) {
	const screen = getContext<ScreenReadings | undefined>(screenKey);
	const root = $derived(screen?.root() ?? null);
	let asked = $state.raw<{ root: object; settled?: T } | null>(null);

	function start(target: object | null, again: boolean) {
		if (!screen || !target || (!again && asked?.root === target)) return;
		const query = screen.query(target);
		if (!query) return;
		const entry = { root: target };
		asked = entry;
		void readOnce(query, path).then((settled) => {
			if (asked === entry) asked = { root: target, settled: settled as T };
		});
	}

	return {
		get available() {
			return root !== null;
		},
		get settled() {
			return asked?.root === root ? asked.settled : undefined;
		},
		ask() {
			// Reading the cut here lets an effect that asks follow a new cut.
			const target = root;
			untrack(() => start(target, false));
		},
		retry() {
			untrack(() => start(root, true));
		},
	};
}
