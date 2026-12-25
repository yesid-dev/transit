<script lang="ts" module>
	export const recordSectionsContext = Symbol('record-sections');
</script>

<script lang="ts">
	import { page } from '$app/state';
	import { getLocale } from '#lib/i18n/index.ts';
	import type { PageSectionsProps } from '@yesid/ui/layout';
	import { setContext } from 'svelte';
	import { PRODUCT_NAME } from '#lib/site/deployment.ts';

	const locale = getLocale();
	const address = $derived(page.url?.href);
	const daily = $derived(/\/receipt\/?$/.test(page.url?.pathname ?? ''));
	let {
		children,
		class: className,
		...rest
	}: Omit<PageSectionsProps, 'divider' | 'stroke'> = $props();
	setContext(recordSectionsContext, true);
</script>

<!-- PageSections has no plain hairline option. RecordGroup owns the section edges here. -->
<div {...rest} class={['page-sections', className]} data-slot="page-sections" data-record-screen>
	{@render children()}
</div>
{#if address && !daily}
	<p class="hidden print:block site-print-citation">
		{locale === 'fr' ? `Source\u00a0: ${PRODUCT_NAME}.` : `Source: ${PRODUCT_NAME}.`}
		{address}
	</p>
{/if}

<style>
	.site-print-citation {
		margin-block-start: var(--space-card-gap);
		overflow-wrap: anywhere;
		font-size: var(--text-small);
	}
</style>
