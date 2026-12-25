import { version } from '$app/env';

export const CLIENT_ERROR_ENDPOINT = '/api/client-error';

const SAFE_VERSION = /^[\w.-]{0,32}$/;

export interface ClientErrorReport {
	readonly kind: 'unknown' | 'framework' | 'app' | 'retry';
	readonly status?: number;
	readonly name: string;
	readonly route?: string | null;
	readonly where?: string | null;
	/** The city's own ID, when the report is about one city's data. */
	readonly city?: string;
}

/**
 * Sends one code-owned error or retry report to `/api/client-error`.
 * Never throws, and never carries a message, address, query string or full stack.
 */
export function reportClientError(report: ClientErrorReport): void {
	const body = JSON.stringify({
		kind: report.kind,
		...(report.status === undefined ? {} : { status: report.status }),
		name: report.name,
		route: report.route ?? null,
		where: report.where ?? null,
		...(report.city === undefined ? {} : { city: report.city }),
		version: typeof version === 'string' && SAFE_VERSION.test(version) ? version : '',
	});

	try {
		void fetch(CLIENT_ERROR_ENDPOINT, {
			method: 'POST',
			body,
			keepalive: true,
			referrerPolicy: 'no-referrer',
			headers: { 'content-type': 'application/json' },
		}).catch(() => {});
	} catch {
		// Give up silently.
	}
}
