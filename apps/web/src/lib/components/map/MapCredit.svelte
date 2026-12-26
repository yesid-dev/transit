<script lang="ts">
	import InfoIcon from '@lucide/svelte/icons/info';
	import XIcon from '@lucide/svelte/icons/x';
	import { cn } from '@yesid/ui/cn';
	import type { Locale } from '#lib/i18n/index.ts';
	import { copy as mapCopy } from '#lib/features/map/map.copy.ts';
	import { mapCredit } from '#lib/features/map/mapCredit.ts';

	interface MapCreditProps {
		locale?: Locale;
		networkCredit?: string | null;
		toggleLabel?: string;
		open?: boolean;
		class?: string;
	}

	const BUTTON_SIZE_PX = 36;
	const EDGE_GAP_PX = 12;
	const SHELL_BORDER_PX = 2;

	let {
		locale = 'en',
		networkCredit = null,
		toggleLabel,
		open = $bindable(false),
		class: className,
	}: MapCreditProps = $props();

	const panelId = $props.id();
	const fr = $derived(locale === 'fr');
	const resolvedToggleLabel = $derived(toggleLabel ?? mapCopy[locale].attributionToggle);
	const mapGroupLabel = $derived(fr ? 'Carte' : 'Map');
	const transitGroupLabel = $derived(fr ? 'Données de transport' : 'Transit data');
	const panelLabel = $derived(fr ? 'Crédits et sources de la carte' : 'Map credits and sources');
	const cleanedNetworkCredit = $derived(networkCredit?.trim() || null);

	let rootEl = $state<HTMLDivElement | null>(null);
	let buttonEl = $state<HTMLButtonElement | null>(null);
	let panelEl = $state<HTMLDivElement | null>(null);

	let availableWidth = $state<number | null>(null);
	let availableHeight = $state<number | null>(null);
	let shellWidth = $state<number | null>(null);
	let shellHeight = $state<number | null>(null);
	let panelOverflowing = $state(false);

	function measureBounds(): void {
		if (!rootEl) return;
		const stage =
			rootEl.closest<HTMLElement>('[data-slot="map-stage"]') ??
			(rootEl.offsetParent instanceof HTMLElement ? rootEl.offsetParent : null);
		if (!stage) return;
		const stageRect = stage.getBoundingClientRect();
		const rootRect = rootEl.getBoundingClientRect();
		if (!stageRect.width || !stageRect.height) return;

		const rightInset = Math.max(0, stageRect.right - rootRect.right);
		const bottomInset = Math.max(0, stageRect.bottom - rootRect.bottom);
		let topClearance = EDGE_GAP_PX;
		const hero = stage.closest('.map-hero');
		if (hero) {
			const chrome = stage
				.closest('[data-slot="app-frame"]')
				?.querySelector<HTMLElement>('[data-slot="app-frame-chrome"]')
				?.getBoundingClientRect();
			if (chrome && chrome.height > 0) {
				topClearance = Math.max(
					EDGE_GAP_PX,
					Math.ceil(chrome.bottom - stageRect.top) + EDGE_GAP_PX,
				);
			}
			// Keep the open panel below phone zoom controls whenever that leaves at least 120 px.
			if (hero.getAttribute('data-map-wide') === 'false') {
				const camera = hero.querySelector<HTMLElement>('.map-camera-actions');
				const camRect = camera?.getBoundingClientRect();
				if (camRect && camRect.height > 0) {
					const belowCamera = Math.ceil(camRect.bottom - stageRect.top) + EDGE_GAP_PX;
					if (stageRect.height - belowCamera - bottomInset >= 120) {
						topClearance = Math.max(topClearance, belowCamera);
					}
				}
			}
		}

		// Never wider than the stage minus 12 px on each side while staying anchored on the button's right edge.
		const maxFromLeft = Math.floor(stageRect.width - rightInset - EDGE_GAP_PX);
		const maxFromBothEdges = Math.floor(stageRect.width - 2 * EDGE_GAP_PX);
		availableWidth = Math.max(BUTTON_SIZE_PX, Math.min(maxFromLeft, maxFromBothEdges));
		availableHeight = Math.max(
			BUTTON_SIZE_PX,
			Math.floor(stageRect.height - topClearance - bottomInset),
		);
		rootEl.style.setProperty('--map-credit-max-width', `${availableWidth}px`);
		rootEl.style.setProperty('--map-credit-max-height', `${availableHeight}px`);
	}

	function measurePanel(): void {
		if (!panelEl) return;
		const measuredW = Math.ceil(panelEl.offsetWidth);
		const measuredH = Math.ceil(panelEl.offsetHeight);
		if (measuredW > 0 && measuredH > 0) {
			const nextW = Math.max(BUTTON_SIZE_PX, measuredW + SHELL_BORDER_PX);
			const nextH = Math.max(BUTTON_SIZE_PX, measuredH + SHELL_BORDER_PX);
			shellWidth = availableWidth !== null ? Math.min(nextW, availableWidth) : nextW;
			shellHeight = availableHeight !== null ? Math.min(nextH, availableHeight) : nextH;
		} else {
			shellWidth = null;
			shellHeight = null;
		}
		panelOverflowing = panelEl.scrollHeight > panelEl.clientHeight + 1;
	}

	function syncMeasurements(): void {
		measureBounds();
		measurePanel();
	}

	function toggle(): void {
		if (!open) syncMeasurements();
		open = !open;
	}

	function closeAndRestoreFocus(): void {
		open = false;
		buttonEl?.focus({ preventScroll: true });
	}

	$effect(() => {
		void cleanedNetworkCredit;
		void locale;
		if (!rootEl) return;
		syncMeasurements();
		if (typeof ResizeObserver === 'undefined') return;
		const stage =
			rootEl.closest<HTMLElement>('[data-slot="map-stage"]') ??
			(rootEl.offsetParent instanceof HTMLElement ? rootEl.offsetParent : null);
		const chrome = stage?.closest('.map-hero')
			? stage
					.closest('[data-slot="app-frame"]')
					?.querySelector<HTMLElement>('[data-slot="app-frame-chrome"]')
			: null;
		const observer = new ResizeObserver(syncMeasurements);
		if (panelEl) observer.observe(panelEl);
		if (stage) observer.observe(stage);
		if (chrome) observer.observe(chrome);
		window.addEventListener('resize', syncMeasurements);
		return () => {
			observer.disconnect();
			window.removeEventListener('resize', syncMeasurements);
		};
	});

	$effect(() => {
		if (!open) return;
		syncMeasurements();
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== 'Escape') return;
			event.preventDefault();
			event.stopPropagation();
			closeAndRestoreFocus();
		};
		const onPointerDown = (event: PointerEvent) => {
			const target = event.target;
			if (!(target instanceof Node) || !rootEl?.contains(target)) {
				open = false;
			}
		};
		document.addEventListener('keydown', onKeyDown, true);
		document.addEventListener('pointerdown', onPointerDown, true);
		return () => {
			document.removeEventListener('keydown', onKeyDown, true);
			document.removeEventListener('pointerdown', onPointerDown, true);
		};
	});
</script>

<div
	bind:this={rootEl}
	class={cn('map-credit', className)}
	data-slot="map-credit"
	data-state={open ? 'open' : 'closed'}
	style:--map-credit-max-width={availableWidth !== null ? `${availableWidth}px` : undefined}
	style:--map-credit-max-height={availableHeight !== null ? `${availableHeight}px` : undefined}
>
	<button
		bind:this={buttonEl}
		type="button"
		class="map-credit-toggle"
		data-slot="map-credit-toggle"
		aria-label={resolvedToggleLabel}
		aria-expanded={open}
		aria-controls={panelId}
		onclick={toggle}
	>
		<span class="map-credit-icon map-credit-icon-info" aria-hidden="true">
			<InfoIcon size={16} aria-hidden="true" />
		</span>
		<span class="map-credit-icon map-credit-icon-close" aria-hidden="true">
			<XIcon size={16} aria-hidden="true" />
		</span>
	</button>

	<div
		class="map-credit-shell"
		data-slot="map-credit-shell"
		style:width={open && shellWidth !== null ? `${shellWidth}px` : undefined}
		style:height={open && shellHeight !== null ? `${shellHeight}px` : undefined}
	>
		<!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard scroll access when the credit panel overflows on short screens or enlarged text.) -->
		<div
			id={panelId}
			bind:this={panelEl}
			class="map-credit-panel"
			data-slot="map-credit-panel"
			data-overflowing={panelOverflowing ? 'true' : undefined}
			role="region"
			aria-label={panelLabel}
			aria-hidden={!open}
			inert={!open}
			tabindex={open && panelOverflowing ? 0 : undefined}
		>
			{#if cleanedNetworkCredit}
				<div class="map-credit-group map-credit-group-transit">
					<p class="map-credit-label">{transitGroupLabel}</p>
					<p class="map-credit-text">{cleanedNetworkCredit}</p>
				</div>
			{/if}
			<div class="map-credit-group map-credit-group-map">
				<p class="map-credit-label">{mapGroupLabel}</p>
				<p class="map-credit-links">
					<a href={mapCredit.data.href}>{mapCredit.data.label}</a><span
						class="map-credit-sep"
						aria-hidden="true">·</span
					><a href={mapCredit.tiles.href}>{mapCredit.tiles.label}</a>
				</p>
			</div>
		</div>
	</div>
</div>

<style>
	.map-credit {
		--map-credit-size: 36px;
		position: absolute;
		inset-inline-end: var(--map-credit-right, 0.75rem);
		inset-block-end: var(--map-credit-bottom, 0.75rem);
		z-index: 12;
		inline-size: var(--map-credit-size);
		block-size: var(--map-credit-size);
		pointer-events: auto;
	}

	.map-credit-toggle {
		position: relative;
		z-index: 2;
		display: grid;
		place-items: center;
		inline-size: var(--map-credit-size);
		block-size: var(--map-credit-size);
		margin: 0;
		padding: 0;
		border: 0;
		border-radius: var(--radius-pill);
		background: transparent;
		color: var(--muted-foreground);
		cursor: pointer;
		transition: color var(--duration-fast) var(--ease-out);
	}

	.map-credit-toggle::after {
		content: '';
		position: absolute;
		top: 50%;
		left: 50%;
		inline-size: var(--size-tap-min);
		block-size: var(--size-tap-min);
		transform: translate(-50%, -50%);
	}

	.map-credit-toggle:hover {
		color: var(--foreground);
	}

	.map-credit-toggle:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: 2px;
	}

	.map-credit[data-state='open'] .map-credit-toggle:focus-visible {
		outline-offset: -3px;
	}

	.map-credit-icon {
		position: absolute;
		inset: 0;
		display: grid;
		place-items: center;
		pointer-events: none;
		transition:
			opacity var(--duration-fast) var(--ease-out),
			transform var(--duration-fast) var(--ease-out);
	}

	.map-credit-icon :global(svg) {
		display: block;
		inline-size: 16px;
		block-size: 16px;
	}

	.map-credit[data-state='closed'] .map-credit-icon-info {
		opacity: 1;
		transform: scale(1) rotate(0deg);
	}

	.map-credit[data-state='closed'] .map-credit-icon-close {
		opacity: 0;
		transform: scale(0.75) rotate(-45deg);
	}

	.map-credit[data-state='open'] .map-credit-icon-info {
		opacity: 0;
		transform: scale(0.75) rotate(45deg);
	}

	.map-credit[data-state='open'] .map-credit-icon-close {
		opacity: 1;
		transform: translateY(-3px) scale(1) rotate(0deg);
	}

	.map-credit-shell {
		position: absolute;
		z-index: 1;
		inset-inline-end: 0;
		inset-block-end: 0;
		box-sizing: border-box;
		width: var(--map-credit-size);
		height: var(--map-credit-size);
		overflow: hidden;
		border: 1px solid var(--border-strong, var(--border));
		border-radius: 18px;
		background: color-mix(in srgb, var(--card) 92%, transparent);
		box-shadow: var(--shadow-card);
		-webkit-backdrop-filter: blur(var(--glass-blur-sm));
		backdrop-filter: blur(var(--glass-blur-sm));
		transition:
			width var(--duration-fast) var(--ease-out),
			height var(--duration-fast) var(--ease-out),
			border-radius var(--duration-fast) var(--ease-out),
			border-color var(--duration-fast) var(--ease-out),
			background-color var(--duration-fast) var(--ease-out);
	}

	.map-credit[data-state='closed']:has(.map-credit-toggle:hover) .map-credit-shell {
		border-color: var(--primary);
		background: var(--muted);
	}

	.map-credit[data-state='open'] .map-credit-shell {
		border-radius: var(--radius-lg);
		transition:
			width var(--duration-normal) var(--ease-out),
			height var(--duration-normal) var(--ease-out),
			border-radius var(--duration-normal) var(--ease-out),
			border-color var(--duration-fast) var(--ease-out),
			background-color var(--duration-fast) var(--ease-out);
	}

	.map-credit-panel {
		position: absolute;
		inset-inline-end: 0;
		inset-block-end: 0;
		box-sizing: border-box;
		inline-size: max-content;
		max-inline-size: calc(min(22rem, var(--map-credit-max-width, calc(100vw - 24px))) - 2px);
		max-block-size: max(0px, calc(var(--map-credit-max-height, calc(100dvh - 8rem)) - 2px));
		display: grid;
		gap: 0.625rem;
		padding: 12px;
		overflow-y: auto;
		overscroll-behavior: contain;
		touch-action: pan-y;
		font-family: var(--font-body);
		font-size: var(--text-detail-kicker);
		line-height: 1.45;
		color: var(--foreground);
		text-align: start;
		opacity: 0;
		visibility: hidden;
		pointer-events: none;
		transition:
			opacity var(--duration-instant) var(--ease-out) 0s,
			visibility 0s linear var(--duration-fast);
	}

	.map-credit-panel[data-overflowing='true'] {
		padding-inline-end: calc(var(--map-credit-size) + 8px);
	}

	.map-credit[data-state='open'] .map-credit-panel {
		opacity: 1;
		visibility: visible;
		pointer-events: auto;
		transition:
			opacity var(--duration-instant) var(--ease-out) var(--duration-instant),
			visibility 0s linear 0s;
	}

	.map-credit-panel:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: -2px;
	}

	.map-credit-group {
		display: grid;
		gap: 0.1875rem;
		min-inline-size: 0;
	}

	.map-credit-group-map {
		padding-inline-end: calc(var(--map-credit-size) - 12px + 8px);
	}

	.map-credit-panel[data-overflowing='true'] .map-credit-group-map {
		padding-inline-end: 0;
	}

	.map-credit-label {
		margin: 0;
		font-size: var(--text-micro);
		font-weight: 600;
		line-height: 1.3;
		letter-spacing: var(--tracking-wide);
		text-transform: uppercase;
		color: var(--muted-foreground);
	}

	.map-credit-links,
	.map-credit-text {
		margin: 0;
		overflow-wrap: break-word;
		text-wrap: pretty;
	}

	.map-credit-links a {
		color: var(--primary);
		text-decoration: underline;
		text-underline-offset: 0.2em;
	}

	.map-credit-links a:hover {
		color: var(--primary-hover);
	}

	.map-credit-links a:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: 2px;
		border-radius: 2px;
	}

	.map-credit-sep {
		margin-inline: 0.35em;
		color: var(--muted-foreground);
	}

	@media (prefers-reduced-motion: reduce) {
		.map-credit-toggle,
		.map-credit-icon,
		.map-credit-shell,
		.map-credit[data-state='open'] .map-credit-shell,
		.map-credit-panel,
		.map-credit[data-state='open'] .map-credit-panel {
			transition: none;
		}
	}
</style>
