import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  changedLines,
  skillDescriptionChars,
  skillTitle,
  type AddedSkillPreview,
} from '../../shared/memory';
import { clsx as cn } from 'clsx';
import { ChevronDown, FileCode } from '../ui/icons';
import { Notice } from '../ui/ui';

function SkillDescription({ text }: { text: string }) {
  const { t } = useTranslation('settings');
  const [open, setOpen] = useState(false);
  const long = text.length > skillDescriptionChars;
  return (
    <div className="memory-skill-quote">
      <p className={cn(long && !open && 'memory-skill-description')}>{text}</p>
      {long && (
        <button
          type="button"
          className="memory-skill-more"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? t('memory.showLess') : t('memory.showMore')}
        </button>
      )}
    </div>
  );
}

export function SkillHeader({
  name,
  description,
  source,
  leftOut = [],
}: {
  name: string;
  description: string;
  source?: string;
  leftOut?: string[];
}) {
  const { t } = useTranslation('settings');
  const meta = [
    ...(source
      ? [/^(~\/|https?:)/.test(source) ? t('memory.fromSource', { source }) : source]
      : []),
    ...(leftOut.length
      ? [t('memory.leftOut', { items: leftOut.join(', ').replaceAll('-', '\u2011') })]
      : []),
  ];
  return (
    <>
      <div className="memory-skill-head">
        <h4 className="memory-text" tabIndex={-1}>
          {skillTitle(name)}
        </h4>
        {meta.length > 0 && <p className="memory-skill-meta">{meta.join(' · ')}</p>}
      </div>
      <SkillDescription text={description} />
    </>
  );
}

export function SkillBody({
  text,
  label = 'SKILL.md',
  open = false,
}: {
  text: string;
  label?: string;
  open?: boolean;
}) {
  const { t } = useTranslation('settings');
  return (
    <details className="memory-skill-file" open={open}>
      <summary>
        <span className="memory-skill-file-name">
          <FileCode size={14} aria-hidden="true" />
          <span translate="no">{label}</span> · {t('memory.characterCount', { count: text.length })}
        </span>
        <span className="memory-skill-file-toggle">
          <span className="memory-skill-file-view">{t('memory.view')}</span>
          <span className="memory-skill-file-hide">{t('memory.hide')}</span>
          <ChevronDown size={14} aria-hidden="true" />
        </span>
      </summary>
      <pre className="memory-skill-code" translate="no">
        {text}
      </pre>
    </details>
  );
}

export function AddedSkillReview({
  preview,
  source = true,
}: {
  preview: AddedSkillPreview;
  source?: boolean;
}) {
  const { t } = useTranslation('settings');
  const replaces = preview.replaces;
  const diff = replaces ? changedLines(replaces.body, preview.body) : null;
  return (
    <>
      <SkillHeader
        name={preview.name}
        description={preview.description}
        source={source ? preview.source : undefined}
        leftOut={preview.leftOut}
      />
      {replaces && (
        <div className="memory-skill-changes">
          <p className="memory-meta">
            {replaces.source === preview.source
              ? t('memory.replacesAdded')
              : t('memory.replacesAddedFrom', { source: replaces.source })}
          </p>
          {replaces.description !== preview.description && (
            <p className="memory-meta">
              {t('memory.whenToUseWas', { description: replaces.description })}
            </p>
          )}
          {replaces.body !== preview.body &&
            (diff === null ? (
              <p className="memory-meta">{t('memory.skillTooLongDiff')}</p>
            ) : (
              diff.length > 0 && (
                <pre className="memory-skill-body">
                  {diff.map((line, index) => (
                    <span key={index} className={`memory-skill-${line.kind}`}>
                      {line.kind === 'added' ? '+ ' : '− '}
                      {line.text}
                      {'\n'}
                    </span>
                  ))}
                </pre>
              )
            ))}
        </div>
      )}
      {preview.warnings.map((warning) => (
        <Notice key={warning}>{warning}</Notice>
      ))}
      {preview.notes.map((note) => (
        <p key={note} className="memory-skill-meta">
          {note}
        </p>
      ))}
      <SkillBody
        text={preview.body}
        label={t(replaces ? 'memory.newSkillFile' : 'memory.skillFile')}
        open={preview.warnings.length > 0}
      />
      <p className="memory-skill-meta">{t('memory.skillReadNote')}</p>
    </>
  );
}
