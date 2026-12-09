import { useCallback, useEffect, useRef, useState } from 'react';

// The one copied-feedback state machine: flash the confirmation for the given
// target, restart the timer when a second copy lands, and never fire after
// unmount. Callers keep their own copyText call and failure branch, and only
// swap their setCopied/clearTimeout/setTimeout trio for flash().
export function useCopyFeedback<T>(delayMs = 2000) {
	const [copied, setCopied] = useState<T | null>(null);
	const timer = useRef<number | null>(null);
	useEffect(
		() => () => {
			if (timer.current !== null) window.clearTimeout(timer.current);
		},
		[],
	);
	const flash = useCallback(
		(target: T) => {
			setCopied(target);
			// A second copy restarts the confirmation instead of being cleared by the first timer
			if (timer.current !== null) window.clearTimeout(timer.current);
			timer.current = window.setTimeout(() => setCopied(null), delayMs);
		},
		[delayMs],
	);
	return { copied, flash };
}
