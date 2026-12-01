<script lang="ts" module>
	export { splitCitationParts as citationParts } from '@yesid/ui/reporting';
</script>

<script lang="ts">
	import { CiteBlock as UiCiteBlock } from '@yesid/ui/reporting';
	import type { Locale } from '#lib/i18n/index.ts';

	let { locale, text }: { locale: Locale; text: string } = $props();
	const fr = $derived(locale === 'fr');
</script>

<UiCiteBlock
	{text}
	copyLabel={fr ? 'Copier' : 'Copy'}
	copiedLabel={fr ? 'Copié' : 'Copied'}
	announcement={fr ? 'Citation copiée.' : 'Citation copied.'}
	failedLabel={fr ? 'Copiez la citation ci-dessous.' : 'Copy the citation below.'}
	fallbackLabel="Citation"
/>
