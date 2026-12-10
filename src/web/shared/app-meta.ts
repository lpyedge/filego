// Build-time application metadata. `__APP_VERSION__` is replaced by the exact
// `version` from package.json via `define` in vite.config.ts (and by the
// `app-version` HTML transform for the static landing pages); the guard keeps
// unit tests and any non-vite consumer working with a `dev` fallback.
declare const __APP_VERSION__: string;

const injected: unknown = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : undefined;

export const APP_VERSION: string = typeof injected === 'string' && injected.length > 0 ? injected : 'dev';

export const GITHUB_URL = 'https://github.com/lpyedge/filego';

export const COPYRIGHT_YEAR = String(new Date().getFullYear());
