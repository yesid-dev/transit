<script lang="ts">
	import type { ComponentProps } from 'svelte';
	import type { Locale } from '#lib/i18n/index.ts';
	import ConfirmSubject from './ConfirmSubject.svelte';
	import RecordPatience from './RecordPatience.svelte';

	let { locale, ...subject }: ComponentProps<typeof ConfirmSubject> & { locale: Locale } = $props();
</script>

<RecordPatience {locale} period={null} scope={subject.id}>
	<ConfirmSubject {...subject} />
</RecordPatience>
