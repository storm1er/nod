import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Task } from '../../shared/contracts';
import { errorMessage } from '../lib/api';
import { desktopSettingsAvailable } from '../lib/desktop';
import { isEditingTarget, isPrimaryModifier, shortcutLabel } from '../lib/navigation';
import type { Bot } from '../lib/bots';
import type { ImagePreview } from './attachment-images';
import { Button, Dialog, DialogContent, DialogTitle, Notice, SearchField } from '../ui/ui';
import { Search } from '../ui/common-icons';
import './chat-tools.css';

export interface SearchItems {
  files: ImagePreview[];
  tasks?: Task[];
  bots?: Bot[];
  botId?: string;
}

export function ChatTools({ enabled = true, ...items }: SearchItems & { enabled?: boolean }) {
  const { t } = useTranslation('common');
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const desktop = desktopSettingsAvailable();
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  const input = useRef<HTMLInputElement>(null);
  const [mode, setMode] = useState<'find' | 'commands'>('find');
  const [opened, setOpened] = useState(false);
  const [query, setQuery] = useState('');
  const [ChatSearch, setChatSearch] = useState<typeof import('./chat-search').default>();
  const [failure, setFailure] = useState('');
  const [composing, setComposing] = useState(false);
  const selection = useRef<[number, number, 'forward' | 'backward' | 'none'] | null>(null);
  const pendingInput = useCallback((element: HTMLInputElement | null) => {
    input.current = element;
    if (!element) return;
    return () => {
      if (element === document.activeElement)
        selection.current = [
          element.selectionStart ?? 0,
          element.selectionEnd ?? 0,
          element.selectionDirection ?? 'none',
        ];
      input.current = null;
    };
  }, []);
  useEffect(() => {
    if (!opened || ChatSearch) return;
    let active = true;
    void import('./chat-search').then(
      (module) => {
        if (active) setChatSearch(() => module.default);
      },
      (cause) => {
        if (active) setFailure(errorMessage(cause));
      },
    );
    return () => {
      active = false;
    };
  }, [opened, ChatSearch]);
  useLayoutEffect(() => {
    if (!opened || !ChatSearch || composing || !selection.current || !input.current) return;
    input.current.focus({ preventScroll: true });
    input.current.setSelectionRange(...selection.current);
    selection.current = null;
  }, [opened, ChatSearch, composing]);
  const previousFocus = useRef<HTMLElement | null>(null);
  const pendingAction = useRef<(() => void) | null>(null);
  function open(mode: 'find' | 'commands') {
    previousFocus.current = document.activeElement as HTMLElement | null;
    pendingAction.current = null;
    selection.current = null;
    setComposing(false);
    setFailure('');
    setQuery('');
    setMode(mode);
    setOpened(true);
  }
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (
        !isPrimaryModifier(event) ||
        event.altKey ||
        event.shiftKey ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.repeat ||
        event.defaultPrevented ||
        isEditingTarget(event.target)
      )
        return;
      if (
        !enabledRef.current ||
        document.querySelector('[role="dialog"],[role="alertdialog"],dialog[open]')
      )
        return;
      if (
        event.key.toLowerCase() === 'k' ||
        (desktopSettingsAvailable() && event.key.toLowerCase() === 'f')
      ) {
        event.preventDefault();
        open(event.key.toLowerCase() === 'f' ? 'find' : 'commands');
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  const field = {
    'aria-label': mode === 'find' ? t('chatTools.searchMessages') : t('chatTools.searchCommands'),
    autoComplete: 'off',
    spellCheck: false,
    placeholder: mode === 'find' ? t('chatTools.searchMessages') : t('chatTools.goToPage'),
    maxLength: 200,
  };
  return (
    <>
      <span className="chat-tools">
        <Button
          variant="ghost"
          size="icon"
          aria-label={t('chatTools.searchChat')}
          title={t('chatTools.searchChat')}
          shortcut={desktop ? shortcutLabel('f', mac) : undefined}
          aria-keyshortcuts={desktop ? `${mac ? 'Meta' : 'Control'}+F` : undefined}
          onClick={() => open('find')}
        >
          <Search size={16} />
        </Button>
      </span>
      <Dialog
        open={opened}
        onOpenChange={setOpened}
        onOpenChangeComplete={(next) => {
          if (next) return;
          const action = pendingAction.current;
          pendingAction.current = null;
          if (action) action();
          else if (previousFocus.current?.isConnected)
            previousFocus.current.focus({ preventScroll: true });
        }}
      >
        <DialogContent
          className="chat-search-dialog"
          data-analytics-private
          initialFocus={input}
          finalFocus={false}
        >
          <DialogTitle>
            {mode === 'find' ? t('chatTools.searchChat') : t('common:commands')}
          </DialogTitle>
          {failure && <Notice>{failure}</Notice>}
          {!ChatSearch || composing ? (
            <SearchField
              {...field}
              inputRef={pendingInput}
              value={query}
              onClear={() => {
                setQuery('');
                input.current?.focus();
              }}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => setComposing(false)}
              onChange={(event) => setQuery(event.target.value)}
            />
          ) : (
            <ChatSearch
              {...items}
              input={input}
              field={field}
              mode={mode}
              opened={opened}
              query={query}
              setQuery={setQuery}
              onChoose={(action) => {
                pendingAction.current = action;
                setOpened(false);
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
