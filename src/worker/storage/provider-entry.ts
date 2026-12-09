import { validatePath } from '../files/paths';
import type { StorageConfigEntry } from './registry';

export const STORAGE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

// Key prefixes owned by the control plane on the R2 bucket. A provider root is
// just the bound directory for that id: any non-empty prefix is allowed except
// these control-plane ranges, otherwise the file manager would list sessions or
// auth records as files. Same-directory bindings are allowed; the Owner keeps
// track of what points where.
const RESERVED_R2_ROOTS = ['sessions/', 'codes/', 'expiry/', 'pending/', 'revoked/', 'auth/', 'maintenance/', 'storages/'];

/** Normalises a configured root prefix: no leading slash, trailing slash when non-empty. */
export function normaliseRoot(root: unknown): string | null {
	if (root === undefined || root === '') return '';
	// Configuration is untrusted JSON: a non-string root invalidates this entry, never the registry
	if (typeof root !== 'string') return null;
	if (root.includes('\\') || root.startsWith('/')) return null;
	const trimmed = root.replace(/\/+$/, '');
	if (trimmed === '') return '';
	try {
		validatePath(trimmed);
	} catch {
		return null;
	}
	return `${trimmed}/`;
}

export function validBoundRoot(root: string): boolean {
	return root !== '' && !RESERVED_R2_ROOTS.some((reserved) => root.startsWith(reserved) || reserved.startsWith(root));
}

function invalid(message: string): { entry?: undefined; error: string } {
	return { error: message };
}

/**
 * Validates a provider definition from the Owner before it is stored. Structural problems
 * (bad id, missing locator) fail here with 400; credential problems fail later as an
 * honestly unavailable entry, because secrets arrive through deployment variables.
 */
export function validateProviderEntry(body: unknown, opts?: { definitionOnly?: boolean }): { entry?: StorageConfigEntry; error?: string } {
	if (typeof body !== 'object' || body === null) return invalid('The provider definition is not valid');
	const input = body as Record<string, unknown>;
	const id = input.id;
	if (typeof id !== 'string' || !STORAGE_ID.test(id)) {
		return invalid('The provider id is not valid');
	}
	const type = input.type;
	if (type !== 'r2' && type !== 's3' && type !== 'webdav' && type !== 'local') {
		return invalid('The provider type is not valid');
	}
	const entry: StorageConfigEntry = { id, type };
	if (input.name !== undefined) {
		if (typeof input.name !== 'string' || input.name === '' || input.name.length > 100) {
			return invalid('The provider name is not valid');
		}
		entry.name = input.name;
	}
	entry.readOnly = true;
	if (input.readOnly !== undefined) {
		if (typeof input.readOnly !== 'boolean') return invalid('The provider read-only flag is not valid');
		entry.readOnly = input.readOnly;
	}
	if (input.pathStyle !== undefined) {
		if (typeof input.pathStyle !== 'boolean') return invalid('The provider path-style flag is not valid');
		entry.pathStyle = input.pathStyle;
	}
	if (input.capabilities !== undefined) {
		if (typeof input.capabilities !== 'object' || input.capabilities === null) {
			return invalid('The provider capabilities are not valid');
		}
		const caps = input.capabilities as Record<string, unknown>;
		const declared: NonNullable<StorageConfigEntry['capabilities']> = {};
		for (const key of ['nativeCopy', 'nativeMove', 'rangeRead'] as const) {
			if (caps[key] !== undefined) {
				if (typeof caps[key] !== 'boolean') return invalid('The provider capabilities are not valid');
				declared[key] = caps[key] as boolean;
			}
		}
		entry.capabilities = declared;
	}
	if (type === 'r2') {
		if (input.binding !== undefined) {
			// An extra bucket: the whole bucket or any prefix of it (it holds no control-plane data)
			if (typeof input.binding !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(input.binding))
				return invalid('The R2 bucket binding is not valid');
			const root = normaliseRoot(input.root ?? '');
			if (root === null) return invalid('The R2 root prefix is not valid');
			entry.binding = input.binding;
			entry.root = typeof input.root === 'string' ? input.root : '';
		} else {
			if (typeof input.root !== 'string') return invalid('An R2 mount needs a root prefix');
			const root = normaliseRoot(input.root);
			if (root === null || !validBoundRoot(root)) {
				return invalid('The R2 root prefix is reserved or not valid');
			}
			entry.root = input.root;
		}
	} else if (type === 'local') {
		if (typeof input.root !== 'string' || !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(input.root)) {
			return invalid('A local mount needs an absolute server path');
		}
		entry.root = input.root;
	} else {
		if (type === 's3' && (typeof input.bucket !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,62}$/.test(input.bucket))) {
			return invalid('An S3 mount needs a bucket');
		}
		if (typeof input.bucket === 'string') entry.bucket = input.bucket;
		if (type === 's3' && !opts?.definitionOnly) {
			// Secrets live only in the Owner-managed inline store; a bucket alone is inert.
			const inline = input.credentials as Record<string, unknown> | undefined;
			const inlineOk =
				typeof inline === 'object' &&
				inline !== null &&
				typeof inline.ACCESS_KEY_ID === 'string' &&
				inline.ACCESS_KEY_ID !== '' &&
				typeof inline.SECRET_ACCESS_KEY === 'string' &&
				inline.SECRET_ACCESS_KEY !== '';
			if (!inlineOk) {
				return invalid('An S3 mount needs credentials');
			}
		}
		if (type === 'webdav') {
			// An rclone entry may be created for OAuth linking first: the gateway endpoint
			// is filled in once `rclone serve webdav` runs. Until then it lists unavailable.
			if (typeof input.endpoint === 'string' && input.endpoint !== '') {
				try {
					const url = new URL(input.endpoint);
					if (url.protocol !== 'http:' && url.protocol !== 'https:') return invalid('The endpoint URL is not valid');
				} catch {
					return invalid('The endpoint URL is not valid');
				}
				entry.endpoint = input.endpoint;
			} else {
				return invalid('This mount needs an endpoint URL');
			}
		} else if (typeof input.endpoint === 'string') {
			entry.endpoint = input.endpoint;
		}
		if (typeof input.region === 'string') {
			if (!/^[a-z0-9-]{1,64}$/.test(input.region)) return invalid('The region is not valid');
			entry.region = input.region;
		}
		if (input.root !== undefined && normaliseRoot(input.root) === null) return invalid('The root is not valid');
		if (typeof input.root === 'string') entry.root = input.root;
	}
	if (entry.endpoint) {
		try {
			const url = new URL(entry.endpoint);
			if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search)
				return invalid('The endpoint URL is not valid');
		} catch {
			return invalid('The endpoint URL is not valid');
		}
	}
	return { entry };
}
