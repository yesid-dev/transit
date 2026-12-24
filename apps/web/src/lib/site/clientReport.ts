import { version } from '$app/env';

export const CLIENT_ERROR_ENDPOINT = '/api/client-error';

export interface ClientErrorReport {
	readonly kind: 'unknown' | 'framework' | 'app' | 'retry';
	readonly status?: number;
	readonly name: string;
	readonly route?: string | null;
	readonly where?: string | null;
	readonly version?: string;
}

/**
 * Sends one code-owned error or retry report to `/api/client-error`.
 * Never throws, and never carries a message, address, query string or full stack.
 */
export function reportClientError(report: ClientErrorReport): void {
	const candidate =
		typeof report.version === 'string'
			? report.version
			: typeof version === 'string'
				? version
				: '';
	const body = JSON.stringify({
		kind: report.kind,
		...(report.status === undefined ? {} : { status: report.status }),
		name: report.name,
		route: report.route ?? null,
		where: report.where ?? null,
		version: /^[\w.-]{0,32}$/.test(candidate) ? candidate : '',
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
