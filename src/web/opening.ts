import { sessionReady } from './bootstrap';
import i18n from './lib/i18n';
import './theme.css';
import { recordFeedbackError } from './lib/feedback-errors';
import type { createChatEditor } from './lib/composer-editor';
import { readChatDraft, writeChatDraft } from './lib/chat-draft';
import { plainContent } from './lib/plain-draft';
import { sessionStore } from './lib/session';
import { desktopSettingsAvailable } from './lib/desktop';
import { showOpening, hideOpening, type OpeningChat } from './lib/opening';
import type { AppState } from '../shared/contracts';
import { readUiPreference } from './lib/ui-preferences';
import './opening.css';

function preview(owner: string, state: AppState) {
  if (state.planningTasks || state.sleepNotice || state.phoneOffer || desktopSettingsAvailable())
    return;
  if (
    !state.threadId ||
    !state.configuration.llmReady ||
    state.chatRecovery ||
    state.verificationRequests?.length ||
    state.pendingAnswerChoiceMessageIds?.length ||
    state.turns.some(
      (t) => t.status === 'running' || t.status === 'queued' || t.status === 'waiting',
    ) ||
    location.hash ||
    location.search
  )
    return;
  const recent = state.messages.slice(-6);
  if (
    recent.some(
      (m) =>
        m.botId ||
        m.attachments.length ||
        m.approval ||
        m.interaction ||
        m.presentation ||
        m.choiceAnswer ||
        m.answerChoices ||
        m.answerChoicesPending ||
        m.replyToMessageId ||
        m.replyTo ||
        m.cardAnswer ||
        m.cardChoice ||
        m.work ||
        m.retryable ||
        m.passed ||
        m.suggestions ||
        state.hiddenMessageIds?.includes(m.id),
    )
  )
    return;
  const messages = recent.map((message) => ({
    role: message.role,
    text:
      (message.role === 'user' ? message.displayText : undefined) ??
      message.audioCaption ??
      message.text,
  }));
  if (
    messages.some(({ text }) => !text || text.length > 4096 || /https?:|\]\(|<|\[.+\]:/i.test(text))
  )
    return;
  const key = `nod.chat-draft.${owner}.${state.threadId}`;
  const saved = readChatDraft(key);
  if (saved?.content || saved?.reply || saved?.attachments.length || saved?.missing.length) return;
  const content = plainContent(saved?.text ?? '');
  if (!content) return;
  return { messages, content, key };
}

function openChat(
  { messages, content, key }: NonNullable<ReturnType<typeof preview>>,
  makeEditor: typeof createChatEditor,
) {
  const template = document.querySelector<HTMLTemplateElement>('#opening')!;
  const main = document.importNode(template.content, true).querySelector('main')!;
  const holder = main.querySelector<HTMLDivElement>('div>div')!;
  const status = main.querySelector('span')!;
  const send = main.querySelector('button')!;
  const value = Number(readUiPreference('nod.sidebar-width'));
  const sidebar =
    readUiPreference('nod.side-panel') === 'hidden'
      ? 86
      : value >= 240 && value <= 420
        ? value
        : 260;
  main.style.setProperty('--opening-sidebar', sidebar + 'px');
  const conversation = main.querySelector('section')!;
  for (const { role, text } of messages) {
    const item = document.createElement('article');
    item.dir = 'auto';
    item.className = 'message-' + role;
    for (const block of text.split(/\n{2,}/)) {
      const bold = /^\*\*([^*\n]+)\*\*$/.exec(block);
      const code = /^`([^`\n]+)`$/.exec(block);
      const line = document.createElement(bold ? 'strong' : code ? 'code' : 'p');
      line.textContent = bold?.[1] ?? code?.[1] ?? block.replace(/^[-*] /gm, '•  ');
      item.append(line);
    }
    conversation.append(item);
  }
  const root = document.getElementById('root')!;
  const files: File[] = [];
  function update() {
    send.disabled = editor.isEmpty || files.length > 0;
    send.textContent = chat.queued ? i18n.t('cancel') : i18n.t('send');
    status.textContent = files.length
      ? i18n.t('opening.preparingFiles')
      : chat.queued
        ? i18n.t('opening.waitingToSend')
        : i18n.t('opening.openingChat');
  }
  function toggle() {
    if (editor.isEmpty || files.length) return;
    chat.queued = !chat.queued;
    editor.setEditable(!chat.queued, false);
    update();
  }
  const actions = {
    submit: toggle,
    upload: (items: File[]) => {
      files.push(...items);
      update();
    },
    placeholder: () => i18n.t('composer.placeholder', { name: 'Nod' }),
  };
  const editor = makeEditor('Nod', content, actions);
  let timer: number | undefined;
  const save = () => {
    clearTimeout(timer);
    timer = window.setTimeout(persist, 400);
  };
  const persist = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = undefined;
    const text = editor.getText();
    writeChatDraft(key, { text, reply: null, attachments: [], missing: [] });
  };
  const unsubscribe = sessionStore.subscribe(hideOpening);
  const chat: OpeningChat = {
    editor,
    key,
    files,
    queued: false,
    actions,
    close() {
      unsubscribe();
      window.removeEventListener('pagehide', hideOpening);
      window.removeEventListener('popstate', hideOpening);
      window.removeEventListener('hashchange', hideOpening);
      editor.off('update', update);
      editor.off('update', save);
      editor.off('blur', persist);
      persist();
      if (!editor.isEditable) editor.setEditable(true, false);
      root.inert = false;
      main.remove();
    },
  };
  showOpening(chat);
  holder.append(editor.view.dom);
  editor.view.dispatch(editor.state.tr);
  root.inert = true;
  document.body.prepend(main);
  conversation.scrollTop = conversation.scrollHeight;
  window.addEventListener('pagehide', hideOpening);
  window.addEventListener('popstate', hideOpening);
  window.addEventListener('hashchange', hideOpening);
  editor.on('update', update);
  editor.on('update', save);
  editor.on('blur', persist);
  main.ondragover = (event) => event.preventDefault();
  main.ondrop = (event) => {
    event.preventDefault();
    if (!chat.queued && event.dataTransfer?.files.length)
      actions.upload(Array.from(event.dataTransfer.files));
  };
  send.onclick = toggle;
  update();
}

async function start() {
  let timer: number | undefined;
  try {
    const timeout = new Promise<false>((resolve) => {
      timer = window.setTimeout(() => resolve(false), 1000);
    });
    const ready = await Promise.race([sessionReady, timeout]);
    const { session } = sessionStore.getSnapshot();
    const owner = session?.user?.id;
    const state = owner && sessionStore.initialChat(owner);
    if (
      ready &&
      owner &&
      session?.settings?.botsIntroSeen &&
      state &&
      state.messages.length &&
      location.pathname === '/'
    ) {
      const chat = preview(owner, state);
      const loaded = chat && (await Promise.race([import('./lib/composer-editor'), timeout]));
      if (location.pathname === '/' && sessionStore.initialChat(owner) === state) {
        void import('./workspace').catch(() => {});
        void import('./pages/chat').catch(() => {});
        if (chat && loaded && !location.search && !location.hash)
          openChat(chat, loaded.createChatEditor);
      }
    }
  } catch (error) {
    recordFeedbackError('error', error);
  } finally {
    clearTimeout(timer);
  }
  try {
    await import('./main');
  } catch (error) {
    hideOpening();
    recordFeedbackError('error', error);
    const button = document.createElement('button');
    button.textContent = i18n.t('opening.loadFailed');
    button.onclick = () => location.reload();
    document.getElementById('root')!.append(button);
  }
}
void start();
