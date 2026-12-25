<script lang="ts">
	import type { ComponentProps } from 'svelte';
	import type { Locale } from '#lib/i18n/index.ts';
	import { setPageTitleContext } from '#lib/seo/pageTitle.ts';
	import ConfirmSubject from './ConfirmSubject.svelte';
	import RecordPatience from './RecordPatience.svelte';

	let { locale, ...subject }: ComponentProps<typeof ConfirmSubject> & { locale: Locale } = $props();
	/** What the page asks the layout to put in the title: the layout reads it before the page changes. */
	const title = setPageTitleContext();
</script>

{#key $title?.()}<output data-testid="page-title">{$title?.() ?? ''}</output>{/key}

<RecordPatience {locale} period={null} scope={subject.id} mode={subject.view}>
	{#if subject.confirming}<ConfirmSubject {...subject} />{:else}<p>The loaded page</p>{/if}
</RecordPatience>
