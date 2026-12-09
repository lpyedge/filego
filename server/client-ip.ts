import type { IncomingHttpHeaders } from 'node:http';

/**
 * The client address the Worker's per-client rate limits are keyed by (it reads CF-Connecting-IP).
 *
 * On Cloudflare that header is set by the edge and cannot be forged. Here it arrives from the
 * client like any other header, so a value the client sent is never used: the address is the
 * socket's peer, or - only when the deployment declares that it sits behind its own proxy
 * (config.json trustForwardedHeaders) - the last X-Forwarded-For entry, which is the one that proxy
 * appended. Earlier entries are whatever the client claimed and are ignored.
 */
export function clientAddress(headers: IncomingHttpHeaders, socketAddress: string | undefined, trustForwarded: boolean): string {
	if (trustForwarded) {
		const raw = headers['x-forwarded-for'];
		const joined = Array.isArray(raw) ? raw.join(',') : raw;
		const entries = (joined ?? '')
			.split(',')
			.map((entry) => entry.trim())
			.filter(Boolean);
		const last = entries[entries.length - 1];
		if (last && isAddress(last)) return unmapIpv4(last);
	}
	return socketAddress ? unmapIpv4(socketAddress) : 'unknown';
}

// IPv4 or IPv6 text form only; anything else (a hostname, a port, junk) is not an address
function isAddress(value: string): boolean {
	return /^\d{1,3}(\.\d{1,3}){3}$/.test(value) || (/^[0-9a-f:.]+$/i.test(value) && value.includes(':'));
}

// Node reports IPv4 peers on a dual-stack socket as ::ffff:a.b.c.d
function unmapIpv4(address: string): string {
	const mapped = /^::ffff:(\d{1,3}(\.\d{1,3}){3})$/i.exec(address);
	return mapped ? mapped[1] : address;
}
