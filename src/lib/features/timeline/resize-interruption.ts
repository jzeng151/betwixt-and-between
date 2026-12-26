/** Cancel before the timeline's Escape shortcut can close Story Player. */
export function watchResizeInterruption(cancel: () => void) {
	function escape(event: KeyboardEvent) {
		if (event.key !== 'Escape') return;
		event.preventDefault();
		cancel();
	}
	window.addEventListener('blur', cancel);
	window.addEventListener('keydown', escape, true);
	return () => {
		window.removeEventListener('blur', cancel);
		window.removeEventListener('keydown', escape, true);
	};
}
