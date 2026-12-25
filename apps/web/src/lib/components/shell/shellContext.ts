import type { Snippet } from 'svelte';
import type { SurfaceRailContext } from '@yesid/ui/layout';

export interface AboutRailContext {
	active: () => boolean;
	renderInline?: () => boolean;
	register: (card: Snippet) => () => void;
}

export const aboutRailContext = Symbol('about figures rail');

export const frameSurfaceRailContext = Symbol('frame surface rail');
export type RegisterFrameSurfaceRail = (
	rail: Snippet<[SurfaceRailContext]>,
	summary?: () => string | undefined,
) => () => void;

export const mapControlsSheetContext = Symbol('map controls sheet');
export interface MapControlsSheetContext {
	open: () => boolean;
	setOpen: (value: boolean) => void;
}

export const mapControlsVisibilityContext = Symbol('map controls visibility');
export type RegisterMapControlsVisibility = (visible: () => boolean) => () => void;

/** A page that found out in place that its subject does not exist: the shell then draws it as an error page. */
export const missingSubjectContext = Symbol('missing subject');
export type RegisterMissingSubject = (missing: () => boolean) => () => void;

export const mapRecordSourceDateContext = Symbol('map record source date');
export const mapSourceCreditContext = Symbol('map source credit');

export const footerTopContext = Symbol('footer top');
export type RegisterFooterTop = (content: Snippet) => () => void;
