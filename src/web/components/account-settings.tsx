import { focusMessage } from '../lib/bots';
import { useTranslation } from 'react-i18next';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { ArrowUpRight, Check, Copy } from '../ui/icons';
import type { AccountControls, AccountTab } from './account-menu';
import { Switch } from '../ui/check-controls';
import { Button, Dialog, DialogContent, DialogDescription, DialogTitle, Notice } from '../ui/ui';
import { DataSharing } from './data-sharing';
import { SettingRow } from '../ui/setting-row';
import Select, { type SelectOption } from '../ui/select';
import { LocalFilesSettings } from './local-files-settings';
import { ChromeBrowserSettings } from './chrome-browser-settings';
import { ComputerUseSettings } from './computer-use-settings';
import { ModelSettings } from './models';
import { VoiceSettings } from './voice-settings';
import { Memory, type MemoryNavigationState } from '../pages/memory';
import { GeneralPreferences, QuietHours } from './settings-preferences';
import {
  SettingsDraftContext,
  useSettingsDrafts,
  type RegisteredSettingsDraft,
} from './settings-drafts';
import { BrowserNotificationSettings } from './browser-notifications';
import { useDesktopSettings } from './desktop-settings';
import {
  clientPlatform,
  desktopRuntimeAvailable,
  desktopSettingsAvailable,
  removeDesktopData,
} from '../lib/desktop';
import { guardNavigation, navigate } from '../lib/navigation';
import { SettingsNav } from './settings-nav';
import { captureAnalytics, type AnalyticsProperties } from '../lib/analytics';
import type { ToolOutputRetentionDays } from '../../shared/account';
import { errorMessage } from '../lib/api';

import { isSettingsPage, settingsSections } from '../lib/settings-sections';
import './account-region.css';
import './account-settings.css';
import '../pages/usage.css';

const Usage = lazy(() => import('../pages/usage').then((m) => ({ default: m.Usage })));
const Vault = lazy(() => import('../pages/vault').then((m) => ({ default: m.Vault })));

const toolOutputRetentionChoices: readonly SelectOption<`${ToolOutputRetentionDays}`>[] = [
  { value: '0', label: 'Never' },
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
];

export function AccountSettings({
  account,
  open,
  initialTab,
  openRequest,
  onOpenChange,
  onSection,
  onReplayOnboarding,
  onOpenSource,
}: {
  account: AccountControls;
  open: boolean;
  initialTab: AccountTab;
  openRequest: number;
  onOpenChange(open: boolean): void;
  onSection(tab: AccountTab, trigger?: HTMLElement): void;
  onReplayOnboarding?(): void;
  onOpenSource?(messageId: string, botId?: string): void;
}) {
  const { t } = useTranslation('settings');
  const id = useId();
  const desktop = desktopSettingsAvailable();
  const remoteDesktop = clientPlatform().kind === 'desktop-remote';
  const native = useDesktopSettings(desktop && open);
  const { drafts, register } = useSettingsDrafts();
  const selected =
    settingsSections.find((section) => section.id === initialTab) ?? settingsSections[0];
  const section = selected.id;
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [review, setReview] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState('');
  const [privacyError, setPrivacyError] = useState('');
  const [analyticsIdCopied, setAnalyticsIdCopied] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [skillImport, setSkillImport] = useState(0);
  const [pagesVisited, setPagesVisited] = useState(false);
  if (!pagesVisited && (section === 'usage' || section === 'vault')) setPagesVisited(true);
  useEffect(() => {
    if (!analyticsIdCopied) return;
    const timer = setTimeout(() => setAnalyticsIdCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [analyticsIdCopied]);
  const content = useRef<HTMLDivElement | null>(null);
  const reviewTitle = useRef<HTMLHeadingElement>(null);
  const exitAction = useRef<(() => void) | null>(null);
  const memorySourceView = useRef<{ ownerId: string; view: MemoryNavigationState } | null>(null);
  const allowExit = useRef(false);
  const active = useRef(true);
  const current = useRef({ drafts, busy: false });
  const busy =
    saving ||
    voiceBusy ||
    native.busy ||
    account.saving ||
    removing ||
    drafts.some((draft) => draft.busy);
  current.current = { drafts, busy };
  const changed = drafts.filter((draft) => draft.changes.length);
  const changes = changed.flatMap((draft) => draft.changes);
  const footerChanges = changed.filter((draft) => !draft.inline).flatMap((draft) => draft.changes);
  const recorded = useRef('');
  const runExit = useCallback((action: () => void) => {
    allowExit.current = true;
    action();
    queueMicrotask(() => {
      allowExit.current = false;
    });
  }, []);
  const requestExit = useCallback(
    (action: () => void) => {
      if (current.current.busy) {
        setError(t('dialog.waitToFinish'));
        return false;
      }
      if (current.current.drafts.some((draft) => draft.changes.length)) {
        exitAction.current = action;
        setLeaving(true);
        setReview(true);
        return false;
      }
      runExit(action);
      return true;
    },
    [runExit],
  );
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    if (!open) return;
    return guardNavigation((path, proceed) => {
      if (allowExit.current || isSettingsPage(path.split(/[?#]/, 1)[0])) return true;
      if (!current.current.busy && !current.current.drafts.some((draft) => draft.changes.length))
        return true;
      requestExit(proceed);
      return false;
    });
  }, [open, requestExit]);
  useEffect(() => {
    const unload = (event: BeforeUnloadEvent) => {
      if (
        open &&
        (current.current.busy || current.current.drafts.some((draft) => draft.changes.length))
      )
        event.preventDefault();
    };
    window.addEventListener('beforeunload', unload);
    return () => window.removeEventListener('beforeunload', unload);
  }, [open]);
  useLayoutEffect(() => {
    if (!open) {
      setReview(false);
      exitAction.current = null;
      setLeaving(false);
      return;
    }
    setError('');
    memorySourceView.current = null;
    const frame = requestAnimationFrame(() => {
      content.current?.scrollTo({ top: 0 });
      const heading = document.getElementById(`${id}-${selected.id}`);
      const target = heading?.checkVisibility()
        ? heading
        : heading?.parentElement?.querySelector<HTMLElement>('[data-vault-title]');
      target?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [open, selected.id, openRequest]);
  useEffect(() => {
    if (!open) return;
    const key = `${openRequest}:${section}`;
    if (recorded.current === key || section === 'usage' || section === 'vault') return;
    recorded.current = key;
    captureAnalytics('settings_viewed', {
      tab: section as AnalyticsProperties<'settings_viewed'>['tab'],
    });
  }, [open, openRequest, section]);
  async function saveAll(leave: boolean) {
    if (current.current.busy) return;
    const scoped = (drafts: RegisteredSettingsDraft[]) =>
      drafts.filter((draft) => leave || !draft.inline);
    const pending = scoped(current.current.drafts).filter((draft) => draft.changes.length);
    setSaving(true);
    setError('');
    let success = true;
    for (const draft of pending) {
      const latest = current.current.drafts.find((entry) => entry.id === draft.id);
      if (!latest || latest.revision !== draft.revision) {
        if (latest?.changes.length) success = false;
        continue;
      }
      try {
        if (!(await draft.save())) success = false;
      } catch (cause) {
        success = false;
        if (active.current) setError(errorMessage(cause));
      }
    }
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    if (!active.current) return;
    setSaving(false);
    if (!success || scoped(current.current.drafts).some((draft) => draft.changes.length)) {
      setError(t('dialog.someChangesFail'));
      return;
    }
    setReview(false);
    if (leave && exitAction.current) {
      const action = exitAction.current;
      exitAction.current = null;
      setLeaving(false);
      runExit(action);
    }
  }
  function discardAll(leave: boolean) {
    if (current.current.busy) return;
    for (const draft of current.current.drafts) if (leave || !draft.inline) draft.discard();
    setError('');
    setReview(false);
    if (leave && exitAction.current) {
      const action = exitAction.current;
      exitAction.current = null;
      setLeaving(false);
      runExit(action);
    }
  }
  const source = (messageId: string, view: MemoryNavigationState, botId?: string) =>
    requestExit(() => {
      memorySourceView.current = { ownerId: account.user.id, view };
      if (onOpenSource) onOpenSource(messageId, botId);
      else focusMessage(messageId, botId);
    });
  return (
    <SettingsDraftContext.Provider value={register}>
      <Dialog
        open={open}
        onOpenChange={(next, details) => {
          if (next) return;
          if (
            (details.reason === 'escape-key' && details.event.defaultPrevented) ||
            !requestExit(() => onOpenChange(false))
          )
            details.cancel();
        }}
      >
        <DialogContent
          className="account-settings settings-dialog"
          initialFocus={() => document.getElementById(`${id}-${selected.id}`)}
          finalFocus={false}
        >
          <DialogTitle className="sr-only">{t('dialog.title')}</DialogTitle>
          <SettingsNav active={section} onSection={onSection} />
          <div className="settings-main">
            <div className="settings-scroll" ref={content}>
              <div className="account-settings-body">
                {native.error && (
                  <Notice>
                    {native.error}
                    {!native.settings && (
                      <Button variant="ghost" size="sm" onClick={() => void native.refresh()}>
                        {t('dialog.tryAgain')}
                      </Button>
                    )}
                  </Notice>
                )}
                <section
                  className="settings-category"
                  aria-labelledby={`${id}-general`}
                  hidden={section !== 'general'}
                >
                  <h2 id={`${id}-general`} tabIndex={-1}>
                    {t('sections.general')}
                  </h2>
                  <GeneralPreferences account={account} native={native} desktop={desktop} />
                  {onReplayOnboarding && (
                    <section className="account-region">
                      <SettingRow label={t('dialog.onboarding')}>
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => requestExit(onReplayOnboarding)}
                        >
                          {t('dialog.replayOnboarding')}
                        </Button>
                      </SettingRow>
                    </section>
                  )}
                </section>
                <section
                  className="settings-category"
                  aria-labelledby={`${id}-notifications`}
                  hidden={section !== 'notifications'}
                >
                  <h2 id={`${id}-notifications`} tabIndex={-1}>
                    {t('sections.notifications')}
                  </h2>
                  {desktop ? (
                    <section className="account-region">
                      <SettingRow
                        label={t('sections.notifications')}
                        description={t('dialog.notificationsHint')}
                      >
                        <Switch
                          checked={native.settings?.notifications ?? false}
                          disabled={native.busy || !native.settings}
                          aria-label={t('sections.notifications')}
                          onCheckedChange={(notifications) =>
                            void native.save({ notifications }).catch(() => {})
                          }
                        />
                      </SettingRow>
                      <SettingRow label={t('dialog.playSound')}>
                        <Switch
                          checked={native.settings?.notificationSound ?? false}
                          disabled={
                            native.busy || !native.settings || !native.settings.notifications
                          }
                          aria-label={t('dialog.playSound')}
                          onCheckedChange={(notificationSound) =>
                            void native.save({ notificationSound }).catch(() => {})
                          }
                        />
                      </SettingRow>
                    </section>
                  ) : (
                    <BrowserNotificationSettings ownerId={account.user.id} />
                  )}
                  <QuietHours />
                </section>
                <section
                  className="settings-category"
                  aria-labelledby={`${id}-models`}
                  hidden={section !== 'models'}
                >
                  <h2 id={`${id}-models`} tabIndex={-1}>
                    {t('sections.models')}
                  </h2>
                  <ModelSettings />
                </section>
                <section
                  className="settings-category"
                  aria-labelledby={`${id}-voice`}
                  hidden={section !== 'voice'}
                >
                  <h2 id={`${id}-voice`} tabIndex={-1}>
                    {t('sections.voice')}
                  </h2>
                  <VoiceSettings onBusyChange={setVoiceBusy} />
                </section>
                <section
                  className="settings-category settings-memory"
                  aria-labelledby={`${id}-memory`}
                  hidden={section !== 'memory'}
                >
                  <Memory
                    headingId={`${id}-memory`}
                    onDone={() => requestExit(() => onOpenChange(false))}
                    onOpenSource={source}
                    initialView={
                      memorySourceView.current?.ownerId === account.user.id
                        ? memorySourceView.current.view
                        : undefined
                    }
                    onOpenSkills={() => {
                      onSection('skills');
                      setSkillImport((count) => count + 1);
                    }}
                  />
                </section>
                <section
                  className="settings-category settings-memory"
                  aria-labelledby={`${id}-skills`}
                  hidden={section !== 'skills'}
                >
                  <h2 id={`${id}-skills`} tabIndex={-1}>
                    {t('sections.skills')}
                  </h2>
                  <Memory
                    section="skills"
                    importRequest={skillImport}
                    onDone={() => requestExit(() => onOpenChange(false))}
                  />
                </section>
                <section
                  className="settings-category"
                  aria-labelledby={`${id}-computer`}
                  hidden={section !== 'computer'}
                >
                  <h2 id={`${id}-computer`} tabIndex={-1}>
                    {t('sections.computer')}
                  </h2>
                  <ComputerUseSettings />
                  <ChromeBrowserSettings />
                </section>
                {pagesVisited && (
                  <Suspense fallback={null}>
                    {(['usage', 'vault'] as const).map((page) => (
                      <section
                        key={page}
                        className="settings-category settings-page"
                        aria-labelledby={`${id}-${page}`}
                        hidden={section !== page}
                      >
                        {page === 'usage' ? (
                          <Usage hidden={section !== 'usage'} titleId={`${id}-usage`} />
                        ) : (
                          <>
                            <h2 id={`${id}-vault`} tabIndex={-1}>
                              {t('sections.vault')}
                            </h2>
                            <Vault hidden={section !== 'vault'} />
                          </>
                        )}
                      </section>
                    ))}
                  </Suspense>
                )}
                <section
                  className="settings-category settings-privacy"
                  aria-labelledby={`${id}-privacy`}
                  hidden={section !== 'privacy'}
                >
                  <h2 id={`${id}-privacy`} tabIndex={-1}>
                    {t('sections.privacy')}
                  </h2>
                  <DataSharing
                    className="settings-data-sharing"
                    usage={account.usageData}
                    traces={account.traces}
                  />
                  <section className="account-region">
                    <SettingRow
                      label={t('dialog.shareUsage')}
                      description={t('dialog.shareUsageHint')}
                    >
                      <Switch
                        checked={account.usageData}
                        disabled={account.saving}
                        aria-label={t('dialog.shareUsage')}
                        onCheckedChange={(usageData) => {
                          setPrivacyError('');
                          void account.onUsageData(usageData).catch((cause) => {
                            if (active.current) setPrivacyError(errorMessage(cause));
                          });
                        }}
                      />
                    </SettingRow>
                  </section>
                  {account.traces !== undefined && (
                    <section className="account-region">
                      <SettingRow
                        label={t('dialog.shareTraces')}
                        description={t('dialog.shareTracesHint')}
                      >
                        <Switch
                          checked={account.traces}
                          disabled={account.saving}
                          aria-label={t('dialog.shareTraces')}
                          onCheckedChange={(traces) => {
                            setPrivacyError('');
                            void account.onTraces(traces).catch((cause) => {
                              if (active.current) setPrivacyError(errorMessage(cause));
                            });
                          }}
                        />
                      </SettingRow>
                    </section>
                  )}
                  {account.analyticsId && (
                    <section className="account-region">
                      <SettingRow
                        className="settings-analytics-id-row"
                        label={remoteDesktop ? 'Server Analytics ID' : 'Analytics ID'}
                        description={
                          <>
                            Include this ID when you write to{' '}
                            {desktop ? (
                              <code>privacy@n8n.io</code>
                            ) : (
                              <a href="mailto:privacy@n8n.io">privacy@n8n.io</a>
                            )}{' '}
                            (and your email, if used) to delete your usage data or conversation
                            traces.{' '}
                            {remoteDesktop
                              ? 'Also include your Desktop Analytics ID (from Nod → Copy Desktop Analytics ID in the menu bar) to remove desktop app events.'
                              : 'Removing local data erases this ID, so copy it first.'}
                          </>
                        }
                      >
                        <div className="settings-analytics-id">
                          <code>{account.analyticsId}</code>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              setPrivacyError('');
                              const copy = navigator.clipboard?.writeText(account.analyticsId!);
                              if (!copy) {
                                setPrivacyError(
                                  'Copy is not available here. Select the ID to copy it.',
                                );
                                return;
                              }
                              void copy.then(
                                () => {
                                  if (active.current) setAnalyticsIdCopied(true);
                                },
                                () => {
                                  if (active.current)
                                    setPrivacyError(
                                      'Could not copy Analytics ID. Select the ID to copy it.',
                                    );
                                },
                              );
                            }}
                          >
                            {analyticsIdCopied ? (
                              <Check size={14} aria-hidden="true" />
                            ) : (
                              <Copy size={14} aria-hidden="true" />
                            )}
                            {analyticsIdCopied ? 'Copied' : 'Copy'}
                          </Button>
                        </div>
                      </SettingRow>
                    </section>
                  )}
                  <LocalFilesSettings />
                  <section className="account-region">
                    <SettingRow
                      label="Saved tool outputs"
                      description="Permanently delete saved workspace tool outputs older than this, including existing ones right away. Conversations and memory are unaffected."
                    >
                      <Select
                        options={toolOutputRetentionChoices}
                        value={`${account.toolOutputRetentionDays ?? 0}`}
                        disabled={account.saving}
                        aria-label="Saved tool outputs"
                        onValueChange={(value) => {
                          setPrivacyError('');
                          void account
                            .onToolOutputRetention?.(Number(value) as ToolOutputRetentionDays)
                            .catch((cause) => {
                              if (active.current) setPrivacyError(errorMessage(cause));
                            });
                        }}
                      />
                    </SettingRow>
                  </section>
                  {desktopRuntimeAvailable() && (
                    <section className="account-region">
                      <SettingRow
                        label={t('dialog.removeAll')}
                        description={t('dialog.removeAllHint')}
                      >
                        <Button
                          variant="destructive"
                          disabled={busy}
                          onClick={() =>
                            requestExit(() => {
                              setRemoving(true);
                              setPrivacyError('');
                              void removeDesktopData()
                                .catch((cause) => {
                                  if (active.current) setPrivacyError(errorMessage(cause));
                                })
                                .finally(() => {
                                  if (active.current) setRemoving(false);
                                });
                            })
                          }
                        >
                          {t('dialog.removeAll')}
                        </Button>
                      </SettingRow>
                    </section>
                  )}
                  {privacyError && <Notice>{privacyError}</Notice>}
                </section>
              </div>
            </div>
            {(footerChanges.length > 0 || error) && (
              <footer className="settings-save-bar">
                <div>
                  {error ? (
                    <p className="settings-save-error" role="alert">
                      {error}
                    </p>
                  ) : (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        exitAction.current = null;
                        setLeaving(false);
                        setReview(true);
                      }}
                    >
                      {t('dialog.unsavedCount', { count: footerChanges.length })}
                    </Button>
                  )}
                </div>
                {footerChanges.length > 0 && (
                  <div className="settings-save-actions">
                    <Button variant="ghost" disabled={busy} onClick={() => discardAll(false)}>
                      {t('dialog.discard')}
                    </Button>
                    <Button disabled={busy} onClick={() => void saveAll(false)}>
                      {saving ? t('dialog.saving') : t('dialog.saveChanges')}
                    </Button>
                  </div>
                )}
              </footer>
            )}
          </div>
          <Dialog
            open={open && review}
            onOpenChange={(next) => {
              if (!saving) {
                setReview(next);
                if (!next) exitAction.current = null;
                setLeaving(false);
              }
            }}
          >
            <DialogContent className="settings-review-dialog" initialFocus={reviewTitle}>
              <DialogTitle ref={reviewTitle} tabIndex={-1}>
                {leaving ? t('dialog.reviewTitle') : t('dialog.unsavedTitle')}
              </DialogTitle>
              <DialogDescription>
                {leaving ? t('dialog.reviewBody') : t('dialog.unsavedBody')}
              </DialogDescription>
              <dl className="settings-change-list">
                {(leaving ? changes : footerChanges).map((change, index) => (
                  <div key={`${change.label}-${index}`}>
                    <dt>{change.label}</dt>
                    <dd>
                      <span>{change.before || t('dialog.notSet')}</span>
                      <ArrowUpRight size={14} aria-hidden="true" />
                      <strong>{change.after || t('dialog.notSet')}</strong>
                    </dd>
                  </div>
                ))}
              </dl>
              {error && <Notice>{error}</Notice>}
              <div className="dialog-actions">
                <Button
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    setReview(false);
                    exitAction.current = null;
                    setLeaving(false);
                  }}
                >
                  {t('dialog.keepEditing')}
                </Button>
                <Button variant="secondary" disabled={busy} onClick={() => discardAll(leaving)}>
                  {t('dialog.discard')}
                </Button>
                <Button disabled={busy} onClick={() => void saveAll(leaving)}>
                  {saving
                    ? t('dialog.saving')
                    : leaving
                      ? t('dialog.saveAndContinue')
                      : t('dialog.saveChanges')}
                </Button>
              </div>
            </DialogContent>
          </Dialog>
        </DialogContent>
      </Dialog>
    </SettingsDraftContext.Provider>
  );
}
