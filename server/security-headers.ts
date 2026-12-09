/**
 * Headers every static page gets, the same as public/_headers gives them on Cloudflare (test/contracts/security-headers
 * checks that the two, and the TapDeploy bundle, agree). The CSP is enforced: the pages have no inline script.
 */
export const CONTENT_SECURITY_POLICY =
	"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export const STATIC_SECURITY_HEADERS: Record<string, string> = {
	'X-Frame-Options': 'DENY',
	'X-Content-Type-Options': 'nosniff',
	'Referrer-Policy': 'strict-origin-when-cross-origin',
	'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
	'Content-Security-Policy': CONTENT_SECURITY_POLICY,
};
