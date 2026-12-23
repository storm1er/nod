import type { Editor } from '@tiptap/core';
import { useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { createPortal } from 'react-dom';
import { ChatBots, type Bot } from '../lib/bots';
import { BotAvatar } from './bot-avatar';
import './bot-mentions.css';

export function MentionPicker({ editor }: { editor: Editor }) {
  const { t } = useTranslation('common');
  const bots = useContext(ChatBots);
  const [menu, setMenu] = useState<{
    items: Bot[];
    left: number;
    bottom: number;
    from: number;
    to: number;
    index: number;
  }>();
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    function update() {
      const { selection } = editor.state;
      const { $from } = selection;
      const before = $from.parent.textBetween(
        Math.max(0, $from.parentOffset - 64),
        $from.parentOffset,
        '\n',
        '\ufffc',
      );
      const match = /(?:^|\s|\()@([^@\n]{0,40})$/u.exec(before);
      if (!match || !selection.empty || editor.isActive('codeBlock') || editor.isActive('code'))
        return setMenu(undefined);
      const query = match[1].toLowerCase();
      const items = bots.filter((b) => `${b.name} ${b.job}`.toLowerCase().includes(query));
      if (!items.length) return setMenu(undefined);
      const to = $from.pos;
      const { left, top } = editor.view.coordsAtPos(to);
      setMenu({
        items,
        index: 0,
        from: to - match[1].length - 1,
        to,
        left: Math.max(12, Math.min(left, window.innerWidth - 312)),
        bottom: window.innerHeight - top + 8,
      });
    }
    const close = () => setMenu(undefined);
    update();
    editor.on('selectionUpdate', update).on('update', update).on('blur', close);
    window.addEventListener('resize', close);
    return () => {
      editor.off('selectionUpdate', update).off('update', update).off('blur', close);
      window.removeEventListener('resize', close);
    };
  }, [editor, bots]);
  function pick(bot: Bot) {
    if (!menu) return;
    editor
      .chain()
      .focus()
      .insertContentAt({ from: menu.from, to: menu.to }, [
        { type: 'botMention', attrs: { name: bot.name, botId: bot.id } },
        { type: 'text', text: ' ' },
      ])
      .run();
    setMenu(undefined);
  }
  useEffect(() => {
    if (!menu) return;
    list.current?.children[menu.index]?.scrollIntoView({ block: 'nearest' });
    function key(event: KeyboardEvent) {
      if (
        !menu ||
        event.isComposing ||
        !['Enter', 'Tab', 'ArrowDown', 'ArrowUp', 'Escape'].includes(event.key)
      )
        return;
      event.stopImmediatePropagation();
      event.preventDefault();
      if (event.key === 'Escape') return setMenu(undefined);
      if (event.key === 'Enter' || event.key === 'Tab') return pick(menu.items[menu.index]);
      setMenu({
        ...menu,
        index:
          (menu.index + (event.key === 'ArrowDown' ? 1 : -1) + menu.items.length) %
          menu.items.length,
      });
    }
    const dom = editor.view.dom;
    dom.addEventListener('keydown', key, true);
    return () => dom.removeEventListener('keydown', key, true);
  }, [editor, menu]);
  return (
    menu &&
    createPortal(
      <div
        ref={list}
        role="listbox"
        aria-label={t('botMentions.aria')}
        className="menu bot-mention-list"
        style={{ left: menu.left, bottom: menu.bottom }}
      >
        {menu.items.map((bot, i) => (
          <button
            key={bot.id}
            type="button"
            role="option"
            className="menu-item"
            aria-selected={menu.index === i}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => pick(bot)}
          >
            <BotAvatar avatar={bot.avatar} name={bot.name} size="sm" paused />
            <span>
              <strong>{bot.name}</strong>
              {bot.job && <small>{bot.job}</small>}
            </span>
          </button>
        ))}
      </div>,
      document.body,
    )
  );
}
