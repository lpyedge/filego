import { StreamLanguage, type StreamParser } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import type { LanguageId } from './file-kind';

const legacy = (parser: unknown): Extension => StreamLanguage.define(parser as StreamParser<unknown>);

// Each language is its own chunk, fetched only when a file of that language is opened
const LOADERS: Record<LanguageId, () => Promise<Extension>> = {
	javascript: () => import('@codemirror/lang-javascript').then((m) => m.javascript()),
	jsx: () => import('@codemirror/lang-javascript').then((m) => m.javascript({ jsx: true })),
	typescript: () => import('@codemirror/lang-javascript').then((m) => m.javascript({ typescript: true })),
	tsx: () => import('@codemirror/lang-javascript').then((m) => m.javascript({ typescript: true, jsx: true })),
	json: () => import('@codemirror/lang-json').then((m) => m.json()),
	html: () => import('@codemirror/lang-html').then((m) => m.html()),
	vue: () => import('@codemirror/lang-html').then((m) => m.html()),
	css: () => import('@codemirror/lang-css').then((m) => m.css()),
	less: () => import('@codemirror/legacy-modes/mode/css').then((m) => legacy(m.less)),
	scss: () => import('@codemirror/legacy-modes/mode/css').then((m) => legacy(m.sCSS)),
	markdown: () => import('@codemirror/lang-markdown').then((m) => m.markdown()),
	xml: () => import('@codemirror/lang-xml').then((m) => m.xml()),
	php: () => import('@codemirror/lang-php').then((m) => m.php()),
	python: () => import('@codemirror/lang-python').then((m) => m.python()),
	yaml: () => import('@codemirror/lang-yaml').then((m) => m.yaml()),
	sql: () => import('@codemirror/lang-sql').then((m) => m.sql()),
	java: () => import('@codemirror/lang-java').then((m) => m.java()),
	cpp: () => import('@codemirror/lang-cpp').then((m) => m.cpp()),
	rust: () => import('@codemirror/lang-rust').then((m) => m.rust()),
	go: () => import('@codemirror/lang-go').then((m) => m.go()),
	csharp: () => import('@codemirror/legacy-modes/mode/clike').then((m) => legacy(m.csharp)),
	kotlin: () => import('@codemirror/legacy-modes/mode/clike').then((m) => legacy(m.kotlin)),
	scala: () => import('@codemirror/legacy-modes/mode/clike').then((m) => legacy(m.scala)),
	objectivec: () => import('@codemirror/legacy-modes/mode/clike').then((m) => legacy(m.objectiveC)),
	dart: () => import('@codemirror/legacy-modes/mode/clike').then((m) => legacy(m.dart)),
	shell: () => import('@codemirror/legacy-modes/mode/shell').then((m) => legacy(m.shell)),
	powershell: () => import('@codemirror/legacy-modes/mode/powershell').then((m) => legacy(m.powerShell)),
	ruby: () => import('@codemirror/legacy-modes/mode/ruby').then((m) => legacy(m.ruby)),
	perl: () => import('@codemirror/legacy-modes/mode/perl').then((m) => legacy(m.perl)),
	lua: () => import('@codemirror/legacy-modes/mode/lua').then((m) => legacy(m.lua)),
	swift: () => import('@codemirror/legacy-modes/mode/swift').then((m) => legacy(m.swift)),
	r: () => import('@codemirror/legacy-modes/mode/r').then((m) => legacy(m.r)),
	toml: () => import('@codemirror/legacy-modes/mode/toml').then((m) => legacy(m.toml)),
	properties: () => import('@codemirror/legacy-modes/mode/properties').then((m) => legacy(m.properties)),
	dockerfile: () => import('@codemirror/legacy-modes/mode/dockerfile').then((m) => legacy(m.dockerFile)),
	nginx: () => import('@codemirror/legacy-modes/mode/nginx').then((m) => legacy(m.nginx)),
	diff: () => import('@codemirror/legacy-modes/mode/diff').then((m) => legacy(m.diff)),
	cmake: () => import('@codemirror/legacy-modes/mode/cmake').then((m) => legacy(m.cmake)),
	groovy: () => import('@codemirror/legacy-modes/mode/groovy').then((m) => legacy(m.groovy)),
	haskell: () => import('@codemirror/legacy-modes/mode/haskell').then((m) => legacy(m.haskell)),
	protobuf: () => import('@codemirror/legacy-modes/mode/protobuf').then((m) => legacy(m.protobuf)),
};

export function loadLanguage(id: LanguageId): Promise<Extension> {
	return LOADERS[id]();
}
