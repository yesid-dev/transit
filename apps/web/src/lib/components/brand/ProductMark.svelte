<script lang="ts">
	import { DEPLOYMENT_IDENTITY, markAroundDot } from '#lib/site/deployment.ts';

	// The name as a mark, in one place for the header and the footer: its dot takes the orange of
	// the "yesid." dot, in both themes. Inside a sentence, a title or metadata the name stays plain
	// text (PRODUCT_NAME).
	interface ProductMarkProps {
		mark?: string;
		/** The dot is only drawn, and the text has a space there: two words, as the link's name. */
		spaced?: boolean;
	}
	let { mark = DEPLOYMENT_IDENTITY.wordmark, spaced = false }: ProductMarkProps = $props();
	const parts = $derived(markAroundDot(mark));
</script>

<!-- A drawing: the link around it says the name in aria-label, so a screen reader never meets the
     three parts one by one. Their text is that same name, for people who speak what they see. -->
<span class={['whitespace-nowrap', spaced && 'spaced']} data-slot="product-mark" aria-hidden="true"
	>{parts[0] + (spaced ? ' ' : '')}<span class="text-primary" data-slot="product-mark-dot"
		>{spaced ? '' : '.'}</span
	>{parts[1]}</span
>

<style>
	/* Each part is an item of its own here, and an item does not draw the space it ends with: only
	   the dot stands between the words, as wide as the font makes it. */
	.spaced {
		display: inline-flex;
		align-items: baseline;
	}
	.spaced > span::before {
		content: '.';
	}
</style>
