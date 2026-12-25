<script lang="ts">
	import { DEPLOYMENT_IDENTITY, markAroundDot } from '#lib/site/deployment.ts';

	// The name as a mark, in one place for the header and the footer: its dot takes the orange of
	// the "yesid." dot, in both themes. Inside a sentence, a title or metadata the name stays plain
	// text (PRODUCT_NAME).
	let { mark = DEPLOYMENT_IDENTITY.wordmark }: { mark?: string } = $props();
	const parts = $derived(markAroundDot(mark));
</script>

<!-- A drawing: the link around it says the name in aria-label, so a screen reader never meets the
     three parts one by one. They hold no space, so the text is copied whole. -->
<span class="whitespace-nowrap" data-slot="product-mark" aria-hidden="true"
	>{parts[0]}<span class="text-primary" data-slot="product-mark-dot">.</span>{parts[1]}</span
>
