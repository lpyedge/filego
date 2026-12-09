import { describe, it, expect } from 'vitest';
import { MAX_ZOOM, MIN_ZOOM, clampZoom, distance, wheelFactor } from '../../src/web/shared/lib/view-zoom';

describe('view zoom', () => {
	it('zooms in on wheel-up and out on wheel-down, symmetrically', () => {
		const up = wheelFactor(-100, 0, false);
		const down = wheelFactor(100, 0, false);
		expect(up).toBeGreaterThan(1);
		expect(down).toBeLessThan(1);
		expect(up * down).toBeCloseTo(1, 10);
	});

	it('treats line-mode deltas like pixel deltas and caps a runaway event', () => {
		expect(wheelFactor(-3, 1, false)).toBeCloseTo(wheelFactor(-48, 0, false), 10);
		expect(wheelFactor(-100000, 0, false)).toBeCloseTo(wheelFactor(-120, 0, false), 10);
	});

	it('is more sensitive for a trackpad pinch (ctrl) than for a plain wheel notch', () => {
		expect(wheelFactor(-4, 0, true)).toBeGreaterThan(wheelFactor(-4, 0, false));
	});

	it('clamps the zoom range and measures finger distance', () => {
		expect(clampZoom(1000)).toBe(MAX_ZOOM);
		expect(clampZoom(0)).toBe(MIN_ZOOM);
		expect(clampZoom(2)).toBe(2);
		expect(distance({ x: 0, y: 0 }, { x: 3, y: 4 })).toBe(5);
	});
});
