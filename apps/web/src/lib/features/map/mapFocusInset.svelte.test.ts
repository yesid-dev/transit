import { tick } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mapViewportOptions } from '#lib/components/map/viewport.ts';

import {
	deferMapFocusInset,
	measureMapFocusInset,
	MIN_VISIBLE_SPAN_PX,
	type MapFocusMeasurementAdapter,
} from './mapFocusInset';

function rect(width: number, height: number): DOMRect {
	return {
		x: 0,
		y: 0,
		width,
		height,
		top: 0,
		right: width,
		bottom: height,
		left: 0,
		toJSON: () => ({}),
	};
}

function mountedMap() {
	const hero = document.createElement('div');
	hero.className = 'map-hero';
	const frame = document.createElement('div');
	frame.dataset.slot = 'app-frame';
	const container = document.createElement('div');
	hero.append(container);
	frame.append(hero);
	document.body.append(frame);
	return { frame, hero, container, map: { getContainer: () => container } };
}

function measurementAdapter(
	overrides: Partial<{
		width: number;
		height: number;
		detailOffset: string;
		rootFontSize: number;
		sheetHeight: number | null;
	}> = {},
) {
	const values = {
		width: 1040,
		height: 800,
		detailOffset: '560px',
		rootFontSize: 16,
		sheetHeight: null,
		...overrides,
	};
	const frames: FrameRequestCallback[] = [];
	const adapter: MapFocusMeasurementAdapter = {
		containerRect: vi.fn(() => rect(values.width, values.height)),
		headingRect: vi.fn(() => null),
		detailOffset: vi.fn(() => values.detailOffset),
		rootFontSize: vi.fn(() => values.rootFontSize),
		bottomSheetHeight: vi.fn(() => values.sheetHeight),
		requestFrame: vi.fn((callback) => {
			frames.push(callback);
			return frames.length;
		}),
	};
	return { adapter, frames, values };
}

async function reachFrame(frames: FrameRequestCallback[]): Promise<void> {
	await tick();
	await Promise.resolve();
	expect(frames).toHaveLength(1);
	frames.shift()!(0);
	await Promise.resolve();
	await Promise.resolve();
}

afterEach(() => {
	document.body.replaceChildren();
	document.documentElement.style.removeProperty('font-size');
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('map focus inset arithmetic', () => {
	it('preserves the real landscape title clearance when the provider fit is feasible', () => {
		const { map } = mountedMap();
		const { adapter } = measurementAdapter({ width: 844, height: 390, detailOffset: '0px' });
		adapter.headingRect = () => rect(400, 172);
		adapter.chromeInsets = () => ({ left: 0, bottom: 0 });
		expect(measureMapFocusInset(map, adapter).fitPadding).toEqual({
			top: 188,
			right: 16,
			bottom: 16,
			left: 16,
		});
	});

	it('keeps a geographic camera when landscape title and controls exceed the available height', () => {
		const { map } = mountedMap();
		const { adapter } = measurementAdapter({ width: 844, height: 390, detailOffset: '0px' });
		adapter.headingRect = () => rect(400, 218.796875);
		adapter.chromeInsets = () => ({ left: 0, bottom: 156 });
		const inset = measureMapFocusInset(map, adapter);
		expect(inset.fitPadding.top + inset.fitPadding.bottom).toBeLessThan(390);
		const viewport = mapViewportOptions(
			[-74.176, 45.237, -73.276, 45.867],
			inset.fitPadding,
			[-74.3, 45, -72.9, 46],
			{ width: 844, height: 390 },
		)!;
		for (const [lon, lat] of viewport.maxBounds) {
			expect(Math.abs(lon)).toBeLessThanOrEqual(180);
			expect(Math.abs(lat)).toBeLessThanOrEqual(90);
		}
	});

	it.each(
		[1280, 1440, 1536, 1600, 1920, 2560].flatMap((width) =>
			[0, 320, 400, 560].map((right) => ({ width, right })),
		),
	)('balances expanded controls and detail at $width/$right', ({ width, right }) => {
		const { frame, hero, container, map } = mountedMap();
		hero.style.setProperty('--map-detail-offset', `${right}px`);
		vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(rect(width, 900));
		const panel = document.createElement('div');
		panel.dataset.frameControls = 'desktop';
		vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({
			...rect(300, 600),
			left: 16,
			right: 316,
		});
		frame.append(panel);
		const inset = measureMapFocusInset(map);
		const visibleCenter = (width + 316 - right) / 2;
		expect((width + inset.fitPadding.left - inset.fitPadding.right) / 2).toBe(visibleCenter);
	});
	it.each([1280, 1440, 1536, 1600, 1920, 2560])(
		'centers the provider in a %spx viewport when controls are a rail',
		(width) => {
			const { frame, container, map } = mountedMap();
			vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(rect(width, 864));
			const panel = document.createElement('div');
			panel.dataset.frameControls = 'desktop';
			vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({
				...rect(56, 600),
				left: 16,
				right: 72,
			});
			frame.append(panel);
			const inset = measureMapFocusInset(map);
			expect(inset.fitPadding.left).toBe(inset.fitPadding.right);
			// Point focus still avoids the rail so a selected vehicle remains reachable.
			expect(inset.pointOffset[0]).toBe(36);
		},
	);
	it.each([0, 200])('keeps a mobile focus below its heading with container top %s', (top) => {
		const { hero, container, map } = mountedMap();
		hero.style.setProperty('--map-detail-offset', '0px');
		vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({
			...rect(390, 844),
			top,
			bottom: top + 844,
		});
		const head = document.createElement('div');
		head.className = 'map-head';
		vi.spyOn(head, 'getBoundingClientRect').mockReturnValue({
			...rect(390, 129),
			top,
			bottom: top + 129,
		});
		hero.append(head);
		const sheet = document.createElement('div');
		sheet.dataset.slot = 'bottom-sheet';
		sheet.dataset.state = 'open';
		vi.spyOn(sheet, 'getBoundingClientRect').mockReturnValue(rect(390, 717));
		document.body.append(sheet);

		const inset = measureMapFocusInset(map);
		expect(inset.containerHeight / 2 + inset.pointOffset[1]).toBeGreaterThanOrEqual(249);
		expect(inset.routePadding.top).toBe(193);
		expect(inset.containerHeight - (inset.routePadding.top + inset.routePadding.bottom)).toBe(112);
	});

	it('keeps the pinned 1040/560 target geometry visible for point and route focus', () => {
		const { map } = mountedMap();
		const { adapter } = measurementAdapter();

		const inset = measureMapFocusInset(map, adapter);

		expect(MIN_VISIBLE_SPAN_PX).toBe(240);
		expect(inset).toEqual({
			fitPadding: { top: 16, right: 576, bottom: 16, left: 16 },
			containerWidth: 1040,
			containerHeight: 800,
			topOcclusion: 0,
			rightOcclusion: 560,
			bottomOcclusion: 0,
			pointOffset: [-280, 0],
			routePadding: { top: 64, right: 624, bottom: 64, left: 64 },
		});
		expect(inset.containerWidth - (inset.routePadding.left + inset.routePadding.right)).toBe(352);
		expect(inset.containerHeight - (inset.routePadding.top + inset.routePadding.bottom)).toBe(672);
	});

	it('clamps each occlusion against a 240px map-container visible span', () => {
		const { map } = mountedMap();
		const { adapter } = measurementAdapter({ detailOffset: '5000px', sheetHeight: 5000 });

		const inset = measureMapFocusInset(map, adapter);
		expect(inset).toMatchObject({
			rightOcclusion: 800,
			bottomOcclusion: 560,
			pointOffset: [-400, -280],
			routePadding: { top: 64, right: 864, bottom: 624, left: 64 },
		});
		expect(inset.containerWidth - (inset.routePadding.left + inset.routePadding.right)).toBe(112);
		expect(inset.containerHeight - (inset.routePadding.top + inset.routePadding.bottom)).toBe(112);
	});

	it.each([
		['negative occlusion', 1040, 800, '-40px', -20],
		['sub-240 container', 200, 180, '5000px', 5000],
	] as const)('clamps %s to zero', (_case, width, height, detailOffset, sheetHeight) => {
		const { map } = mountedMap();
		const { adapter } = measurementAdapter({ width, height, detailOffset, sheetHeight });

		expect(measureMapFocusInset(map, adapter)).toMatchObject({
			rightOcclusion: 0,
			bottomOcclusion: 0,
			pointOffset: [0, 0],
		});
	});

	it.each([
		['560px', 16, 560],
		['3.7rem', 16, 59.2],
		['3.7rem', 20, 74],
		['0rem', 16, 0],
	] as const)('parses target --map-detail-offset %s at a %spx root', (value, root, expected) => {
		const { map } = mountedMap();
		const { adapter } = measurementAdapter({ detailOffset: value, rootFontSize: root });

		expect(measureMapFocusInset(map, adapter).rightOcclusion).toBeCloseTo(expected);
	});

	it('uses half the container height for a mounted sheet whose first rendered height is zero', () => {
		const { map } = mountedMap();
		const { adapter } = measurementAdapter({ detailOffset: '0rem', sheetHeight: 0 });

		expect(measureMapFocusInset(map, adapter)).toMatchObject({
			bottomOcclusion: 400,
			pointOffset: [0, -200],
			routePadding: { bottom: 464 },
		});
	});

	it('reads the target custom property and the portaled bottom-sheet height from the DOM', () => {
		const { hero, container, map } = mountedMap();
		hero.style.setProperty('--map-detail-offset', '3.7rem');
		document.documentElement.style.fontSize = '20px';
		vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(rect(1040, 800));
		const sheet = document.createElement('div');
		sheet.dataset.slot = 'bottom-sheet';
		sheet.dataset.state = 'open';
		vi.spyOn(sheet, 'getBoundingClientRect').mockReturnValue(rect(420, 320));
		document.body.append(sheet);

		expect(measureMapFocusInset(map)).toMatchObject({
			rightOcclusion: 74,
			bottomOcclusion: 320,
			pointOffset: [-37, -160],
		});
		sheet.dataset.state = 'closed';
		expect(measureMapFocusInset(map).bottomOcclusion).toBe(0);

		sheet.dataset.state = 'open';
		sheet.dataset.mapSheetMode = 'in-view';
		expect(measureMapFocusInset(map)).toMatchObject({
			bottomOcclusion: 0,
			fitPadding: { bottom: 16 },
		});

		sheet.dataset.mapSheetMode = 'detail';
		expect(measureMapFocusInset(map)).toMatchObject({
			bottomOcclusion: 320,
			fitPadding: { bottom: 336 },
		});
	});

	it('clears the grounded phone credit bar when framing the network', () => {
		const { hero, container, map } = mountedMap();
		hero.dataset.mapWide = 'false';
		vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(rect(390, 844));
		const mobileCredit = document.createElement('div');
		mobileCredit.dataset.slot = 'map-mobile-credit';
		vi.spyOn(mobileCredit, 'getBoundingClientRect').mockReturnValue({
			...rect(390, 128),
			top: 716,
			bottom: 844,
		});
		hero.append(mobileCredit);

		expect(measureMapFocusInset(map).fitPadding.bottom).toBe(144);
	});

	it('gives up the portrait zoom stack and attribution button before crushing 320x568 into a sliver', () => {
		const { frame, hero, container, map } = mountedMap();
		hero.dataset.mapWide = 'false';
		vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(rect(320, 568));
		const header = document.createElement('div');
		header.dataset.slot = 'app-frame-chrome';
		vi.spyOn(header, 'getBoundingClientRect').mockReturnValue(rect(320, 128));
		frame.append(header);
		const head = document.createElement('div');
		head.className = 'map-head';
		vi.spyOn(head, 'getBoundingClientRect').mockReturnValue({
			...rect(244, 46.5),
			top: 128,
			left: 12,
			right: 256,
			bottom: 174.5,
		});
		const actions = document.createElement('div');
		actions.className = 'map-camera-actions';
		vi.spyOn(actions, 'getBoundingClientRect').mockReturnValue({
			...rect(44, 148),
			top: 140,
			left: 264,
			right: 308,
			bottom: 288,
		});
		const attrib = document.createElement('div');
		attrib.className = 'maplibregl-ctrl-attrib';
		vi.spyOn(attrib, 'getBoundingClientRect').mockReturnValue({
			...rect(28, 28),
			top: 321,
			left: 280,
			right: 308,
			bottom: 349,
		});
		const peek = document.createElement('div');
		peek.dataset.slot = 'map-mobile-peek';
		vi.spyOn(peek, 'getBoundingClientRect').mockReturnValue({
			...rect(296, 44),
			top: 357,
			left: 12,
			right: 308,
			bottom: 401,
		});
		const credit = document.createElement('div');
		credit.dataset.slot = 'map-mobile-credit';
		vi.spyOn(credit, 'getBoundingClientRect').mockReturnValue({
			...rect(320, 159),
			top: 409,
			bottom: 568,
		});
		hero.append(head, actions, attrib, peek, credit);

		const inset = measureMapFocusInset(map);
		const freeHeight = 568 - inset.fitPadding.top - inset.fitPadding.bottom;
		expect(freeHeight).toBeGreaterThanOrEqual(120);
		expect(inset.fitPadding.top).toBeGreaterThanOrEqual(128);
		expect(568 - inset.fitPadding.bottom).toBeLessThanOrEqual(409);
		expect(inset.fitPadding).toEqual({ top: 190.5, right: 16, bottom: 227, left: 16 });
	});

	it('gives up partial-width controls on sideways phones while keeping header and credit clear', () => {
		const { frame, hero, container, map } = mountedMap();
		hero.dataset.mapWide = 'false';
		vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(rect(844, 390));
		const header = document.createElement('div');
		header.dataset.slot = 'app-frame-chrome';
		vi.spyOn(header, 'getBoundingClientRect').mockReturnValue(rect(844, 140));
		frame.append(header);
		const head = document.createElement('div');
		head.className = 'map-head';
		vi.spyOn(head, 'getBoundingClientRect').mockReturnValue({
			...rect(248.6, 44),
			top: 140,
			left: 12,
			right: 260.6,
			bottom: 184,
		});
		const actions = document.createElement('div');
		actions.className = 'map-camera-actions';
		actions.style.gridAutoFlow = 'column';
		vi.spyOn(actions, 'getBoundingClientRect').mockReturnValue({
			...rect(148, 44),
			top: 152,
			left: 684,
			right: 832,
			bottom: 196,
		});
		const attrib = document.createElement('div');
		attrib.className = 'maplibregl-ctrl-attrib';
		vi.spyOn(attrib, 'getBoundingClientRect').mockReturnValue({
			...rect(28, 28),
			top: 232,
			left: 804,
			right: 832,
			bottom: 260,
		});
		const peek = document.createElement('div');
		peek.dataset.slot = 'map-mobile-peek';
		vi.spyOn(peek, 'getBoundingClientRect').mockReturnValue({
			...rect(320, 44),
			top: 268,
			left: 262,
			right: 582,
			bottom: 312,
		});
		const primaryTrigger = document.createElement('button');
		primaryTrigger.dataset.slot = 'map-mobile-primary-trigger';
		vi.spyOn(primaryTrigger, 'getBoundingClientRect').mockReturnValue({
			...rect(220, 44),
			top: 268,
			left: 262,
			right: 482,
			bottom: 312,
		});
		peek.append(primaryTrigger);
		const credit = document.createElement('div');
		credit.dataset.slot = 'map-mobile-credit';
		vi.spyOn(credit, 'getBoundingClientRect').mockReturnValue({
			...rect(844, 70),
			top: 320,
			bottom: 390,
		});
		hero.append(head, actions, attrib, peek, credit);

		const inset = measureMapFocusInset(map);
		const freeHeight = 390 - inset.fitPadding.top - inset.fitPadding.bottom;
		expect(freeHeight).toBeGreaterThanOrEqual(110);
		expect(inset.fitPadding.top).toBeGreaterThanOrEqual(140);
		expect(390 - inset.fitPadding.bottom).toBeLessThanOrEqual(320);
		expect(inset.fitPadding).toEqual({ top: 156, right: 16, bottom: 86, left: 16 });
	});

	it('tightens only vertical fit margin on 568x320 so the network stays between header and credit', () => {
		const { frame, hero, container, map } = mountedMap();
		hero.dataset.mapWide = 'false';
		vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(rect(568, 320));
		const header = document.createElement('div');
		header.dataset.slot = 'app-frame-chrome';
		vi.spyOn(header, 'getBoundingClientRect').mockReturnValue(rect(568, 132));
		frame.append(header);
		const head = document.createElement('div');
		head.className = 'map-head';
		vi.spyOn(head, 'getBoundingClientRect').mockReturnValue({
			...rect(248, 44),
			top: 132,
			left: 12,
			right: 260,
			bottom: 176,
		});
		const actions = document.createElement('div');
		actions.className = 'map-camera-actions';
		actions.style.gridAutoFlow = 'column';
		vi.spyOn(actions, 'getBoundingClientRect').mockReturnValue({
			...rect(148, 44),
			top: 144,
			left: 408,
			right: 556,
			bottom: 188,
		});
		const attrib = document.createElement('div');
		attrib.className = 'maplibregl-ctrl-attrib';
		vi.spyOn(attrib, 'getBoundingClientRect').mockReturnValue({
			...rect(28, 28),
			top: 160,
			left: 528,
			right: 556,
			bottom: 188,
		});
		const peek = document.createElement('div');
		peek.dataset.slot = 'map-mobile-peek';
		vi.spyOn(peek, 'getBoundingClientRect').mockReturnValue({
			...rect(320, 44),
			top: 196,
			left: 124,
			right: 444,
			bottom: 240,
		});
		const primaryTrigger = document.createElement('button');
		primaryTrigger.dataset.slot = 'map-mobile-primary-trigger';
		vi.spyOn(primaryTrigger, 'getBoundingClientRect').mockReturnValue({
			...rect(220, 44),
			top: 196,
			left: 124,
			right: 344,
			bottom: 240,
		});
		peek.append(primaryTrigger);
		const credit = document.createElement('div');
		credit.dataset.slot = 'map-mobile-credit';
		vi.spyOn(credit, 'getBoundingClientRect').mockReturnValue({
			...rect(568, 72),
			top: 248,
			bottom: 320,
		});
		hero.append(head, actions, attrib, peek, credit);

		const inset = measureMapFocusInset(map);
		const freeHeight = 320 - inset.fitPadding.top - inset.fitPadding.bottom;
		expect(freeHeight).toBeGreaterThanOrEqual(110);
		expect(inset.fitPadding.top).toBeGreaterThanOrEqual(132);
		expect(320 - inset.fitPadding.bottom).toBeLessThanOrEqual(248);
		expect(inset.fitPadding).toEqual({ top: 132, right: 16, bottom: 72, left: 16 });
		expect(inset.pointOffset).toEqual([0, 40]);
		expect(inset.routePadding).toEqual({ top: 144, right: 64, bottom: 64, left: 64 });
	});

	it('keeps 375x667 exact clearance unchanged when enough free height remains', () => {
		const { frame, hero, container, map } = mountedMap();
		hero.dataset.mapWide = 'false';
		vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(rect(375, 667));
		const header = document.createElement('div');
		header.dataset.slot = 'app-frame-chrome';
		vi.spyOn(header, 'getBoundingClientRect').mockReturnValue(rect(375, 128));
		frame.append(header);
		const head = document.createElement('div');
		head.className = 'map-head';
		vi.spyOn(head, 'getBoundingClientRect').mockReturnValue({
			...rect(248, 44),
			top: 128,
			left: 12,
			right: 260,
			bottom: 172,
		});
		const actions = document.createElement('div');
		actions.className = 'map-camera-actions';
		vi.spyOn(actions, 'getBoundingClientRect').mockReturnValue({
			...rect(44, 148),
			top: 140,
			left: 319,
			right: 363,
			bottom: 288,
		});
		const attrib = document.createElement('div');
		attrib.className = 'maplibregl-ctrl-attrib';
		vi.spyOn(attrib, 'getBoundingClientRect').mockReturnValue({
			...rect(28, 28),
			top: 449,
			left: 335,
			right: 363,
			bottom: 477,
		});
		const peek = document.createElement('div');
		peek.dataset.slot = 'map-mobile-peek';
		vi.spyOn(peek, 'getBoundingClientRect').mockReturnValue({
			...rect(351, 44),
			top: 485,
			left: 12,
			right: 363,
			bottom: 529,
		});
		const credit = document.createElement('div');
		credit.dataset.slot = 'map-mobile-credit';
		vi.spyOn(credit, 'getBoundingClientRect').mockReturnValue({
			...rect(375, 130),
			top: 537,
			bottom: 667,
		});
		hero.append(head, actions, attrib, peek, credit);

		expect(measureMapFocusInset(map).fitPadding).toEqual({
			top: 304,
			right: 16,
			bottom: 234,
			left: 16,
		});
	});

	it('keeps 320x568 usable at 200% text by dropping status line and corner controls', () => {
		const { frame, hero, container, map } = mountedMap();
		hero.dataset.mapWide = 'false';
		vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(rect(320, 568));
		const header = document.createElement('div');
		header.dataset.slot = 'app-frame-chrome';
		vi.spyOn(header, 'getBoundingClientRect').mockReturnValue(rect(320, 196));
		frame.append(header);
		const head = document.createElement('div');
		head.className = 'map-head';
		vi.spyOn(head, 'getBoundingClientRect').mockReturnValue({
			...rect(224, 158.5),
			top: 196,
			left: 12,
			right: 236,
			bottom: 354.5,
		});
		const actions = document.createElement('div');
		actions.className = 'map-camera-actions';
		vi.spyOn(actions, 'getBoundingClientRect').mockReturnValue({
			...rect(44, 148),
			top: 208,
			left: 264,
			right: 308,
			bottom: 356,
		});
		const attrib = document.createElement('div');
		attrib.className = 'maplibregl-ctrl-attrib';
		vi.spyOn(attrib, 'getBoundingClientRect').mockReturnValue({
			...rect(28, 28),
			top: 396,
			left: 280,
			right: 308,
			bottom: 424,
		});
		const peek = document.createElement('div');
		peek.dataset.slot = 'map-mobile-peek';
		vi.spyOn(peek, 'getBoundingClientRect').mockReturnValue({
			...rect(296, 72),
			top: 431.6,
			left: 12,
			right: 308,
			bottom: 503.6,
		});
		const credit = document.createElement('div');
		credit.dataset.slot = 'map-mobile-credit';
		vi.spyOn(credit, 'getBoundingClientRect').mockReturnValue({
			...rect(320, 56),
			top: 512,
			bottom: 568,
		});
		hero.append(head, actions, attrib, peek, credit);

		const enlarged = measureMapFocusInset(map);
		expect(568 - enlarged.fitPadding.top - enlarged.fitPadding.bottom).toBeGreaterThanOrEqual(120);
		expect(enlarged.fitPadding.top).toBeGreaterThanOrEqual(196);
		expect(568 - enlarged.fitPadding.bottom).toBeLessThanOrEqual(512);
	});

	it('falls back to main framing on 568x320 at 200% text when the header-to-credit band is too short', () => {
		const { frame, hero, container, map } = mountedMap();
		hero.dataset.mapWide = 'false';
		vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(rect(568, 320));
		const header = document.createElement('div');
		header.dataset.slot = 'app-frame-chrome';
		vi.spyOn(header, 'getBoundingClientRect').mockReturnValue(rect(568, 156));
		frame.append(header);
		const head = document.createElement('div');
		head.className = 'map-head';
		vi.spyOn(head, 'getBoundingClientRect').mockReturnValue({
			...rect(460, 91),
			top: 156,
			left: 24,
			right: 484,
			bottom: 247,
		});
		const actions = document.createElement('div');
		actions.className = 'map-camera-actions';
		actions.style.gridAutoFlow = 'column';
		vi.spyOn(actions, 'getBoundingClientRect').mockReturnValue({
			...rect(148, 44),
			top: 168,
			left: 408,
			right: 556,
			bottom: 212,
		});
		const attrib = document.createElement('div');
		attrib.className = 'maplibregl-ctrl-attrib';
		vi.spyOn(attrib, 'getBoundingClientRect').mockReturnValue({
			...rect(38, 28),
			top: 132,
			left: 506,
			right: 544,
			bottom: 160,
		});
		const peek = document.createElement('div');
		peek.dataset.slot = 'map-mobile-peek';
		vi.spyOn(peek, 'getBoundingClientRect').mockReturnValue({
			...rect(289.6, 72.4),
			top: 167.6,
			left: 139.2,
			right: 428.8,
			bottom: 240,
		});
		const credit = document.createElement('div');
		credit.dataset.slot = 'map-mobile-credit';
		vi.spyOn(credit, 'getBoundingClientRect').mockReturnValue({
			...rect(568, 72),
			top: 248,
			bottom: 320,
		});
		hero.append(head, actions, attrib, peek, credit);

		const inset = measureMapFocusInset(map);
		expect(inset.fitPadding).toEqual({ top: 96, right: 16, bottom: 16, left: 16 });
		expect(320 - inset.fitPadding.top - inset.fitPadding.bottom).toBe(208);
	});
});

describe('map focus inset deferral', () => {
	it('waits for tick and exactly one frame so a same-turn mobile sheet is measured', async () => {
		const { map } = mountedMap();
		const setup = measurementAdapter({ detailOffset: '0rem', sheetHeight: null });
		const consume = vi.fn();

		deferMapFocusInset(map, consume, setup.adapter);
		expect(consume).not.toHaveBeenCalled();
		expect(setup.frames).toHaveLength(0);

		await tick();
		await Promise.resolve();
		expect(setup.frames).toHaveLength(1);
		setup.values.sheetHeight = 320;
		setup.frames.shift()!(0);
		await Promise.resolve();
		await Promise.resolve();

		expect(setup.adapter.requestFrame).toHaveBeenCalledTimes(1);
		expect(setup.adapter.containerRect).toHaveBeenCalledTimes(1);
		expect(setup.adapter.detailOffset).toHaveBeenCalledTimes(1);
		expect(setup.adapter.rootFontSize).toHaveBeenCalledTimes(1);
		expect(setup.adapter.bottomSheetHeight).toHaveBeenCalledTimes(1);
		expect(consume).toHaveBeenCalledOnce();
		expect(consume.mock.calls[0]?.[0]).toMatchObject({
			bottomOcclusion: 320,
			pointOffset: [0, -160],
		});
	});

	it('lets only the latest deferred camera intent measure and move', async () => {
		const { map } = mountedMap();
		const first = measurementAdapter({ detailOffset: '300px' });
		const second = measurementAdapter({ detailOffset: '560px' });
		const firstConsume = vi.fn();
		const secondConsume = vi.fn();

		deferMapFocusInset(map, firstConsume, first.adapter);
		deferMapFocusInset(map, secondConsume, second.adapter);
		await tick();
		await Promise.resolve();
		expect(first.frames).toHaveLength(1);
		expect(second.frames).toHaveLength(1);

		first.frames.shift()!(0);
		second.frames.shift()!(0);
		await Promise.resolve();
		await Promise.resolve();

		expect(firstConsume).not.toHaveBeenCalled();
		expect(first.adapter.containerRect).not.toHaveBeenCalled();
		expect(secondConsume).toHaveBeenCalledOnce();
		expect(secondConsume.mock.calls[0]?.[0]).toMatchObject({ rightOcclusion: 560 });
	});

	it('captures the container before deferral and issues zero work when it detaches', async () => {
		const { hero, container } = mountedMap();
		const replacement = document.createElement('div');
		document.body.append(replacement);
		const getContainer = vi
			.fn<() => HTMLElement>()
			.mockReturnValueOnce(container)
			.mockReturnValue(replacement);
		const map = { getContainer };
		const setup = measurementAdapter();
		const consume = vi.fn();

		deferMapFocusInset(map, consume, setup.adapter);
		hero.remove();
		await reachFrame(setup.frames);

		expect(consume).not.toHaveBeenCalled();
		expect(setup.adapter.containerRect).not.toHaveBeenCalled();
		expect(getContainer).toHaveBeenCalledOnce();
	});
});
