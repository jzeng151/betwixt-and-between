import type { RelationshipType } from '$lib/server/db/schema.js';

export function relationshipError(err: unknown, type: RelationshipType): string {
	if (err instanceof TypeError || err instanceof DOMException) {
		return "Couldn't reach the server. Your entries are still here; try Save again.";
	}
	// The relationship store throws the response body as the error message.
	const body = err instanceof Error ? err.message : '';
	if (/unique|duplicate/i.test(body)) {
		return `A "${type.replace(/_/g, ' ')}" relationship between these already exists.`;
	}
	try {
		const message = JSON.parse(body)?.message;
		if (typeof message === 'string' && message.trim()) return message;
	} catch { /* Not a JSON response. */ }
	return "Couldn't save the relationship. Try Save again.";
}
