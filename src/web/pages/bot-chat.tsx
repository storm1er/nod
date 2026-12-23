import { useEffect, useMemo, useRef, useState } from 'react';
import type { AppState, Artifact, Message, MessageHistoryPage } from '../../shared/contracts';
import { api, errorMessage } from '../lib/api';
import { Button, Notice } from '../ui/ui';
import { ChatTop } from '../components/bots';
import { ChatBot, type Bot } from '../lib/bots';
import { streamsForChat, type ActiveStream } from '../lib/streams';
import { Chat } from './chat';

const loadedPages = new Map<string, MessageHistoryPage>();

export function BotChat({
  bot,
  ownerId,
  state,
  streams,
  onMessagesLoaded,
  connected,
  refresh,
  visible,
  covered = false,
  onNavigate,
  onRead,
  onFeedback,
  focusMessageId,
  onReturnToMemory,
  requestedMessage,
  onRequestHandled,
  requestedAttachment,
  onAttachmentHandled,
}: {
  bot: Bot;
  ownerId: string;
  state: AppState;
  streams: Record<string, ActiveStream>;
  onMessagesLoaded?(messages: Message[], settledTurnIds: string[]): void;
  connected?: boolean;
  refresh(): Promise<void>;
  visible: boolean;
  covered?: boolean;
  onNavigate(path: string): void;
  onRead(chatId: string, at: string): void;
  onFeedback?(): void;
  focusMessageId?: string;
  onReturnToMemory?(): void;
  requestedMessage?: { id: string; text: string };
  onRequestHandled?(id: string): void;
  requestedAttachment?: { id: string; artifact: Artifact };
  onAttachmentHandled?(id: string): void;
}) {
  const [page, setPage] = useState<MessageHistoryPage | null>(
    () => loadedPages.get(bot.id) ?? null,
  );
  const [failure, setFailure] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [tools, setTools] = useState<HTMLDivElement | null>(null);
  const request = useRef(0);
  const chatTurns = state.turns.filter((turn) => turn.botId === bot.id);
  const passTargets = new Set(
    (page?.messages ?? []).flatMap((message) =>
      message.presentation?.type === 'pass' && !message.passed ? [message.presentation.botId] : [],
    ),
  );
  const passedTurns = passTargets.size
    ? state.turns
        .filter((turn) => turn.botId && passTargets.has(turn.botId))
        .map((turn) => turn.id)
        .join()
    : '';
  const version = `${chatTurns.map((turn) => `${turn.id}${turn.status}`).join()}:${passedTurns}:${bot.status}:${bot.latestReply?.id ?? ''}:${bot.lastMessage?.text ?? ''}:${bot.question ?? ''}`;
  const onLoaded = useRef(onMessagesLoaded);
  onLoaded.current = onMessagesLoaded;
  const activeTurnIds = useRef(new Set<string>());
  activeTurnIds.current = new Set(
    chatTurns
      .filter((turn) => turn.status === 'queued' || turn.status === 'running')
      .map((turn) => turn.id),
  );
  const activeStreams = useRef(streams);
  activeStreams.current = streams;
  useEffect(() => {
    const current = ++request.current;
    void api<MessageHistoryPage>(`/api/bots/${bot.id}/messages`)
      .then((next) => {
        if (request.current !== current) return;
        const settledTurnIds = Object.values(activeStreams.current)
          .filter((stream) => stream.botId === bot.id && !activeTurnIds.current.has(stream.turnId))
          .map((stream) => stream.turnId);
        onLoaded.current?.(next.messages, settledTurnIds);
        loadedPages.set(bot.id, next);
        setPage(next);
        setFailure('');
      })
      .catch((cause) => {
        if (request.current === current) setFailure(errorMessage(cause));
      });
  }, [bot.id, version, attempt]);
  const latest = page?.messages.at(-1)?.createdAt;
  useEffect(() => {
    if (visible && !covered && latest) onRead(bot.id, latest);
  }, [visible, covered, latest, bot.id]);
  useEffect(() => {
    if (!visible) return;
    const leave = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const busy = [
        ...document.querySelectorAll(
          '[role="dialog"],[role="menu"],.artifact-drawer,.bot-chat-route :is(.composer-reply,.composer.has-recording),#bot-panel:not(.bot-panel-closing)',
        ),
      ].some((element) => element.getClientRects().length);
      if (busy) return;
      const editor = document.querySelector('.bot-chat-route .composer-editor');
      if (editor?.textContent?.trim()) return;
      onNavigate('/');
    };
    window.addEventListener('keydown', leave, true);
    return () => window.removeEventListener('keydown', leave, true);
  }, [visible, onNavigate]);
  const scoped = useMemo<AppState>(
    () => ({
      ...state,
      messages: page?.messages ?? ([] as Message[]),
      turns: state.turns.filter((turn) => turn.botId === bot.id),
      hasEarlierMessages: page?.hasMore ?? false,
      hiddenMessageCount: 0,
      hiddenMessageIds: [],
      chatRecovery: undefined,
      planningTasks: false,
      tasks: state.tasks?.filter((task) => task.botId === bot.id),
      verificationRequests: state.verificationRequests?.filter(
        (request) => request.botId === bot.id,
      ),
      activity: state.activity?.filter((item) => item.botId === bot.id),
    }),
    [state, page, bot.id],
  );
  const chatStreams = useMemo(() => streamsForChat(streams, bot.id), [streams, bot.id]);
  return (
    <div className="bot-chat-route chat-surface">
      <ChatTop bot={bot} toolsRef={setTools} />
      {!page && failure && (
        <div className="initial-loading">
          <Notice>{failure}</Notice>
          <Button variant="outline" onClick={() => setAttempt((value) => value + 1)}>
            Try again
          </Button>
        </div>
      )}
      {(page || !failure) && (
        <ChatBot.Provider value={bot.id}>
          <Chat
            key={bot.id}
            chat={bot}
            ownerId={ownerId}
            state={scoped}
            streams={chatStreams}
            connected={connected}
            refresh={refresh}
            visible={visible}
            toolbarActions={tools}
            readUnavailable
            initialFocusMessageId={focusMessageId}
            onReturnToMemory={onReturnToMemory}
            onFeedback={onFeedback}
            requestedMessage={requestedMessage}
            onRequestHandled={onRequestHandled}
            requestedAttachment={requestedAttachment}
            onAttachmentHandled={onAttachmentHandled}
          />
        </ChatBot.Provider>
      )}
    </div>
  );
}
