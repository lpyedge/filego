// Test-only ESM hook: lets plain `node --test` resolve the codebase's extensionless
// relative imports to their TypeScript sources (production bundlers resolve these
// themselves, so no tsconfig change is needed for tests).
export async function resolve(specifier, context, next) {
	if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.[a-z]+$/.test(specifier.split('/').pop())) {
		try {
			return await next(`${specifier}.ts`, context);
		} catch {
			// Fall through to directory/index resolution below.
		}
	}
	return next(specifier, context);
}
