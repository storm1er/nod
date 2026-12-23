import { Extension, InputRule, Mark, Editor, Node, type JSONContent } from '@tiptap/core';
import i18n from './i18n';
import StarterKit from '@tiptap/starter-kit';
import Underline from '@tiptap/extension-underline';
import Placeholder from '@tiptap/extension-placeholder';
import { TableKit } from '@tiptap/extension-table';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import { Fragment, Slice } from '@tiptap/pm/model';
import { AllSelection, Plugin, TextSelection } from '@tiptap/pm/state';
import { safeMessageLink } from './safe-link';

const touchKeyboardQuery = '(hover: none) and (pointer: coarse)';

export function touchKeyboard() {
  return typeof window !== 'undefined' && window.matchMedia?.(touchKeyboardQuery).matches === true;
}

export function subscribeTouchKeyboard(change: () => void) {
  const query = typeof window === 'undefined' ? undefined : window.matchMedia?.(touchKeyboardQuery);
  query?.addEventListener('change', change);
  return () => query?.removeEventListener('change', change);
}

export function clipboardFiles(clipboard: DataTransfer): File[] {
  const files = Array.from(clipboard.files ?? []);
  if (files.length) return files;
  return Array.from(clipboard.items ?? [])
    .filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}

function plainTextPasteSlice(editor: Editor, value: string) {
  const { schema } = editor;
  const raw = schema.marks.rawPaste.create();
  const content = value
    .split('\n')
    .flatMap((line, index) => [
      ...(index ? [schema.nodes.hardBreak.create(null, null, [raw])] : []),
      ...(line ? [schema.text(line, [raw])] : []),
    ]);
  return new Slice(Fragment.from(schema.nodes.paragraph.create(null, content)), 1, 1);
}

function linkPastedUrl(editor: Editor, value: string) {
  const url = value.trim();
  if (!/^https?:\/\//i.test(url) || /\p{White_Space}/u.test(url)) return false;
  const { selection: current, doc, schema } = editor.state;
  const selection =
    current instanceof AllSelection ? TextSelection.between(current.$from, current.$to) : current;
  if (
    !(selection instanceof TextSelection) ||
    selection.empty ||
    !selection.$from.sameParent(selection.$to) ||
    selection.$from.parent.type.spec.code ||
    !doc.textBetween(selection.from, selection.to).trim() ||
    doc.rangeHasMark(selection.from, selection.to, schema.marks.code)
  )
    return false;
  const link = safeMessageLink(url, window.location.origin);
  if (!link) return false;
  const chain = editor.chain();
  if (selection !== current) chain.setTextSelection({ from: selection.from, to: selection.to });
  return chain.unsetMark('rawPaste').setLink({ href: link.href }).run();
}

export function createComposerExtensions(callbacks: {
  submit(): void;
  upload(files: File[]): void;
  mode?: 'chat' | 'feedback';
  placeholder?: string | (() => string);
}) {
  return [
    Node.create({
      name: 'botMention',
      group: 'inline',
      inline: true,
      atom: true,
      selectable: false,
      addAttributes() {
        return { botId: { default: null }, name: { default: '' } };
      },
      renderHTML({ node }) {
        return ['span', { class: 'bot-mention' }, `@${node.attrs.name}`];
      },
      renderText({ node }) {
        return `@${node.attrs.name}`;
      },
    }),
    StarterKit.configure({
      underline: false,
      link: {
        openOnClick: false,
        isAllowedUri: (url) => Boolean(safeMessageLink(url, window.location.origin)),
      },
    }),
    Mark.create({
      name: 'rawPaste',
      inclusive: false,
      excludes: 'link',
      parseHTML() {
        return [{ tag: 'span[data-raw-paste]' }];
      },
      renderHTML() {
        return ['span', { 'data-raw-paste': '' }, 0];
      },
    }),
    Underline,
    TableKit.configure({ table: { resizable: false } }),
    TaskList,
    TaskItem.configure({ nested: true }),
    Placeholder.configure({
      placeholder: callbacks.placeholder ?? i18n.t('composer.placeholder', { name: 'Nod' }),
    }),
    Extension.create({
      name: 'chatInput',
      priority: 1000,
      addInputRules() {
        return [
          new InputRule({
            find: /(?<=\n)[\t ]*(?:[-+*]|(\d+)\.)\s$/,
            handler: ({ state, range, match, chain }) => {
              const $start = state.doc.resolve(range.from);
              if (
                $start.parent.type.name !== 'paragraph' ||
                $start.nodeBefore?.type.name !== 'hardBreak'
              )
                return null;
              const marks = state.storedMarks || state.selection.$from.marks();
              return chain()
                .deleteRange({ from: range.from - 1, to: range.to })
                .setTextSelection(range.from - 1)
                .splitBlock()
                .wrapInList(
                  match[1] ? 'orderedList' : 'bulletList',
                  match[1] ? { start: Number(match[1]) } : undefined,
                )
                .command(({ tr }) => {
                  tr.ensureMarks(marks);
                  return true;
                })
                .run()
                ? undefined
                : null;
            },
          }),
        ];
      },
      addProseMirrorPlugins() {
        const editor = this.editor;
        return [
          new Plugin({
            props: {
              handleKeyDown(view, event) {
                if (
                  event.key !== 'Enter' ||
                  event.isComposing ||
                  view.composing ||
                  event.keyCode === 229
                )
                  return false;
                if (
                  event.shiftKey ||
                  event.altKey ||
                  (callbacks.mode !== 'feedback' &&
                    touchKeyboard() &&
                    !event.metaKey &&
                    !event.ctrlKey)
                ) {
                  if (event.metaKey || event.ctrlKey) return false;
                  const { $from, empty } = view.state.selection;
                  const item = $from.depth > 0 ? $from.node(-1).type.name : undefined;
                  if (item === 'listItem' || item === 'taskItem')
                    return (
                      editor.commands.splitListItem(item) ||
                      (empty &&
                        $from.parent.content.size === 0 &&
                        editor.commands.liftListItem(item))
                    );
                  if ($from.parent.type.name === 'heading')
                    return editor.chain().splitBlock().setParagraph().run();
                  return editor.commands.setHardBreak();
                }
                if (callbacks.mode === 'feedback' && !event.metaKey && !event.ctrlKey) return false;
                event.preventDefault();
                callbacks.submit();
                return true;
              },
              handlePaste(view, event) {
                const clipboard = event.clipboardData;
                if (!clipboard) return false;
                const files = clipboardFiles(clipboard);
                const text = clipboard.getData('text/plain');
                if (!files.length && !text) return false;
                event.preventDefault();
                if (files.length) callbacks.upload(files);
                if (text) {
                  const value = text.replace(/\r\n?/g, '\n');
                  if (
                    callbacks.mode !== 'feedback' &&
                    !files.length &&
                    linkPastedUrl(editor, value)
                  )
                    return true;
                  const { tr, selection } = view.state;
                  const code = Boolean(selection.$from.parent.type.spec.code);
                  if (code) tr.insertText(value);
                  else tr.replaceSelection(plainTextPasteSlice(editor, value));
                  tr.scrollIntoView().setMeta('paste', true);
                  if (code) tr.setMeta('uiEvent', 'paste');
                  view.dispatch(tr);
                }
                return true;
              },
            },
          }),
        ];
      },
    }),
  ];
}

export type ComposerActions = {
  submit(): void;
  upload(files: File[]): void;
  placeholder(): string;
};

export function createChatEditor(name: string, content: JSONContent, actions: ComposerActions) {
  return new Editor({
    extensions: createComposerExtensions({
      submit: () => actions.submit(),
      upload: (files) => actions.upload(files),
      placeholder: () => actions.placeholder(),
    }),
    content,
    textDirection: 'auto',
    editorProps: {
      attributes: {
        role: 'textbox',
        'aria-label': `Message ${name}`,
        'aria-multiline': 'true',
        'aria-describedby': 'composer-keyboard-hint',
        class: 'composer-editor message-text',
      },
    },
  });
}
