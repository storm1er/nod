import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import i18n from '../lib/i18n';
import type { Activity, AppState } from '../../shared/contracts';
import { api, errorMessage, post } from '../lib/api';
import { initialStreamState, streamReducer, type StreamDelta } from '../lib/streams';
import { sessionStore } from '../lib/session';
import { pageDataCache } from '../lib/page-data-cache';
import { subscribeAppEvents } from '../lib/app-events';
import { feedbackClient } from '../lib/feedback-client';
import { recordFeedbackError } from '../lib/feedback-errors';

export function useAppState(accountId?: string) {
  const [state, setState] = useState<AppState | null>(null);
  const [streamState, dispatchStream] = useReducer(streamReducer, initialStreamState);
  const [error, setError] = useState('');
  const [connected, setConnected] = useState(false);
  const requestVersion = useRef(0);
  const threadId = useRef('');
  const revision = useRef<string | undefined>(undefined);
  const retiredThreads = useRef(new Set<string>());
  const resetRequest = useRef<Promise<string> | null>(null);
  const active = useRef(false);
  const stateRequest = useRef<AbortController | null>(null);
  const activitySeen = useRef(0);
  const stateRequestDone = useRef<Promise<void> | null>(null);
  const nextRefresh = useRef<Promise<void> | null>(null);
  const pendingDeltas = useRef(new Map<string, StreamDelta>());
  const flushFrame = useRef<number | null>(null);
  const flushDeltas = useCallback(() => {
    if (flushFrame.current !== null) {
      cancelAnimationFrame(flushFrame.current);
      flushFrame.current = null;
    }
    if (!pendingDeltas.current.size) return;
    const items = [...pendingDeltas.current.values()];
    pendingDeltas.current.clear();
    dispatchStream({ type: 'deltas', items });
  }, []);
  const cancelStateRead = useCallback(() => {
    stateRequest.current?.abort();
    stateRequest.current = null;
    stateRequestDone.current = null;
    nextRefresh.current = null;
  }, []);
  const advanceThread = useCallback((next: string) => {
    if (next === threadId.current) return;
    if (threadId.current) {
      retiredThreads.current.add(threadId.current);
      const [oldest] = retiredThreads.current;
      if (retiredThreads.current.size > 20 && oldest) retiredThreads.current.delete(oldest);
      requestVersion.current++;
    }
    threadId.current = next;
    flushDeltas();
    dispatchStream({ type: 'thread', threadId: next });
    setState((current) =>
      current && current.threadId !== next
        ? {
            ...current,
            threadId: next,
            messages: [],
            hiddenMessageCount: 0,
            hiddenMessageIds: [],
            turns: [],
            activity: [],
            chatRecovery: undefined,
          }
        : current,
    );
  }, []);
  const refresh = useCallback((): Promise<void> => {
    if (!active.current) return Promise.resolve();
    if (stateRequest.current) {
      if (!nextRefresh.current) {
        const queued = stateRequestDone.current!.then(() => {
          if (nextRefresh.current !== queued) return;
          nextRefresh.current = null;
          return refresh();
        });
        nextRefresh.current = queued;
      }
      return nextRefresh.current;
    }
    const version = ++requestVersion.current;
    const seen = activitySeen.current;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    stateRequest.current = controller;
    const request = (async () => {
      try {
        const initial = version === 1 ? sessionStore.takeInitialState(accountId) : undefined;
        const next = initial ?? (await api<AppState>('/api/state', { signal }));
        if (!active.current || controller.signal.aborted || version !== requestVersion.current)
          return;
        if (retiredThreads.current.has(next.threadId)) return;
        revision.current = next.eventRevision;
        advanceThread(next.threadId);
        flushDeltas();
        dispatchStream({
          type: 'persisted',
          threadId: next.threadId,
          streamIds: next.messages.flatMap((message) =>
            message.streamId ? [message.streamId] : [],
          ),
          discardedTurnIds: next.turns
            .filter((turn) => turn.status === 'failed' || turn.status === 'cancelled')
            .map((turn) => turn.id),
          activeBotIds: (next.bots ?? []).map((bot) => bot.id),
        });
        setState((current) =>
          current && activitySeen.current !== seen ? { ...next, activity: current.activity } : next,
        );
        setError('');
      } catch (cause) {
        if (active.current && !controller.signal.aborted && version === requestVersion.current)
          setError(
            signal.aborted && signal.reason?.name === 'TimeoutError'
              ? i18n.t('appState.chatTimeout')
              : errorMessage(cause),
          );
      } finally {
        if (stateRequest.current === controller) stateRequest.current = null;
      }
    })();
    stateRequestDone.current = request;
    return request;
  }, [accountId, advanceThread, flushDeltas]);

  const resetConversation = useCallback(
    (expectedThreadId: string, forget = false) => {
      if (resetRequest.current) return resetRequest.current;
      const request = (async () => {
        requestVersion.current++;
        cancelStateRead();
        const result = await post<{ ok: true; threadId: string }>('/api/conversation/reset', {
          threadId: expectedThreadId,
          ...(forget ? { forget } : {}),
        });
        if (typeof result.threadId !== 'string' || !result.threadId)
          throw new Error(i18n.t('appState.restartFailed'));
        if (!active.current) return result.threadId;
        advanceThread(result.threadId);
        setError('');
        return result.threadId;
      })();
      resetRequest.current = request;
      void request
        .finally(() => {
          if (resetRequest.current === request) resetRequest.current = null;
        })
        .catch(() => {});
      return request;
    },
    [advanceThread, cancelStateRead],
  );

  useEffect(() => {
    active.current = true;
    let subscribed = true;
    let activityWithoutScheduleRuns = '[]';
    const queueDelta = (delta: StreamDelta) => {
      const key = `${delta.threadId ?? ''}\0${delta.turnId}\0${delta.streamId ?? ''}`;
      const existing = pendingDeltas.current.get(key);
      if (existing) {
        existing.text += delta.text;
        if (delta.done) existing.done = true;
      } else {
        pendingDeltas.current.set(key, { ...delta });
      }
      if (delta.done) {
        flushDeltas();
        return;
      }
      if (flushFrame.current === null) flushFrame.current = requestAnimationFrame(flushDeltas);
    };
    revision.current = undefined;
    const initialRead = refresh();
    let joining = true;
    const closeEvents = subscribeAppEvents(accountId, {
      open() {
        if (!subscribed) return;
        setConnected(true);
      },
      error() {
        if (!subscribed || !active.current) return;
        joining = false;
        setConnected(false);
      },
      message(event) {
        if (!subscribed || !active.current) return;
        try {
          const data = JSON.parse(event.data) as {
            type: string;
            eventRevision?: string;
            threadId?: string;
            turnId?: string;
            botId?: string | null;
            text?: string;
            streamId?: string;
            done?: boolean;
            items?: Activity[];
          };
          if (data.type === 'activity' && Array.isArray(data.items)) {
            const activity = data.items;
            setState((current) => (current ? { ...current, activity } : current));
            activitySeen.current++;
            const taskRelatedActivity = JSON.stringify(
              activity.filter((item) => Boolean(item.taskId)),
            );
            if (taskRelatedActivity !== activityWithoutScheduleRuns) {
              activityWithoutScheduleRuns = taskRelatedActivity;
              pageDataCache.revalidateActive('/api/tasks');
            }
          }
          if (data.type === 'trace' && typeof data.turnId === 'string')
            window.dispatchEvent(new CustomEvent('nod:trace', { detail: { turnId: data.turnId } }));
          if (data.type === 'chrome') {
            pageDataCache.revalidateActive('/api/chrome-browser');
            window.dispatchEvent(new CustomEvent('nod:chrome'));
          }
          if (data.type === 'refresh') {
            pageDataCache.revalidateActive();
            const expected = data.eventRevision;
            if (joining && expected) {
              void initialRead.then(() => {
                if (subscribed && revision.current !== expected) void refresh();
              });
            } else void refresh();
            joining = false;
          }
          if (
            data.type === 'delta' &&
            typeof data.threadId === 'string' &&
            typeof data.turnId === 'string' &&
            (typeof data.text === 'string' || data.done === true)
          ) {
            if (threadId.current && data.threadId !== threadId.current) {
              if (!retiredThreads.current.has(data.threadId)) void refresh();
              return;
            }
            queueDelta({
              threadId: data.threadId,
              turnId: data.turnId,
              botId: typeof data.botId === 'string' ? data.botId : null,
              text: typeof data.text === 'string' ? data.text : '',
              ...(typeof data.streamId === 'string' ? { streamId: data.streamId } : {}),
              done: data.done === true,
            });
          }
        } catch {
          recordFeedbackError('error', 'stream message could not be read');
          setError(i18n.t('appState.updateUnreadable'));
        }
      },
    });
    return () => {
      active.current = false;
      subscribed = false;
      if (flushFrame.current !== null) {
        cancelAnimationFrame(flushFrame.current);
        flushFrame.current = null;
      }
      pendingDeltas.current.clear();
      requestVersion.current++;
      cancelStateRead();
      closeEvents();
    };
  }, [refresh, advanceThread, cancelStateRead, flushDeltas, accountId]);

  useEffect(() => {
    feedbackClient.savedMessages = state ? state.messages.length : null;
    feedbackClient.pendingTurn = state
      ? state.turns.some((turn) => turn.status === 'queued' || turn.status === 'running')
      : null;
    return () => {
      feedbackClient.savedMessages = null;
      feedbackClient.pendingTurn = null;
    };
  }, [state]);

  const persistBotStreams = useCallback(
    (botId: string, messages: AppState['messages'], settledTurnIds: string[]) => {
      flushDeltas();
      dispatchStream({
        type: 'persisted',
        botId,
        streamIds: messages.flatMap((message) => (message.streamId ? [message.streamId] : [])),
        discardedTurnIds: settledTurnIds,
      });
    },
    [flushDeltas],
  );

  const streams = streamState.active;
  return { state, streams, error, connected, refresh, resetConversation, persistBotStreams };
}
