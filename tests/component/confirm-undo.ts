import { fireEvent, within } from '@testing-library/svelte';
import { beforeEach, expect } from 'vitest';

// jsdom lacks the native modal methods. The editor still handles focus and both buttons.
beforeEach(() => {
	HTMLDialogElement.prototype.showModal = function () { this.open = true; };
	HTMLDialogElement.prototype.close = function () { this.open = false; };
});

// Don't wait for the edit to finish: the caller may still be holding the PATCH reply.
export async function confirmUndo() {
	const question = within(document.body).getByRole('alertdialog', { name: /^Undo changes to / });
	expect(within(question).getByText('Keep editing')).toHaveFocus();
	await fireEvent.click(within(question).getByText('Undo changes'));
}
