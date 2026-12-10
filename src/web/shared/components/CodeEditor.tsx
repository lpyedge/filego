import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { Annotation, Compartment, EditorState, Transaction } from '@codemirror/state';
import {
	EditorView,
	drawSelection,
	highlightActiveLine,
	highlightActiveLineGutter,
	highlightSpecialChars,
	keymap,
	lineNumbers,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import {
	bracketMatching,
	defaultHighlightStyle,
	foldGutter,
	foldKeymap,
	indentOnInput,
	indentUnit,
	syntaxHighlighting,
} from '@codemirror/language';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { loadLanguage } from '@/lib/code-language';
import type { LanguageId } from '@/lib/file-kind';

export interface CodeEditorHandle {
	/** The document with "\n" line breaks; the caller restores the file's own line ending */
	getText: () => string;
	focus: () => void;
	/**
	 * Replaces the whole document without destroying the editor (no remount, no scroll
	 * jump, no undo entry): used when a preview pages in more bytes. Not an edit, so it
	 * never marks the document dirty.
	 */
	replaceText: (text: string) => void;
}

// Marks transactions that stream preview bytes in, so the dirty tracker ignores them.
const appendAnnotation = Annotation.define<boolean>();

interface CodeEditorProps {
	text: string;
	language: LanguageId | null;
	readOnly: boolean;
	wrap: boolean;
	/** the string one indentation level inserts */
	indent: string;
	label: string;
	onDirty: (dirty: boolean) => void;
	onCursor: (line: number, column: number) => void;
	onSave: () => void;
}

// Light, quiet chrome that sits in the dialog's gray palette; syntax colours come from CodeMirror's default highlight style
const theme = EditorView.theme({
	'&': { fontSize: '12px', backgroundColor: '#ffffff', color: '#111827', maxHeight: 'min(60dvh, 36rem)', minHeight: '12rem' },
	'&.cm-focused': { outline: '2px solid #3b82f6', outlineOffset: '-2px' },
	'.cm-scroller': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace', lineHeight: '1.55' },
	'.cm-gutters': { backgroundColor: '#f9fafb', color: '#6b7280', borderRight: '1px solid #e5e7eb' },
	'.cm-activeLine': { backgroundColor: '#f3f4f6' },
	'.cm-activeLineGutter': { backgroundColor: '#e5e7eb', color: '#111827' },
	'.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: '#bfdbfe !important' },
});

// One editor serves both the read-only preview and edit mode, so line numbers, indentation and colours never jump between them
export const CodeEditor = forwardRef<CodeEditorHandle, CodeEditorProps>(function CodeEditor(
	{ text, language, readOnly, wrap, indent, label, onDirty, onCursor, onSave },
	ref,
) {
	const host = useRef<HTMLDivElement>(null);
	const view = useRef<EditorView | null>(null);
	const callbacks = useRef({ onDirty, onCursor, onSave });
	callbacks.current = { onDirty, onCursor, onSave };
	const compartments = useRef({
		language: new Compartment(),
		editable: new Compartment(),
		wrap: new Compartment(),
		indent: new Compartment(),
	});

	useImperativeHandle(ref, () => ({
		getText: () => view.current?.state.doc.toString() ?? '',
		focus: () => view.current?.focus(),
		replaceText: (text: string) => {
			const current = view.current;
			if (!current) return;
			current.dispatch({
				changes: { from: 0, to: current.state.doc.length, insert: text },
				annotations: [appendAnnotation.of(true), Transaction.addToHistory.of(false)],
			});
		},
	}));

	useEffect(() => {
		const c = compartments.current;
		const editor = new EditorView({
			parent: host.current as HTMLElement,
			state: EditorState.create({
				doc: text,
				extensions: [
					lineNumbers(),
					highlightActiveLineGutter(),
					highlightSpecialChars(),
					history(),
					foldGutter(),
					drawSelection(),
					indentOnInput(),
					syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
					bracketMatching(),
					highlightActiveLine(),
					highlightSelectionMatches(),
					keymap.of([
						{
							key: 'Mod-s',
							preventDefault: true,
							run: () => {
								callbacks.current.onSave();
								return true;
							},
						},
						indentWithTab,
						...defaultKeymap,
						...historyKeymap,
						...searchKeymap,
						...foldKeymap,
					]),
					theme,
					c.language.of([]),
					c.editable.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
					c.wrap.of(wrap ? EditorView.lineWrapping : []),
					c.indent.of(indentUnit.of(indent)),
					EditorView.contentAttributes.of({ 'aria-label': label }),
					EditorView.updateListener.of((update) => {
						if (update.docChanged && !update.transactions.some((tr) => tr.annotation(appendAnnotation))) {
							callbacks.current.onDirty(true);
						}
						if (update.selectionSet || update.docChanged) {
							const head = update.state.selection.main.head;
							const line = update.state.doc.lineAt(head);
							callbacks.current.onCursor(line.number, head - line.from + 1);
						}
					}),
				],
			}),
		});
		view.current = editor;
		return () => {
			editor.destroy();
			view.current = null;
		};
		// The editor is created once per mounted document; later prop changes reconfigure it below
	}, [text]);

	useEffect(() => {
		view.current?.dispatch({
			effects: compartments.current.editable.reconfigure([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
		});
		if (!readOnly) view.current?.focus();
	}, [readOnly]);

	useEffect(() => {
		view.current?.dispatch({ effects: compartments.current.wrap.reconfigure(wrap ? EditorView.lineWrapping : []) });
	}, [wrap]);

	useEffect(() => {
		view.current?.dispatch({ effects: compartments.current.indent.reconfigure(indentUnit.of(indent)) });
	}, [indent]);

	useEffect(() => {
		let current = true;
		if (!language) {
			view.current?.dispatch({ effects: compartments.current.language.reconfigure([]) });
			return;
		}
		void loadLanguage(language)
			.then((extension) => {
				if (current) view.current?.dispatch({ effects: compartments.current.language.reconfigure(extension) });
			})
			.catch(() => undefined); // a chunk that fails to load leaves the text plain
		return () => {
			current = false;
		};
	}, [language, text]);

	return <div ref={host} className="overflow-hidden rounded-md border border-gray-300" />;
});
