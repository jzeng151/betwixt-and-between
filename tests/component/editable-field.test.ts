import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { writable, get } from 'svelte/store';
import { cleanup, render, fireEvent, waitFor } from '@testing-library/svelte';
import type { Entity } from '../../src/lib/stores/entities.js';

// Tests for the EditableField atom locked by D13 / Issue 10A.
// Component lives at src/lib/components/EditableField.svelte (not yet shipped).
//
// Strategy: replace the entities store module with a fake store that exposes a
// vi.fn() updateEntity so we can assert on call shape. The atom reads current
// value via $entities.find(id).data[field] and commits via updateEntity.
//
// This file is RED until the component lands. The tests intentionally pin the
// contract from D13/D14/D15:
//   - textarea/single-line: commit on blur (single-line also commits on Enter)
//   - picklist/swatches: commit on change
//   - multi-entity-picker: writes to relationships table; add+remove via PATCH
//   - Esc cancels — no autosave
//   - Optimistic update applies via updateEntity; rollback handled inside store
//   - On error: inline Retry button visible; click re-fires PATCH

const { updateEntityMock, createRelationshipMock, deleteRelationshipMock } = vi.hoisted(() => {
	return {
		updateEntityMock: vi.fn(),
		createRelationshipMock: vi.fn(),
		deleteRelationshipMock: vi.fn()
	};
});

vi.mock('../../src/lib/stores/entities.js', async () => {
	const { writable } = await import('svelte/store');
	const store = writable([] as Entity[]);
	return {
		entities: {
			subscribe: store.subscribe,
			set: store.set,
			update: store.update,
			confirmed: (id: string) => get(store).find(e => e.id === id),
			updateEntity: updateEntityMock
		}
	};
});

vi.mock('../../src/lib/stores/relationships.js', async () => {
	const { writable } = await import('svelte/store');
	const store = writable([] as Array<{ id: string; fromId: string; toId: string; type: string }>);
	return {
		relationships: {
			subscribe: store.subscribe,
			set: store.set,
			update: store.update,
			// EditableField calls these with positional args (fromId, toId, type, label?)
			// per the relationships store contract.
			createRelationship: createRelationshipMock,
			deleteRelationship: deleteRelationshipMock
		}
	};
});

// Backward-compat aliases used by the tests below (originally written against
// "addRelationship"/"removeRelationship" mocks; the actual store names are
// create/delete per relationships.ts).
const addRelationshipMock = createRelationshipMock;
const removeRelationshipMock = deleteRelationshipMock;

import { entities } from '../../src/lib/stores/entities.js';
import { failedWrites } from '../../src/lib/stores/pending-writes.js';
import { drainPendingCommit, _resetPendingCommitRegistry } from '../../src/lib/util/pending-commit.js';
import EditableField from '../../src/lib/components/EditableField.svelte';

const entitiesWritable = entities as unknown as ReturnType<typeof writable<Entity[]>>;

function seedEntity(
	partial: Partial<Entity> & { id: string; name: string; data: Record<string, unknown> }
) {
	const e: Entity = {
		type: 'Act',
		parentId: null,
		position: 0,
		createdAt: new Date(0),
		updatedAt: new Date(0),
		...partial
	} as Entity;
	entitiesWritable.set([e]);
}

afterEach(cleanup);

beforeEach(async () => {
	_resetPendingCommitRegistry();
	failedWrites.set([]);
	updateEntityMock.mockReset();
	updateEntityMock.mockResolvedValue({});
	addRelationshipMock.mockReset();
	addRelationshipMock.mockResolvedValue({});
	removeRelationshipMock.mockReset();
	removeRelationshipMock.mockResolvedValue({});
	entitiesWritable.set([]);
});

// ---------------------------------------------------------------------------
// kind = 'textarea'
// ---------------------------------------------------------------------------

describe('EditableField — kind=textarea', () => {
	it('reads initial value from $entities.find(id).data[field]', () => {
		seedEntity({ id: 'act-1', name: 'A', data: { synopsis: 'opening' } });
		const { container } = render(EditableField, {
			props: {
				entityId: 'act-1',
				field: 'synopsis',
				label: 'Synopsis',
				kind: 'textarea'
			}
		});
		const ta = container.querySelector('textarea.field-textarea') as HTMLTextAreaElement;
		expect(ta).toBeTruthy();
		expect(ta.value).toBe('opening');
	});

	it('blur commits the draft via entities.updateEntity with merged data', async () => {
		seedEntity({ id: 'act-1', name: 'A', data: { synopsis: 'old', goal: 'g1' } });
		const { container } = render(EditableField, {
			props: { entityId: 'act-1', field: 'synopsis', label: 'Synopsis', kind: 'textarea' }
		});
		const ta = container.querySelector('textarea.field-textarea') as HTMLTextAreaElement;
		await fireEvent.input(ta, { target: { value: 'new synopsis' } });
		await fireEvent.blur(ta);

		await waitFor(() => expect(updateEntityMock).toHaveBeenCalled());
		const [id, patch] = updateEntityMock.mock.calls[0];
		expect(id).toBe('act-1');
		expect(patch.data.synopsis).toBe('new synopsis');
		// Existing fields preserved (merged, not overwritten)
		expect(patch.data.goal).toBe('g1');
	});

	it('Esc reverts the draft and does NOT commit', async () => {
		seedEntity({ id: 'act-1', name: 'A', data: { synopsis: 'old' } });
		const { container } = render(EditableField, {
			props: { entityId: 'act-1', field: 'synopsis', label: 'Synopsis', kind: 'textarea' }
		});
		const ta = container.querySelector('textarea.field-textarea') as HTMLTextAreaElement;
		ta.focus();
		await fireEvent.input(ta, { target: { value: 'discarded draft' } });
		expect(ta.value).toBe('discarded draft');
		await fireEvent.keyDown(ta, { key: 'Escape' });
		expect(ta.value).toBe('old');
		ta.blur();
		await drainPendingCommit(true);

		expect(updateEntityMock).not.toHaveBeenCalled();
	});

	it('Escape discards a failed draft so switching cannot retry the cancelled text', async () => {
		seedEntity({ id: 'act-1', name: 'A', data: { synopsis: 'Saved' } });
		updateEntityMock.mockRejectedValue(new Error('server'));
		const { container, getByRole, queryByRole } = render(EditableField, {
			props: { entityId: 'act-1', field: 'synopsis', kind: 'textarea' }
		});
		const ta = container.querySelector('textarea')!;
		await fireEvent.input(ta, { target: { value: 'Discard this' } });
		await fireEvent.blur(ta);
		await waitFor(() => expect(getByRole('button', { name: /retry/i })).toBeTruthy());
		failedWrites.set([{ message: 'failed', retryKey: 'entity:act-1:data:synopsis' }, { message: 'other', retryKey: 'other' }]);
		await fireEvent.keyDown(ta, { key: 'Escape' });
		await drainPendingCommit(true);
		expect(get(failedWrites)).toEqual([{ message: 'other', retryKey: 'other' }]);
		expect(updateEntityMock).toHaveBeenCalledTimes(1);
		expect(queryByRole('button', { name: /retry/i })).toBeNull();
		expect(ta.value).toBe('Saved');
	});

	it('shows Retry button on PATCH failure and re-fires the PATCH with the same value', async () => {
		seedEntity({ id: 'act-1', name: 'A', data: { synopsis: '' } });
		updateEntityMock
			.mockRejectedValueOnce(new Error('server'))
			.mockRejectedValueOnce(new Error('server'))
			.mockResolvedValueOnce({});

		const { container, getByRole } = render(EditableField, {
			props: { entityId: 'act-1', field: 'synopsis', label: 'Synopsis', kind: 'textarea' }
		});
		const ta = container.querySelector('textarea.field-textarea') as HTMLTextAreaElement;
		await fireEvent.input(ta, { target: { value: 'attempt-1' } });
		await fireEvent.blur(ta);

		const retry = await waitFor(() => getByRole('button', { name: /retry/i }));
		expect(retry).toBeTruthy();
		expect(ta.value).toBe('attempt-1');
		await expect(drainPendingCommit(true)).rejects.toThrow('server');
		await fireEvent.click(await waitFor(() => getByRole('button', { name: /retry/i })));

		await waitFor(() => expect(updateEntityMock).toHaveBeenCalledTimes(3));
		expect(updateEntityMock.mock.calls[1][1].data.synopsis).toBe('attempt-1');
		expect(updateEntityMock).toHaveBeenLastCalledWith(
			'act-1', { data: { synopsis: 'attempt-1' } }, 'entity:act-1:data:synopsis', ['synopsis'], expect.any(Promise)
		);
	});
});

// ---------------------------------------------------------------------------
// kind = 'single-line'
// ---------------------------------------------------------------------------

describe('EditableField — kind=single-line', () => {
	it('blur commits', async () => {
		seedEntity({ id: 'sc-1', name: 'S', data: { goal: '' } });
		const { container } = render(EditableField, {
			props: { entityId: 'sc-1', field: 'goal', label: 'Goal', kind: 'single-line' }
		});
		const input = container.querySelector('input.field-input') as HTMLInputElement;
		await fireEvent.input(input, { target: { value: 'find the egg' } });
		await fireEvent.blur(input);
		await waitFor(() => expect(updateEntityMock).toHaveBeenCalled());
		expect(updateEntityMock.mock.calls[0][1].data.goal).toBe('find the egg');
	});

	it('Enter commits without needing blur', async () => {
		seedEntity({ id: 'sc-1', name: 'S', data: { goal: '' } });
		const { container } = render(EditableField, {
			props: { entityId: 'sc-1', field: 'goal', label: 'Goal', kind: 'single-line' }
		});
		const input = container.querySelector('input.field-input') as HTMLInputElement;
		await fireEvent.input(input, { target: { value: 'climb the wall' } });
		await fireEvent.keyDown(input, { key: 'Enter' });
		await waitFor(() => expect(updateEntityMock).toHaveBeenCalled());
		expect(updateEntityMock.mock.calls[0][1].data.goal).toBe('climb the wall');
	});

	it('Esc cancels', async () => {
		seedEntity({ id: 'sc-1', name: 'S', data: { goal: 'old' } });
		const { container } = render(EditableField, {
			props: { entityId: 'sc-1', field: 'goal', label: 'Goal', kind: 'single-line' }
		});
		const input = container.querySelector('input.field-input') as HTMLInputElement;
		input.focus();
		await fireEvent.input(input, { target: { value: 'never-saved' } });
		expect(input.value).toBe('never-saved');
		await fireEvent.keyDown(input, { key: 'Escape' });
		expect(input.value).toBe('old');
		input.blur();
		await drainPendingCommit(true);
		expect(updateEntityMock).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// kind = 'picklist' (commit-on-change per D13/P2-5)
// ---------------------------------------------------------------------------

describe('EditableField — kind=picklist', () => {
	it('commits immediately on change (no blur required)', async () => {
		seedEntity({ id: 'ev-1', name: 'E', type: 'Event', data: { outcome: 'no' } });
		const { container } = render(EditableField, {
			props: {
				entityId: 'ev-1',
				field: 'outcome',
				label: 'Outcome',
				kind: 'picklist',
				picklistOptions: [
					{ value: 'yes', label: 'Yes' },
					{ value: 'yes-but', label: 'Yes-but' },
					{ value: 'no', label: 'No' },
					{ value: 'no-and', label: 'No-and' },
					{ value: 'mixed', label: 'Mixed' }
				]
			}
		});
		const select = container.querySelector('select') as HTMLSelectElement;
		await fireEvent.change(select, { target: { value: 'yes-but' } });
		await waitFor(() => expect(updateEntityMock).toHaveBeenCalled());
		expect(updateEntityMock.mock.calls[0][1].data.outcome).toBe('yes-but');
	});
});

// ---------------------------------------------------------------------------
// kind = 'swatches' (commit-on-change per D13/P2-5)
// ---------------------------------------------------------------------------

describe('EditableField — kind=swatches', () => {
	it('commits when a swatch is clicked', async () => {
		seedEntity({ id: 'act-1', name: 'A', data: { color: 'amber' } });
		const { container } = render(EditableField, {
			props: {
				entityId: 'act-1',
				field: 'color',
				label: 'Color',
				kind: 'swatches',
				swatchOptions: [
					{ value: 'amber', label: 'Amber' },
					{ value: 'teal', label: 'Teal' },
					{ value: 'indigo', label: 'Indigo' }
				]
			}
		});
		const tealSwatch = container.querySelector(
			'[data-swatch-value="teal"]'
		) as HTMLElement;
		expect(tealSwatch).toBeTruthy();
		await fireEvent.click(tealSwatch);
		await waitFor(() => expect(updateEntityMock).toHaveBeenCalled());
		expect(updateEntityMock.mock.calls[0][1].data.color).toBe('teal');
	});
});

// ---------------------------------------------------------------------------
// kind = 'multi-entity-picker' (D4/4C — writes to relationships table)
// ---------------------------------------------------------------------------

describe('EditableField — kind=multi-entity-picker', () => {
	it('adding a character fires a single relationship insert (no entities.updateEntity call)', async () => {
		seedEntity({ id: 'ev-1', name: 'E', type: 'Event', data: {} });
		// Two candidate Characters available for the picker
		entitiesWritable.update((all) => [
			...all,
			{
				id: 'char-1',
				type: 'Character',
				name: 'Ellie',
				data: {},
				parentId: null,
				position: null,
				createdAt: new Date(0),
				updatedAt: new Date(0)
			} as Entity,
			{
				id: 'char-2',
				type: 'Character',
				name: 'Damien',
				data: {},
				parentId: null,
				position: null,
				createdAt: new Date(0),
				updatedAt: new Date(0)
			} as Entity
		]);
		const { container } = render(EditableField, {
			props: {
				entityId: 'ev-1',
				field: 'pov',
				label: 'POV',
				kind: 'multi-entity-picker',
				relationshipType: 'other',
				targetEntityType: 'Character'
			}
		});
		// Click the chip-add affordance and pick Ellie. Selectors are guesses
		// (data-character-id) — see report at the end.
		const addChip = container.querySelector('[data-pick-id="char-1"]') as HTMLElement;
		expect(addChip).toBeTruthy();
		await fireEvent.click(addChip);

		await waitFor(() => expect(addRelationshipMock).toHaveBeenCalled());
		// relationships store uses positional args (fromId, toId, type, label?)
		const args = addRelationshipMock.mock.calls[0];
		expect(args[0]).toBe('ev-1'); // fromId
		expect(args[1]).toBe('char-1'); // toId
		expect(args[2]).toBe('other'); // type
		expect(updateEntityMock).not.toHaveBeenCalled();
	});

	it('removing a chip fires a single relationship delete', async () => {
		seedEntity({ id: 'ev-1', name: 'E', type: 'Event', data: {} });
		entitiesWritable.update((all) => [
			...all,
			{
				id: 'char-1',
				type: 'Character',
				name: 'Ellie',
				data: {},
				parentId: null,
				position: null,
				createdAt: new Date(0),
				updatedAt: new Date(0)
			} as Entity
		]);
		// Seed the mocked relationships store so EditableField can find the row id
		// to delete. Production reads relationships from the store; the
		// currentIds prop is a render-only override for the chip list.
		const { relationships } = await import('../../src/lib/stores/relationships.js');
		(relationships as unknown as { update: (fn: (rs: unknown[]) => unknown[]) => void }).update(
			() => [{ id: 'rel-1', fromId: 'ev-1', toId: 'char-1', type: 'other' }]
		);

		const { container } = render(EditableField, {
			props: {
				entityId: 'ev-1',
				field: 'pov',
				label: 'POV',
				kind: 'multi-entity-picker',
				relationshipType: 'other',
				targetEntityType: 'Character',
				currentIds: ['char-1']
			}
		});
		const removeChip = container.querySelector(
			'[data-remove-id="char-1"]'
		) as HTMLElement;
		expect(removeChip).toBeTruthy();
		await fireEvent.click(removeChip);

		await waitFor(() => expect(removeRelationshipMock).toHaveBeenCalled());
	});
});

// ---------------------------------------------------------------------------
// Optimistic store update / rollback (D15)
// ---------------------------------------------------------------------------

describe('EditableField — optimistic update + rollback (D15)', () => {
	it('passes the merged data to entities.updateEntity (which handles the optimistic write)', async () => {
		seedEntity({ id: 'act-1', name: 'A', data: { synopsis: 'before', goal: 'g' } });
		const { container } = render(EditableField, {
			props: { entityId: 'act-1', field: 'synopsis', label: 'Synopsis', kind: 'textarea' }
		});
		const ta = container.querySelector('textarea.field-textarea') as HTMLTextAreaElement;
		await fireEvent.input(ta, { target: { value: 'after' } });
		await fireEvent.blur(ta);
		await waitFor(() => expect(updateEntityMock).toHaveBeenCalled());
		// EditableField forwards the patch unchanged; the store layer is
		// responsible for the optimistic write + load() rollback. We just
		// assert the contract surface is right.
		expect(updateEntityMock.mock.calls[0][1].data).toEqual({
			synopsis: 'after',
			goal: 'g'
		});
	});
});
