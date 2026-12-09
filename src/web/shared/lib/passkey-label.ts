// Passkey display names. The server clamps any label on write, but the UI offers an
// editable suggestion up front so keys are distinguishable from the start instead of
// all reading the same default.
const SUFFIX = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function defaultPasskeyLabel(pick?: (count: number) => Uint32Array): string {
	const values = pick ? pick(4) : crypto.getRandomValues(new Uint32Array(4));
	let suffix = '';
	for (const value of values) suffix += SUFFIX[value % SUFFIX.length];
	return `Passkey-${suffix}`;
}
