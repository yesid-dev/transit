<script lang="ts">
	import { tick } from 'svelte';
	import { Portal } from 'bits-ui';
	import type { ChartDatumPopoverController } from './useChartDatumPopover.svelte';

	export interface ChartDatumPopoverProps {
		controller: ChartDatumPopoverController;
		onOutsideDismiss?: (key: string, event: PointerEvent) => void;
	}

	let { controller, onOutsideDismiss }: ChartDatumPopoverProps = $props();
	let surface = $state<HTMLDivElement | null>(null);
	let left = $state(0);
	let top = $state(0);
	let placed = $state(false);

	const GAP = 8;
	const EDGE = 8;
	const visible = $derived(controller.open && controller.model !== null);
	const model = $derived(controller.model);
	const portalTarget = $derived(
		controller.triggerElement?.closest<HTMLElement>('[role="dialog"]') ?? undefined,
	);

	function clamp(value: number, minimum: number, maximum: number): number {
		return Math.min(Math.max(value, minimum), maximum);
	}

	function handleFocusOut(event: FocusEvent): void {
		const destination = event.relatedTarget;
		const currentTarget = event.currentTarget;
		if (
			!(destination instanceof Node) ||
			!(currentTarget instanceof Node) ||
			!currentTarget.contains(destination)
		) {
			controller.close(false);
		}
	}

	$effect(() => {
		if (!visible) {
			placed = false;
			left = 0;
			top = 0;
			return;
		}

		const element = surface;
		const activeModel = controller.model;
		const anchorX = controller.x;
		const anchorY = controller.y;
		if (!element || !activeModel) {
			placed = false;
			return;
		}

		placed = false;
		const box = element.getBoundingClientRect();
		const appliedLeft = Number.parseFloat(element.style.left) || 0;
		const appliedTop = Number.parseFloat(element.style.top) || 0;
		// Portaling into a transformed modal dialog shifts the fixed containing block off (0, 0).
		const originX = portalTarget ? box.left - appliedLeft : 0;
		const originY = portalTarget ? box.top - appliedTop : 0;
		const viewportWidth = window.innerWidth;
		const viewportHeight = window.innerHeight;
		const portalBox = portalTarget?.getBoundingClientRect();
		const portalStyle = portalTarget ? getComputedStyle(portalTarget) : null;
		const portalClips = Boolean(
			portalBox &&
			portalBox.width > 0 &&
			portalBox.height > 0 &&
			portalStyle &&
			(portalStyle.overflow !== 'visible' ||
				portalStyle.overflowX !== 'visible' ||
				portalStyle.overflowY !== 'visible'),
		);
		const minimumLeft = portalClips && portalBox ? Math.max(EDGE, portalBox.left + EDGE) : EDGE;
		const minimumTop = portalClips && portalBox ? Math.max(EDGE, portalBox.top + EDGE) : EDGE;
		const boundRight =
			portalClips && portalBox
				? Math.min(viewportWidth - EDGE, portalBox.right - EDGE)
				: viewportWidth - EDGE;
		const boundBottom =
			portalClips && portalBox
				? Math.min(viewportHeight - EDGE, portalBox.bottom - EDGE)
				: viewportHeight - EDGE;
		const maximumLeft = Math.max(minimumLeft, boundRight - box.width);
		const maximumTop = Math.max(minimumTop, boundBottom - box.height);

		let nextLeft = anchorX - box.width / 2;
		let nextTop = anchorY - box.height - GAP;
		const bottomTop = anchorY + GAP;
		if (nextTop < minimumTop && bottomTop + box.height <= boundBottom) {
			nextTop = bottomTop;
		}

		nextLeft = clamp(nextLeft, minimumLeft, maximumLeft);
		nextTop = clamp(nextTop, minimumTop, maximumTop);
		left = nextLeft - originX;
		top = nextTop - originY;
		placed = true;
	});

	$effect(() => {
		if (!visible || !surface) return;

		function dismiss(): void {
			controller.close();
		}

		function handlePointerDown(event: PointerEvent): void {
			if (!(event.target instanceof Node) || !surface?.contains(event.target)) {
				const openKey = controller.model?.key ?? null;
				controller.close(false);
				if (openKey !== null) onOutsideDismiss?.(openKey, event);
			}
		}

		function handleKeyDown(event: KeyboardEvent): void {
			if (event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				dismiss();
			}
		}

		function handleScroll(event: Event): void {
			const activeSurface = surface;
			if (activeSurface) {
				const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
				if (path.includes(activeSurface)) return;

				const target = event.target;
				if (target instanceof Node && activeSurface.contains(target)) return;
			}
			dismiss();
		}

		document.addEventListener('pointerdown', handlePointerDown, true);
		document.addEventListener('keydown', handleKeyDown, true);
		window.addEventListener('scroll', handleScroll, true);
		window.addEventListener('resize', dismiss);
		window.addEventListener('orientationchange', dismiss);

		return () => {
			document.removeEventListener('pointerdown', handlePointerDown, true);
			document.removeEventListener('keydown', handleKeyDown, true);
			window.removeEventListener('scroll', handleScroll, true);
			window.removeEventListener('resize', dismiss);
			window.removeEventListener('orientationchange', dismiss);
		};
	});

	$effect(() => {
		if (!visible || !placed || !surface || !model) return;
		const element = surface;
		const activeModel = model;
		let canceled = false;
		void tick().then(() => {
			if (
				canceled ||
				!visible ||
				!placed ||
				surface !== element ||
				model !== activeModel ||
				!element.isConnected
			) {
				return;
			}
			element.focus({ preventScroll: true });
		});
		return () => {
			canceled = true;
		};
	});
</script>

{#if visible && model}
	<Portal to={portalTarget}>
		<div
			bind:this={surface}
			id={controller.id}
			class="chart-datum-popover"
			data-ripple-exempt
			class:chart-datum-popover--placed={placed}
			role="dialog"
			aria-modal="false"
			aria-labelledby={`${controller.id}-heading`}
			tabindex="-1"
			data-placed={placed}
			style:left={`${left}px`}
			style:top={`${top}px`}
			onfocusout={handleFocusOut}
		>
			<h2 id={`${controller.id}-heading`} class="chart-datum-popover__heading">
				{model.heading}
			</h2>
			{#if model.meta}
				<p class="chart-datum-popover__meta">{model.meta}</p>
			{/if}
			{#if model.rows.length > 0}
				<dl class="chart-datum-popover__evidence">
					{#each model.rows as row, index (`${row.label}-${index}`)}
						<div class="chart-datum-popover__row">
							{#if row.label || row.colorVar}
								<dt class="chart-datum-popover__term">
									{#if row.colorVar}
										<span
											class="chart-datum-popover__swatch"
											data-swatch
											style:background={row.colorVar}
											aria-hidden="true"
										></span>
									{/if}
									{row.label}
								</dt>
							{/if}
							<dd
								class="chart-datum-popover__value"
								class:chart-datum-popover__value--note={!row.label && !row.colorVar}
							>
								{row.value}
							</dd>
						</div>
					{/each}
				</dl>
			{/if}
			{#if model.action}
				<a
					href={model.action.href}
					class="chart-datum-popover__action"
					aria-label={model.action.ariaLabel}>{model.action.label}</a
				>
			{/if}
		</div>
	</Portal>
{/if}

<style>
	.chart-datum-popover {
		position: fixed;
		z-index: var(--z-overlay);
		pointer-events: auto;
		box-sizing: border-box;
		width: max-content;
		max-width: min(22rem, calc(100vw - 16px));
		max-height: calc(100vh - 16px);
		overflow: auto;
		overscroll-behavior: contain;
		padding: 0.75rem;
		visibility: hidden;
		color: var(--popover-foreground);
		background: var(--popover);
		border: 1px solid var(--border);
		border-radius: var(--radius-md);
		box-shadow: var(--shadow-card);
		overflow-wrap: anywhere;
	}

	.chart-datum-popover--placed {
		visibility: visible;
		animation: chart-datum-popover-in var(--duration-fast) var(--ease-out) both;
	}

	.chart-datum-popover__heading,
	.chart-datum-popover__meta {
		margin: 0;
	}

	.chart-datum-popover__heading {
		font-family: var(--font-mono);
		font-size: var(--text-caption);
		font-weight: 650;
	}

	.chart-datum-popover__meta {
		margin-top: 0.2rem;
		font-size: var(--text-micro);
		opacity: 0.72;
	}

	.chart-datum-popover__evidence {
		display: grid;
		gap: 0.35rem;
		margin: 0.65rem 0 0;
	}

	.chart-datum-popover__row {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		align-items: baseline;
		gap: 1rem;
	}

	.chart-datum-popover__term {
		display: inline-flex;
		align-items: center;
		gap: 0.4rem;
		min-width: 0;
		font-size: var(--text-caption);
	}

	.chart-datum-popover__swatch {
		flex: none;
		width: 0.55rem;
		height: 0.55rem;
		border-radius: var(--radius-sm);
	}

	.chart-datum-popover__value {
		margin: 0;
		font-family: var(--font-mono);
		font-size: var(--text-caption);
		font-variant-numeric: tabular-nums;
		text-align: right;
	}

	.chart-datum-popover__value--note {
		grid-column: 1 / -1;
		font-family: var(--font-body);
		text-align: start;
	}

	.chart-datum-popover__action {
		display: inline-flex;
		margin-top: 0.75rem;
		font-family: var(--font-mono);
		font-size: var(--text-caption);
		font-weight: 650;
		/* doctrine-allow: interactive: a UI affordance, not a data mark */
		color: var(--primary);
		text-underline-offset: 0.2em;
		border-radius: var(--radius-sm);
	}

	.chart-datum-popover__action:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: 2px;
	}

	@keyframes chart-datum-popover-in {
		from {
			opacity: 0;
			transform: translateY(0.2rem);
		}
		to {
			opacity: 1;
			transform: translateY(0);
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.chart-datum-popover--placed {
			animation: none;
		}
	}
</style>
