import type { Page } from '@playwright/test';

/** Wait for fonts, header clearance, and the reading rail layout to settle at this viewport. */
export async function waitForFrameClearance(page: Page): Promise<void> {
	await page.evaluate(() => document.fonts.ready);
	await page.waitForFunction(() => {
		const header = document.querySelector('[data-slot="site-header"]');
		if (!header) return false;
		const navTop = parseFloat(getComputedStyle(header).paddingBlockStart);
		const measured = parseFloat(document.documentElement.style.getPropertyValue('--pill-h'));
		if (measured !== Math.ceil(header.getBoundingClientRect().height - navTop)) return false;

		const frame = document.querySelector('[data-slot="app-frame"]');
		if (!frame) return true;
		const root = document.documentElement;
		const marker = frame.querySelector('.app-frame-rail-breakpoint');
		const rem = marker
			? marker.getBoundingClientRect().width
			: parseFloat(getComputedStyle(root).fontSize);
		if (!(rem > 0)) return false;
		const frameWidth = frame.getBoundingClientRect().width;
		const width = Math.round(frameWidth) === root.clientWidth ? window.innerWidth : frameWidth;
		const expectedLayout = width >= 64 * rem ? 'paired' : 'compact';
		if (frame.getAttribute('data-rail-layout') !== expectedLayout) return false;

		const shell = document.querySelector('[data-slot="app-shell"]');
		const aboutSources = [...document.querySelectorAll('[data-about-rail-source]')];
		const wantEvidenceRail =
			expectedLayout === 'paired' && window.matchMedia('screen and (min-width: 90rem)').matches;
		const evidence = frame.querySelector('.app-frame-evidence:not(.surface-rail--mobile)');
		const evidenceVisible = Boolean(evidence && getComputedStyle(evidence).display !== 'none');
		if (aboutSources.length > 0) {
			return wantEvidenceRail
				? shell?.getAttribute('data-about-rail') === 'true' &&
						evidenceVisible &&
						aboutSources.every((source) => source.childElementCount === 0)
				: shell?.getAttribute('data-about-rail') !== 'true' &&
						!evidence &&
						aboutSources.every((source) => source.childElementCount > 0);
		}
		return wantEvidenceRail || (shell?.getAttribute('data-about-rail') !== 'true' && !evidence);
	});
}

// Explicit page closure can dispose a fetched response. The shared fixture drains
// normal teardown; failures on a live page must still fail the test.
const TEARDOWN =
	/has been disposed|Request context disposed|Target page, context or browser has been closed|Route is already handled/;
export async function forwardRoute(
	page: Pick<Page, 'isClosed'>,
	handle: () => Promise<void>,
): Promise<void> {
	try {
		await handle();
	} catch (error) {
		if (page.isClosed() && TEARDOWN.test(String(error))) return;
		throw error;
	}
}

// Inspect text nodes rather than a hand-maintained list of component classes. This
// includes bars, cards, panels, sheets and overlays, including content below fold.
export async function textDefects(page: Page, within = 'body') {
	return page.evaluate((scope) => {
		const findings: {
			kind: string;
			selector: string;
			text: string;
			sizes: number[];
			owner: string | null;
			rendered: { width: number; height: number };
		}[] = [];
		const seen = new Set<string>();
		const selector = (el: Element): string => {
			if (el.id) return `#${CSS.escape(el.id)}`;
			const slot = el.getAttribute('data-slot');
			if (slot) return `[data-slot="${slot}"]`;
			const parent = el.parentElement;
			return parent
				? `${selector(parent)} > ${el.localName}:nth-child(${[...parent.children].indexOf(el) + 1})`
				: el.localName;
		};
		const hidden = (el: Element) => {
			const css = getComputedStyle(el),
				box = el.getBoundingClientRect();
			return (
				css.display === 'none' ||
				css.visibility === 'hidden' ||
				css.opacity === '0' ||
				css.contentVisibility === 'hidden' ||
				(box.width > 0 && box.width <= 1 && box.height <= 1) ||
				css.clipPath === 'inset(50%)' ||
				(css.clip !== '' && css.clip !== 'auto')
			);
		};
		const report = (kind: string, el: HTMLElement, text: string) => {
			const key = `${kind}:${selector(el)}:${text}`;
			if (seen.has(key)) return;
			seen.add(key);
			const range = document.createRange();
			range.selectNodeContents(el);
			const rect = range.getBoundingClientRect();
			findings.push({
				kind,
				selector: selector(el),
				text,
				sizes: [el.clientWidth, el.scrollWidth, el.clientHeight, el.scrollHeight],
				owner: el.closest('[data-slot="absent-value"]')?.getAttribute('data-slot') ?? null,
				rendered: { width: rect.width, height: rect.height },
			});
		};
		const readable = (el: Element, text: string) => {
			const normalize = (value: string) => value.replace(/\s+/g, ' ').trim().toLowerCase();
			const full = normalize(text);
			for (let p: Element | null = el; p && p !== document.body; p = p.parentElement) {
				const description = (p.getAttribute('aria-describedby') ?? '')
					.split(/\s+/)
					.map((id) => document.getElementById(id)?.textContent ?? '')
					.join(' ');
				if (
					[p.getAttribute('title'), p.getAttribute('aria-label'), description].some(
						(value) => value && normalize(value).includes(full),
					)
				)
					return true;
				if (
					[...p.querySelectorAll('*')].some(
						(duplicate) =>
							duplicate !== el &&
							hidden(duplicate) &&
							getComputedStyle(duplicate).display !== 'none' &&
							getComputedStyle(duplicate).visibility !== 'hidden' &&
							normalize(duplicate.textContent ?? '') === full &&
							!duplicate.closest('[aria-hidden="true"], [hidden], [inert]'),
					)
				)
					return true;
			}
			return false;
		};
		const root = document.querySelector(scope);
		if (!root) throw new Error(`No text detector scope matches ${scope}`);
		const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
		let node: Node | null;
		while ((node = walker.nextNode())) {
			const el = node.parentElement as HTMLElement;
			const text = node.textContent?.trim();
			if (
				!text ||
				!el ||
				el.closest('script,style,[data-allow-clip],[data-slot="collapsible-content"][inert]')
			)
				continue;
			// Blueprint drawing annotations are decorative and intentionally bleed past the frame.
			// This allowance is limited to the aria-hidden drawing layer, never rider content.
			if (
				el.closest('[data-slot="blueprint-listing-header"]') &&
				el.closest('[aria-hidden="true"]')
			)
				continue;
			let invisible = false;
			for (let p: Element | null = el; p && p !== document.body; p = p.parentElement) {
				if (hidden(p)) {
					invisible = true;
					break;
				}
			}
			if (invisible) continue;
			const full = el.textContent?.trim() ?? text;
			const textRange = document.createRange();
			textRange.selectNodeContents(node);
			const textRects = [...textRange.getClientRects()];
			let scrollableInline = false;
			const recordSection = Boolean(el.closest('[data-record-screen]'));
			for (let p: HTMLElement | null = el; p && p !== document.body; p = p.parentElement) {
				const css = getComputedStyle(p);
				// A nested scroller makes offscreen text reachable. Its enclosing
				// viewport does not clip that text permanently.
				if (/auto|scroll/.test(css.overflowY) && p.scrollHeight > p.clientHeight + 1) break;
				// Allow the kit's scrollable DataTable frame to bring offscreen record cells into view.
				if (
					recordSection &&
					p.matches('[data-slot="data-table-frame"][tabindex="0"]') &&
					p.scrollWidth > p.clientWidth + 1 &&
					/auto|scroll/.test(css.overflowX)
				) {
					scrollableInline = true;
				}
				const x = !scrollableInline && p.scrollWidth > p.clientWidth + 1,
					y = p.scrollHeight > p.clientHeight + 1;
				if (css.textOverflow === 'ellipsis' && (x || (y && Number(css.webkitLineClamp) > 0))) {
					if (!readable(p, p.textContent?.trim() ?? full))
						report('inaccessible-ellipsis', p, p.textContent?.trim() ?? full);
				} else if (
					(x && /hidden|clip/.test(css.overflowX)) ||
					(y && /hidden|clip/.test(css.overflowY))
				) {
					const box = p.getBoundingClientRect();
					if (
						textRects.some(
							(r) =>
								(x &&
									/hidden|clip/.test(css.overflowX) &&
									(r.left < box.left - 1 || r.right > box.right + 1)) ||
								(y &&
									/hidden|clip/.test(css.overflowY) &&
									(r.top < box.top - 1 || r.bottom > box.bottom + 1)),
						)
					)
						report('clipped', p, full);
				}
			}
			for (const match of (node.textContent ?? '').matchAll(/[\p{L}\p{N}]+/gu)) {
				const range = document.createRange();
				range.setStart(node, match.index!);
				range.setEnd(node, match.index! + match[0].length);
				const tops = [...range.getClientRects()]
					.filter((r) => r.width > 0)
					.map((r) => Math.round(r.top));
				const [first] = tops;
				if (tops.some((top) => Math.abs(top - (first ?? top)) > 2))
					report('broken-word', el, match[0]);
			}
		}
		return findings;
	}, within);
}

export async function chartOverlaps(page: Page) {
	return page.locator('main svg').evaluateAll((charts) =>
		charts.flatMap((chart) => {
			const labels = [...chart.querySelectorAll('text')].filter(
				(el) => el.checkVisibility() && el.textContent?.trim(),
			);
			return labels.flatMap((a, i) =>
				labels.slice(i + 1).flatMap((b) => {
					const x = a.getBoundingClientRect(),
						y = b.getBoundingClientRect();
					return x.width &&
						y.width &&
						Math.min(x.right, y.right) - Math.max(x.left, y.left) > 1 &&
						Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 1
						? [`${a.textContent} overlaps ${b.textContent}`]
						: [];
				}),
			);
		}),
	);
}

export function doubleText(page: Page) {
	return page.addStyleTag({ content: 'html { font-size: 200%; }' });
}

export const minimumTargetSize = 44;

// Kept in the browser so callers can measure every keyboard stop in one pass.
export function focusRing(element = document.activeElement!) {
	const style = getComputedStyle(element);
	return {
		visible: element.matches(':focus-visible'),
		outline: style.outlineStyle,
		width: parseFloat(style.outlineWidth),
	};
}
