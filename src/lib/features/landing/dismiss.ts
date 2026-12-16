export function dismiss(node: HTMLDialogElement) {
	const outside = (event: PointerEvent) => {
		const { left, top, right, bottom } = node.getBoundingClientRect();
		return (
			event.clientX < left ||
			event.clientX >= right ||
			event.clientY < top ||
			event.clientY >= bottom ||
			(event.target instanceof HTMLElement && event.target.matches('.viewer:not(.zoom)'))
		);
	};
	let pointer = -1,
		releasedOutside = false;
	function clear() {
		pointer = -1;
		releasedOutside = false;
	}
	const controller = new AbortController();
	const options = { capture: true, signal: controller.signal };
	node.addEventListener(
		'pointerdown',
		(e) => {
			clear();
			if (e.isPrimary && e.button === 0 && outside(e)) pointer = e.pointerId;
		},
		options
	);
	node.addEventListener(
		'pointerup',
		(e) => (releasedOutside = pointer === e.pointerId && outside(e)),
		options
	);
	node.addEventListener('pointercancel', clear, options);
	node.addEventListener('close', clear, options);
	node.addEventListener(
		'click',
		(e) => {
			if (releasedOutside && e.detail && node.open) {
				e.preventDefault();
				e.stopImmediatePropagation();
				node.close();
			}
			clear();
		},
		options
	);
	return { destroy: () => controller.abort() };
}