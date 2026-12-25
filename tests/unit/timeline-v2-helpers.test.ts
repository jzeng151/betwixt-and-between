import { describe, it, expect } from 'vitest';
import {
	widthClassForBar,
	presenceLabel,
	colorFor,
	dataNoteSnippet,
	positionToStartFKs,
	positionToEndFKs,
	CHARACTER_COLORS,
	EVENT_COLOR
} from '../../src/lib/features/timeline/timeline-helpers.js';

describe('widthClassForBar', () => {
	it('returns "tiny" for widths below 40px', () => {
		expect(widthClassForBar(0)).toBe('tiny');
		expect(widthClassForBar(20)).toBe('tiny');
		expect(widthClassForBar(39.999)).toBe('tiny');
	});
	it('returns "narrow" for widths in [40, 100)', () => {
		expect(widthClassForBar(40)).toBe('narrow');
		expect(widthClassForBar(60)).toBe('narrow');
		expect(widthClassForBar(99.999)).toBe('narrow');
	});
	it('returns "normal" for widths >= 100px', () => {
		expect(widthClassForBar(100)).toBe('normal');
		expect(widthClassForBar(150)).toBe('normal');
		expect(widthClassForBar(800)).toBe('normal');
	});
	it('handles edge cases (negative, NaN-like)', () => {
		// negative width: treat as tiny (defensive)
		expect(widthClassForBar(-10)).toBe('tiny');
	});
});

describe('presenceLabel', () => {
	// Single-act, no scene context
	it('full Act 2 → "Act 2"', () => {
		expect(presenceLabel(1.0, 2.0)).toBe('Act 2');
	});

	it('first 25% of Act 2 → "first 25% of Act 2"', () => {
		expect(presenceLabel(1.0, 1.25)).toBe('first 25% of Act 2');
	});

	it('last 50% of Act 2 → "last 50% of Act 2"', () => {
		expect(presenceLabel(1.5, 2.0)).toBe('last 50% of Act 2');
	});

	it('mid-fraction of Act 1 → "25–75% of Act 1"', () => {
		expect(presenceLabel(0.25, 0.75)).toBe('25–75% of Act 1');
	});

	// Scene-anchored single-act
	it('full Act 2 with scenes context still says "Act 2"', () => {
		expect(presenceLabel(1.0, 2.0, { sceneCounts: { 1: 5 } })).toBe('Act 2');
	});

	it('one scene of Act 2 (scene 1 of 5) → "Act 2, scene 1"', () => {
		expect(presenceLabel(1.0, 1.2, { sceneCounts: { 1: 5 } })).toBe('Act 2, scene 1');
	});

	it('scenes 2–4 of Act 2 (5 scenes) → "Act 2, scenes 2–4 of 5"', () => {
		expect(presenceLabel(1.2, 1.8, { sceneCounts: { 1: 5 } })).toBe('Act 2, scenes 2–4 of 5');
	});

	// Multi-act
	it('Act 1 → end of Act 3 → "start of Act 1 → end of Act 3"', () => {
		expect(presenceLabel(0, 3)).toBe('start of Act 1 → end of Act 3');
	});

	it('middle of Act 1 through end of Act 3 → "50% into Act 1 → end of Act 3"', () => {
		expect(presenceLabel(0.5, 3.0)).toBe('50% into Act 1 → end of Act 3');
	});

	it('mid Act 2 → mid Act 3 → "50% into Act 2 → 75% into Act 3"', () => {
		expect(presenceLabel(1.5, 2.75)).toBe('50% into Act 2 → 75% into Act 3');
	});
	it('uses authored act names', () => {
		expect(presenceLabel(0, 1, { actNames: ['The departure'] })).toBe('The departure');
		expect(presenceLabel(0, 2, { actNames: ['The departure', 'Homecoming'] })).toBe('start of The departure → end of Homecoming');
	});
});

describe('colorFor', () => {
	it('uses a valid event color and falls back to grey otherwise', () => {
		expect(colorFor({ type: 'Event', data: {} }, 0)).toBe(EVENT_COLOR);
		expect(colorFor({ type: 'Event', data: { color: 'red' } }, 0)).toBe(EVENT_COLOR);
		expect(colorFor({ type: 'Event', data: { color: '#ff0000' } }, 0)).toBe('#ff0000');
	});
	it('returns custom hex color for Character with valid data.color', () => {
		expect(colorFor({ type: 'Character', data: { color: '#abcdef' } }, 5)).toBe('#abcdef');
	});
	it('falls back to CHARACTER_COLORS cycle when data.color is unset', () => {
		expect(colorFor({ type: 'Character', data: {} }, 0)).toBe(CHARACTER_COLORS[0]);
		expect(colorFor({ type: 'Character', data: {} }, 3)).toBe(CHARACTER_COLORS[3]);
	});
	it('cycles by index modulo CHARACTER_COLORS.length', () => {
		expect(colorFor({ type: 'Character', data: {} }, 8)).toBe(CHARACTER_COLORS[0]);
		expect(colorFor({ type: 'Character', data: {} }, 17)).toBe(CHARACTER_COLORS[1]);
	});
	it('falls back to cycle when data.color is invalid', () => {
		expect(colorFor({ type: 'Character', data: { color: 'red' } }, 0)).toBe(CHARACTER_COLORS[0]);
		expect(colorFor({ type: 'Character', data: { color: '#ggg' } }, 0)).toBe(CHARACTER_COLORS[0]);
	});
});

describe('dataNoteSnippet', () => {
	it('returns null when entity.data is empty/missing', () => {
		expect(dataNoteSnippet({ type: 'Character', data: null })).toBe(null);
		expect(dataNoteSnippet({ type: 'Character', data: {} })).toBe(null);
	});
	it('default (unset timelineLabel) returns first line of notes', () => {
		expect(
			dataNoteSnippet({ type: 'Character', data: { notes: 'Loyal soldier' } })
		).toBe('Loyal soldier');
	});
	it('default trims and skips empty leading lines', () => {
		expect(
			dataNoteSnippet({
				type: 'Character',
				data: { notes: '\n\n  First real line  \nsecond' }
			})
		).toBe('First real line');
	});
	it('default returns full first line without truncation', () => {
		const long = 'a'.repeat(40);
		const r = dataNoteSnippet({ type: 'Character', data: { notes: long } });
		expect(r).toBe(long);
	});
	it('mode=name-only returns null even when notes exist', () => {
		expect(
			dataNoteSnippet({
				type: 'Character',
				data: { notes: 'Hello', timelineLabel: { mode: 'name-only' } }
			})
		).toBe(null);
	});
	it('mode=name-and-note matches default behavior', () => {
		expect(
			dataNoteSnippet({
				type: 'Character',
				data: { notes: 'Hi there', timelineLabel: { mode: 'name-and-note' } }
			})
		).toBe('Hi there');
	});
	it('mode=custom reads from the named field', () => {
		expect(
			dataNoteSnippet({
				type: 'Character',
				data: {
					motivation: 'Avenge father',
					timelineLabel: { mode: 'custom', field: 'motivation' }
				}
			})
		).toBe('Avenge father');
	});
	it('mode=custom returns null when field is missing or empty', () => {
		expect(
			dataNoteSnippet({
				type: 'Character',
				data: { timelineLabel: { mode: 'custom', field: 'nope' } }
			})
		).toBe(null);
		expect(
			dataNoteSnippet({
				type: 'Character',
				data: { timelineLabel: { mode: 'custom', field: '' } }
			})
		).toBe(null);
	});
	it('mode=custom returns full field value without truncation', () => {
		const long = 'b'.repeat(50);
		expect(
			dataNoteSnippet({
				type: 'Character',
				data: { arc: long, timelineLabel: { mode: 'custom', field: 'arc' } }
			})
		).toBe(long);
	});
});

describe('positionToStartFKs', () => {
	const acts = [{ id: 'a0' }, { id: 'a1' }, { id: 'a2' }];

	it('returns null when out of range', () => {
		expect(positionToStartFKs(-0.1, acts, new Map())).toBeNull();
		expect(positionToStartFKs(3, acts, new Map())).toBeNull();
	});
	it('snaps canonical position to act start when fraction is ~0', () => {
		expect(positionToStartFKs(1.0, acts, new Map())).toEqual({
			startActId: 'a1',
			startSceneId: null,
			startPosition: 1
		});
	});
	it('snaps canonical position even when input is float-near-boundary', () => {
		// 1.0000000005: floor = 1, frac = 5e-10 < 1e-9 → snap to act1 boundary.
		// Position must canonicalize to 1, not stay at 1.0000000005.
		expect(positionToStartFKs(1.0000000005, acts, new Map())).toEqual({
			startActId: 'a1',
			startSceneId: null,
			startPosition: 1
		});
	});
	it('returns scene FK with snapped position when fraction matches scene boundary', () => {
		const scenes = new Map([['a1', [{ id: 's0' }, { id: 's1' }, { id: 's2' }, { id: 's3' }, { id: 's4' }]]]);
		expect(positionToStartFKs(1.4, acts, scenes)).toEqual({
			startActId: 'a1',
			startSceneId: 's2',
			startPosition: 1.4
		});
	});
	it('returns sceneId=null with free-fraction when no scenes', () => {
		expect(positionToStartFKs(1.37, acts, new Map())).toEqual({
			startActId: 'a1',
			startSceneId: null,
			startPosition: 1.37
		});
	});
	it('returns sceneId=null with free-fraction when off-grid in scened act', () => {
		const scenes = new Map([['a1', [{ id: 's0' }, { id: 's1' }]]]);
		expect(positionToStartFKs(1.37, acts, scenes)).toEqual({
			startActId: 'a1',
			startSceneId: null,
			startPosition: 1.37
		});
	});
});

describe('positionToEndFKs', () => {
	const acts = [{ id: 'a0' }, { id: 'a1' }, { id: 'a2' }];

	it('returns end-of-story when position == acts.length', () => {
		expect(positionToEndFKs(3.0, acts, new Map())).toEqual({
			endActId: 'a2',
			endSceneId: null,
			endPosition: 3
		});
	});
	it('snaps canonical position to act end when fraction is ~1', () => {
		expect(positionToEndFKs(2.0, acts, new Map())).toEqual({
			endActId: 'a1',
			endSceneId: null,
			endPosition: 2
		});
	});
	it('snaps canonical position when input is just-past-boundary float (regression)', () => {
		// 1.0000000002: actIdx = floor(1.0000000002 - 1e-9) = floor(0.9999999992) = 0,
		// frac = 1.0000000002 > 1 - 1e-9 → end-of-act0. Canonical position must be
		// 1 (act boundary), NOT 1.0000000002 (which fails the server's range check
		// for act0 = [0, 1]).
		expect(positionToEndFKs(1.0000000002, acts, new Map())).toEqual({
			endActId: 'a0',
			endSceneId: null,
			endPosition: 1
		});
	});
	it('returns scene FK with snapped position when fraction matches scene boundary', () => {
		const scenes = new Map([['a1', [{ id: 's0' }, { id: 's1' }, { id: 's2' }, { id: 's3' }, { id: 's4' }]]]);
		expect(positionToEndFKs(1.6, acts, scenes)).toEqual({
			endActId: 'a1',
			endSceneId: 's2',
			endPosition: 1.6
		});
	});
	it('returns sceneId=null with free-fraction when no scenes', () => {
		expect(positionToEndFKs(1.73, acts, new Map())).toEqual({
			endActId: 'a1',
			endSceneId: null,
			endPosition: 1.73
		});
	});
});
