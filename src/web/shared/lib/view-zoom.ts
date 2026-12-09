export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 16;

export const clampZoom = (value: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));

// Multiplier for one wheel event: smooth for trackpads (small pixel deltas, ctrl-pinch), steady for notched mice.
export function wheelFactor(deltaY: number, deltaMode: number, ctrlKey: boolean): number {
	const pixels = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY;
	const limited = Math.max(-120, Math.min(120, pixels));
	return Math.exp(-limited * (ctrlKey ? 0.01 : 0.0015));
}

export const distance = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
