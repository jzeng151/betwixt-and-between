// Signing out can start before the desktop loads. Ask the window store for
// the current state without initializing the desktop in the session layer.
let hasDraft = () => false;

export function registerCharacterDraftCheck(check: () => boolean) {
	hasDraft = check;
}

export function requireFinishedCharacter() {
	if (hasDraft()) throw new Error('Finish or cancel your character draft before signing out.');
}
