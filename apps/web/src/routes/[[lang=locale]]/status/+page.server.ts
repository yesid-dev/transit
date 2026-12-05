import type { PageServerLoad } from './$types';
import { fetchCaptureSnapshot } from '#lib/live/captureSnapshot.ts';
import { getFeedValidation } from '#lib/server/engine.ts';
import { readHealthRecord } from '#lib/server/healthRecord.ts';
import type { Complete } from '#lib/server/readingFilter.ts';
import { frameClock, parseAnswerFrameState } from '#lib/site/frameState.ts';
import { providerHasAlerts } from '#lib/site/providerCapabilities.ts';
import { readyAnswers, streamed } from '#lib/server/readyAnswers.ts';

export const load = (async (event) => {
	const { providerId: city, provider, lang } = await event.parent();
	// Data health reads the same last complete days as every other screen.
	const { mode, period } = parseAnswerFrameState(event.url.searchParams, frameClock(provider));
	const visitorIp = event.request.headers.get('cf-connecting-ip');
	const alerts = { tracked: providerHasAlerts(provider), officialUrl: provider?.alert_links[lang] };
	// The feed audit is an extra card: it always streams, and without one the page draws as before.
	const feedValidation = provider
		? streamed(getFeedValidation(city, visitorIp, event.request.signal).catch(() => null))
		: null;
	if (mode === 'record') {
		const scope = period && { ...period, city, visitorIp };
		return readyAnswers({
			view: 'record' as const,
			alerts,
			feedValidation,
			record: scope && {
				city,
				period: { from: scope.from, to: scope.to },
				...(readHealthRecord(scope, alerts.tracked) as Complete<
					ReturnType<typeof readHealthRecord>
				>),
			},
		});
	}
	return readyAnswers({
		view: 'live' as const,
		alerts,
		feedValidation,
		capture: provider
			? streamed(fetchCaptureSnapshot(city, event.request.signal, event.fetch).catch(() => null))
			: Promise.resolve(null),
	});
}) satisfies PageServerLoad;
