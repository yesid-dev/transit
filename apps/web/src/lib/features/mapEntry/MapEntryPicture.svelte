<script lang="ts">
	import type { Attachment } from 'svelte/attachments';
	import type { MapEntryPicture } from './mapEntry.ts';

	/*
	 * A city's basemap picture behind a small window. The frame's four numbers and the window's own
	 * size place it in CSS alone, so the server draws the final crop and nothing is measured.
	 */
	let {
		posters,
		frame,
		onfail,
	}: MapEntryPicture & {
		/** Called with the address of a picture that can't be shown. */
		onfail: (poster: string) => void;
	} = $props();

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
	img {
		position: absolute;
		inset: 0;
		inline-size: 100%;
		block-size: 100%;
		max-inline-size: none;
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
