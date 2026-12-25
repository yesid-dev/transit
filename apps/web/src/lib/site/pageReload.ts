import { refreshAll } from '$app/navigation';

/** Long enough for a cold server's first answer. Past it the visitor is told. */
const ANSWER_LIMIT_MS = 20_000;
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

async function startsAsPage(body: ReadableStream<Uint8Array>): Promise<boolean> {
	try {
		return drawable(JSON.parse(await firstLine(body)) as PageAnswer);
	} catch {
		return false;
	}
}

/** The page's data, already known to be usable; null when offline, cut, late, refused or not data. */
async function usableAnswer(address: string): Promise<Response | null> {
	const cut = new AbortController();
	const limit = setTimeout(() => cut.abort(), ANSWER_LIMIT_MS);
	try {
		const response = await fetch(address, { signal: cut.signal });
		if (!response.ok || !response.body) {
			drop(response.body);
			return null;
		}
		const [read, kept] = response.body.tee();
		if (await startsAsPage(read))
			return new Response(kept, { status: response.status, headers: response.headers });
		drop(kept);
		return null;
	} catch {
		return null;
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
	const address = dataAddress(href);
	let answer = await usableAnswer(address);
	if (!answer || !stillWanted()) {
		drop(answer?.body);
		return false;
	}
	const network = globalThis.fetch;
	const handOver: typeof fetch = (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input, address);
		url.hash = '';
		if (!answer || url.href !== address) return network.call(globalThis, input, init);
		const response = answer;
		answer = null;
		return Promise.resolve(response);
	};
	globalThis.fetch = handOver;
	try {
		await refreshAll();
	} finally {
		if (globalThis.fetch === handOver) globalThis.fetch = network;
		drop(answer?.body);
	}
	return true;
}
