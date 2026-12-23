import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
  profileAsksWhoFor,
  profileCompanySizes,
  profileJobs,
  profileRoles,
  profileScopes,
  profileTextChars,
  profileWhoFor,
  type OnboardingProfile,
  type ProfileJob,
  type ProfileRole,
} from '../../../../shared/onboarding';
import {
  onboardingPersonProperties,
  onboardingProfileAnswers,
} from '../../../../shared/onboarding-analytics';
import { Check, Pencil, X } from '../../../ui/icons';
import { prefersReducedMotion, Rise } from '../../../ui/motion';
import { Notice } from '../../../ui/ui';
import { api, ApiError, errorMessage } from '../../../lib/api';
import { analyticsForCurrentSession } from '../../../lib/analytics';
import type { StepProps } from '..';
import { Bubble, Footer, Messages, useReveal } from '../motion';
import { readStored, writeStored } from '../storage';
import './about.css';

type Question = 'scope' | 'roles' | 'whoFor' | 'size' | 'jobs';
type State = {
  current: Question | 'done';
  seen: Question[];
  profile: OnboardingProfile;
  editing: 'roles' | 'jobs' | null;
  canContinue: boolean;
};

const promptKeys: Record<Question, string> = {
  scope: 'onboarding.about.promptScope',
  roles: 'onboarding.about.promptRoles',
  whoFor: 'onboarding.about.promptWhoFor',
  size: 'onboarding.about.promptSize',
  jobs: 'onboarding.about.promptJobs',
};

const optionKeys: Record<'scope' | 'roles' | 'whoFor' | 'size' | 'jobs', string> = {
  scope: 'onboarding.about.scope',
  roles: 'onboarding.about.role',
  whoFor: 'onboarding.about.whoFor',
  size: 'onboarding.about.size',
  jobs: 'onboarding.about.job',
};

const fresh: State = {
  current: 'scope',
  seen: [],
  profile: { roles: [], jobs: [] },
  editing: null,
  canContinue: false,
};

function questions(profile: OnboardingProfile): Question[] {
  const items: Question[] = ['scope', 'roles'];
  if (profileAsksWhoFor(profile.scope, profile.roles)) items.push('whoFor');
  if (profile.scope !== 'personal') items.push('size');
  items.push('jobs');
  return items;
}

function applicable(profile: OnboardingProfile): OnboardingProfile {
  const roles =
    profile.scope === 'personal'
      ? profile.roles
      : profile.roles.filter((role) => role !== 'student' && role !== 'not_working');
  return {
    ...profile,
    roles,
    whoFor: profileAsksWhoFor(profile.scope, roles) ? profile.whoFor : undefined,
    companySize: profile.scope === 'personal' ? undefined : profile.companySize,
  };
}

function trimmed(profile: OnboardingProfile): OnboardingProfile {
  return applicable({
    ...profile,
    roleText: profile.roleText?.trim() || undefined,
    jobsText: profile.jobsText?.trim() || undefined,
  });
}

function label(t: TFunction<'common'>, question: Question, id?: string) {
  return id ? t(`${optionKeys[question]}.${id}`) : undefined;
}

function answer(t: TFunction<'common'>, question: Question, profile: OnboardingProfile) {
  if (question === 'scope') return label(t, 'scope', profile.scope);
  if (question === 'roles')
    return (
      [...profile.roles.map((role) => label(t, 'roles', role)), profile.roleText]
        .filter(Boolean)
        .join(', ') || undefined
    );
  if (question === 'whoFor') return label(t, 'whoFor', profile.whoFor);
  if (question === 'size') return label(t, 'size', profile.companySize);
  return (
    [...profile.jobs.map((job) => label(t, 'jobs', job)), profile.jobsText]
      .filter(Boolean)
      .join(', ') || undefined
  );
}

function restore(): State | undefined {
  const stored = readStored<State>('about');
  if (
    !stored?.profile ||
    !Array.isArray(stored.seen) ||
    !Array.isArray(stored.profile.roles) ||
    !Array.isArray(stored.profile.jobs)
  )
    return;
  const profile = trimmed(stored.profile);
  const list = questions(profile);
  const seen = stored.seen.filter((question) => list.includes(question));
  const current =
    stored.current === 'done' && list.every((question) => seen.includes(question))
      ? 'done'
      : list.includes(stored.current as Question)
        ? (stored.current as Question)
        : (list.find((question) => !seen.includes(question)) ?? 'scope');
  return {
    current,
    seen,
    profile,
    editing: null,
    canContinue: current === 'done' && stored.canContinue === true,
  };
}

function Chip({
  on,
  check = false,
  onClick,
  children,
}: {
  on: boolean;
  check?: boolean;
  onClick(): void;
  children: ReactNode;
}) {
  return (
    <button type="button" className="ob-chip" aria-pressed={on} onClick={onClick}>
      {check && (
        <span className="ob-chip-mark" aria-hidden="true">
          {on && <Check size={12} strokeWidth={3} />}
        </span>
      )}
      {children}
    </button>
  );
}

function Other({
  open,
  value,
  onOpen,
  onChange,
  onEnter,
  onAction,
}: {
  open: boolean;
  value: string;
  onOpen(): void;
  onChange(value: string): void;
  onEnter(): void;
  onAction(): void;
}) {
  const { t } = useTranslation('common');
  if (!open)
    return (
      <button type="button" className="ob-chip" onClick={onOpen}>
        <Pencil size={16} aria-hidden="true" />
        {t('onboarding.about.somethingElse')}
      </button>
    );
  return (
    <span className="ob-chip-input">
      <Pencil size={16} aria-hidden="true" />
      <input
        type="text"
        aria-label={t('onboarding.about.somethingElse')}
        placeholder={t('onboarding.about.somethingElse')}
        value={value}
        maxLength={profileTextChars}
        autoFocus
        data-analytics-private
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event: KeyboardEvent) => {
          if (event.key === 'Enter') {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            onEnter();
          }
        }}
      />
      <button
        type="button"
        className="ob-chip-action"
        aria-label={t('onboarding.about.clearOther')}
        onClick={onAction}
      >
        <X size={16} aria-hidden="true" />
      </button>
    </span>
  );
}

function Reply({ text, onEdit, disabled }: { text: string; onEdit(): void; disabled?: boolean }) {
  const { t } = useTranslation('common');
  return (
    <div className="ob-reply">
      <button
        type="button"
        className="ob-reply-edit"
        aria-label={t('onboarding.about.editAnswer')}
        onClick={onEdit}
        disabled={disabled}
      >
        <Pencil size={16} aria-hidden="true" />
      </button>
      <div className="ob-bubble ob-user-bubble" data-analytics-private>
        {text}
      </div>
    </div>
  );
}

export function About({ arrived, quiet, onNext, onBack, usageShared }: StepProps) {
  const { t } = useTranslation('common');
  const [restored] = useState(restore);
  const [state, setState] = useState<State>(() => restored ?? fresh);
  const [typing, setTyping] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const timer = useRef<number | undefined>(undefined);
  const end = useRef<HTMLDivElement>(null);
  const moved = useRef(false);
  const intro = useReveal([{ typing: 450 }, { wait: 200 }, { wait: 200 }], {
    enabled: arrived === 'forward' && !quiet && !restored,
  });
  const { profile, current, editing, canContinue } = state;
  const list = questions(profile);
  const has = (job: ProfileJob) => profile.jobs.includes(job);

  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => writeStored('about', state), [state]);
  useLayoutEffect(() => {
    if (!moved.current) return void (moved.current = true);
    end.current?.scrollIntoView({
      block: 'end',
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    });
  }, [current, typing, error]);

  function settle(question: Question, next: OnboardingProfile) {
    const profile = trimmed(next);
    const list = questions(profile);
    let seen = (state.seen.includes(question) ? state.seen : [...state.seen, question]).filter(
      (item) => list.includes(item),
    );
    if (
      question === 'scope' &&
      state.profile.roles.some((role) => !profile.roles.includes(role)) &&
      !profile.roles.length &&
      !profile.roleText
    )
      seen = seen.filter((item) => item !== 'roles');
    const upcoming = list.find((item) => !seen.includes(item)) ?? 'done';
    setError('');
    const nextState: State = {
      current: upcoming,
      seen,
      profile,
      editing: null,
      canContinue: false,
    };
    setState(nextState);
    if (upcoming === 'done') {
      writeStored('about', nextState);
      return void finish(profile);
    }
    if (prefersReducedMotion()) return;
    window.clearTimeout(timer.current);
    setTyping(true);
    timer.current = window.setTimeout(() => setTyping(false), 900);
  }

  function edit(question: Question) {
    window.clearTimeout(timer.current);
    setTyping(false);
    setError('');
    setState((value) => ({ ...value, current: question, editing: null, canContinue: false }));
  }

  function skip(question: Question) {
    if (question === 'scope') return settle(question, { ...profile, scope: undefined });
    if (question === 'roles')
      return settle(question, { ...profile, roles: [], roleText: undefined, whoFor: undefined });
    if (question === 'whoFor') return settle(question, { ...profile, whoFor: undefined });
    if (question === 'size') return settle(question, { ...profile, companySize: undefined });
    return settle(question, { ...profile, jobs: [], jobsText: undefined });
  }

  function sendRoles() {
    if (profile.roles.length || profile.roleText?.trim()) settle('roles', profile);
  }

  function sendJobs() {
    if (profile.jobs.length || profile.jobsText?.trim()) settle('jobs', profile);
  }

  function toggleRole(role: ProfileRole) {
    setError('');
    setState((value) => {
      const profile = applicable({
        ...value.profile,
        roles: value.profile.roles.includes(role)
          ? value.profile.roles.filter((item) => item !== role)
          : [...value.profile.roles, role],
      });
      return {
        ...value,
        seen: profileAsksWhoFor(profile.scope, profile.roles)
          ? value.seen
          : value.seen.filter((item) => item !== 'whoFor'),
        profile,
      };
    });
  }

  function toggleJob(job: ProfileJob) {
    setError('');
    setState((value) => ({
      ...value,
      profile: {
        ...value.profile,
        jobs: value.profile.jobs.includes(job)
          ? value.profile.jobs.filter((item) => item !== job)
          : [...value.profile.jobs, job],
      },
    }));
  }

  async function finish(final: OnboardingProfile) {
    if (saving) return;
    setSaving(true);
    setError('');
    if (canContinue) writeStored('about', { ...state, canContinue: false });
    setState((value) => ({ ...value, canContinue: false }));
    const capture = analyticsForCurrentSession();
    const saved = trimmed(final);
    writeStored('about-shared', null);
    try {
      const result = await api<{ shared?: boolean }>('/api/onboarding/profile', {
        method: 'POST',
        body: JSON.stringify(saved),
      });
      if (result?.shared === true) writeStored('about-shared', onboardingPersonProperties(saved));
      capture('onboarding_profile_answered', onboardingProfileAnswers(saved));
      onNext();
    } catch (cause) {
      capture('ui_error', { area: 'onboarding', action: 'save' });
      setError(errorMessage(cause));
      setState((value) => ({
        ...value,
        canContinue: cause instanceof ApiError && cause.status === 502,
      }));
    } finally {
      setSaving(false);
    }
  }

  function choices(question: Question) {
    if (question === 'scope')
      return profileScopes.map((option) => (
        <Chip
          key={option.id}
          on={profile.scope === option.id}
          onClick={() => settle('scope', { ...profile, scope: option.id })}
        >
          {t(`${optionKeys.scope}.${option.id}`)}
        </Chip>
      ));
    if (question === 'size')
      return profileCompanySizes.map((option) => (
        <Chip
          key={option.id}
          on={profile.companySize === option.id}
          onClick={() => settle('size', { ...profile, companySize: option.id })}
        >
          {t(`${optionKeys.size}.${option.id}`)}
        </Chip>
      ));
    if (question === 'whoFor')
      return profileWhoFor.map((option) => (
        <Chip
          key={option.id}
          on={profile.whoFor === option.id}
          onClick={() => settle('whoFor', { ...profile, whoFor: option.id })}
        >
          {t(`${optionKeys.whoFor}.${option.id}`)}
        </Chip>
      ));
    if (question === 'roles')
      return [
        ...profileRoles
          .filter((option) => !('personal' in option) || profile.scope === 'personal')
          .map((option) => (
            <Chip
              key={option.id}
              check
              on={profile.roles.includes(option.id)}
              onClick={() => toggleRole(option.id)}
            >
              {t(`${optionKeys.roles}.${option.id}`)}
            </Chip>
          )),
        <Other
          key="other"
          open={editing === 'roles' || Boolean(profile.roleText)}
          value={profile.roleText ?? ''}
          onOpen={() => setState((value) => ({ ...value, editing: 'roles' }))}
          onChange={(roleText) =>
            setState((value) => ({ ...value, profile: { ...value.profile, roleText } }))
          }
          onEnter={sendRoles}
          onAction={() =>
            setState((value) => ({
              ...value,
              editing: null,
              profile: { ...value.profile, roleText: undefined },
            }))
          }
        />,
      ];
    return [
      ...profileJobs.map((option) => (
        <Chip key={option.id} check on={has(option.id)} onClick={() => toggleJob(option.id)}>
          {t(`${optionKeys.jobs}.${option.id}`)}
        </Chip>
      )),
      <Other
        key="other"
        open={editing === 'jobs' || Boolean(profile.jobsText)}
        value={profile.jobsText ?? ''}
        onOpen={() => setState((value) => ({ ...value, editing: 'jobs' }))}
        onChange={(jobsText) =>
          setState((value) => ({ ...value, profile: { ...value.profile, jobsText } }))
        }
        onEnter={sendJobs}
        onAction={() =>
          setState((value) => ({
            ...value,
            editing: null,
            profile: { ...value.profile, jobsText: undefined },
          }))
        }
      />,
    ];
  }

  const turns: ReactNode[] = [];
  for (const [index, question] of list.entries()) {
    const live = question === current;
    if (!live && !state.seen.includes(question)) break;
    if (live && typing) break;
    const first = index === 0;
    turns.push(
      <Messages
        key={`${question}-asked`}
        revealed={first ? intro.revealed : undefined}
        typing={first ? intro.typing : false}
        items={[
          ...(first
            ? [
                <Bubble>
                  <strong>{t('onboarding.about.intro')}</strong>
                  {usageShared && ` ${t('onboarding.about.introShared')}`}
                </Bubble>,
              ]
            : []),
          <Bubble>
            <strong>{t(promptKeys[question])}</strong>
            {(question === 'roles' || question === 'jobs') && ` ${t('onboarding.about.pickMany')}`}
          </Bubble>,
        ]}
      />,
    );
    if (live) {
      turns.push(
        <Rise key="choices" show={!first || intro.done} className="ob-chips">
          {choices(question)}
        </Rise>,
      );
      break;
    }
    turns.push(
      <Reply
        key={`${question}-answered`}
        text={answer(t, question, profile) ?? t('onboarding.about.skipped')}
        onEdit={() => edit(question)}
        disabled={saving}
      />,
    );
  }
  if (typing) turns.push(<Messages key="typing" items={[]} typing />);

  const ready =
    current === 'done'
      ? canContinue
        ? onNext
        : () => void finish(profile)
      : current === 'jobs' && (profile.jobs.length || profile.jobsText?.trim())
        ? sendJobs
        : current === 'roles' && (profile.roles.length || profile.roleText?.trim())
          ? sendRoles
          : undefined;

  return (
    <section
      className="ob-step ob-about"
      data-analytics-public
      onClick={intro.done ? undefined : intro.skip}
    >
      {turns}
      {error && (
        <div className="ob-about-error">
          <Notice>{error}</Notice>
        </div>
      )}
      <div ref={end} />
      <Footer
        onBack={onBack}
        onSkip={
          current === 'done'
            ? canContinue
              ? () => void finish(profile)
              : undefined
            : () => skip(current)
        }
        skipLabel={current === 'done' ? t('onboarding.about.retrySharing') : t('phoneOffer.notNow')}
        onNext={ready}
        nextLabel={
          canContinue ? t('onboarding.about.continueWithoutRetry') : t('onboarding.continue')
        }
        busy={saving}
      />
    </section>
  );
}
