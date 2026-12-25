import type { CityId, LineId, StopId } from '../../../../../contracts/v2.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import type { DateWindow } from '#lib/record/window.ts';
import type { ConfirmedDetail } from '#lib/site/errorPage.ts';
import type { FrameClock } from '#lib/site/frameState.ts';
import type { EngineResult } from './engine.ts';
import { archivedIdentity, type EntityIdentity, type IdentityScope } from './entityIdentity.ts';
import { streamed } from './readyAnswers.ts';
import { within, withinBootBudget } from './timetable.ts';

/** The whole wait for a page's subject, from the start of its request. */
const CONFIRM_LIMIT_MS = 20_000;

export interface KnownIdentity {
	state: 'available' | 'missing';
	/** The page was built without something that has arrived since: the browser loads it again. */
	refresh?: true;
	/** What could answer is known to be long late: asking again in a few seconds cannot help. */
	late?: true;
}

/**
 * Whether a page's subject exists, as one of the page's readings: "not known yet" is a busy
 * reading, so the page waits for it and asks it again as it does for any other.
 */
export type IdentityReading = EngineResult<KnownIdentity>;

/** The part of a page's data that says its subject is still being confirmed. */
export interface Confirming extends DateWindow {
	identity: Promise<IdentityReading>;
}

export function identityReading(state: EntityIdentity, refresh = false): IdentityReading {
	if (state === 'unconfirmed') return { kind: 'busy' };
	return { kind: 'answer', answer: { state, ...(refresh ? { refresh } : {}) } };
}

type Listed = { kind: 'line'; id: LineId } | { kind: 'stop'; id: StopId };

/**
 * A line or a stop the page did not find in a timetable. With the current timetable in hand the
 * Record decides. Without it, the timetable still on its way decides first: until it has been
 * read, an ID the Record does not hold may still be a new one, so it is never called missing.
 */
export async function listedIdentity(
	entity: Listed,
	clock: FrameClock,
	scope: IdentityScope,
	{
		current,
		late,
		cityKnown = true,
	}: {
		current: Pick<ScheduleEdition, 'routes' | 'stops'> | null | undefined;
		late?: Promise<ScheduleEdition | null>;
		/** False while the page has no city list: it cannot be drawn whatever the Record holds. */
		cityKnown?: boolean;
	},
): Promise<IdentityReading> {
	if (!cityKnown) return cityReading(late);
	const arrived = current ? null : ((await late) ?? null);

	const edition = current ?? arrived;
	const listed = entity.kind === 'line' ? edition?.routes : edition?.stops;
	const state = listed?.some(({ id }) => id === entity.id)
		? 'available'
		: entity.kind === 'line'
			? await archivedIdentity('line', entity.id, clock, scope)
			: await archivedIdentity('stop', entity.id, clock, scope);
	if (state === 'missing' && !edition) return identityReading('unconfirmed');
	return identityReading(state, state === 'available' && arrived !== null);
}

/** Ends with the request, or once nobody waits any more for what the confirmation asked. */
export function confirmationSignal({ signal }: Request, started: number): AbortSignal {
	const over = new AbortController();
	setTimeout(() => over.abort(), CONFIRM_LIMIT_MS - (performance.now() - started));
	return AbortSignal.any([signal, over.signal]);
}

/**
 * What the page knows of its subject when the boot budget ends. Anything a reload a moment later
 * would settle comes back as `confirming`: the page is drawn at once and waits for it.
 */
export async function confirmInBudget(
	reading: Promise<IdentityReading>,
	started: number,
	period: DateWindow | null,
	clock: FrameClock,
): Promise<{ state: KnownIdentity['state'] } | { state: 'pending'; confirming: Confirming }> {
	const busy = { kind: 'busy' } as const;
	// One deadline for everything the confirmation asks: past it the response stops waiting, and
	// the browser asks again as for any late reading.
	const identity = within<IdentityReading>(
		reading.catch(() => busy),
		CONFIRM_LIMIT_MS - (performance.now() - started),
	).then((result) => result ?? busy);
	const early = await withinBootBudget(identity, started);
	if (early?.kind === 'answer' && !early.answer.refresh) return { state: early.answer.state };
	const { from, to } = period ?? { from: clock.today, to: clock.today };
	// Never drawn on the server: an answer after the budget is too late to choose the status.
	return { state: 'pending', confirming: { from, to, identity: streamed(identity) } };
}

/** An ID comes from the address, so only a short plain one is written to the log. */
const PLAIN_ID = /^[a-z\d-]{1,32}$/iu;

/**
 * One log line for each page drawn before its subject was confirmed, and what it waited for. These
 * pages answer 200, so nothing else in the log says that a visitor met a cold or busy server.
 */
export function logPending(
	subject: Listed | { kind: ConfirmedDetail },
	city: CityId,
	waitsFor: 'city_list' | 'timetable' | 'record' | 'live',
): void {
	const { kind } = subject;
	const id = 'id' in subject && PLAIN_ID.test(subject.id) ? { id: subject.id } : {};
	console.warn({ event: 'detail_page_pending', city, kind, ...id, reason: waitsFor });
}

/** Has the browser load the page again once its subject is confirmed. A missing one needs nothing. */
export function reloading(reading: IdentityReading): IdentityReading {
	return reading.kind === 'answer' && reading.answer.state === 'available'
		? { ...reading, answer: { ...reading.answer, refresh: true } }
		: reading;
}

/** A page without its city list cannot be drawn: it waits for the list, whatever its subject. */
export async function cityReading(
	late?: Promise<ScheduleEdition | null>,
): Promise<IdentityReading> {
	return (await late) ? identityReading('available', true) : { kind: 'busy' };
}

/** Whether the page being served may draw its subject, once its reading settles. */
export async function confirmedHere(reading: Promise<IdentityReading>): Promise<boolean> {
	const result = await reading.catch(() => null);
	return result?.kind === 'answer' && result.answer.state === 'available' && !result.answer.refresh;
}
