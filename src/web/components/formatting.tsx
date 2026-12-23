import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Editor } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { errorMessage } from '../lib/api';
import { isPrimaryModifier } from '../lib/navigation';
import { Popover } from '@base-ui/react/popover';
import { PopoverPositioner, PopoverRoot, Notice } from '../ui/ui';
import { EditorLink } from './editor-link';

export type FormattingCommand = 'link' | 'focus';

export interface FormattingControls {
  dismissed: boolean;
  focusPending?: boolean;
  open?(command: FormattingCommand): void;
}

export function EditorFormatting({
  editor,
  active = true,
  underlineShortcut = true,
}: {
  editor: Editor | null;
  active?: boolean;
  underlineShortcut?: boolean;
}) {
  const { t } = useTranslation('common');
  const controls = useRef<FormattingControls>({ dismissed: false }).current;
  const [Menu, setMenu] = useState<typeof import('./editor-formatting').FormattingMenu>();
  const [failure, setFailure] = useState('');
  const [link, setLink] = useState(false);
  useEffect(() => {
    if (!editor || !active || editor.isDestroyed) return;
    let mounted = true;
    let loading = false;
    let failed = false;
    const cancel = () => {
      controls.focusPending = false;
    };
    const selected = () => {
      const { doc, selection } = editor.state;
      return !selection.empty && Boolean(doc.textBetween(selection.from, selection.to).trim());
    };
    const select = () => {
      cancel();
      controls.dismissed = false;
      if (controls.open || loading || failed || !selected()) return;
      loading = true;
      void import('./editor-formatting').then(
        (module) => {
          if (mounted) setMenu(() => module.FormattingMenu);
        },
        (cause) => {
          if (!mounted) return;
          cancel();
          failed = true;
          setFailure(errorMessage(cause));
        },
      );
    };
    const key = new PluginKey('formatting-keys');
    editor.registerPlugin(
      new Plugin({
        key,
        props: {
          handleKeyDown(view, event) {
            if (
              !editor.isEditable ||
              event.defaultPrevented ||
              event.isComposing ||
              view.composing ||
              event.keyCode === 229
            )
              return false;
            if (event.key === 'Escape' && !controls.open) {
              const handled = controls.focusPending;
              cancel();
              controls.dismissed = true;
              if (handled) event.stopPropagation();
              return handled;
            }
            if (event.altKey || event.shiftKey) return false;
            let command: FormattingCommand;
            if (
              (isPrimaryModifier(event) && event.key.toLowerCase() === 'k') ||
              (controls.focusPending && (event.key === 'Enter' || event.key === ' '))
            )
              command = 'link';
            else if (
              event.key === 'Tab' &&
              !event.ctrlKey &&
              !event.metaKey &&
              !controls.dismissed &&
              !failed
            )
              command = 'focus';
            else return false;
            if (!selected()) return false;
            event.preventDefault();
            if (controls.open) controls.open(command);
            else if (command === 'link') {
              cancel();
              setLink(true);
            } else controls.focusPending = true;
            return true;
          },
        },
      }),
      (plugin, plugins) => [plugin, ...plugins],
    );
    editor.on('selectionUpdate', select);
    editor.on('blur', cancel);
    select();
    return () => {
      mounted = false;
      cancel();
      editor.off('selectionUpdate', select);
      editor.off('blur', cancel);
      if (!editor.isDestroyed) editor.unregisterPlugin(key);
    };
  }, [active, controls, editor]);
  if (link && editor && active)
    return (
      <PopoverRoot
        open
        onOpenChange={(open, details) => {
          if (open) return;
          setLink(false);
          if (details.reason === 'escape-key') {
            controls.dismissed = true;
            editor.view.focus();
          }
        }}
      >
        <Popover.Portal>
          <PopoverPositioner
            anchor={editor.view.dom}
            side="top"
            sideOffset={9}
            collisionPadding={12}
          >
            <Popover.Popup
              className="editor-formatting"
              initialFocus={false}
              finalFocus={false}
              aria-label={t('format.link')}
            >
              <EditorLink
                editor={editor}
                closePanel={() => {
                  setLink(false);
                  editor.view.focus();
                }}
              />
            </Popover.Popup>
          </PopoverPositioner>
        </Popover.Portal>
      </PopoverRoot>
    );
  if (failure)
    return (
      <Notice onDismiss={() => setFailure('')}>
        Could not load the formatting controls. {failure}
      </Notice>
    );
  return Menu && editor ? (
    <Menu
      editor={editor}
      active={active}
      controls={controls}
      underlineShortcut={underlineShortcut}
    />
  ) : null;
}
