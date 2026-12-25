import { describe, it, expect, beforeEach, vi } from 'vitest';
import { get } from 'svelte/store';
import { playhead, intervalContainsT, isPlaying, secondsPerScene } from '../../src/lib/features/timeline/playhead-store.js';
import { entities } from '../../src/lib/stores/entities.js';

async function loadActs(count: number) {
	const acts = Array.from({ length: count }, (_, i) => ({ id: `act-${i}`, type: 'Act', position: i }));
	vi.stubGlobal('fetch', vi.fn(async () => Response.json([...acts, { id: 'place', type: 'Location' }])));
	try {
		await entities.load({ fresh: true });
	} finally {
		vi.unstubAllGlobals();
	}
}

beforeEach(async () => {
	playhead.dismiss();
});

describe('playhead store', () => {
	it('clamps to the new story end and stops stale playback after deletion', async () => {
		vi.useFakeTimers();
		try {
			await loadActs(3);
			playhead.scrubTo(2.5);
			playhead.play(3, [0, 1, 2, 3]);
			await loadActs(2);
			expect(get(playhead)).toBe(2);
			expect(get(isPlaying)).toBe(false);
			vi.advanceTimersByTime(5000);
			expect(get(playhead)).toBe(2);
			await loadActs(1);
			expect(get(playhead)).toBe(1);
			await loadActs(0);
			expect(get(playhead)).toBeNull();
		} finally {
			playhead.dismiss();
			vi.useRealTimers();
		}
	});

	it('preserves a covered moment or an idle playhead when acts change', async () => {
		await loadActs(3);
		expect(get(playhead)).toBeNull();
		playhead.scrubTo(0.5);
		playhead.play(3, [0, 1, 2, 3]);
		await loadActs(3);
		expect(get(isPlaying)).toBe(true);
		await loadActs(2);
		expect(get(playhead)).toBe(0.5);
		expect(get(isPlaying)).toBe(false);
	});

	it('advances one boundary per tick, stops at the end and restarts from zero', () => {
		vi.useFakeTimers();
		const speed = get(secondsPerScene);
		try {
			secondsPerScene.set(0.5);
			playhead.play(2, [0, 0.5, 1, 2]);
			vi.advanceTimersByTime(499);
			expect(get(playhead)).toBe(0);
			vi.advanceTimersByTime(1);
			expect(get(playhead)).toBe(0.5);
			vi.advanceTimersByTime(500);
			expect(get(playhead)).toBe(1);
			expect(get(isPlaying)).toBe(true);
			vi.advanceTimersByTime(500);
			expect(get(playhead)).toBe(2);
			expect(get(isPlaying)).toBe(false);
			playhead.play(2, [0, 0.5, 1, 2]);
			playhead.pause();
			vi.advanceTimersByTime(1000);
			expect(get(playhead)).toBe(0);
		} finally {
			playhead.dismiss();
			secondsPerScene.set(speed);
			vi.useRealTimers();
		}
	});

	it('starts idle (null)', () => {
		expect(get(playhead)).toBeNull();
	});

	it('scrubTo activates at the given position', () => {
		playhead.scrubTo(1.5);
		expect(get(playhead)).toBe(1.5);
	});

	it('scrubTo rejects negative / NaN / Infinity', () => {
		playhead.scrubTo(2);
		playhead.scrubTo(-1);
		expect(get(playhead)).toBe(2);
		playhead.scrubTo(NaN);
		expect(get(playhead)).toBe(2);
		playhead.scrubTo(Infinity);
		expect(get(playhead)).toBe(2);
	});

	it('toggle from idle activates at defaultT', () => {
		playhead.toggle(1);
		expect(get(playhead)).toBe(1);
	});

	it('toggle from active idles', () => {
		playhead.scrubTo(1.2);
		playhead.toggle();
		expect(get(playhead)).toBeNull();
	});

	it('toggle clamps negative defaultT to 0', () => {
		playhead.toggle(-5);
		expect(get(playhead)).toBe(0);
	});

	it('dismiss returns to idle from any active state', () => {
		playhead.scrubTo(2.7);
		playhead.dismiss();
		expect(get(playhead)).toBeNull();
	});
});

describe('intervalContainsT', () => {
	it('half-open: start inclusive, end exclusive', () => {
		expect(intervalContainsT(1, 2, 1)).toBe(true);
		expect(intervalContainsT(1, 2, 1.5)).toBe(true);
		expect(intervalContainsT(1, 2, 2)).toBe(false);
	});
	it('rejects positions outside the interval', () => {
		expect(intervalContainsT(1, 2, 0.99)).toBe(false);
		expect(intervalContainsT(1, 2, 2.01)).toBe(false);
	});
});
