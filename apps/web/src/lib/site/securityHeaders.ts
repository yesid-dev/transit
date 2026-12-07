import { SECURITY_HEADERS } from '@yesid/seo-kit/headers';

const sharedPermissionsPolicy = SECURITY_HEADERS['Permissions-Policy'];
if (sharedPermissionsPolicy === undefined) {
	// Never send an empty policy: a release without it must fail here, not ship open permissions.
	throw new Error('@yesid/seo-kit/headers no longer sets Permissions-Policy');
}

/** Non-CSP headers for SSR responses; SvelteKit sets the CSP from csp in kit.config.js. */
export const DOCUMENT_SECURITY_HEADERS: Readonly<Record<string, string>> = {
	...SECURITY_HEADERS,
	// The map's locate-me control needs geolocation; everything else stays denied.
	'Permissions-Policy': sharedPermissionsPolicy.replace('geolocation=()', 'geolocation=(self)'),
};
