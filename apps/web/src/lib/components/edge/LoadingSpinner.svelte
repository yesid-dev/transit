<script lang="ts">
	let {
		size = 'sm',
		class: className = '',
	}: {
		size?: 'sm' | 'md';
		class?: string;
	} = $props();
</script>

<span
	class={['loading-spinner', size === 'md' ? 'size-md' : 'size-sm', className]}
	data-slot="loading-spinner"
	aria-hidden="true"
>
	<svg viewBox="0 0 16 16" fill="none" focusable="false">
		<circle class="spinner-track" cx="8" cy="8" r="6" />
		<path class="spinner-arc" d="M8 2a6 6 0 0 1 6 6" />
	</svg>
</span>

<style>
	.loading-spinner {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		flex: none;
		color: var(--muted-foreground);
	}
	.size-sm {
		inline-size: 0.875rem;
		block-size: 0.875rem;
	}
	.size-md {
		inline-size: 1rem;
		block-size: 1rem;
	}
	svg {
		display: block;
		inline-size: 100%;
		block-size: 100%;
	}
	.spinner-track {
		stroke: currentColor;
		stroke-opacity: 0.25;
		stroke-width: 2;
	}
	.spinner-arc {
		stroke: var(--primary);
		stroke-width: 2.25;
		stroke-linecap: round;
	}
	@media (prefers-reduced-motion: no-preference) {
		svg {
			animation: transit-spinner-rotate 0.9s linear infinite;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		svg {
			animation: none;
		}
	}
	@keyframes transit-spinner-rotate {
		to {
			transform: rotate(360deg);
		}
	}
	@media (forced-colors: active) {
		.spinner-arc {
			stroke: CanvasText;
		}
	}
	@media print {
		.loading-spinner {
			display: none;
		}
	}
</style>
