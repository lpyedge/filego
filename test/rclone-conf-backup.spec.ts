import { describe, it, expect } from 'vitest';
import { parseRcloneConf, serializeRcloneConf } from '../src/worker/rclone/config-backup';

describe('rclone.conf universal backup format', () => {
	it('parses a single remote and round-trips through serialize', () => {
		const text = `[myremote]
type = s3
provider = AWS
access_key_id = AKIAEXAMPLE
secret_access_key = SECRETEXAMPLE
region = us-east-1
`;
		const parsed = parseRcloneConf(text);
		expect(parsed).toHaveLength(1);
		expect(parsed[0].section).toBe('myremote');
		expect(parsed[0].type).toBe('s3');
		expect(parsed[0].params.access_key_id).toBe('AKIAEXAMPLE');
		const out = serializeRcloneConf([{ name: 'myremote', params: parsed[0].params }]);
		expect(out).toContain('[myremote]');
		expect(out).toContain('type = s3');
		// Re-parse the serialized output: same remote back.
		const reparsed = parseRcloneConf(out);
		expect(reparsed[0].params).toEqual(parsed[0].params);
	});

	it('parses multiple remotes and rejects dangerous fields', () => {
		const text = `[a]
type = drive
client_id = xxx
[b]
type = s3
provider = AWS
`;
		expect(parseRcloneConf(text)).toHaveLength(2);
		expect(() => parseRcloneConf(`[x]\ntype = s3\nssh = evil`)).toThrow();
		expect(() => parseRcloneConf(`[x]\ntype = s3\nconfig_file = /etc/passwd`)).toThrow();
		expect(() => parseRcloneConf(`[x]\nno-type-here = 1`)).toThrow();
		expect(() => parseRcloneConf(`not a conf`)).toThrow();
	});

	it('preserves obscured passwords verbatim for other clients', () => {
		// Obscured values from any rclone client use the same fixed key, so they
		// must survive export/import without re-obscuring.
		const obscured = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'; // placeholder shape, real values are base64url
		const text = `[gdrive]
type = drive
client_id = myid
client_secret = ${obscured}
token = {"access_token":"x"}
`;
		const parsed = parseRcloneConf(text);
		expect(parsed[0].params.client_secret).toBe(obscured);
		const out = serializeRcloneConf([{ name: 'gdrive', params: parsed[0].params }]);
		expect(out).toContain(obscured);
	});
});
