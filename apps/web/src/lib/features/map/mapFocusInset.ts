import type { Map as MapLibreMap } from 'maplibre-gl';
import { tick } from 'svelte';
import { coveredArea } from './mapCameraCoveredArea';

export const MIN_VISIBLE_SPAN_PX = 240;
const FIT_MARGIN_PX = 16;
const MIN_FIT_WIDTH_PX = 160;
const MIN_FIT_HEIGHT_FLOOR_PX = 96;
const MIN_FIT_HEIGHT_CAP_PX = 120;
const MIN_FLOOR_BAND_PX = 32;

interface MapChromeInsets {
	left: number;
	bottom: number;
	fitTop?: number;
	fitLeft?: number;
	headerTop?: number;
	dockBottom?: number;
	creditBottom?: number;
	fitBesideNorth?: { right: number; bottom: number };
	fitBesideHeading?: { top: number; right: number; bottom: number; left: number };
}

export interface MapFocusMeasurementAdapter {
	containerRect(container: HTMLElement): DOMRect;
	chromeInsets?(container: HTMLElement): MapChromeInsets;
	headingRect(hero: Element): DOMRect | null;
	detailOffset(hero: Element): string;
	rootFontSize(): number;
	bottomSheetHeight(): number | null;
	requestFrame(callback: FrameRequestCallback): number;
}

export interface MapFocusInset {
	fitPadding: { top: number; right: number; bottom: number; left: number };
	containerWidth: number;
	containerHeight: number;
	topOcclusion: number;
	rightOcclusion: number;
	bottomOcclusion: number;
	pointOffset: [number, number];
	routePadding: { top: number; right: number; bottom: number; left: number };
}

type FocusMap = Pick<MapLibreMap, 'getContainer'>;

const DOM_MEASUREMENT: MapFocusMeasurementAdapter = {
	chromeInsets: (container) => {
		const box = container.getBoundingClientRect();
		const hero = container.closest('.map-hero');
		const rect = (selector: string) => {
			const el = hero?.querySelector(selector);
			const r = el?.getBoundingClientRect();
			return r && r.width > 0 && r.height > 0 ? r : null;
		};
		const frame = hero?.closest('[data-slot="app-frame"]');
		const pairedControls = frame
			?.querySelector('[data-frame-controls="desktop"]')
			?.getBoundingClientRect();
		const panel = pairedControls?.width ? pairedControls : null;
		const north = rect('[data-slot="map-camera-compass"]');
		const heading = rect('.map-head');
		const wide = hero?.getAttribute('data-map-wide') === 'true';
		const cameraActions = hero?.querySelector('.map-camera-actions');
		const actions = rect('.map-camera-actions');
		const attribution = rect('.maplibregl-ctrl-attrib');
		const landscapeDock =
			!wide && cameraActions && getComputedStyle(cameraActions).gridAutoFlow === 'column';
		const headingOnRight = heading && heading.left > box.left + box.width / 2;
		const header = frame?.querySelector('[data-slot="app-frame-chrome"]')?.getBoundingClientRect();
		const framePill = frame
			?.querySelector('[data-slot="surface-rail-mobile"]')
			?.getBoundingClientRect();
		const credit = frame?.querySelector('[data-slot="map-source-footer"]')?.getBoundingClientRect();
		const mobileCredit = rect('[data-slot="map-mobile-credit"]');
		const peekBar = rect('[data-slot="map-mobile-peek"]');
		const fitTop =
			wide && header
				? header.bottom
				: !landscapeDock && heading && actions
					? Math.max(heading.bottom, actions.bottom)
					: undefined;
		const headerTop = header ? Math.max(0, header.bottom - box.top) : undefined;
		const creditBottom = Math.max(
			0,
			...[credit, mobileCredit].map((r) => (r?.height ? box.bottom - r.top : 0)),
		);
		const dockBottom = wide
			? creditBottom
			: Math.max(0, ...[peekBar, mobileCredit].map((r) => (r ? box.bottom - r.top : 0)));
		return {
			left: panel ? panel.right - box.left : 0,
			// The narrow controls rail leaves the provider framing viewport-centered.
			// Point and route focus still clear its actual covered edge.
			fitLeft: panel && panel.width > 56 ? panel.right - box.left : 0,
			fitTop: fitTop === undefined ? undefined : Math.max(0, fitTop - box.top),
			headerTop,
			bottom: Math.max(
				0,
				...(wide ? [actions, attribution] : [north, attribution, peekBar, mobileCredit]).map((r) =>
					r ? box.bottom - r.top : 0,
				),
			),
			dockBottom,
			creditBottom,
			fitBesideNorth:
				north && !landscapeDock ? { right: box.right - north.left, bottom: 0 } : undefined,
			fitBesideHeading:
				heading && header && (headingOnRight || landscapeDock)
					? {
							top: Math.max(0, header.bottom - box.top),
							right: Math.max(
								headingOnRight ? box.right - heading.left : 0,
								...(landscapeDock
									? [
											north,
											rect('.map-camera-actions'),
											rect('[data-slot="map-mobile-primary-trigger"]'),
										].map((r) => (r ? box.right - r.left : 0))
									: []),
							),
							bottom: Math.max(
								0,
								...[framePill, credit, mobileCredit].map((r) =>
									r?.height ? box.bottom - r.top : 0,
								),
							),
							left: Math.max(0, headingOnRight ? 0 : heading.right - box.left),
						}
					: undefined,
		};
	},
	containerRect: (container) => container.getBoundingClientRect(),
	headingRect: (hero) =>
		hero.querySelector('.map-head')?.getBoundingClientRect() ??
		hero
			.closest('[data-slot="app-frame"]')
			?.querySelector('[data-slot="app-frame-chrome"]')
			?.getBoundingClientRect() ??
		null,
	detailOffset: (hero) => {
		const panel = hero.querySelector(
			'.map-hero[data-map-wide="true"] [data-slot="map-details"], [data-slot="map-detail-overlay"]',
		);
		return panel
			? Math.max(0, hero.getBoundingClientRect().right - panel.getBoundingClientRect().left) + 'px'
			: getComputedStyle(hero).getPropertyValue('--map-detail-offset');
	},
	rootFontSize: () => Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16,
	bottomSheetHeight: () => {
		const sheet = document.querySelector(
			'[data-slot="bottom-sheet"][data-state="open"]:not([data-map-sheet-mode="in-view"]), [data-slot="map-mobile-sheet"][data-state="open"]:not([data-map-sheet-mode="in-view"])',
		);
		return sheet ? sheet.getBoundingClientRect().height : null;
	},
	requestFrame: (callback) => requestAnimationFrame(callback),
};

let latestIntentToken = 0;

function clampOcclusion(raw: number, containerSpan: number): number {
	const finiteRaw = Number.isFinite(raw) ? raw : 0;
	return Math.min(Math.max(finiteRaw, 0), Math.max(0, containerSpan - MIN_VISIBLE_SPAN_PX));
}

function parseDetailOffset(value: string, rootFontSize: number): number {
	const match = value.trim().match(/^(-?(?:\d+\.?\d*|\.\d+))(px|rem)$/u);
	if (!match) return 0;
	const amount = Number(match[1]);
	if (!Number.isFinite(amount)) return 0;
	return match[2] === 'rem' ? amount * rootFontSize : amount;
}

export function measureMapFocusInset(
	map: FocusMap,
	adapter: MapFocusMeasurementAdapter = DOM_MEASUREMENT,
): MapFocusInset {
	const container = map.getContainer();
	const containerRect = adapter.containerRect(container);
	const containerWidth = Math.max(0, containerRect.width);
	const containerHeight = Math.max(0, containerRect.height);
	const hero = container.closest('.map-hero');
	const heading = hero ? adapter.headingRect(hero) : null;
	const rawTop = Math.max(0, heading ? heading.bottom - containerRect.top : 0);
	const topOcclusion = clampOcclusion(rawTop, containerHeight);
	const rawRight = hero ? parseDetailOffset(adapter.detailOffset(hero), adapter.rootFontSize()) : 0;
	const measuredSheetHeight = adapter.bottomSheetHeight();
	const chrome = adapter.chromeInsets?.(container) ?? { left: 0, bottom: 0 };
	const rawBottom =
		measuredSheetHeight === null
			? 0
			: measuredSheetHeight === 0
				? containerHeight * 0.5
				: measuredSheetHeight;
	const rightOcclusion = clampOcclusion(rawRight, containerWidth);
	const bottomOcclusion = clampOcclusion(rawBottom, containerHeight - topOcclusion);
	const minFitHeight = Math.max(
		MIN_FIT_HEIGHT_FLOOR_PX,
		Math.min(MIN_FIT_HEIGHT_CAP_PX, Math.round(containerWidth * 0.25)),
	);
	const fitsHeight = (top: number, bottom: number, vMargin = FIT_MARGIN_PX) =>
		top + bottom + 2 * vMargin + minFitHeight <= containerHeight;
	const fitsWidth = (left: number, right: number) =>
		left + right + 2 * FIT_MARGIN_PX + MIN_FIT_WIDTH_PX <= containerWidth;

	let fitBottom = Math.max(0, rawBottom, chrome.bottom);
	let fitLeft = Math.max(0, chrome.fitLeft ?? chrome.left);
	let fitRight = Math.max(0, rawRight);
	// In landscape, the north control can exhaust the vertical fit budget from one
	// corner. Fit beside it when that leaves enough height to clear the map heading.
	const beside = chrome.fitBesideNorth;
	if (beside && !fitsHeight(rawTop, fitBottom)) {
		const bottom = Math.max(0, rawBottom, beside.bottom);
		const right = Math.max(fitRight, beside.right);
		if (fitsHeight(rawTop, bottom) && fitsWidth(fitLeft, right)) {
			fitBottom = bottom;
			fitRight = right;
		}
	}
	// Keep actual chrome clearance whenever the fit leaves a useful free area.
	// Only overfull axes drop partial-width controls, keeping header and credit clear.
	let fitTop = chrome.fitTop ?? rawTop;
	let verticalMargin = FIT_MARGIN_PX;
	// Short landscape viewports can fit to the left of a right-aligned title card.
	const besideHeading = chrome.fitBesideHeading;
	if (measuredSheetHeight === null && besideHeading && !fitsHeight(fitTop, fitBottom)) {
		const right = Math.max(fitRight, besideHeading.right);
		const left = Math.max(fitLeft, besideHeading.left);
		const bottom = Math.max(0, rawBottom, besideHeading.bottom);
		if (fitsHeight(besideHeading.top, bottom) && fitsWidth(left, right)) {
			fitTop = besideHeading.top;
			fitRight = right;
			fitLeft = left;
			fitBottom = bottom;
		}
	}
	let usedFloorBand = false;
	const actionsPastMidpoint =
		chrome.fitTop !== undefined && fitTop > rawTop && fitTop > containerHeight / 2;
	if (measuredSheetHeight === null && (!fitsHeight(fitTop, fitBottom) || actionsPastMidpoint)) {
		const topWithoutActions = Math.min(fitTop, rawTop);
		const headerTop =
			chrome.headerTop === undefined ? undefined : Math.min(topWithoutActions, chrome.headerTop);
		const dockBottom =
			chrome.dockBottom === undefined
				? undefined
				: Math.min(fitBottom, Math.max(0, rawBottom, chrome.dockBottom));
		const creditBottom =
			chrome.creditBottom === undefined
				? undefined
				: Math.min(dockBottom ?? fitBottom, Math.max(0, rawBottom, chrome.creditBottom));
		const candidates: [number, number][] = [];
		if (topWithoutActions < fitTop) candidates.push([topWithoutActions, fitBottom]);
		if (dockBottom !== undefined && dockBottom < fitBottom) {
			candidates.push([topWithoutActions, dockBottom]);
		}
		if (headerTop !== undefined && headerTop < topWithoutActions) {
			candidates.push([headerTop, dockBottom ?? fitBottom]);
		}
		if (creditBottom !== undefined && creditBottom < (dockBottom ?? fitBottom)) {
			candidates.push([headerTop ?? topWithoutActions, creditBottom]);
		}
		const chosen = candidates.find(([top, bottom]) => fitsHeight(top, bottom));
		if (chosen) {
			[fitTop, fitBottom] = chosen;
		} else if (headerTop !== undefined && creditBottom !== undefined) {
			const band = containerHeight - headerTop - creditBottom;
			if (band >= MIN_FLOOR_BAND_PX) {
				fitTop = headerTop;
				fitBottom = creditBottom;
				verticalMargin = Math.min(
					FIT_MARGIN_PX,
					Math.max(0, Math.floor((band - minFitHeight) / 2)),
				);
				usedFloorBand = true;
			}
		}
	}
	const verticalFit = usedFloorBand || fitsHeight(fitTop, fitBottom, verticalMargin);
	const horizontalFit = fitsWidth(fitLeft, fitRight);

	const { pointOffset, routePadding } = coveredArea(
		{
			top: topOcclusion,
			right: rightOcclusion,
			bottom: bottomOcclusion,
			left: clampOcclusion(chrome.left, containerWidth - rightOcclusion),
		},
		64,
	);
	return {
		fitPadding: {
			top: (verticalFit ? fitTop : topOcclusion) + (verticalFit ? verticalMargin : FIT_MARGIN_PX),
			right: (horizontalFit ? fitRight : rightOcclusion) + FIT_MARGIN_PX,
			bottom:
				(verticalFit ? fitBottom : clampOcclusion(fitBottom, containerHeight - topOcclusion)) +
				(verticalFit ? verticalMargin : FIT_MARGIN_PX),
			left:
				(horizontalFit ? fitLeft : clampOcclusion(fitLeft, containerWidth - rightOcclusion)) +
				FIT_MARGIN_PX,
		},
		containerWidth,
		containerHeight,
		topOcclusion,
		rightOcclusion,
		bottomOcclusion,
		pointOffset,
		routePadding,
	};
}

export function deferMapFocusInset(
	map: FocusMap,
	consume: (inset: MapFocusInset) => void,
	adapter: MapFocusMeasurementAdapter = DOM_MEASUREMENT,
): void {
	const intentToken = ++latestIntentToken;
	const container = map.getContainer();
	void (async () => {
		await tick();
		await new Promise<void>((resolve) => adapter.requestFrame(() => resolve()));
		if (intentToken !== latestIntentToken) return;
		if (!container.isConnected) return;
		consume(measureMapFocusInset({ getContainer: () => container }, adapter));
	})();
}
