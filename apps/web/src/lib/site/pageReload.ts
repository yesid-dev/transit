import { preloadCode, refreshAll } from '$app/navigation';
import { match } from '$app/paths';

/** Long enough for a cold server's first answer. Past it the visitor is told. */
const ANSWER_LIMIT_MS = 20_000;
/** A trip leads to its departure, and an old address to the current one. More is a loop. */
const HOP_LIMIT = 5;
/** What SvelteKit asks for when it loads the root layout and the page again. */
const LAYOUT_AND_PAGE = '11';

/** The address SvelteKit asks for a page's data. */
function dataAddress(href: string): string {
	const url = new URL(href);
	url.hash = '';
	url.pathname = url.pathname.endsWith('.html')
		? `${url.pathname}__data.json`
		: `${url.pathname.replace(/\/$/, '')}/__data.json`;
	url.searchParams.append('x-sveltekit-invalidated', LAYOUT_AND_PAGE);
	return url.href;
}

/** Stops a download nobody will read. One that already broke has nothing left to stop. */
function drop(stream: { cancel: () => Promise<void> } | null | undefined): void {
	void stream?.cancel().catch(() => {});
}

/** The first line of a page's data says whether it can be drawn; the rest are its late readings. */
async function firstLine(body: ReadableStream<Uint8Array>): Promise<string> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let text = '';
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return text + decoder.decode();
		text += decoder.decode(value, { stream: true });
		const end = text.indexOf('\n');
		if (end < 0) continue;
		// Settles only once the other copy of the stream is done too.
		drop(reader);
		return text.slice(0, end);
	}
}

interface PageAnswer {
	type?: string;
	/** Where a redirect leads. */
	location?: string;
	nodes?: ({ type?: string; error?: { status?: number } } | null)[];
}

function drawable({ type, nodes }: PageAnswer): boolean {
	if (type === 'redirect') return true;
	return (
		type === 'data' &&
		Array.isArray(nodes) &&
		!nodes.some((node) => node?.type === 'error' && (node.error?.status ?? 500) >= 500)
	);
}

/** What the start of an answer says, or null when it is not a page that can be drawn. */
async function startOf(body: ReadableStream<Uint8Array>): Promise<PageAnswer | null> {
	try {
		const answer = JSON.parse(await firstLine(body)) as PageAnswer;
		return drawable(answer) ? answer : null;
	} catch {
		return null;
	}
}

/** The page's data, already known to be usable; null when offline, cut, late, refused or not data. */
async function usableAnswer(address: string, signal: AbortSignal) {
	try {
		const response = await fetch(address, { signal });
		if (!response.ok || !response.body) {
			drop(response.body);
			return null;
		}
		const [read, kept] = response.body.tee();
		const start = await startOf(read);
		if (start)
			return {
				start,
				response: new Response(kept, { status: response.status, headers: response.headers }),
			};
		drop(kept);
		return null;
	} catch {
		return null;
	}
}

type Answers = Map<string, Response>;
function dropAll(answers: Answers): void {
	for (const { body } of answers.values()) drop(body);
}

/** Whether the code of the page at this address is here, so that opening it needs no connection. */
async function codeLoaded(url: URL): Promise<boolean> {
	try {
		const route = await match(url);
		if (route) await preloadCode(route.id);
		return true;
	} catch {
		return false;
	}
}

/**
 * The page's data by its address, and that of each page it redirects to on this site: SvelteKit
 * follows a redirect with a request of its own, which must not fail either. Null when any of them
 * is not usable.
 */
async function checkedAnswers(href: string): Promise<Answers | null> {
	const cut = new AbortController();
	const limit = setTimeout(() => cut.abort(), ANSWER_LIMIT_MS);
	const answers: Answers = new Map();
	try {
		let next: URL | null = new URL(href);
		while (next) {
			const address = dataAddress(next.href);
			const looped = answers.has(address) || answers.size === HOP_LIMIT;
			const answer = looped ? null : await usableAnswer(address, cut.signal);
			if (answer) answers.set(address, answer.response);
			if (!answer || (answers.size > 1 && !(await codeLoaded(next)))) {
				dropAll(answers);
				return null;
			}
			const { location } = answer.start;
			const target: URL | null = location === undefined ? null : new URL(location, next);
			next = target?.origin === next.origin ? target : null;
		}
		return answers;
	} finally {
		clearTimeout(limit);
	}
}

/**
 * Loads the current page's data again without risking the page. SvelteKit draws the full error page
 * when a refresh gets no usable answer (the visitor is offline, the tab just woke, a 5xx). So the
 * answer is fetched and checked first, then handed to SvelteKit in place of its own request.
 * Returns false, with the page untouched, when there was no usable answer.
 */
export async function reloadPage(href: string, stillWanted: () => boolean): Promise<boolean> {
	const answers = await checkedAnswers(href);
	if (!answers) return false;
	if (!stillWanted()) {
		dropAll(answers);
		return false;
	}
	const network = globalThis.fetch;
	const handOver: typeof fetch = (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input, href);
		url.hash = '';
		const answer = answers.get(url.href);
		if (!answer) return network.call(globalThis, input, init);
		answers.delete(url.href);
		return Promise.resolve(answer);
	};
	globalThis.fetch = handOver;
	try {
		await refreshAll();
	} finally {
		if (globalThis.fetch === handOver) globalThis.fetch = network;
		dropAll(answers);
	}
	return true;
}
