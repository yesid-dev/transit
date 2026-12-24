const SAFE_ERROR_NAME = /^[A-Za-z_]{1,40}$/;

/**
 * Returns a code-owned type name for a thrown value, never its message.
 */
export function errorName(error: unknown): string {
	if (error instanceof Error) {
		return SAFE_ERROR_NAME.test(error.name) ? error.name : 'Error';
	}
	return typeof error;
}
