// EditRelationshipModal — WM3 Slice 5 PR-B. Scene-level scope inputs.
// Pins the client-only logic that lives nowhere else (the integration test
// covers the server scene-equality math, not the modal):
//   - scene options are gated to the selected act (scenesForAct filter);
//   - changing the act clears the chosen scene (onchange reset) so a scene
//     whose parent act no longer matches is never forwarded;
//   - save forwards startSceneId/endSceneId, force-nulled when no act is set.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, fireEvent, cleanup, within } from '@testing-library/svelte';
import AliasModal from '$lib/components/AliasModal.svelte';
import EditRelationshipModal from '$lib/components/EditRelationshipModal.svelte';
import type { Relationship } from '$lib/stores/relationships.js';

const ACT0 = 'act-0';
const ACT1 = 'act-1';
const A0S1 = 'a0-s1';
const A1S0 = 'a1-s0';

const acts = [
	{ id: ACT0, name: 'Act 0', position: 0 },
	{ id: ACT1, name: 'Act 1', position: 1 }
];
const scenes = [
	{ id: 'a0-s0', name: 'A0S0', actId: ACT0, position: 0 },
	{ id: A0S1, name: 'A0S1', actId: ACT0, position: 1 },
	{ id: A1S0, name: 'A1S0', actId: ACT1, position: 0 }
];

function makeRel(over: Partial<Relationship> = {}): Relationship {
	return {
		id: 'r1',
		fromId: 'effect',
		toId: 'cause',
		type: 'caused_by',
		label: null,
		startActId: null,
		startSceneId: null,
		endActId: null,
		endSceneId: null,
		startPosition: null,
		endPosition: null,
		revealedAtPosition: null,
		...over
	};
}

function renderModal(rel: Relationship, onSave = vi.fn().mockResolvedValue(undefined)) {
	const r = render(EditRelationshipModal, {
		props: { relationship: rel, acts, scenes, onSave, onClose: vi.fn() }
	});
	return { ...r, onSave };
}

beforeEach(() => cleanup());

describe('graph dialog keyboard isolation', () => {
	it('keeps a draft when another window reloads the same relationship', async () => {
		const original = makeRel({ label: 'Ally' });
		const { rerender, getByLabelText } = renderModal(original);
		const label = getByLabelText('Label');
		await fireEvent.input(label, { target: { value: 'Former ally' } });
		await rerender({ relationship: { ...original } });
		expect(label).toHaveValue('Former ally');
		await rerender({ relationship: { ...original, id: 'r2' } });
		expect(label).toHaveValue('Ally');
	});

	const entity = { id: 'alias', name: 'Alias', type: 'Character' };
	const allEntities = [entity, { ...entity, id: 'primary', name: 'Original' }];

	async function open(kind: 'relationship' | 'alias') {
		const onSave = vi.fn(() => new Promise<void>(() => {}));
		const onClose = vi.fn();
		const props = { acts, scenes, onSave, onClose };
		const { container } = kind === 'relationship'
			? render(EditRelationshipModal, {
				props: { ...props, relationship: makeRel({ startActId: ACT0, endActId: ACT1 }) }
			})
			: render(AliasModal, { props: { ...props, entity, allEntities } });
		const dialog = within(container);
		const field = kind === 'relationship'
			? dialog.getByRole('textbox')
			: dialog.getAllByRole('combobox')[0];
		if (kind === 'alias') await fireEvent.change(field, { target: { value: 'primary' } });
		else await fireEvent.input(field, { target: { value: 'Ally' } });
		return { dialog, field, onSave, onClose, container };
	}

	it.each(['relationship', 'alias'] as const)('%s saves once only from its own active field', async (kind) => {
		const parked = await open(kind);
		const active = await open(kind);
		for (const name of ['Cancel', 'Save']) {
			const button = active.dialog.getByRole('button', { name });
			button.focus();
			expect(await fireEvent.keyDown(button, { key: 'Enter' })).toBe(true);
			expect(parked.onSave).not.toHaveBeenCalled();
			expect(active.onSave).not.toHaveBeenCalled();
		}

		active.field.focus();
		await fireEvent.keyDown(active.field, { key: 'Escape' });
		expect(active.onClose).toHaveBeenCalledTimes(1);
		expect(parked.onClose).not.toHaveBeenCalled();
		await fireEvent.keyDown(active.field, { key: 'Enter', repeat: true });
		expect(active.onSave).not.toHaveBeenCalled();
		await fireEvent.keyDown(active.field, { key: 'Enter' });
		await fireEvent.keyDown(active.field, { key: 'Enter' });
		expect(active.onSave).toHaveBeenCalledTimes(1);
		expect(parked.onSave).not.toHaveBeenCalled();
		for (const label of active.container.querySelectorAll('label')) {
			expect(active.container.contains(label.control)).toBe(true);
		}
	});
});

describe('EditRelationshipModal — scene scope (Slice 5 PR-B)', () => {

	it('preselects the scoped scene and shows only the start act’s scenes', () => {
		const { getByLabelText } = renderModal(
			makeRel({ startActId: ACT0, startSceneId: A0S1, endActId: ACT0, endSceneId: A0S1 })
		);
		const startScene = getByLabelText('↳ start scene') as HTMLSelectElement;
		expect(startScene.value).toBe(A0S1);
		// Only act0's scenes + "Whole act" — act1's scene is absent.
		const opts = Array.from(startScene.options).map((o) => o.value);
		expect(opts).toEqual(['', 'a0-s0', A0S1]);
		expect(opts).not.toContain(A1S0);
	});

	it('changing the start act clears the previously chosen scene', async () => {
		const { getByLabelText } = renderModal(
			makeRel({ startActId: ACT0, startSceneId: A0S1, endActId: ACT0, endSceneId: A0S1 })
		);
		const startAct = getByLabelText('Starts') as HTMLSelectElement;
		await fireEvent.change(startAct, { target: { value: ACT1 } });
		const startScene = getByLabelText('↳ start scene') as HTMLSelectElement;
		// Reset to "Whole act"; now offers act1's scenes only.
		expect(startScene.value).toBe('');
		expect(Array.from(startScene.options).map((o) => o.value)).toEqual(['', A1S0]);
	});

	it('sends the parent acts with changed scenes', async () => {
		const { getByText, getByLabelText, onSave } = renderModal(makeRel({ startActId: ACT0, endActId: ACT0 }));
		for (const side of ['start', 'end']) {
			await fireEvent.change(getByLabelText(`↳ ${side} scene`), { target: { value: A0S1 } });
		}
		await fireEvent.click(getByText('Save'));
		expect(onSave).toHaveBeenCalledTimes(1);
		expect(onSave.mock.calls[0][0]).toEqual({
			startActId: ACT0,
			startSceneId: A0S1,
			endActId: ACT0,
			endSceneId: A0S1
		});
	});

	it.each([
		['{"message":"duplicate relationship"}', 'A "caused by" relationship between these already exists.'],
		['{"detail":"internal detail"}', "Couldn't save the relationship. Try Save again."]
	])('shows a readable refusal for %s', async (body, message) => {
		const { getByRole, getByText } = renderModal(makeRel(), vi.fn().mockRejectedValue(new Error(body)));
		await fireEvent.input(getByRole('textbox'), { target: { value: 'Draft' } });
		await fireEvent.click(getByText('Save'));
		expect(getByRole('alert')).toHaveTextContent(message);
		expect(getByRole('textbox')).toHaveValue('Draft');
	});

	it('sends only the new end and its cleared scene, not a stale label or start', async () => {
		const { getByText, getByLabelText, onSave } = renderModal(
			makeRel({ label: 'Pact', startActId: ACT0, endActId: ACT0, endSceneId: A0S1 })
		);
		await fireEvent.change(getByLabelText('Ends'), { target: { value: ACT1 } });
		await fireEvent.click(getByText('Save'));
		expect(onSave).toHaveBeenCalledWith({ endActId: ACT1, endSceneId: null });
	});

	it('closes without submitting an unchanged relationship', async () => {
		const onClose = vi.fn();
		const onSave = vi.fn();
		const { getByText } = render(EditRelationshipModal, { relationship: makeRel(), acts, onSave, onClose });
		await fireEvent.click(getByText('Save'));
		expect(onSave).not.toHaveBeenCalled();
		expect(onClose).toHaveBeenCalledOnce();
	});

	it('refreshes untouched fields and preserves a draft label and date pair', async () => {
		const rel = makeRel({ startActId: ACT0, endActId: ACT0 });
		const { getByText, getByLabelText, rerender, onSave } = renderModal(rel);
		await fireEvent.input(getByLabelText('Label'), { target: { value: 'Draft' } });
		await fireEvent.change(getByLabelText('↳ start scene'), { target: { value: A0S1 } });
		await rerender({ relationship: { ...rel, label: 'Other', type: 'rivals', startActId: ACT1, endActId: ACT1 } });
		expect(getByLabelText('Label')).toHaveValue('Draft');
		expect(getByLabelText('Type')).toHaveValue('rivals');
		expect(getByLabelText('Ends')).toHaveValue(ACT1);
		expect(getByLabelText('Starts')).toHaveValue(ACT0);
		await fireEvent.click(getByText('Save'));
		expect(onSave).toHaveBeenCalledWith({ label: 'Draft', startActId: ACT0, startSceneId: A0S1 });
	});

	it('clearing both acts hides and clears their scenes', async () => {
		const { getByText, getByLabelText, queryByLabelText, onSave } = renderModal(
			makeRel({ startActId: ACT0, startSceneId: A0S1, endActId: ACT1, endSceneId: A1S0 })
		);
		for (const side of ['Starts', 'Ends']) await fireEvent.change(getByLabelText(side), { target: { value: '' } });
		expect(queryByLabelText('↳ start scene')).toBeNull();
		await fireEvent.click(getByText('Save'));
		expect(onSave.mock.calls[0][0]).toEqual({
			startActId: null,
			startSceneId: null,
			endActId: null,
			endSceneId: null
		});
	});
});
