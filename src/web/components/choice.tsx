import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { choiceAnswerText } from '../../shared/answer-text';
import type { AnswerChoices as AnswerChoicesValue } from '../../shared/answer-choices';
import type { Message } from '../../shared/contracts';
import { PenLine } from '../ui/common-icons';
import './choice.css';

export function ChoiceBadge({
  index,
  on = false,
  children,
}: {
  index?: number;
  on?: boolean;
  children?: ReactNode;
}) {
  return (
    <span className="choice-card-badge" data-on={on || undefined} aria-hidden="true">
      {children ?? (index === undefined ? null : String.fromCharCode(65 + index))}
    </span>
  );
}

export function ChoiceCopy({ label }: { label: string }) {
  return (
    <span className="choice-card-copy" title={label}>
      {label}
    </span>
  );
}

export function ChoiceAnswer({
  choices,
  answer,
  title,
}: {
  choices: AnswerChoicesValue;
  answer: NonNullable<Message['choiceAnswer']>;
  title: ReactNode;
}) {
  const { t } = useTranslation('common');
  return (
    <section className="action-card action-card-settled choice-card" data-analytics-private>
      {title && (
        <div className="choice-card-heading">
          <div className="choice-card-title">{title}</div>
        </div>
      )}
      <div className="choice-card-list" role="group" aria-label={t('actionCard.yourAnswer')}>
        {choices.options.map(
          (option, index) =>
            answer.choiceIds.includes(option.id) && (
              <div key={option.id} className="choice-card-row choice-card-chosen">
                <ChoiceBadge index={index} on />
                <ChoiceCopy label={choiceAnswerText([option])} />
              </div>
            ),
        )}
        {answer.text && (
          <div className="choice-card-row choice-card-chosen">
            <ChoiceBadge on>
              <PenLine size={14} />
            </ChoiceBadge>
            <span className="choice-card-written">{answer.text}</span>
          </div>
        )}
      </div>
    </section>
  );
}
