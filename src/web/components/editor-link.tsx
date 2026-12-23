import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Editor } from '@tiptap/core';
import { safeMessageLink } from '../lib/message-links';
import { Check, Link2, Unlink, X } from '../ui/common-icons';
import './editor-link.css';
import './editor-formatting.css';

function linkHref(value: string) {
  const text = value.trim();
  if (!text) return null;
  return (
    safeMessageLink(
      text.startsWith('/') || /^[a-z][a-z\d+.-]*:/i.test(text) ? text : `https://${text}`,
      window.location.origin,
    )?.href ?? null
  );
}

export function EditorLink({ editor, closePanel }: { editor: Editor; closePanel(): void }) {
  const { t } = useTranslation('common');
  const id = useId();
  const [url, setUrl] = useState<string>(() => editor.getAttributes('link').href ?? '');
  const [linkError, setLinkError] = useState(false);
  const urlInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    urlInput.current?.focus();
  }, []);
  function applyLink() {
    const href = linkHref(url);
    if (!href) return setLinkError(true);
    editor.chain().focus().extendMarkRange('link').unsetMark('rawPaste').setLink({ href }).run();
    closePanel();
  }
  return (
    <div className="editor-link-panel">
      <Link2 size={16} />
      <input
        ref={urlInput}
        onKeyDown={(event) => {
          if (
            event.key !== 'Enter' ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey ||
            event.nativeEvent.isComposing ||
            event.nativeEvent.keyCode === 229
          )
            return;
          event.preventDefault();
          event.stopPropagation();
          applyLink();
        }}
        type="text"
        aria-label={t('link.url')}
        placeholder={t('link.placeholder')}
        value={url}
        onChange={(event) => {
          setUrl(event.target.value);
          setLinkError(false);
        }}
        aria-invalid={linkError}
        aria-describedby={linkError ? `${id}-link-error` : undefined}
      />
      {editor.isActive('link') && (
        <button
          type="button"
          className="editor-format-tool"
          aria-label={t('link.remove')}
          onClick={() => {
            editor.chain().focus().extendMarkRange('link').unsetLink().run();
            closePanel();
          }}
        >
          <Unlink size={16} />
        </button>
      )}
      <button
        type="button"
        className="editor-apply-link"
        aria-label={t('link.apply')}
        disabled={!url.trim()}
        onClick={applyLink}
      >
        <Check size={16} />
      </button>
      <button
        type="button"
        className="editor-format-tool"
        aria-label={t('link.cancel')}
        onClick={closePanel}
      >
        <X size={15} />
      </button>
      {linkError && (
        <div id={`${id}-link-error`} className="editor-link-error" role="alert">
          Enter a valid website link.
        </div>
      )}
    </div>
  );
}
