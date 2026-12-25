import { getContext, setContext } from 'svelte';

// The window sees typing before blur; the draft sees button actions like
// adding a note. Only share the warning flag, never the form contents.
const key = Symbol('character draft window');

export function provideDraftWindow() {
	let active = false;
	let edited = $state(false);
	function markEdited() { if (active) edited = true; }
	setContext(key, () => {
		active = true;
		return markEdited;
	});
	return { markEdited, get edited() { return edited; } };
}

export function registerDraft() {
	return getContext<(() => () => void) | undefined>(key)?.();
}
