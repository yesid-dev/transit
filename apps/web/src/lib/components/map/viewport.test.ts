import { describe, expect, it } from 'vitest';
import { centerFromProviderBbox, mapViewportOptions } from './viewport';
import providers from '../../../../e2e/providers.json';
import montreal from '../../../../static/map/basemap-montreal-posters.json';
import ottawa from '../../../../static/map/basemap-ottawa-posters.json';
import { defined } from '../../../tests/defined.ts';

/** West, south, east, north of a published bounding box. */
function edges(bbox: readonly number[]): [number, number, number, number] {
	const [west, south, east, north] = bbox;
	return [defined(west), defined(south), defined(east), defined(north)];
}

describe('extract coverage at the minimum camera zoom', () => {
	for (const provider of providers.providers) {
		const extract = (provider.id === 'stm' ? montreal : ottawa).source.bounds;
		it.each([
			[390, 844],
			[1280, 800],
			[1536, 864],
			[1920, 1080],
			[2560, 1440],
			[1960, 980],
		])(`${provider.id} retains 15 percent margin at %ix%i`, (width, height) => {
			const padding =
				width < 1024
					? { top: 160, bottom: 112, left: 16, right: 16 }
					: { top: 166.8, bottom: 80, left: 332, right: 16 };
			const view = mapViewportOptions(provider.fit_bounds, padding, provider.max_bounds, {
				width,
				height,
			})!;
			const [fitWest, fitSouth, fitEast, fitNorth] = edges(provider.fit_bounds);
			const [west, south, east, north] = edges(extract);
			const x = (lon: number) => (lon + 180) / 360;
			const y = (lat: number) => (1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2;
			const scale = 512 * 2 ** view.minZoom!;
			const cx = (x(fitWest) + x(fitEast)) / 2 - (padding.left - padding.right) / (2 * scale);
			const cy = (y(fitSouth) + y(fitNorth)) / 2 - (padding.top - padding.bottom) / (2 * scale);
			expect(cx - width / (2 * scale) - x(west)).toBeGreaterThanOrEqual((0.15 * width) / scale);
			expect(x(east) - cx - width / (2 * scale)).toBeGreaterThanOrEqual((0.15 * width) / scale);
			expect(y(south) - cy - height / (2 * scale)).toBeGreaterThanOrEqual((0.15 * height) / scale);
			expect(cy - height / (2 * scale) - y(north)).toBeGreaterThanOrEqual((0.15 * height) / scale);
			expect(view.maxBounds[0][0]).toBeGreaterThanOrEqual(west);
			expect(view.maxBounds[0][1]).toBeGreaterThanOrEqual(south);
			expect(view.maxBounds[1][0]).toBeLessThanOrEqual(east);
			expect(view.maxBounds[1][1]).toBeLessThanOrEqual(north);
		});
	}
});

describe('mapViewportOptions', () => {
	it('no camera is produced without provider bounds', () => {
		const size = { width: 390, height: 844 };
		for (const bbox of [
			undefined,
			null,
			[],
			[-123.3, 49.0, -122.5],
			[-123.3, 49.0, -122.5, 49.4, 0],
			[Number.NaN, 49.0, -122.5, 49.4],
			[-123.3, 49.0, Number.POSITIVE_INFINITY, 49.4],
			[-122.5, 49.0, -123.3, 49.4],
			[-123.3, 49.4, -122.5, 49.0],
			[-123.3, 49.0, -123.3, 49.4],
			[-123.3, 49.0, -122.5, 49.0],
			[-190, 49.0, -122.5, 49.4],
			[-123.3, -95, -122.5, 49.4],
		]) {
			expect(centerFromProviderBbox(bbox)).toBeNull();
			expect(mapViewportOptions(bbox)).toBeNull();
			expect(mapViewportOptions(bbox, 40, [-124, 48.5, -122, 49.8], size)).toBeNull();
		}
	});

	it('constrains to published fit bounds when published max bounds are invalid', () => {
		const fit = [
			[-123.3, 49.0],
			[-122.5, 49.4],
		];
		for (const maxBbox of [undefined, null, [Number.NaN, 0, 0, 0], [-122, 48.5, -124, 49.8]]) {
			expect(mapViewportOptions([-123.3, 49.0, -122.5, 49.4], 40, maxBbox)).toMatchObject({
				bounds: fit,
				maxBounds: fit,
				minZoom: 9,
				maxZoom: 16,
				renderWorldCopies: false,
			});
		}
	});

	it('accepts a provider bbox so each provider can constrain to its own city', () => {
		expect(mapViewportOptions([-79.8, 43.4, -79.0, 44.0])).toMatchObject({
			bounds: [
				[-79.8, 43.4],
				[-79.0, 44.0],
			],
			maxBounds: [
				[-79.8, 43.4],
				[-79.0, 44.0],
			],
			fitBoundsOptions: {
				padding: 40,
			},
		});
	});

	it('accepts layout-aware fit padding for desktop overlays', () => {
		const padding = { top: 40, bottom: 40, left: 520, right: 40 };

		expect(mapViewportOptions([-74.176, 45.237, -73.276, 45.867], padding)).toMatchObject({
			bounds: [
				[-74.176, 45.237],
				[-73.276, 45.867],
			],
			fitBoundsOptions: {
				padding,
			},
		});
	});

	it('derives the initial camera center from the provider bbox', () => {
		const center = centerFromProviderBbox([-74.176, 45.237, -73.276, 45.867]);
		expect(center?.[0]).toBeCloseTo(-73.726);
		expect(center?.[1]).toBeCloseTo(45.552);
	});

	it('reduces tile churn during zoom and repeated theme interactions', () => {
		expect(mapViewportOptions([-123.3, 49.0, -122.5, 49.4])).toMatchObject({
			refreshExpiredTiles: false,
			maxTileCacheZoomLevels: 8,
			fadeDuration: 0,
		});
	});
});
