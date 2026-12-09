import { describe, it, expect } from 'vitest';
import { isAudio, languageFor, previewKindFor } from '../../src/web/shared/lib/file-kind';

describe('preview kind', () => {
	it('routes media by MIME or extension', () => {
		expect(previewKindFor('a.png', 'image/png')).toBe('image');
		expect(previewKindFor('a.bmp', undefined)).toBe('image');
		expect(previewKindFor('a.mp4', 'video/mp4')).toBe('media');
		expect(previewKindFor('a.flac', 'application/octet-stream')).toBe('media');
		expect(previewKindFor('a.pdf', 'application/pdf')).toBe('pdf');
	});

	it('never shows SVG as an image: it opens as source text', () => {
		expect(previewKindFor('logo.svg', 'image/svg+xml')).toBe('text');
		expect(previewKindFor('logo.SVG', undefined)).toBe('text');
	});

	it('treats source, config and extension-less names as text whatever the stored MIME says', () => {
		for (const name of [
			'a.py',
			'a.cs',
			'a.php',
			'b.yaml',
			'c.toml',
			'd.go',
			'Dockerfile',
			'Makefile',
			'.env',
			'.gitignore',
			'x.csproj',
			'notes.log',
			'Dockerfile.dev',
		]) {
			expect(previewKindFor(name, 'application/octet-stream'), name).toBe('text');
		}
		expect(previewKindFor('data', 'application/json')).toBe('text');
	});

	it('sniffs what it cannot name', () => {
		expect(previewKindFor('firmware.bin', 'application/octet-stream')).toBe('sniff');
		expect(previewKindFor('README_no_ext_unknown', undefined)).toBe('sniff');
	});
});

describe('editor language', () => {
	it('maps extensions and special names', () => {
		expect(languageFor('x.PY')).toBe('python');
		expect(languageFor('Program.cs')).toBe('csharp');
		expect(languageFor('index.php')).toBe('php');
		expect(languageFor('ci.yml')).toBe('yaml');
		expect(languageFor('Dockerfile')).toBe('dockerfile');
		expect(languageFor('.bashrc')).toBe('shell');
		expect(languageFor('main.tsx')).toBe('tsx');
		expect(languageFor('a.txt')).toBeNull();
		expect(languageFor('Makefile')).toBeNull();
	});
});

describe('audio detection', () => {
	it('tells audio from video by MIME, then extension', () => {
		expect(isAudio('a.mp3')).toBe(true);
		expect(isAudio('a.m4a', 'video/mp4')).toBe(false);
		expect(isAudio('clip.bin', 'audio/ogg')).toBe(true);
		expect(isAudio('movie.mp4')).toBe(false);
		expect(isAudio('movie.webm', 'video/webm')).toBe(false);
	});
});
