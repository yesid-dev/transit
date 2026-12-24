<script lang="ts">
	import { statusGlyph } from '@yesid/ui/brand';
	import type { Attachment } from 'svelte/attachments';
	import type { MapEntryPicture } from './mapEntry.ts';
	import { POSTER, type PosterPoint } from './posterProjection.ts';

	/*
	 * A city's basemap picture behind a small window. The frame's four numbers and the window's own
	 * size place it in CSS alone, so the server draws the final crop and nothing is measured. What the
	 * card is about is drawn over it at one size, however far the picture is enlarged.
	 */
	let {
		posters,
		frame,
		drawing = {},
		onfail,
	}: MapEntryPicture & {
		/** Called with the address of a picture that can't be shown. */
		onfail: (poster: string) => void;
	} = $props();

	// A zero-length segment with round ends draws a dot.
	const dots = $derived(drawing.stops?.map(([x, y]) => `M${x.toFixed(1)} ${y.toFixed(1)}h0`));
	const trace = $derived((drawing.routes ?? dots ?? []).join(''));

	const left = ([x]: PosterPoint) => `${(x / POSTER.width) * 100}%`;
	const top = ([, y]: PosterPoint) => `${(y / POSTER.height) * 100}%`;

	const reportFailure =
		(poster: string): Attachment<HTMLImageElement> =>
		(image) => {
			const failed = () => onfail(poster);
			// A picture that failed before the page hydrated fires no event here.
			if (image.complete && image.naturalWidth === 0) image.decode().catch(failed);
			image.addEventListener('error', failed);
			return () => image.removeEventListener('error', failed);
		};
</script>

<div class="window" aria-hidden="true">
	<div
		class="stage"
		style:--fx={frame.fx}
		style:--fy={frame.fy}
		style:--a={frame.a}
		style:--b={frame.b}
	>
		<!-- The document's theme, set before the first paint, shows one; a hidden lazy picture never loads. -->
		{#each ['light', 'dark'] as const as theme (theme)}
			<img
				src={posters[theme]}
				alt=""
				loading="lazy"
				decoding="async"
				width="390"
				height="844"
				data-poster-theme={theme}
				{@attach reportFailure(posters[theme])}
			/>
		{/each}
		{#if trace}
			<svg viewBox="0 0 {POSTER.width} {POSTER.height}">
				<path class="casing" d={trace} />
				<path class="ink" d={trace} />
			</svg>
		{/if}
		{#each drawing.vehicles as { at, status }, index (index)}
			{@const { path, viewBox } = statusGlyph(status)}
			<svg
				class="mark vehicle"
				data-status={status}
				{viewBox}
				style:left={left(at)}
				style:top={top(at)}
			>
				<path d={path} fill="currentColor" fill-rule="evenodd" />
			</svg>
		{/each}
		{#if drawing.ring}
			<span class="mark ring" style:left={left(drawing.ring)} style:top={top(drawing.ring)}></span>
		{/if}
	</div>
</div>

<style>
	.window {
		position: relative;
		overflow: hidden;
		container-type: size;
		background: var(--background);
		outline: 1px solid var(--border-subtle);
	}
	/* Wide enough to cover the window, then enlarged to the frame, up to the picture's own pixels
	   and three times the covering size. It is centred on the focus without leaving an edge bare. */
	.stage {
		--cover: max(100cqw, calc(100cqh * 390 / 844));
		--fit: min(calc(100cqw * var(--a)), calc(100cqh * var(--b)));
		--w: clamp(var(--cover), var(--fit), min(390px, calc(var(--cover) * 3)));
		--h: calc(var(--w) * 844 / 390);
		position: absolute;
		inset-inline-start: clamp(calc(100cqw - var(--w)), calc(50cqw - var(--fx) * var(--w)), 0px);
		inset-block-start: clamp(calc(100cqh - var(--h)), calc(50cqh - var(--fy) * var(--h)), 0px);
		inline-size: var(--w);
		block-size: var(--h);
	}
	img,
	svg:not(.mark) {
		position: absolute;
		inset: 0;
		inline-size: 100%;
		block-size: 100%;
		max-inline-size: none;
	}
	.mark {
		position: absolute;
		translate: -50% -50%;
	}
	.casing,
	.ink {
		fill: none;
		stroke: var(--card);
		stroke-linecap: round;
		stroke-linejoin: round;
		stroke-width: 5.5px;
		vector-effect: non-scaling-stroke;
	}
	.ink {
		stroke: var(--accent-text);
		stroke-width: 3px;
	}
	/* The same marks as the page's own list of vehicles, on a halo that parts them from the map. */
	.vehicle {
		inline-size: 12px;
		block-size: 12px;
		overflow: visible;
		color: var(--dataviz-status-unknown);
	}
	.vehicle path {
		stroke: var(--card);
		stroke-width: 2px;
		paint-order: stroke;
	}
	.vehicle[data-status='on_time'] {
		color: var(--dataviz-status-on-time);
	}
	.vehicle[data-status='early'] {
		color: var(--dataviz-status-early);
	}
	.vehicle[data-status='late'] {
		z-index: 1;
		color: var(--dataviz-status-late);
	}
	.ring {
		display: grid;
		inline-size: 18px;
		block-size: 18px;
		padding: 3px;
		border: 3px solid var(--accent-text);
		border-radius: 50%;
		background: var(--card);
		box-shadow: 0 0 0 1.5px var(--card);
	}
	.ring::after {
		content: '';
		border-radius: 50%;
		background: var(--accent-text);
	}
	/* The dark map is drawn for a full screen; at this size its roads need more light. */
	img[data-poster-theme='dark'] {
		filter: brightness(1.4);
	}
	:global(html:not([data-theme='light'])) img[data-poster-theme='light'],
	:global(html[data-theme='light']) img[data-poster-theme='dark'] {
		display: none;
	}
</style>
