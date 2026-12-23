import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { choiceAnswerText } from '../../shared/answer-text';
import type {
  AnswerChoices as AnswerChoicesValue,
  QuestionAnswer,
} from '../../shared/answer-choices';
import type { Message } from '../../shared/contracts';
import { errorMessage } from '../lib/api';
import { analyticsForCurrentSession, observeAnalyticsView } from '../lib/analytics';
import { ChoiceBadge, ChoiceCopy, ChoiceAnswer } from './choice';
import { PenLine } from '../ui/common-icons';
import './answer-choices.css';

export interface AnswerChoicesProps {
  choices: AnswerChoicesValue;
  question: { id: string; text: string };
  title: ReactNode;
  disabled?: boolean;
  track?: boolean;
  onAnswer(
    text: string,
    answer: QuestionAnswer,
    displayText?: string,
  ): Promise<boolean | 'unavailable'>;
  onDismiss?(): Promise<boolean>;
}

type GivenAnswer = NonNullable<Message['choiceAnswer']>;

export function AnswerChoices({
  choices,
  question,
  title,
  disabled = false,
  track = true,
  onAnswer,
  onDismiss,
}: AnswerChoicesProps) {
  const id = useId();
  const { t } = useTranslation('common');
  const root = useRef<HTMLElement>(null);
  const mounted = useRef(true);
  const pending = useRef(false);
  const unavailable = useRef(disabled);
  unavailable.current = disabled;
  const [text, setText] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState<GivenAnswer | 'unavailable' | null>(null);
  const [error, setError] = useState('');
  const { multiple, options } = choices;
  const locked = disabled || busy;
  const typed = text.trim();
  const picked = options.filter((option) => selected.includes(option.id));
  const count = picked.length + (typed ? 1 : 0);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (submitted || !root.current || !track) return;
    return observeAnalyticsView(root.current, question.id, 'answer_choices_viewed', {
      multiple,
      option_count: options.length,
    });
  }, [multiple, options.length, question.id, submitted, track]);

  async function answer(chosen: typeof options, written: string) {
    if (!mounted.current || unavailable.current || pending.current) return;
    if (!chosen.length && !written) return;
    const choiceIds = chosen.map((option) => option.id);
    const selection: QuestionAnswer = !chosen.length
      ? { custom: true }
      : written
        ? { choiceIds, custom: true }
        : { choiceIds };
    const value = [...(chosen.length ? [choiceAnswerText(chosen)] : []), written]
      .filter(Boolean)
      .join('\n');
    const capture = analyticsForCurrentSession();
    pending.current = true;
    setBusy(true);
    setError('');
    const focused = document.activeElement;
    const message = root.current?.closest<HTMLElement>('[data-message-id]');
    try {
      const outcome = await onAnswer(value, selection);
      if (outcome === true && chosen.length && track)
        capture('answer_choices_selected', {
          multiple,
          option_count: options.length,
          selected_count: chosen.length,
        });
      if (outcome === true || outcome === 'unavailable') {
        if (
          message?.isConnected &&
          (root.current?.contains(document.activeElement) ||
            (document.activeElement === document.body && focused && !focused.isConnected))
        )
          message.focus({ preventScroll: true });
        if (mounted.current)
          setSubmitted(
            outcome === 'unavailable'
              ? 'unavailable'
              : { choiceIds, ...(written ? { text: written } : {}) },
          );
        return;
      }
      if (mounted.current) setError(t('actionCard.answerSendFailed'));
    } catch (cause) {
      if (mounted.current) setError(errorMessage(cause));
    }
    pending.current = false;
    if (mounted.current) setBusy(false);
  }

  function finish() {
    void answer(picked, typed);
  }

  async function dismiss() {
    if (!onDismiss || locked || pending.current) return;
    const focused = document.activeElement;
    const message = root.current?.closest<HTMLElement>('[data-message-id]');
    const restoreFocus = () => {
      if (
        message?.isConnected &&
        (root.current?.contains(document.activeElement) ||
          (document.activeElement === document.body && focused && !focused.isConnected))
      )
        message.focus({ preventScroll: true });
    };
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const ok = await onDismiss();
      if (ok) {
        restoreFocus();
        if (mounted.current) setSubmitted('unavailable');
        return;
      }
      if (mounted.current) setError(t('actionCard.dismissFailed'));
    } catch (cause) {
      if (mounted.current) setError(errorMessage(cause));
    }
    pending.current = false;
    if (mounted.current) setBusy(false);
  }

  if (submitted === 'unavailable' || !options.length) return <>{title}</>;
  if (submitted) return <ChoiceAnswer choices={choices} answer={submitted} title={title} />;

  return (
    <section
      ref={root}
      className="action-card answer-choices choice-card"
      data-analytics-private
      data-question-id={question.id}
      aria-labelledby={`${id}-question`}
      aria-busy={busy}
    >
      {(title || multiple) && (
        <div className="choice-card-heading">
          {title && (
            <div id={`${id}-question`} className="choice-card-title">
              {title}
            </div>
          )}
          {multiple && (
            <p className="choice-card-count" aria-live="polite">
              {count ? t('actionCard.selectedCount', { count }) : t('actionCard.pickOneOrMore')}
            </p>
          )}
        </div>
      )}
      <div
        className="choice-card-list"
        role="group"
        aria-labelledby={title ? `${id}-question` : undefined}
      >
        {options.map((option, index) => {
          const on = picked.includes(option);
          return (
            <button
              key={option.id}
              type="button"
              className="answer-choice choice-card-row"
              data-chosen={on || undefined}
              aria-pressed={multiple ? on : undefined}
              aria-disabled={locked}
              onClick={() => {
                if (!multiple) return void answer([option], '');
                if (unavailable.current || pending.current) return;
                setError('');
                setSelected((current) =>
                  on ? current.filter((value) => value !== option.id) : [...current, option.id],
                );
              }}
            >
              <ChoiceBadge index={index} on={on} />
              <ChoiceCopy label={choiceAnswerText([option])} />
            </button>
          );
        })}
        <div className="choice-card-row choice-card-input">
          <ChoiceBadge on={Boolean(typed)}>
            <PenLine size={14} />
          </ChoiceBadge>
          <input
            className="answer-choices-write"
            value={text}
            maxLength={4000}
            placeholder={t('actionCard.typeOwn')}
            aria-label={t('actionCard.typeOwn')}
            readOnly={locked}
            onChange={(event) => {
              setText(event.target.value);
              setError('');
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
              event.preventDefault();
              finish();
            }}
          />
        </div>
      </div>
      <div className="choice-card-footer">
        {error && (
          <p className="choice-card-error" role="alert">
            {error}
          </p>
        )}
        {onDismiss && (
          <button
            type="button"
            className="choice-card-skip"
            aria-disabled={locked || undefined}
            onClick={() => void dismiss()}
          >
            {t('actionCard.dismiss')}
          </button>
        )}
        {(multiple || typed) && (
          <button
            type="button"
            className="answer-choices-done choice-card-done"
            aria-disabled={locked || !count}
            onClick={finish}
          >
            {t('send')}
          </button>
        )}
      </div>
    </section>
  );
}
