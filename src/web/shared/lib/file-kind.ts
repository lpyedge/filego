// How the file manager previews a file, and which editor language it gets. Pure name/MIME rules: no I/O.

/** `sniff`: the name says nothing, so the first bytes decide between text and hex. */
export type PreviewKind = 'image' | 'media' | 'pdf' | 'text' | 'sniff';

export type LanguageId =
	| 'javascript'
	| 'typescript'
	| 'jsx'
	| 'tsx'
	| 'json'
	| 'html'
	| 'css'
	| 'markdown'
	| 'xml'
	| 'php'
	| 'python'
	| 'yaml'
	| 'sql'
	| 'java'
	| 'cpp'
	| 'rust'
	| 'go'
	| 'csharp'
	| 'kotlin'
	| 'scala'
	| 'objectivec'
	| 'dart'
	| 'shell'
	| 'powershell'
	| 'ruby'
	| 'perl'
	| 'lua'
	| 'swift'
	| 'r'
	| 'toml'
	| 'properties'
	| 'dockerfile'
	| 'nginx'
	| 'diff'
	| 'cmake'
	| 'groovy'
	| 'haskell'
	| 'less'
	| 'scss'
	| 'vue'
	| 'protobuf';

const LANGUAGE_BY_EXTENSION: Record<string, LanguageId> = {
	js: 'javascript',
	mjs: 'javascript',
	cjs: 'javascript',
	jsx: 'jsx',
	ts: 'typescript',
	mts: 'typescript',
	cts: 'typescript',
	tsx: 'tsx',
	json: 'json',
	jsonc: 'json',
	json5: 'json',
	map: 'json',
	webmanifest: 'json',
	ipynb: 'json',
	html: 'html',
	htm: 'html',
	xhtml: 'html',
	vue: 'vue',
	svelte: 'html',
	css: 'css',
	less: 'less',
	scss: 'scss',
	sass: 'scss',
	md: 'markdown',
	markdown: 'markdown',
	mdx: 'markdown',
	xml: 'xml',
	svg: 'xml',
	xsd: 'xml',
	xsl: 'xml',
	xslt: 'xml',
	plist: 'xml',
	csproj: 'xml',
	vbproj: 'xml',
	fsproj: 'xml',
	props: 'xml',
	targets: 'xml',
	config: 'xml',
	resx: 'xml',
	xaml: 'xml',
	wsdl: 'xml',
	rss: 'xml',
	atom: 'xml',
	php: 'php',
	phtml: 'php',
	py: 'python',
	pyw: 'python',
	pyi: 'python',
	yml: 'yaml',
	yaml: 'yaml',
	sql: 'sql',
	java: 'java',
	c: 'cpp',
	h: 'cpp',
	cc: 'cpp',
	cpp: 'cpp',
	cxx: 'cpp',
	hpp: 'cpp',
	hh: 'cpp',
	hxx: 'cpp',
	ino: 'cpp',
	rs: 'rust',
	go: 'go',
	cs: 'csharp',
	csx: 'csharp',
	kt: 'kotlin',
	kts: 'kotlin',
	scala: 'scala',
	sc: 'scala',
	m: 'objectivec',
	mm: 'objectivec',
	dart: 'dart',
	sh: 'shell',
	bash: 'shell',
	zsh: 'shell',
	fish: 'shell',
	ksh: 'shell',
	ps1: 'powershell',
	psm1: 'powershell',
	psd1: 'powershell',
	rb: 'ruby',
	rake: 'ruby',
	gemspec: 'ruby',
	pl: 'perl',
	pm: 'perl',
	lua: 'lua',
	swift: 'swift',
	r: 'r',
	toml: 'toml',
	ini: 'properties',
	cfg: 'properties',
	conf: 'properties',
	properties: 'properties',
	env: 'properties',
	editorconfig: 'properties',
	gitconfig: 'properties',
	desktop: 'properties',
	service: 'properties',
	dockerfile: 'dockerfile',
	nginx: 'nginx',
	diff: 'diff',
	patch: 'diff',
	cmake: 'cmake',
	groovy: 'groovy',
	gradle: 'groovy',
	hs: 'haskell',
	proto: 'protobuf',
};

// Text without a language of its own: plain display, still editable
const PLAIN_TEXT_EXTENSIONS = new Set([
	'bat',
	'cmd',
	'txt',
	'text',
	'log',
	'csv',
	'tsv',
	'tab',
	'rtf',
	'tex',
	'bib',
	'srt',
	'vtt',
	'ass',
	'lrc',
	'sub',
	'gitignore',
	'gitattributes',
	'gitmodules',
	'dockerignore',
	'npmignore',
	'prettierignore',
	'eslintignore',
	'npmrc',
	'nvmrc',
	'lock',
	'sum',
	'mod',
	'pem',
	'crt',
	'cer',
	'csr',
	'pub',
	'asc',
	'gpg',
	'key',
	'ics',
	'vcf',
	'eml',
	'rst',
	'adoc',
	'org',
	'nfo',
	'readme',
	'license',
	'todo',
	'tmpl',
	'tpl',
	'hbs',
	'mustache',
	'ejs',
	'jinja',
	'j2',
	'liquid',
	'twig',
	'erb',
	'cshtml',
	'razor',
	'aspx',
	'asp',
	'jsp',
	'graphql',
	'gql',
	'tf',
	'tfvars',
	'hcl',
	'bzl',
	'bazel',
	'mk',
	'make',
	'ninja',
	'vim',
	'el',
	'clj',
	'cljs',
	'ex',
	'exs',
	'erl',
	'fs',
	'fsx',
	'vb',
	'vbs',
	'asm',
	's',
	'v',
	'sv',
	'vhd',
	'vhdl',
	'tcl',
	'awk',
	'sed',
	'jl',
	'nim',
	'zig',
	'd',
	'pas',
	'pp',
	'lisp',
	'scm',
	'rkt',
	'ml',
	'mli',
	'sol',
	'wat',
	'rego',
	'cue',
	'http',
	'rest',
	'reg',
	'inf',
	'url',
	'sln',
	'manifest',
	'strings',
	'po',
	'pot',
	'xliff',
	'yarnrc',
	'babelrc',
	'browserslistrc',
]);

// Extension-less names, and dotfiles whose whole name is the "extension"
const LANGUAGE_BY_NAME: Record<string, LanguageId | 'plain'> = {
	dockerfile: 'dockerfile',
	containerfile: 'dockerfile',
	makefile: 'plain',
	gnumakefile: 'plain',
	cmakelists: 'cmake',
	rakefile: 'ruby',
	gemfile: 'ruby',
	podfile: 'ruby',
	vagrantfile: 'ruby',
	jenkinsfile: 'groovy',
	procfile: 'plain',
	license: 'plain',
	readme: 'plain',
	changelog: 'plain',
	authors: 'plain',
	notice: 'plain',
	codeowners: 'plain',
	'.bashrc': 'shell',
	'.bash_profile': 'shell',
	'.bash_aliases': 'shell',
	'.zshrc': 'shell',
	'.zprofile': 'shell',
	'.profile': 'shell',
	'.env': 'properties',
	'.gitconfig': 'properties',
	'.editorconfig': 'properties',
	'.npmrc': 'plain',
	'.gitignore': 'plain',
	'.gitattributes': 'plain',
	'.dockerignore': 'plain',
};

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'jfif', 'gif', 'webp', 'avif', 'bmp', 'ico']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'flac']);
const MEDIA_EXTENSIONS = new Set(['mp3', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'flac', 'mp4', 'm4v', 'webm', 'ogv', 'mov']);

// application/* types that are text
const TEXT_MIME =
	/^application\/(json|[a-z0-9.+-]*\+json|xml|[a-z0-9.+-]*\+xml|javascript|x-javascript|ecmascript|typescript|x-sh|x-yaml|yaml|toml|x-httpd-php|sql|x-sql|graphql|x-www-form-urlencoded)$/i;

function extensionOf(name: string): { ext: string; base: string } {
	const lower = name.toLowerCase();
	const dot = lower.lastIndexOf('.');
	return { ext: dot >= 0 ? lower.slice(dot + 1) : '', base: dot > 0 ? lower.slice(0, dot) : lower };
}

/** The language an editor should highlight, or null for text shown plain. */
export function languageFor(name: string): LanguageId | null {
	const lower = name.toLowerCase();
	const byName = LANGUAGE_BY_NAME[lower] ?? LANGUAGE_BY_NAME[extensionOf(name).base];
	if (byName && byName !== 'plain') return byName;
	const { ext } = extensionOf(name);
	return LANGUAGE_BY_EXTENSION[ext] ?? null;
}

function isKnownText(name: string, mime: string): boolean {
	if (mime.startsWith('text/') || TEXT_MIME.test(mime)) return true;
	const lower = name.toLowerCase();
	if (lower in LANGUAGE_BY_NAME) return true;
	const { ext, base } = extensionOf(name);
	if (ext in LANGUAGE_BY_EXTENSION || PLAIN_TEXT_EXTENSIONS.has(ext)) return true;
	// "Makefile.in", "Dockerfile.dev"
	return base in LANGUAGE_BY_NAME && !base.startsWith('.');
}

/** `null` never happens: a file that is neither media nor known text is `sniff`ed, and falls back to hex. */
export function previewKindFor(name: string, mimeType: string | undefined): PreviewKind {
	const mime = (mimeType ?? '').toLowerCase();
	const { ext } = extensionOf(name);
	if (mime === 'image/svg+xml' || ext === 'svg') return 'text';
	if (mime.startsWith('image/') || IMAGE_EXTENSIONS.has(ext)) return 'image';
	if (mime.startsWith('audio/') || mime.startsWith('video/') || MEDIA_EXTENSIONS.has(ext)) return 'media';
	if (mime === 'application/pdf' || ext === 'pdf') return 'pdf';
	if (isKnownText(name, mime)) return 'text';
	return 'sniff';
}

// Audio gets a compact player; everything else playable is video
export function isAudio(name: string, mimeType?: string | null): boolean {
	const mime = (mimeType ?? '').toLowerCase();
	if (mime.startsWith('audio/')) return true;
	if (mime.startsWith('video/')) return false;
	return AUDIO_EXTENSIONS.has(extensionOf(name).ext);
}
