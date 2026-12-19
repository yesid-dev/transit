import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defined } from '../../../tests/defined.ts';
import { OCCUPANCY_CODES, STATUS_CODES } from '#lib/schemas/index.ts';
import { measureRampInk, measureRamps } from '#lib/components/dataviz/measureRamps.ts';
import { statusVar } from '#lib/components/dataviz/index.ts';

import {
	VEHICLE_FILL_TOKEN,
	VEHICLE_HALO_TOKEN,
	VEHICLE_ICON,
	HEADING_FILL_TOKEN,
	HEADING_HALO_TOKEN,
	HEADING_ICON,
	SILENT_FILL_TOKEN,
	SILENT_HALO_TOKEN,
	STOP_FILL_TOKEN,
	STOP_HALO_TOKEN,
	STOP_ICON,
	bakeVehicleSprites,
	countStateBadgePaintedPixels,
	occupancyBadgeIconId,
	statusBodyIconId,
	occupancyBodyIconId,
	VEHICLE_MARKER_GEOMETRY,
	resolveColor,
} from './vehicleSprites';

type DrawCommand = {
	method: string;
	args: unknown[];
	fillStyle: string;
	strokeStyle: string;
};

type LoggedImageData = ImageData & { commands: DrawCommand[] };

type Point = readonly [number, number];

const FIXED_TEST_ALPHA_PIXELS = 40;
const renderedImages: LoggedImageData[] = [];
const pixelReads: { width: number; height: number }[] = [];
let fixedAlphaSchedule: number[] = [];
const canvasRecords = new Map<
	HTMLCanvasElement,
	{ commands: DrawCommand[]; alphaPixels: number; index: number }
>();

function canvasContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
	const commands: DrawCommand[] = [];
	const alphaPixels = fixedAlphaSchedule.shift() ?? FIXED_TEST_ALPHA_PIXELS;
	canvasRecords.set(canvas, { commands, alphaPixels, index: canvasRecords.size });
	const copies: { canvas: HTMLCanvasElement; x: number; y: number }[] = [];
	let fillStyle = '';
	let strokeStyle = '';
	let font = '';
	let globalCompositeOperation = 'source-over';
	const record = (method: string, ...args: unknown[]) =>
		commands.push({ method, args, fillStyle, strokeStyle });
	const context = {
		canvas,
		commands,
		set fillStyle(value: string) {
			fillStyle = value;
			record('setFillStyle', value);
		},
		set strokeStyle(value: string) {
			strokeStyle = value;
			record('setStrokeStyle', value);
		},
		get fillStyle() {
			return fillStyle;
		},
		get strokeStyle() {
			return strokeStyle;
		},
		set font(value: string) {
			font = value;
			record('setFont', value);
		},
		get font() {
			return font;
		},
		set globalCompositeOperation(value: string) {
			globalCompositeOperation = value;
			record('setGlobalCompositeOperation', value);
		},
		get globalCompositeOperation() {
			return globalCompositeOperation;
		},
		globalAlpha: 1,
		lineJoin: 'miter',
		lineCap: 'butt',
		lineWidth: 1,
		scale: (...args: unknown[]) => record('scale', ...args),
		beginPath: () => record('beginPath'),
		moveTo: (...args: unknown[]) => record('moveTo', ...args),
		lineTo: (...args: unknown[]) => record('lineTo', ...args),
		arcTo: (...args: unknown[]) => record('arcTo', ...args),
		arc: (...args: unknown[]) => record('arc', ...args),
		bezierCurveTo: (...args: unknown[]) => record('bezierCurveTo', ...args),
		closePath: () => record('closePath'),
		fill: (...args: unknown[]) => record('fill', ...args),
		stroke: (...args: unknown[]) => record('stroke', ...args),
		translate: (...args: unknown[]) => record('translate', ...args),
		save: () => record('save'),
		restore: () => record('restore'),
		drawImage: (source: HTMLCanvasElement, x: number, y: number) => {
			copies.push({ canvas: source, x, y });
		},
		getImageData: (sx: number, sy: number, sw: number, sh: number) => {
			pixelReads.push({ width: sw, height: sh });
			record('getImageData', sx, sy, sw, sh);
			const data = new Uint8ClampedArray(sw * sh * 4);
			for (const copy of copies.length ? copies : [{ canvas, x: 0, y: 0 }]) {
				const source = canvasRecords.get(copy.canvas)!;
				data[(copy.y * sw + copy.x) * 4] = source.index + 1;
				for (let pixel = 0; pixel < source.alphaPixels; pixel += 1) {
					const x = copy.x + (pixel % copy.canvas.width);
					const y = copy.y + Math.floor(pixel / copy.canvas.width);
					data[(y * sw + x) * 4 + 3] = 255;
				}
			}
			const image = {
				width: sw,
				height: sh,
				data,
				commands,
			} as LoggedImageData;
			if (!copies.length) renderedImages.push(image);
			return image;
		},
	};
	return context as unknown as CanvasRenderingContext2D;
}

function visibleDrawSignature(commands: DrawCommand[]): string {
	let fillStyle = '';
	let strokeStyle = '';
	let composite = 'source-over';
	let current: Point | null = null;
	let start: Point | null = null;
	let path: [string, unknown[]][] = [];
	let drawable = false;
	let subpathStartIndex = -1;
	let subpathDrawable = false;
	const stack: { fillStyle: string; strokeStyle: string; composite: string }[] = [];
	const draws: unknown[] = [];
	const samePoint = (left: Point | null, right: Point): boolean =>
		left !== null && left[0] === right[0] && left[1] === right[1];
	const resetPath = () => {
		current = null;
		start = null;
		path = [];
		drawable = false;
		subpathStartIndex = -1;
		subpathDrawable = false;
	};
	const discardPendingEmptySubpath = () => {
		if (subpathStartIndex >= 0 && !subpathDrawable) path.splice(subpathStartIndex);
	};

	for (const command of commands) {
		const { method, args } = command;
		if (method === 'setFillStyle') {
			fillStyle = String(args[0]);
			continue;
		}
		if (method === 'setStrokeStyle') {
			strokeStyle = String(args[0]);
			continue;
		}
		if (method === 'setGlobalCompositeOperation') {
			composite = String(args[0]);
			continue;
		}
		if (method === 'save') {
			stack.push({ fillStyle, strokeStyle, composite });
			continue;
		}
		if (method === 'restore') {
			const saved = stack.pop();
			if (saved) ({ fillStyle, strokeStyle, composite } = saved);
			continue;
		}
		if (method === 'beginPath') {
			resetPath();
			continue;
		}
		if (method === 'moveTo') {
			discardPendingEmptySubpath();
			const target = [Number(args[0]), Number(args[1])] as const;
			current = target;
			start = target;
			subpathStartIndex = path.length;
			subpathDrawable = false;
			path.push(['moveTo', [...args]]);
			continue;
		}
		if (method === 'lineTo') {
			const target = [Number(args[0]), Number(args[1])] as const;
			if (!current) {
				current = target;
				start = target;
				subpathStartIndex = path.length;
				subpathDrawable = false;
				path.push(['moveTo', [...args]]);
			} else if (!samePoint(current, target)) {
				path.push(['lineTo', [...args]]);
				current = target;
				drawable = true;
				subpathDrawable = true;
			}
			continue;
		}
		if (method === 'arc') {
			const radius = Number(args[2]);
			const startAngle = Number(args[3]);
			const endAngle = Number(args[4]);
			if (!(radius > 0) || startAngle === endAngle) continue;
			path.push(['arc', [...args]]);
			const end = [
				Number(args[0]) + radius * Math.cos(endAngle),
				Number(args[1]) + radius * Math.sin(endAngle),
			] as const;
			current = end;
			start ??= [
				Number(args[0]) + radius * Math.cos(startAngle),
				Number(args[1]) + radius * Math.sin(startAngle),
			];
			drawable = true;
			subpathDrawable = true;
			continue;
		}
		if (method === 'arcTo') {
			const first = [Number(args[0]), Number(args[1])] as const;
			const second = [Number(args[2]), Number(args[3])] as const;
			const radius = Number(args[4]);
			if (!current) {
				current = first;
				start = first;
				subpathStartIndex = path.length;
				subpathDrawable = false;
				path.push(['moveTo', [first[0], first[1]]]);
			} else if (!(radius > 0) || samePoint(current, first) || samePoint(first, second)) {
				if (!samePoint(current, first)) {
					path.push(['lineTo', [first[0], first[1]]]);
					current = first;
					drawable = true;
					subpathDrawable = true;
				}
			} else {
				path.push(['arcTo', [...args]]);
				current = second;
				drawable = true;
				subpathDrawable = true;
			}
			continue;
		}
		if (method === 'bezierCurveTo') {
			const end = [Number(args[4]), Number(args[5])] as const;
			const points = [
				[Number(args[0]), Number(args[1])] as const,
				[Number(args[2]), Number(args[3])] as const,
				end,
			];
			if (!current || points.some((point) => !samePoint(current, point))) {
				path.push(['bezierCurveTo', [...args]]);
				current = end;
				start ??= end;
				drawable = true;
				subpathDrawable = true;
			}
			continue;
		}
		if (method === 'closePath') {
			if (subpathDrawable) path.push(['closePath', []]);
			current = start;
			continue;
		}
		if ((method === 'fill' || method === 'stroke') && drawable) {
			const visiblePath =
				subpathStartIndex >= 0 && !subpathDrawable ? path.slice(0, subpathStartIndex) : path;
			draws.push({
				method,
				path: visiblePath,
				paint: method === 'fill' ? fillStyle : strokeStyle,
				composite,
			});
		}
	}

	return JSON.stringify(draws);
}

function bakeReceipt() {
	const images = new Map<string, LoggedImageData>();
	const map = {
		hasImage: (id: string) => images.has(id),
		removeImage: (id: string) => images.delete(id),
		addImage: (id: string, image: ImageData) => images.set(id, image as LoggedImageData),
	};
	const receipt = bakeVehicleSprites(map as never);
	return { images, receipt };
}

const resolvedColors = new Map<string, string>([
	['var(--background)', 'rgb(20, 20, 20)'],
	['var(--primary)', 'rgb(224, 120, 0)'],
	['var(--foreground)', 'rgb(245, 245, 245)'],
	['var(--map-stop-fill)', 'rgb(255, 182, 39)'],
]);
for (const [index, code] of STATUS_CODES.entries()) {
	resolvedColors.set(statusVar(code), `rgb(${30 + index}, ${70 + index}, ${110 + index})`);
}
for (const [index, fill] of measureRamps.crowding.entries()) {
	resolvedColors.set(fill, `rgb(${40 + index * 20}, ${90 + index * 10}, ${180 - index * 20})`);
	resolvedColors.set(measureRampInk[index]!, 'rgb(20, 20, 20)');
}
beforeEach(() => {
	vi.stubGlobal(
		'Path2D',
		class {
			constructor(readonly path: string) {}
		},
	);
	renderedImages.length = 0;
	pixelReads.length = 0;
	fixedAlphaSchedule = [];
	canvasRecords.clear();
	vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
		this: HTMLCanvasElement,
	) {
		return canvasContext(this);
	});
	vi.stubGlobal(
		'ImageData',
		class {
			readonly commands: DrawCommand[];
			readonly colorSpace = 'srgb';
			constructor(
				readonly data: Uint8ClampedArray,
				readonly width: number,
				readonly height: number,
			) {
				this.commands = defined(
					[...canvasRecords.values()][defined(data[0]) - 1],
					'the canvas that drew this image',
				).commands;
				renderedImages.push(this as LoggedImageData);
			}
		},
	);
	vi.spyOn(globalThis, 'getComputedStyle').mockImplementation((node) => {
		const color = resolvedColors.get((node as HTMLElement).style.color);
		return { color: color ?? 'rgb(0, 0, 0)' } as CSSStyleDeclaration;
	});
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('colour resolution', () => {
	it('reads every colour from one hidden probe instead of adding a node per colour', () => {
		const before = document.body.childElementCount;
		expect(resolveColor('var(--background)', '#000')).toBe('rgb(20, 20, 20)');
		expect(resolveColor('var(--primary)', '#000')).toBe('rgb(224, 120, 0)');
		bakeReceipt();
		const probes = document.body.querySelectorAll('[data-color-probe]');
		expect(probes).toHaveLength(1);
		expect(document.body.childElementCount).toBeLessThanOrEqual(before + 1);
		expect(probes[0]!.getAttribute('aria-hidden')).toBe('true');
	});

	it('answers the fallback for an expression the browser rejects', () => {
		expect(resolveColor('not a colour', 'rgb(1, 2, 3)')).toBe('rgb(1, 2, 3)');
	});
});

describe('vehicle sprite palette contract', () => {
	it('gives unscheduled vehicles and stops distinct fills with the same outline', () => {
		expect(VEHICLE_FILL_TOKEN).toBe('var(--primary)');
		expect(VEHICLE_HALO_TOKEN).toBe('var(--background)');
		expect(STOP_FILL_TOKEN).toBe('var(--map-stop-fill)');
		expect(STOP_HALO_TOKEN).toBe(VEHICLE_HALO_TOKEN);
		expect(STOP_FILL_TOKEN).not.toBe(VEHICLE_FILL_TOKEN);
	});

	it('paints the directional chevron with a neutral foreground tick so it reads on any vehicle colour', () => {
		expect(HEADING_FILL_TOKEN).toBe('var(--foreground)');
		expect(HEADING_HALO_TOKEN).toBe(VEHICLE_HALO_TOKEN);
	});

	it('keeps a fallback vehicle sprite plus a stop pin and a heading chevron with distinct ids', () => {
		const ids = [VEHICLE_ICON, STOP_ICON, HEADING_ICON];
		expect(new Set(ids).size).toBe(ids.length);
		expect(VEHICLE_ICON).toBe('veh-unknown');
		expect(STOP_ICON).toBe('veh-stop');
		expect(HEADING_ICON).toBe('veh-heading');
	});
});

describe('vehicle state badge baker', () => {
	it('reads the complete sprite batch once before uploading real image data', () => {
		const images: ImageData[] = [];
		bakeVehicleSprites({
			hasImage: () => false,
			addImage: (_id: string, image: ImageData) => {
				expect(image.data.some((value, index) => index % 4 === 3 && value !== 0)).toBe(true);
				images.push(image);
			},
		} as never);
		expect(images).toHaveLength(
			STATUS_CODES.length * (1 + OCCUPANCY_CODES.length) + OCCUPANCY_CODES.length + 4,
		);
		expect(pixelReads).toHaveLength(1);
	});

	it('registers exactly one reachable vector badge for every crowding state and never a no-data badge', () => {
		const { images, receipt } = bakeReceipt();
		const ids = [...OCCUPANCY_CODES.map((code) => occupancyBadgeIconId(code))];

		expect(ids).toEqual([
			'veh-m-o-empty',
			'veh-m-o-many_seats',
			'veh-m-o-few_seats',
			'veh-m-o-standing',
			'veh-m-o-full',
		]);
		expect([...images.keys()].filter((id) => id.startsWith('veh-m-'))).toEqual(ids);
		expect(Object.keys(receipt)).toEqual([
			'stateBadges',
			'stateBadgeImages',
			'stateGlyphMasks',
			'stateGlyphMaskImages',
			'sprites',
			'pixelRatio',
		]);
		expect(receipt.sprites[VEHICLE_ICON]).toBe(images.get(VEHICLE_ICON));
		expect(Object.keys(receipt.stateBadges)).toEqual(ids);
		expect(Object.keys(receipt.stateBadgeImages)).toEqual(ids);
		expect(Object.keys(receipt.stateGlyphMasks)).toEqual(ids);
		expect(Object.keys(receipt.stateGlyphMaskImages)).toEqual(ids);
		expect(receipt.stateBadges).toEqual({
			'veh-m-o-empty': 3.6,
			'veh-m-o-many_seats': 3.6,
			'veh-m-o-few_seats': 3.6,
			'veh-m-o-standing': 3.6,
			'veh-m-o-full': 3.6,
		});
		expect(receipt.stateGlyphMasks).toEqual(receipt.stateBadges);
		expect(Object.isFrozen(receipt)).toBe(true);
		expect(Object.isFrozen(receipt.stateBadges)).toBe(true);
		expect(Object.isFrozen(receipt.stateBadgeImages)).toBe(true);
		expect(Object.isFrozen(receipt.stateGlyphMasks)).toBe(true);
		expect(Object.isFrozen(receipt.stateGlyphMaskImages)).toBe(true);
		for (const id of ids) {
			expect(receipt.stateBadges[id]).toBe(countStateBadgePaintedPixels(images.get(id)!));
			expect(receipt.stateBadgeImages[id]).toBe(images.get(id));
			const glyphMask = receipt.stateGlyphMaskImages[id];
			expect(glyphMask).toBeDefined();
			expect(glyphMask).not.toBe(images.get(id));
			expect([...images.values()]).not.toContain(glyphMask);
			expect(receipt.stateGlyphMasks[id]).toBe(countStateBadgePaintedPixels(glyphMask!));
		}
		for (const id of ['veh-o-nodata', 'veh-m-o-nodata', 'veh-m-s-nodata']) {
			expect(images.has(id)).toBe(false);
		}
	});

	it('derives every receipt from a separate vector-only glyph mask rather than the registered plate', () => {
		const ids = [...OCCUPANCY_CODES.map((code) => occupancyBadgeIconId(code))];
		const bodyCount = STATUS_CODES.length + OCCUPANCY_CODES.length;
		fixedAlphaSchedule = [
			...Array<number>(bodyCount).fill(40),
			...ids.flatMap(() => [20, 40]),
			...Array<number>(4).fill(40),
		];
		const { images, receipt } = bakeReceipt();
		const glyphMasks = ids.map((_, index) => renderedImages[bodyCount + 1 + index * 2]);

		expect(renderedImages).toHaveLength(23);
		for (const [index, id] of ids.entries()) {
			expect(countStateBadgePaintedPixels(images.get(id)!)).toBe(1.8);
			expect(receipt.stateBadges[id]).toBe(1.8);
			expect(receipt.stateGlyphMasks[id]).toBe(3.6);
			expect(receipt.stateGlyphMaskImages[id]).toBe(glyphMasks[index]);
			expect(countStateBadgePaintedPixels(receipt.stateGlyphMaskImages[id]!)).toBe(3.6);
			const commands = glyphMasks[index]!.commands;
			expect(commands.some(({ method }) => method === 'beginPath')).toBe(true);
			expect(commands.some(({ method }) => method === 'fill' || method === 'stroke')).toBe(true);
			expect(
				commands.some(({ method }) => ['fillText', 'strokeText', 'setFont'].includes(method)),
			).toBe(false);
		}
	});

	it('uses only the neutral silent-badge token pair while vector shape distinguishes every state', () => {
		const { images, receipt } = bakeReceipt();
		const expectCrowdingBadges = () => {
			const neutralColors = [
				resolvedColors.get(SILENT_FILL_TOKEN),
				resolvedColors.get(SILENT_HALO_TOKEN),
			];
			const signatures = new Set<string>();
			for (const code of OCCUPANCY_CODES) {
				const id = occupancyBadgeIconId(code);
				const commands = images.get(id)!.commands;
				const glyphCommands = (receipt.stateGlyphMaskImages[id] as LoggedImageData).commands;
				expect(commands.some(({ method }) => method === 'beginPath')).toBe(true);
				expect(
					commands.some(({ method }) => ['moveTo', 'lineTo', 'arc', 'arcTo'].includes(method)),
				).toBe(true);
				expect(
					commands.some(({ method }) => ['fillText', 'strokeText', 'setFont'].includes(method)),
				).toBe(false);
				const paints = commands
					.filter(({ method }) => method === 'setFillStyle' || method === 'setStrokeStyle')
					.map(({ args }) => args[0]);
				expect(paints).toEqual(expect.arrayContaining(neutralColors));
				expect(paints.every((paint) => neutralColors.includes(paint as string))).toBe(true);
				signatures.add(visibleDrawSignature(glyphCommands));
			}
			expect(signatures.size).toBe(OCCUPANCY_CODES.length);
		};
		expectCrowdingBadges();

		const full = (receipt.stateGlyphMaskImages[occupancyBadgeIconId('full')] as LoggedImageData)
			.commands;
		expect(full.filter(({ method }) => method === 'stroke')).toHaveLength(2);
		expect(
			full.some(({ method, args }) => method === 'moveTo' && args[0] === 5.2 && args[1] === 5.2),
		).toBe(true);
		expect(
			full.some(({ method, args }) => method === 'moveTo' && args[0] === 20.8 && args[1] === 5.2),
		).toBe(true);
		expect(
			full.filter(
				({ method, args }) => method === 'lineTo' && args[0] === 20.8 && args[1] === 20.8,
			),
		).toHaveLength(2);

		const command = (method: string, args: unknown[] = []): DrawCommand => ({
			method,
			args,
			fillStyle: '',
			strokeStyle: '',
		});
		const triangle = [
			command('beginPath'),
			command('moveTo', [13, 18]),
			command('lineTo', [8, 9]),
			command('lineTo', [18, 9]),
			command('closePath'),
			command('fill'),
		];
		const triangleWithEmptySubpath = [
			triangle[0]!,
			command('moveTo', [0, 0]),
			...triangle.slice(1),
		];
		expect(visibleDrawSignature(triangleWithEmptySubpath)).toBe(visibleDrawSignature(triangle));
	});

	it('bakes coloured vehicle bodies with an outline, windscreen and two headlights', () => {
		const { images } = bakeReceipt();
		const vehicle = images.get(statusBodyIconId('late')) as LoggedImageData;
		const crowded = images.get(occupancyBodyIconId('late', 'full')) as LoggedImageData;
		expect(vehicle.commands.find(({ method }) => method === 'fill')?.fillStyle).toBe(
			resolvedColors.get(statusVar('late')),
		);
		expect(crowded.commands.find(({ method }) => method === 'fill')?.fillStyle).toBe(
			resolvedColors.get(measureRamps.crowding[4]),
		);
		for (const image of [vehicle, crowded]) {
			const fills = image.commands.filter(({ method }) => method === 'fill');
			const halo = resolvedColors.get(VEHICLE_HALO_TOKEN);
			expect(fills).toHaveLength(4);
			expect(fills.slice(1).map(({ fillStyle }) => fillStyle)).toEqual([halo, halo, halo]);
			expect(image.commands.filter(({ method }) => method === 'arc')).toHaveLength(2);
			expect(image.commands).toContainEqual(
				expect.objectContaining({
					method: 'stroke',
					strokeStyle: image === vehicle ? halo : resolvedColors.get(HEADING_FILL_TOKEN),
				}),
			);
		}
	});

	it('exports the immutable frozen marker geometry used by the next map layer and full-size badge baker', () => {
		expect(VEHICLE_MARKER_GEOMETRY).toEqual({
			box: 26,
			bodyIconSize: { z11: 0.78, z15: 1.3 },
			headingOffset: [0, -9],
			stateBadge: { offset: [0, 30], pairedOffset: [-9, 30], scale: 0.6 },
			silentBadge: { offset: [0, 30], pairedOffset: [9, 30], scale: 0.75 },
			chevronAnnulus: { inner: 12.7, outer: 19.8 },
			plateMargin: 2.4,
		});
		expect(Object.isFrozen(VEHICLE_MARKER_GEOMETRY)).toBe(true);
		expect(Object.isFrozen(VEHICLE_MARKER_GEOMETRY.stateBadge.offset)).toBe(true);

		const { images } = bakeReceipt();
		const plateMove = images
			.get(occupancyBadgeIconId('empty'))!
			.commands.find(({ method }) => method === 'moveTo')!;
		expect(plateMove.args).toEqual([8.336, 2.4]);
	});

	it('counts only opaque ImageData pixels after DPR normalization and frozen badge scaling', () => {
		const data = new Uint8ClampedArray(52 * 52 * 4);
		for (const pixel of [0, 1, 2, 3, 4, 5, 6, 7]) data[pixel * 4 + 3] = 255;
		data[8 * 4 + 0] = 255;

		expect(countStateBadgePaintedPixels({ width: 52, height: 52, data } as ImageData)).toBe(0.72);
	});
});
