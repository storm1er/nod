import {
  lazy,
  Suspense,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { botIdOf } from './lib/bots';
import { useAppState } from './hooks/use-app-state';
import { prefetchPageData } from './hooks/use-page-data';
import { useBrowserNotifications } from './hooks/use-browser-notifications';
import { Button, Notice } from './ui/controls';
import { SetupProgress } from './components/setup-progress';
import { ServerAccess } from './components/server-access';
import { ChromeActivityBanner } from './components/chrome-activity-banner';
import { ComputerNotice } from './components/computer-notice';
import { DesktopUpdateToast } from './components/desktop-update-toast';
import { SleepNotice } from './components/sleep-notice';
import { FeedbackDialog } from './components/feedback-dialog';
import type { WorkspaceProps } from './workspace';
import { createFeedbackCapture } from './lib/feedback-capture';
import { navigate, replaceNavigation, sidebarItems, subscribeNavigation } from './lib/navigation';
import { appPagePath, preparedWorkId } from '../shared/app-links';
import { readUiPreference, writeUiPreference } from './lib/ui-preferences';
import type { AccountUpdate, SessionResponse } from '../shared/account';
import type { useSession } from './hooks/use-session';
import { isSettingsPage, settingsSections } from './lib/settings-sections';
import { capturePageview } from './lib/analytics';
import type { AccountControls, AccountTab } from './components/account-menu';
import { finishOnboarding } from './lib/onboarding';
import {
  desktopRuntimeAvailable,
  desktopSettingsAvailable,
  desktopRendererReady,
  onFeedbackRequested,
  subscribeDesktopSettings,
  subscribeDesktopNavigation,
  subscribeDesktopStatus,
  desktopStatus,
} from './lib/desktop';

let workspace: Promise<typeof import('./workspace')> | undefined;
export const loadWorkspace = () =>
  (workspace ??= Promise.all([
    import('./workspace'),
    location.pathname === '/'
      ? import('./pages/chat')
      : botIdOf(location.pathname)
        ? import('./pages/bot-chat')
        : undefined,
  ]).then(([view]) => view));
const WorkspaceView = lazy(loadWorkspace);
const Payment = lazy(() => import('./pages/payment').then((m) => ({ default: m.Payment })));
const BrowserWindow = lazy(() =>
  import('./pages/browser').then((m) => ({ default: m.BrowserWindow })),
);
const Privacy = lazy(() => import('./pages/privacy').then((m) => ({ default: m.Privacy })));
const Onboarding = lazy(() => import('./pages/onboarding/entry'));
const AccountSettings = lazy(() => import('./pages/settings'));
const SurveyCard = lazy(() =>
  import('./components/survey-card').then((m) => ({ default: m.SurveyCard })),
);

function replayingOnboarding(path: string) {
  return (import.meta.env?.DEV === true || desktopSettingsAvailable()) && path === '/onboarding';
}
function Workspace(props: WorkspaceProps) {
  const { t } = useTranslation('common');
  const showWorkspace = useDeferredValue(true, false);
  const progress = <SetupProgress title={t('app.opening')} />;
  const appState = useAppState(props.session.user!.id);
  useBrowserNotifications(props.session.user!.id, appState.state);
  useEffect(() => {
    const { path } = props;
    if (path === '/tasks') prefetchPageData(['/api/tasks', '/api/schedules']);
    if (path === '/apps') prefetchPageData(['/api/apps', '/api/apps/catalog']);
  }, [props.path]);
  return (
    <Suspense fallback={progress}>
      {showWorkspace ? <WorkspaceView {...props} appState={appState} /> : progress}
    </Suspense>
  );
}

function BrowserNotificationWindow({
  ownerId,
  onFocusMessage,
}: {
  ownerId: string;
  onFocusMessage(messageId: string): void;
}) {
  const { state } = useAppState(ownerId);
  useBrowserNotifications(ownerId, state);
  useEffect(() => {
    const focusMessage = (event: Event) => {
      const detail = (event as CustomEvent<{ messageId?: unknown }>).detail;
      if (typeof detail?.messageId === 'string') {
        onFocusMessage(detail.messageId);
        navigate('/');
      }
    };
    window.addEventListener('nod:focus-message', focusMessage);
    return () => window.removeEventListener('nod:focus-message', focusMessage);
  }, [onFocusMessage]);
  return <BrowserWindow />;
}

function AuthenticatedApp({
  path,
  session,
  saving,
  onAccountUpdate,
  feedbackRequest,
  onFeedbackHandled,
}: {
  path: string;
  session: SessionResponse;
  saving: boolean;
  onAccountUpdate(change: AccountUpdate): Promise<void>;
  feedbackRequest: number;
  onFeedbackHandled(): void;
}) {
  const { t } = useTranslation('common');
  const feedbackDiscoveryKey = `nod.feedback.discovery.${session.user!.id}` as const;
  const [feedbackDiscovery, setFeedbackDiscovery] = useState(
    () => readUiPreference(feedbackDiscoveryKey) === 'pending',
  );
  const dismissFeedbackDiscovery = () => {
    writeUiPreference(feedbackDiscoveryKey, 'dismissed');
    setFeedbackDiscovery(false);
  };
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedbackMounted, setFeedbackMounted] = useState(false);
  useEffect(() => {
    if (feedbackOpen) setFeedbackMounted(true);
  }, [feedbackOpen]);
  const [feedbackScreenshot, setFeedbackScreenshot] = useState<File | null>(null);
  const draftCapture = useMemo(() => createFeedbackCapture(session.user!.id), [session.user!.id]);
  const feedbackCapture = useRef<Promise<File | null> | null>(null);
  const feedbackTrigger = useRef<HTMLElement | null>(null);
  const openFeedback = async () => {
    if (feedbackOpen || feedbackCapture.current) return;
    dismissFeedbackDiscovery();
    feedbackTrigger.current =
      document.activeElement !== document.body ? (document.activeElement as HTMLElement) : null;
    const capture = draftCapture.capture();
    feedbackCapture.current = capture;
    const screenshot = await capture;
    if (feedbackCapture.current !== capture) return;
    feedbackCapture.current = null;
    setFeedbackScreenshot(screenshot);
    setFeedbackOpen(true);
  };
  useLayoutEffect(() => {
    setFeedbackOpen(false);
    setFeedbackScreenshot(null);
    return () => {
      feedbackCapture.current = null;
    };
  }, [session.user!.id]);
  useEffect(() => {
    if (!feedbackRequest) return;
    openFeedback();
    onFeedbackHandled();
  }, [feedbackRequest, onFeedbackHandled]);
  const settingsOpen = isSettingsPage(path);
  const [settingsMounted, setSettingsMounted] = useState(settingsOpen);
  useEffect(() => {
    if (settingsOpen) setSettingsMounted(true);
  }, [settingsOpen]);
  const settingsReturn = useRef<{ path: string; trigger: HTMLElement | null }>({
    path: settingsOpen || path === '/memory' ? '/' : path,
    trigger: null,
  });
  useEffect(() => {
    if (path === '/settings/memory') prefetchPageData(['/api/memory']);
    if (path === '/usage' || path === '/vault')
      prefetchPageData(['/api/vault', '/api/vault/activity', '/api/trust']);
    if (!settingsOpen && path !== '/memory') settingsReturn.current = { path, trigger: null };
  }, [path, settingsOpen]);
  const [browserNotificationTarget, setBrowserNotificationTarget] = useState<string>();
  const [memorySource, setMemorySource] = useState(false);
  useEffect(() => {
    if (path !== '/' && !botIdOf(path)) setMemorySource(false);
  }, [path]);
  useEffect(() => {
    const focus = (event: Event) => {
      const detail = (event as CustomEvent<{ source?: unknown }>).detail;
      if (detail?.source !== 'memory') setMemorySource(false);
    };
    window.addEventListener('nod:focus-message', focus);
    return () => window.removeEventListener('nod:focus-message', focus);
  }, []);
  const [finishingOnboarding, setFinishingOnboarding] = useState(false);
  const onboarding =
    finishingOnboarding || !session.settings!.onboardingCompleted || replayingOnboarding(path);
  useEffect(() => {
    if (!onboarding || path === '/browser' || /^\/payments\/[^/]+\/?$/.test(path))
      desktopRendererReady();
  }, [onboarding, path]);
  const [settingsRequest, setSettingsRequest] = useState(0);
  const settingsTab: AccountTab =
    settingsSections.find((section) => section.path === path)?.id ?? 'general';
  const settingsPath = (tab: AccountTab) =>
    settingsSections.find((section) => section.id === tab)?.path ?? '/settings';
  const openSettings = (tab: AccountTab, trigger?: HTMLElement) => {
    const current = window.location.pathname;
    if (!isSettingsPage(current) && current !== '/memory')
      settingsReturn.current = {
        path: current,
        trigger:
          trigger ??
          (document.activeElement instanceof HTMLElement && document.activeElement !== document.body
            ? document.activeElement
            : null),
      };
    setSettingsRequest((current) => current + 1);
    navigate(settingsPath(tab));
  };
  const openPage = (value: string, trigger?: HTMLElement) => {
    const destination = appPagePath(value);
    if (!destination) return;
    if (isSettingsPage(destination))
      openSettings(
        settingsSections.find((section) => section.path === destination)?.id ?? 'general',
        trigger,
      );
    else {
      navigate(destination);
      window.requestAnimationFrame(() => document.getElementById('workspace')?.focus());
    }
  };
  useEffect(
    () =>
      subscribeDesktopSettings((section) =>
        openSettings(section === 'models' ? 'models' : 'general'),
      ),
    [],
  );
  const pendingDesktopPage = useRef<string | null>(null);
  useEffect(() => {
    if (!onboarding && pendingDesktopPage.current) {
      const destination = pendingDesktopPage.current;
      pendingDesktopPage.current = null;
      openPage(destination);
    }
    return subscribeDesktopNavigation((path) => {
      const destination = appPagePath(path);
      if (!destination) return;
      if (onboarding) {
        if (destination !== '/apps') pendingDesktopPage.current = destination;
      } else openPage(destination);
    });
  }, [onboarding]);
  useEffect(() => {
    if (path !== '/memory' || !session.settings!.onboardingCompleted) return;
    replaceNavigation('/settings/memory');
  }, [path, session.settings!.onboardingCompleted]);
  useEffect(() => {
    const openAppLink = (event: MouseEvent) => {
      const link =
        event.target instanceof Element && event.target.closest<HTMLAnchorElement>('a[href]');
      if (
        !link ||
        event.defaultPrevented ||
        event.button ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        link.hasAttribute('download') ||
        (link.target && link.target !== '_self')
      )
        return;
      const url = new URL(link.href);
      if (url.origin !== window.location.origin || url.search || url.hash) return;
      if (botIdOf(url.pathname)) {
        event.preventDefault();
        navigate(url.pathname);
        return;
      }
      const destination = appPagePath(url.pathname);
      if (!destination) return;
      event.preventDefault();
      openPage(destination, link);
    };
    document.addEventListener('click', openAppLink);
    return () => document.removeEventListener('click', openAppLink);
  }, []);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      const modifier = /Mac|iPhone|iPad/.test(navigator.platform)
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey;
      if (
        !modifier ||
        event.key !== ',' ||
        event.altKey ||
        event.shiftKey ||
        event.repeat ||
        event.isComposing ||
        event.defaultPrevented
      )
        return;
      if (
        document.querySelector('[role="dialog"], [role="alertdialog"], dialog[open]') &&
        !settingsOpen
      )
        return;
      event.preventDefault();
      if (!settingsOpen) openSettings('general');
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [settingsOpen]);
  const account: AccountControls = {
    user: session.user!,
    analyticsId: session.analyticsId,
    theme: session.settings!.theme,
    usageData: session.settings!.usageData,
    traces: session.capabilities.traces ? session.settings!.traces : undefined,
    teamBotsNotified: session.settings!.teamBotsNotified,
    teamBotsDismissed: session.settings!.teamBotsDismissed,
    botsIntroSeen: session.settings!.botsIntroSeen,
    toolOutputRetentionDays: session.settings!.toolOutputRetentionDays ?? 0,
    saving,
    onSettings: openSettings,
    onTheme: (theme) => onAccountUpdate({ theme }),
    onUsageData: (usageData) => onAccountUpdate({ usageData }),
    onTraces: (traces) => onAccountUpdate({ traces }),
    onTeamBotsNotify: () => onAccountUpdate({ teamBotsNotified: true }),
    onTeamBotsDismiss: () => onAccountUpdate({ teamBotsDismissed: true }),
    onBotsIntroSeen: () => onAccountUpdate({ botsIntroSeen: true }),
    onToolOutputRetention: (toolOutputRetentionDays) =>
      onAccountUpdate({ toolOutputRetentionDays }),
  };
  const allowed = path !== '/browser' || session.capabilities.developer;
  const payment = /^\/payments\/([^/]+)\/?$/.exec(path);
  return (
    <>
      {!allowed ? (
        <main className="empty-state">
          <h1>{t('app.notFound')}</h1>
          <Button variant="outline" onClick={() => navigate('/')}>
            {t('app.backToChat')}
          </Button>
        </main>
      ) : path === '/browser' ? (
        <Suspense fallback={null}>
          {desktopSettingsAvailable() ? (
            <BrowserWindow />
          ) : (
            <BrowserNotificationWindow
              key={session.user!.id}
              ownerId={session.user!.id}
              onFocusMessage={setBrowserNotificationTarget}
            />
          )}
        </Suspense>
      ) : payment ? (
        <Suspense fallback={null}>
          <Payment key={payment[1]} id={payment[1]} />
        </Suspense>
      ) : onboarding ? (
        <Suspense fallback={<SetupProgress title={t('openingNod')} />}>
          <Onboarding
            user={session.user!}
            onFeedback={openFeedback}
            usageShared={Boolean(session.analytics?.enabled)}
            updatesEmail={session.capabilities.updatesEmail}
            traces={account.traces}
            onTraces={account.onTraces}
            onComplete={async () => {
              setFinishingOnboarding(true);
              await finishOnboarding(session.settings!.onboardingCompleted, () =>
                onAccountUpdate({ onboardingCompleted: true }),
              );
              pendingDesktopPage.current = null;
              replaceNavigation('/');
              setFinishingOnboarding(false);
            }}
          />
        </Suspense>
      ) : (
        <>
          {Boolean(session.analytics?.enabled && session.analytics?.surveys) && (
            <Suspense fallback={null}>
              <SurveyCard />
            </Suspense>
          )}
          <Workspace
            path={settingsOpen ? settingsReturn.current.path : path}
            covered={settingsOpen}
            session={session}
            account={account}
            initialFocusMessageId={browserNotificationTarget}
            onFocusMessageHandled={() => setBrowserNotificationTarget(undefined)}
            onReturnToMemory={memorySource ? () => openSettings('memory') : undefined}
            settings={
              (settingsMounted || settingsOpen) && (
                <AccountSettings
                  account={account}
                  open={settingsOpen}
                  initialTab={settingsTab}
                  openRequest={settingsRequest}
                  onSection={openSettings}
                  onOpenSource={(messageId, botId) => {
                    setMemorySource(true);
                    window.dispatchEvent(
                      new CustomEvent('nod:focus-message', {
                        detail: { messageId, source: 'memory', ...(botId ? { botId } : {}) },
                      }),
                    );
                  }}
                  onOpenChange={(open) => {
                    if (!open) {
                      const previous = settingsReturn.current;
                      navigate(previous.path);
                      window.requestAnimationFrame(() => {
                        if (window.location.pathname !== previous.path) return;
                        if (
                          previous.trigger?.isConnected &&
                          !previous.trigger.closest('[hidden], [inert]')
                        ) {
                          previous.trigger.focus({ preventScroll: true });
                          if (document.activeElement === previous.trigger) return;
                        }
                        const composer =
                          previous.path === '/'
                            ? document.querySelector<HTMLElement>(
                                '.composer-editor[contenteditable="true"]',
                              )
                            : null;
                        (composer ?? document.getElementById('workspace'))?.focus({
                          preventScroll: true,
                        });
                      });
                    }
                  }}
                  onReplayOnboarding={
                    import.meta.env?.DEV === true && !desktopSettingsAvailable()
                      ? () => navigate('/onboarding?replay=1')
                      : undefined
                  }
                />
              )
            }
            onFeedback={openFeedback}
            onDismissFeedbackDiscovery={
              feedbackDiscovery && !feedbackOpen && !settingsOpen
                ? dismissFeedbackDiscovery
                : undefined
            }
          />
        </>
      )}
      {(feedbackMounted || feedbackOpen) && (
        <Suspense fallback={null}>
          <FeedbackDialog
            key={session.user!.id}
            ownerId={session.user!.id}
            screenshot={feedbackScreenshot}
            onDraftCleared={draftCapture.reset}
            open={feedbackOpen}
            onOpenChange={setFeedbackOpen}
            returnFocus={() =>
              feedbackTrigger.current?.isConnected
                ? feedbackTrigger.current
                : document.getElementById('feedback-launcher')
            }
          />
        </Suspense>
      )}
    </>
  );
}
function AccountApp({
  sessionState,
  path,
  setPath,
  feedbackRequest,
  onFeedbackHandled,
}: {
  sessionState: ReturnType<typeof useSession>;
  path: string;
  setPath(path: string): void;
  feedbackRequest: number;
  onFeedbackHandled(): void;
}) {
  const { t } = useTranslation('common');
  const { session } = sessionState;
  useEffect(() => {
    if (!sessionState.loading && (!session?.user || !session.settings)) desktopRendererReady();
  }, [sessionState.loading, session?.user, session?.settings]);
  useLayoutEffect(() => {
    if (sessionState.loading || !session?.user) return;
    const secure = /^\/payments\/[^/]+\/?$/.test(path) || path === '/browser';
    if (path === '/memory' && session.settings?.onboardingCompleted) return;
    capturePageview(
      (!session.settings?.onboardingCompleted || replayingOnboarding(path)) && !secure
        ? '/onboarding'
        : path === '/onboarding'
          ? '/'
          : (secure && (path !== '/browser' || session.capabilities.developer)) ||
              isSettingsPage(path) ||
              sidebarItems.some((item) => item.path === path) ||
              botIdOf(path) ||
              preparedWorkId(path)
            ? path
            : '/not-found',
    );
  }, [path, sessionState.loading, session]);
  useEffect(() => {
    if (sessionState.loading || !session?.user || !session.settings) return;
    const secure = /^\/payments\/[^/]+\/?$/.test(path) || path === '/browser';
    const next =
      !session.settings.onboardingCompleted && !secure
        ? '/onboarding'
        : path === '/onboarding' && !replayingOnboarding(path)
          ? '/'
          : null;
    if (next && next !== path) {
      window.history.replaceState(null, '', next);
      setPath(next);
    }
  }, [sessionState.loading, session?.user?.id, session?.settings?.onboardingCompleted, path]);
  if (sessionState.locked)
    if (!desktopSettingsAvailable()) return <ServerAccess onConnected={sessionState.refresh} />;
    else
      return (
        <main className="initial-loading">
          <Notice>
            {t(path !== '/' ? 'app.desktopUpdated' : 'app.desktopSessionUnconfirmed')}
          </Notice>
          <div className="notice-actions">
            {path !== '/' && (
              <Button
                variant="outline"
                onClick={() => {
                  window.history.replaceState(null, '', '/');
                  setPath('/');
                  void sessionState.refresh();
                }}
              >
                {t('app.backToChat')}
              </Button>
            )}
            <Button variant="outline" onClick={() => void sessionState.refresh()}>
              {t('tryAgain')}
            </Button>
          </div>
        </main>
      );
  if (sessionState.loading) return <SetupProgress title={t('app.opening')} />;
  if (!session?.user || !session.settings)
    return (
      <main className="initial-loading">
        <Notice>{sessionState.error || t('app.couldNotOpen')}</Notice>
        <Button variant="outline" onClick={() => void sessionState.refresh()}>
          {t('tryAgain')}
        </Button>
      </main>
    );
  const key = `${session.user.id}:${sessionState.epoch}`;
  return (
    <AuthenticatedApp
      key={key}
      path={path === '/onboarding' && !replayingOnboarding(path) ? '/' : path}
      session={session}
      saving={sessionState.mutating}
      onAccountUpdate={sessionState.update}
      feedbackRequest={feedbackRequest}
      onFeedbackHandled={onFeedbackHandled}
    />
  );
}

export function App({ sessionState }: { sessionState: ReturnType<typeof useSession> }) {
  const { t } = useTranslation('common');
  const [path, setPath] = useState(window.location.pathname);
  const [feedbackRequest, setFeedbackRequest] = useState(0);
  const [updating, setUpdating] = useState(false);
  useEffect(() => {
    let received = false;
    const stop = subscribeDesktopStatus((status) => {
      received = true;
      setUpdating(status.phase === 'updating');
    });
    void desktopStatus()
      ?.then((status) => {
        if (!received) setUpdating(status.phase === 'updating');
      })
      .catch(() => {});
    return stop;
  }, []);
  useLayoutEffect(() => {
    return subscribeNavigation(() => setPath(window.location.pathname));
  }, []);
  const sessionReady = !sessionState.loading && Boolean(sessionState.session?.user);
  useEffect(() => {
    if (!sessionReady) return;
    return onFeedbackRequested(() => {
      if (/^\/privacy\/?$/.test(window.location.pathname)) navigate('/');
      setFeedbackRequest((value) => value + 1);
    });
  }, [sessionReady]);
  return (
    <>
      {desktopSettingsAvailable() && <div className="desktop-titlebar" aria-hidden="true" />}
      {updating ? (
        <SetupProgress title={t('app.updating')} description={t('app.updatingNote')} />
      ) : /^\/privacy\/?$/.test(path) ? (
        <Suspense fallback={null}>
          <Privacy />
        </Suspense>
      ) : (
        <AccountApp
          sessionState={sessionState}
          path={path}
          setPath={setPath}
          feedbackRequest={feedbackRequest}
          onFeedbackHandled={() => setFeedbackRequest(0)}
        />
      )}
      {desktopSettingsAvailable() && !updating && (
        <div className="desktop-toasts">
          {desktopRuntimeAvailable() && <ComputerNotice />}
          {desktopRuntimeAvailable() && <ChromeActivityBanner />}
          {desktopRuntimeAvailable() && <SleepNotice />}
          <DesktopUpdateToast />
        </div>
      )}
    </>
  );
}
