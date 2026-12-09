import type { RateLimitBinding } from '../src/worker/types';

/** Fixed-window in-process limiter: the same contract and numbers as the wrangler.jsonc bindings. */
export class MemoryRateLimiter implements RateLimitBinding {
	private nextSweep = 0;
	private static readonly maxKeys = 4096;
	private readonly windows = new Map<string, { start: number; count: number }>();

	constructor(
		private readonly max: number,
		private readonly periodMs: number,
	) {}

	async limit({ key }: { key: string }): Promise<{ success: boolean }> {
		const now = Date.now();
		if (now >= this.nextSweep) {
			this.nextSweep = now + this.periodMs;
			// Rotating client keys would otherwise grow this map for the life of the process
			for (const [candidate, window] of this.windows) {
				if (now - window.start >= this.periodMs) this.windows.delete(candidate);
			}
		}
		const current = this.windows.get(key);
		if (!current || now - current.start >= this.periodMs) {
			if (!current && this.windows.size >= MemoryRateLimiter.maxKeys) return { success: false };
			this.windows.set(key, { start: now, count: 1 });
			return { success: true };
		}
		current.count += 1;
		return { success: current.count <= this.max };
	}
}
