export function isLinkError(code: string | null) {
	return code === 'INVALID_TOKEN' || code === 'TOKEN_EXPIRED';
}
