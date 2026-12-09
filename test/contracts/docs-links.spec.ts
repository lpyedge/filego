/// <reference types="vite/client" />
import { describe, it, expect } from 'vitest';

// The README and deployment guide exist in three languages, and they point at each other, at the docs and at the
// screenshots. This keeps those links honest: a renamed heading or a missing image fails here, not for a reader.
const markdown = import.meta.glob(['../../*.md', '../../docs/*.md'], { query: '?raw', import: 'default', eager: true }) as Record<
	string,
	string
>;
const images = Object.keys(import.meta.glob('../../docs/screenshots/*.png', { query: '?url', eager: false }));

const files = new Map(Object.entries(markdown).map(([path, text]) => [path.replace('../../', ''), text]));

// GitHub's heading anchors: lower case, punctuation dropped (letters of any script kept), spaces become hyphens
const slug = (heading: string) =>
	heading
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\p{M}\- _]/gu, '')
		.replace(/ /g, '-');

function anchorsOf(text: string): Set<string> {
	const withoutCode = text.replace(/```[\s\S]*?```/g, '');
	return new Set([...withoutCode.matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) => slug(match[1])));
}

const READMES = ['README.md', 'README.zh-Hant.md', 'README.ja.md'];
const GUIDES = ['DEPLOYMENT.md', 'DEPLOYMENT.zh-Hant.md', 'DEPLOYMENT.ja.md'];

describe('docs: placeholders and the deploy button', () => {
	it('finds the documents', () => {
		for (const name of [...READMES, ...GUIDES, 'docs/OPERATIONS.md', 'docs/ARCHITECTURE.md', 'docs/SCREENSHOTS.md']) {
			expect(files.has(name), name).toBe(true);
		}
	});

	it('keeps no placeholder repository name anywhere in the documents', () => {
		for (const [name, text] of files) expect(text, name).not.toMatch(/YOUR_GITHUB_USERNAME|YOUR_USERNAME/);
	});

	it('documents source deployment, and every deploy button points at this repository', () => {
		for (const name of [...READMES, ...GUIDES]) {
			const text = files.get(name)!;
			expect(text).toContain('npm run deploy');
			for (const [, url] of text.matchAll(/https:\/\/deploy\.workers\.cloudflare\.com\/\?url=(\S+?)\)/g)) {
				expect(url, name).toBe('https://github.com/lpyedge/FileGo');
			}
		}
	});

	it('links each language to the other two', () => {
		for (const group of [READMES, GUIDES]) {
			for (const name of group) {
				const text = files.get(name)!;
				for (const other of group) expect(text, `${name} → ${other}`).toContain(`(${other})`);
			}
		}
	});
});

describe('docs: every relative link, anchor and image resolves', () => {
	for (const [name, text] of files) {
		if (!READMES.includes(name) && !GUIDES.includes(name) && !name.startsWith('docs/')) continue;
		const directory = name.includes('/') ? name.slice(0, name.lastIndexOf('/') + 1) : '';
		const prose = text.replace(/```[\s\S]*?```/g, '');

		it(`${name}: links to documents and headings`, () => {
			for (const match of prose.matchAll(/\]\(([^)\s]+)\)/g)) {
				const target = match[1];
				if (/^(https?:|mailto:)/.test(target)) continue;
				const [path, anchor] = target.split('#');
				const resolved = path === '' ? name : new URL(path, `http://x/${directory}`).pathname.slice(1);
				if (resolved.endsWith('.md')) {
					expect(files.has(resolved), `${name}: ${target}`).toBe(true);
					if (anchor) expect(anchorsOf(files.get(resolved)!).has(decodeURIComponent(anchor)), `${name}: ${target}`).toBe(true);
				}
			}
		});

		it(`${name}: images exist`, () => {
			for (const match of text.matchAll(/(?:src="|!\[[^\]]*\]\()(docs\/screenshots\/[^")\s]+)/g)) {
				const exists = images.some((path) => path.endsWith(`/${match[1]}`));
				expect(exists, `${name}: ${match[1]}`).toBe(true);
			}
		});
	}

	it('every screenshot a README shows exists for its own language', () => {
		for (const [name, lang] of [
			['README.md', 'en'],
			['README.zh-Hant.md', 'zh-Hant'],
			['README.ja.md', 'ja'],
		] as const) {
			const shown = [...files.get(name)!.matchAll(/docs\/screenshots\/([^"]+)\.png/g)].map((match) => match[1]);
			// A source-only package may omit generated screenshots. Validate every image it links.
			for (const shot of shown) expect(shot.endsWith(`-${lang}`) || shot.endsWith(`-${lang}-mobile`), `${name}: ${shot}`).toBe(true);
		}
	});
});

describe('docs: install and sign-in explained the same way in every language', () => {
	const user = [...READMES, ...GUIDES];

	it('asks the reader to generate nothing by hand: no openssl command, no encryption key, no setup switch', () => {
		for (const name of user) {
			const text = files.get(name) ?? '';
			expect(text, name).not.toMatch(/openssl (req|rand|genrsa|ecparam)/);
			expect(text, name).not.toMatch(/AUTH_ENCRYPTION_KEY|BOOTSTRAP_ENABLED/);
			expect(text, name).not.toMatch(/PBKDF2/);
		}
	});

	it('says the three sign-in methods are independent and that an authenticator code is not a second factor', () => {
		const statements: Record<string, RegExp> = {
			'README.md': /not\*\* a second step/,
			'README.zh-Hant.md': /不是\*\*密碼之後的第二步/,
			'README.ja.md': /第二段階では\*\*ありません/,
			'DEPLOYMENT.md': /not\*\* a second factor/,
			'DEPLOYMENT.zh-Hant.md': /不是\*\*密碼之外的第二因素/,
			'DEPLOYMENT.ja.md': /第二要素では\*\*ありません/,
		};
		for (const [name, pattern] of Object.entries(statements)) expect(files.get(name), name).toMatch(pattern);
	});

	it('links to the actual infrastructure acceptance guide', () => {
		for (const name of READMES) expect(files.get(name), name).toContain('Cloudflare');
		expect(files.get('README.md')).toContain('docs/REMOTE_ACCEPTANCE.md');
		expect(files.get('README.zh-Hant.md')).toContain('docs/REMOTE_ACCEPTANCE.zh-Hant.md');
		expect(files.get('README.ja.md')).toContain('docs/REMOTE_ACCEPTANCE.ja.md');
	});

	it('names the same install command everywhere', () => {
		for (const name of GUIDES) {
			const text = files.get(name) ?? '';
			expect(text, name).toContain('npm run deploy');
			expect(text, name).toContain('SETUP_ARMED');
			expect(text, name).toContain('auth/initial-owner-password.txt');
		}
	});
});
