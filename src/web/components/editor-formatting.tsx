import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Menu } from '@base-ui/react/menu';
import { Toolbar } from '@base-ui/react/toolbar';
import type { Editor } from '@tiptap/core';
import { useEditorState } from '@tiptap/react';
import { BubbleMenu } from '@tiptap/react/menus';
import type { FormattingCommand, FormattingControls } from './formatting';
import {
  Bold,
  Check,
  ChevronDown,
  Italic,
  Link2,
  List,
  ListOrdered,
  Underline,
} from '../ui/common-icons';
import { formatSelectedText } from '../lib/editor-formatting';
import { EditorLink } from './editor-link';
import { Tooltip } from '../ui/tooltip';
import { useUnmountOnClose } from '../ui/unmount-on-close';
import { isPrimaryModifier, shortcutLabel } from '../lib/navigation';
import './editor-formatting.css';

const styles = [
  ['paragraph', 'format.paragraph', 'T'],
  ['heading1', 'format.heading1', 'H₁'],
  ['heading2', 'format.heading2', 'H₂'],
  ['heading3', 'format.heading3', 'H₃'],
  ['orderedList', 'format.orderedList', ListOrdered],
  ['bulletList', 'format.bulletList', List],
] as const;

function activeBlock(editor: Editor) {
  if (editor.isActive('bulletList')) return 'bulletList';
  if (editor.isActive('orderedList')) return 'orderedList';
  for (const level of [1, 2, 3])
    if (editor.isActive('heading', { level })) return `heading${level}`;
  return editor.isActive('paragraph') && !editor.isActive('taskList') ? 'paragraph' : 'other';
}

export function FormattingMenu({
  editor,
  active,
  controls,
  underlineShortcut,
}: {
  editor: Editor;
  active: boolean;
  controls: FormattingControls;
  underlineShortcut: boolean;
}) {
  const { t } = useTranslation('common');
  const id = useId();
  const pluginKey = `formatting-${id}`;
  const [panel, setPanel] = useState<'styles' | 'link' | null>(null);
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const toolbar = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const styleMenu = useUnmountOnClose(panel === 'styles');
  const actions = useRef({
    open: (_command: FormattingCommand) => {},
    escape: () => {},
  });
  const state = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      block: activeBlock(current),
      bold: current.isActive('bold'),
      italic: current.isActive('italic'),
      underline: current.isActive('underline'),
      link: current.isActive('link'),
    }),
  });
  const options = useMemo(
    () => ({
      placement: 'top' as const,
      strategy: 'fixed' as const,
      offset: 9,
      flip: { padding: 12 },
      shift: { padding: 12 },
      scrollTarget: editor.view.dom,
      onHide: () => setPanel(null),
    }),
    [editor],
  );
  const appendTo = useCallback(
    () =>
      editor.view.dom.closest<HTMLElement>('[role="dialog"],[role="alertdialog"]') ?? document.body,
    [editor],
  );
  const shouldShow = useCallback(
    ({ element }: { element: HTMLElement }) => {
      const { doc, selection } = editor.state;
      return (
        active &&
        editor.isEditable &&
        !controls.dismissed &&
        !selection.empty &&
        !!doc.textBetween(selection.from, selection.to).trim() &&
        (editor.isFocused || element.contains(document.activeElement))
      );
    },
    [active, controls, editor],
  );

  function reveal() {
    editor.view.dispatch(editor.state.tr.setMeta(pluginKey, 'show'));
    editor.view.dispatch(editor.state.tr.setMeta(pluginKey, 'updatePosition'));
  }
  function menuVisible() {
    return toolbar.current?.isConnected && toolbar.current.style.visibility === 'visible';
  }
  function closePanel() {
    setPanel(null);
    editor.view.focus();
  }
  function dismiss() {
    controls.dismissed = true;
    setPanel(null);
    editor.view.focus();
    editor.view.dispatch(editor.state.tr.setMeta(pluginKey, 'hide'));
  }
  function openLink() {
    controls.dismissed = false;
    reveal();
    setPanel('link');
  }
  function applyStyle(value: (typeof styles)[number][0]) {
    if (state.block !== value) {
      let chain = editor.chain().focus();
      if (value === 'bulletList') chain.toggleBulletList().run();
      else if (value === 'orderedList') chain.toggleOrderedList().run();
      else {
        if (editor.isActive('bulletList')) chain = chain.toggleBulletList();
        else if (editor.isActive('orderedList')) chain = chain.toggleOrderedList();
        else if (editor.isActive('taskList')) chain = chain.toggleTaskList();
        chain
          .command(
            value === 'paragraph'
              ? formatSelectedText('paragraph')
              : formatSelectedText('heading', { level: Number(value.at(-1)) }),
          )
          .run();
      }
    }
    closePanel();
  }
  actions.current.open = (command) => {
    if (command === 'link') openLink();
    else {
      reveal();
      toolbar.current?.querySelector('button')?.focus();
    }
  };
  actions.current.escape = () => {
    panel ? closePanel() : dismiss();
  };

  useEffect(() => {
    controls.open = (command) => actions.current.open(command);
    if (controls.focusPending && editor.isFocused && !editor.state.selection.empty)
      controls.open('focus');
    controls.focusPending = false;
    const reposition = (event: Event) => {
      if (event.target !== editor.view.dom && menuVisible())
        editor.view.dispatch(editor.state.tr.setMeta(pluginKey, 'updatePosition'));
    };
    const outside = (event: Event) => {
      if (
        menuVisible() &&
        event.target instanceof Node &&
        !editor.view.dom.contains(event.target) &&
        !toolbar.current?.contains(event.target)
      )
        editor.view.dispatch(editor.state.tr.setMeta(pluginKey, 'hide'));
    };
    const escape = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        menuVisible() &&
        event.target instanceof Node &&
        (editor.view.dom.contains(event.target) || toolbar.current?.contains(event.target))
      ) {
        event.preventDefault();
        event.stopPropagation();
        actions.current.escape();
      }
    };
    window.addEventListener('keydown', escape, true);
    document.addEventListener('scroll', reposition, true);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    return () => {
      controls.open = undefined;
      window.removeEventListener('keydown', escape, true);
      document.removeEventListener('scroll', reposition, true);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
    };
  }, [controls, editor, pluginKey]);
  useEffect(() => {
    if (!active) editor.view.dispatch(editor.state.tr.setMeta(pluginKey, 'hide'));
  }, [active, editor, pluginKey]);
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (editor.isDestroyed) return;
      const element = toolbar.current;
      if (
        element &&
        !element.isConnected &&
        element.style.visibility === 'visible' &&
        shouldShow({ element })
      )
        appendTo().appendChild(element);
      editor.view.dispatch(editor.state.tr.setMeta(pluginKey, 'updatePosition'));
    });
    return () => cancelAnimationFrame(frame);
  }, [panel, editor, pluginKey, appendTo, shouldShow]);

  function menuKeyDown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (
      !(event.target instanceof HTMLInputElement) &&
      isPrimaryModifier(event) &&
      !event.altKey &&
      !event.shiftKey
    ) {
      const command = { b: 'toggleBold', i: 'toggleItalic', u: 'toggleUnderline' }[
        event.key.toLowerCase()
      ] as 'toggleBold' | 'toggleItalic' | 'toggleUnderline' | undefined;
      if (command) {
        event.preventDefault();
        event.stopPropagation();
        editor.chain().focus()[command]().run();
        return;
      }
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      panel ? closePanel() : dismiss();
    } else if (event.key === 'Tab') {
      const controls = [
        ...(toolbar.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input') ?? []),
      ];
      if (
        panel !== 'link' ||
        document.activeElement === (event.shiftKey ? controls[0] : controls.at(-1))
      ) {
        event.preventDefault();
        closePanel();
      }
    } else if (panel === 'styles' && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key))
      setKeyboardFocus(true);
  }
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  return (
    <BubbleMenu
      editor={editor}
      pluginKey={pluginKey}
      ref={toolbar}
      appendTo={appendTo}
      shouldShow={shouldShow}
      updateDelay={300}
      options={options}
      className="editor-formatting"
      onKeyDown={(event) => menuKeyDown(event.nativeEvent ?? event)}
    >
      {panel === 'link' ? (
        <EditorLink editor={editor} closePanel={closePanel} />
      ) : (
        <Toolbar.Root
          ref={bar}
          className="editor-format-bar"
          aria-label={t('format.formattingAria')}
        >
          <Tooltip content={t('format.link')} shortcut={shortcutLabel('k', mac)}>
            <Toolbar.Button
              className="editor-format-tool"
              aria-label={t('format.link')}
              aria-pressed={state.link}
              onMouseDown={(event) => event.preventDefault()}
              onClick={openLink}
            >
              <Link2 size={17} />
            </Toolbar.Button>
          </Tooltip>
          {(
            [
              ['bold', t('format.bold'), 'B', Bold, 'toggleBold'],
              ['italic', t('format.italic'), 'I', Italic, 'toggleItalic'],
              ['underline', t('format.underline'), 'U', Underline, 'toggleUnderline'],
            ] as const
          ).map(([mark, label, key, Icon, command]) => (
            <Tooltip
              key={mark}
              content={label}
              shortcut={
                mark === 'underline' && !underlineShortcut ? undefined : shortcutLabel(key, mac)
              }
            >
              <Toolbar.Button
                className="editor-format-tool"
                aria-label={label}
                aria-pressed={state[mark]}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => editor.chain().focus()[command]().run()}
              >
                <Icon size={17} />
              </Toolbar.Button>
            </Tooltip>
          ))}
          <Toolbar.Separator className="editor-format-separator" />
          <Menu.Root
            open={panel === 'styles'}
            modal={false}
            actionsRef={styleMenu}
            onOpenChange={(next, details) => {
              if (next) {
                setKeyboardFocus(
                  details.event instanceof KeyboardEvent ||
                    (details.event instanceof MouseEvent && details.event.detail === 0),
                );
                setPanel('styles');
              } else if (details.reason === 'outside-press' || details.reason === 'focus-out')
                setPanel(null);
              else closePanel();
            }}
            onOpenChangeComplete={(next) => {
              if (next)
                toolbar.current
                  ?.querySelector<HTMLElement>('.editor-style-menu [aria-checked="true"]')
                  ?.focus();
            }}
          >
            <Toolbar.Button
              render={<Menu.Trigger />}
              className="editor-style-trigger"
              aria-label={t('format.textStyle')}
              onMouseDown={(event) => event.preventDefault()}
            >
              {t(styles.find(([value]) => value === state.block)?.[1] ?? 'format.paragraph')}
              <ChevronDown size={13} />
            </Toolbar.Button>
            <Menu.Portal container={toolbar}>
              <Menu.Positioner anchor={bar} side="top" align="end" sideOffset={6}>
                <Menu.Popup
                  aria-label={t('format.textStyle')}
                  className="editor-style-menu"
                  data-keyboard-focus={keyboardFocus}
                  finalFocus={false}
                  onPointerMove={() => setKeyboardFocus(false)}
                >
                  <Menu.RadioGroup value={state.block}>
                    {styles.map(([value, label, Icon]) => (
                      <Menu.RadioItem
                        key={value}
                        value={value}
                        nativeButton
                        render={<button type="button" />}
                        onClick={() => applyStyle(value)}
                      >
                        <span className="editor-style-icon">
                          {typeof Icon === 'string' ? Icon : <Icon size={17} />}
                        </span>
                        <span>{t(label)}</span>
                        {state.block === value && <Check size={14} />}
                      </Menu.RadioItem>
                    ))}
                  </Menu.RadioGroup>
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
        </Toolbar.Root>
      )}
    </BubbleMenu>
  );
}
