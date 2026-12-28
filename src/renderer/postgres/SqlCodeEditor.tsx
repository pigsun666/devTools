import { useEffect, useImperativeHandle, useRef, forwardRef, type MouseEvent } from 'react';
import { EditorState, Prec, RangeSetBuilder } from '@codemirror/state';
import { Decoration, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, placeholder as cmPlaceholder, drawSelection, rectangularSelection, type DecorationSet } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { PostgreSQL, sql as sqlLang } from '@codemirror/lang-sql';
import { autocompletion, completionKeymap, startCompletion, type Completion, type CompletionContext } from '@codemirror/autocomplete';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { tags } from '@lezer/highlight';
import { referencedRelations, sqlCompletion, type SuggestionColumn } from './sql';
import type { DbObject } from './types';

export interface SqlCodeEditorHandle {
  focus: () => void;
  getSelectionRange: () => { start: number; end: number };
  setSelectionRange: (start: number, end: number) => void;
}

interface Props {
  value: string;
  onChange: (value: string) => void;
  onSelectionChange?: (hasSelection: boolean, cursor: number) => void;
  onCursorContext?: (cursor: number) => void;
  onExecute: () => void;
  onFormat: () => void;
  onSave: () => void;
  onContextMenu: (event: MouseEvent<HTMLDivElement>) => void;
  objects: DbObject[];
  schemas: string[];
  schema?: string;
  columns?: SuggestionColumn[];
  errorPosition?: number;
  placeholder?: string;
}

const sqlHighlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.typeName, tags.bool], color: 'var(--sql-keyword)' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--sql-string)' },
  { tag: [tags.number, tags.integer, tags.float], color: 'var(--sql-number)' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: 'var(--sql-comment)', fontStyle: 'italic' },
  { tag: tags.punctuation, color: 'var(--fg-2)' },
  { tag: tags.operator, color: 'var(--fg-2)' },
]);

const editorTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--bg-2)',
    color: 'var(--fg-1)',
    fontSize: '13px',
    fontFamily: 'var(--mono)',
  },
  '&.cm-focused': {
    outline: 'none',
  },
  '.cm-scroller': {
    overflow: 'auto',
    fontFamily: 'var(--mono)',
    lineHeight: '1.65',
  },
  '.cm-content': {
    padding: '10px 0',
    caretColor: 'var(--accent-text)',
  },
  '.cm-line': {
    padding: '0 14px',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--bg-2)',
    color: 'var(--fg-3)',
    borderRight: '1px solid var(--line)',
    userSelect: 'none',
    minWidth: '38px',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    padding: '0 8px 0 6px',
    fontSize: '11px',
  },
  '.cm-activeLine': {
    backgroundColor: 'color-mix(in srgb, var(--bg-3) 65%, transparent)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'transparent',
    color: 'var(--fg-1)',
  },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': {
    backgroundColor: 'var(--editor-selection) !important',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--accent-text)',
    borderLeftWidth: '1.5px',
  },
  '.cm-matchingBracket': {
    backgroundColor: 'var(--accent-wash)',
    outline: '1px solid var(--accent-border)',
    borderRadius: '2px',
  },
  '.cm-selectionMatch': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 16%, transparent)',
    borderRadius: '2px',
  },
  '.cm-tooltip': {
    backgroundColor: 'var(--bg-3)',
    border: '1px solid var(--line-strong)',
    borderRadius: 'var(--r-md)',
    boxShadow: 'var(--shadow-menu)',
    color: 'var(--fg-1)',
    overflow: 'hidden',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': {
    fontFamily: 'var(--mono)',
    fontSize: '12px',
    maxHeight: '240px',
    minWidth: '280px',
    padding: '4px',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '4px 8px',
    borderRadius: 'var(--r-xs)',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': {
    backgroundColor: 'var(--bg-selected)',
    color: 'var(--fg-1)',
  },
  '.cm-completionLabel': {
    flex: '1',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  '.cm-completionDetail': {
    color: 'var(--fg-3)',
    fontStyle: 'normal',
    fontSize: '11px',
    marginLeft: '8px',
  },
  '.cm-completionMatchedText': {
    color: 'var(--accent-text)',
    textDecoration: 'none',
    fontWeight: '600',
  },
  '.cm-panels': {
    backgroundColor: 'var(--bg-1)',
    color: 'var(--fg-1)',
    borderTop: '1px solid var(--line)',
    borderBottom: '1px solid var(--line)',
  },
  '.cm-panel.cm-search': {
    padding: '6px 10px',
    display: 'flex',
    flexWrap: 'wrap',
    gap: '6px',
    alignItems: 'center',
    fontFamily: 'inherit',
    fontSize: '12px',
  },
  '.cm-panel.cm-search input, .cm-panel.cm-search button': {
    fontFamily: 'inherit',
    fontSize: '12px',
    borderRadius: 'var(--r-xs)',
  },
  '.cm-panel.cm-search input': {
    backgroundColor: 'var(--bg-2)',
    color: 'var(--fg-1)',
    border: '1px solid var(--line-strong)',
    padding: '3px 7px',
  },
  '.cm-panel.cm-search button': {
    backgroundColor: 'var(--bg-3)',
    color: 'var(--fg-1)',
    border: '1px solid var(--line-strong)',
    padding: '3px 8px',
    backgroundImage: 'none',
  },
  '.cm-error-line': {
    backgroundColor: 'var(--error-surface)',
    boxShadow: 'inset 2px 0 0 var(--danger)',
  },
});

const categoryTypeMap: Record<string, string> = {
  keyword: 'keyword',
  schema: 'namespace',
  relation: 'class',
  column: 'property',
  function: 'function',
};

export const SqlCodeEditor = forwardRef<SqlCodeEditorHandle, Props>(function SqlCodeEditor(
  {
    value,
    onChange,
    onSelectionChange,
    onCursorContext,
    onExecute,
    onFormat,
    onSave,
    onContextMenu,
    objects,
    schemas,
    schema,
    columns,
    errorPosition,
    placeholder = 'SELECT * FROM …',
  },
  ref,
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const callbacksRef = useRef({ onChange, onSelectionChange, onCursorContext, onExecute, onFormat, onSave });
  callbacksRef.current = { onChange, onSelectionChange, onCursorContext, onExecute, onFormat, onSave };

  const metaRef = useRef({ objects, schemas, schema, columns });
  metaRef.current = { objects, schemas, schema, columns };

  useImperativeHandle(ref, () => ({
    focus() {
      viewRef.current?.focus();
    },
    getSelectionRange() {
      const view = viewRef.current;
      if (!view) return { start: 0, end: 0 };
      const sel = view.state.selection.main;
      return { start: sel.from, end: sel.to };
    },
    setSelectionRange(start: number, end: number) {
      const view = viewRef.current;
      if (!view) return;
      const len = view.state.doc.length;
      view.dispatch({
        selection: {
          anchor: Math.max(0, Math.min(start, len)),
          head: Math.max(0, Math.min(end, len)),
        },
      });
    },
  }), []);

  useEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;

    const completionSource = (context: CompletionContext) => {
      const { objects: objs, schemas: schs, schema: curSchema, columns: cols } = metaRef.current;
      const doc = context.state.doc.toString();
      const refs = referencedRelations(doc, context.pos, objs, curSchema);
      const result = sqlCompletion(doc, context.pos, objs, schs, curSchema, context.explicit, refs, cols ?? []);
      if (!result) return null;
      const options: Completion[] = result.options.map(option => ({
        label: option.label,
        detail: [option.signature, option.detail].filter(Boolean).join(' · '),
        type: categoryTypeMap[option.category] ?? 'text',
        apply: (view, _completion, _from, _to) => {
          const isFn = option.category === 'function' && option.insert.endsWith('()');
          const end = result.start + option.insert.length;
          const anchor = isFn ? end - 1 : end;
          view.dispatch({
            changes: { from: result.start, to: result.end, insert: option.insert },
            selection: { anchor },
          });
          if (option.category === 'schema') {
            window.requestAnimationFrame(() => startCompletion(view));
          }
        },
      }));
      return {
        from: result.start,
        to: result.end,
        options,
        filter: false,
      };
    };

    const errorLineDeco = EditorView.decorations.of(view => {
      const pos = errorPositionRef.current;
      if (pos === undefined || pos <= 0 || pos > view.state.doc.length + 1) return Decoration.none;
      const clamped = Math.min(Math.max(0, pos - 1), view.state.doc.length);
      const line = view.state.doc.lineAt(clamped);
      const builder = new RangeSetBuilder<Decoration>();
      builder.add(line.from, line.from, Decoration.line({ class: 'cm-error-line' }));
      return builder.finish();
    });

    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        drawSelection(),
        rectangularSelection(),
        EditorState.allowMultipleSelections.of(true),
        bracketMatching(),
        highlightSelectionMatches(),
        search({ top: true }),
        sqlLang({ dialect: PostgreSQL }),
        syntaxHighlighting(sqlHighlightStyle),
        autocompletion({
          override: [completionSource],
          activateOnTyping: true,
          icons: true,
        }),
        cmPlaceholder(placeholder),
        EditorView.contentAttributes.of({ 'aria-label': 'SQL 编辑器' }),
        Prec.highest(keymap.of([
          { key: 'Mod-Enter', run: () => { callbacksRef.current.onExecute(); return true; } },
          { key: 'Mod-Shift-f', run: () => { callbacksRef.current.onFormat(); return true; } },
          { key: 'Mod-s', run: () => { callbacksRef.current.onSave(); return true; } },
          { key: 'Ctrl-Space', run: startCompletion },
        ])),
        keymap.of([
          ...completionKeymap,
          ...searchKeymap,
          ...historyKeymap,
          indentWithTab,
          ...defaultKeymap,
        ]),
        editorTheme,
        errorLineDeco,
        EditorView.updateListener.of(update => {
          if (update.docChanged) {
            callbacksRef.current.onChange(update.state.doc.toString());
          }
          if (update.selectionSet || update.docChanged) {
            const sel = update.state.selection.main;
            callbacksRef.current.onSelectionChange?.(!sel.empty, sel.head);
            callbacksRef.current.onCursorContext?.(sel.head);
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  const errorPositionRef = useRef<number | undefined>(errorPosition);
  errorPositionRef.current = errorPosition;

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== value) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
      });
    }
  }, [value]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    // Trigger decoration refresh when errorPosition updates
    view.dispatch({});
  }, [errorPosition]);

  return (
    <div
      className="pg-cm-editor"
      ref={containerRef}
      onContextMenu={onContextMenu}
    />
  );
});
