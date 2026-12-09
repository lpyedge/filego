// Preloaded with --import (see package.json test:scripts) so plain `node --test` resolves
// the codebase's extensionless relative imports to TypeScript sources.
import { register } from 'node:module';

register('./resolve-ts-hook.mjs', import.meta.url);
