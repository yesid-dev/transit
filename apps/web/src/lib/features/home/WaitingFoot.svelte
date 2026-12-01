<script lang="ts">
	import { Skeleton } from '@yesid/ui/skeleton';
</script>

<!-- Placeholder for the card foot's evidence line so the card does not grow when the answer arrives. -->
<span class="flex min-h-6 items-center" aria-hidden="true" aria-busy="true" data-waiting-foot>
	<Skeleton class="h-4 w-72 max-w-full" />
</span>
