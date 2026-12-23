import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Activity } from '../../shared/contracts';
import { Check, ChevronDown } from '../ui/common-icons';
import './live-line.css';

const htmlEntities = new Map<string, string>([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', ' '],
]);

function decodeCodePoint(code: number, fallback: string) {
  return Number.isFinite(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
    ? String.fromCodePoint(code)
    : fallback;
}

function decodeEntity(match: string, body: string) {
  if (body.startsWith('#x') || body.startsWith('#X')) {
    return decodeCodePoint(Number.parseInt(body.slice(2), 16), match);
  }
  if (body.startsWith('#')) {
    return decodeCodePoint(Number(body.slice(1)), match);
  }
  return htmlEntities.get(body.toLowerCase()) ?? match;
}

function plainText(value: string) {
  const codeSpans: string[] = [];
  const protectedCode = value.replace(/`([^`]+)`/g, (_match, inner: string) => {
    const index = codeSpans.push(inner) - 1;
    return `\u0000CODE${index}\u0000`;
  });
  return protectedCode
    .replace(/!?\[([^\]]*)\]\((?:[^()\s]|\([^()\s]*\))*\)/g, '$1')
    .replace(/^\s{0,3}(?:>\s?)+/gm, '')
    .replace(/^\s{0,3}(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/\*\*([^*]+?)\*\*/g, '$1')
    .replace(/__([^_]+?)__/g, '$1')
    .replace(/~~([^~]+?)~~/g, '$1')
    .replace(/(^|[\s(])\*([^\s*](?:[^*]*?[^\s*])?)\*(?=[\s).,!?:;]|$)/g, '$1$2')
    .replace(/(^|[\s(])_([^\s_](?:[^_]*?[^\s_])?)_(?=[\s).,!?:;]|$)/g, '$1$2')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/\\([\\`*_{}[\]()#+\-.!~|&<>])/g, '$1')
    .replace(/&([a-zA-Z]+|#\d+|#x[0-9a-fA-F]+);/g, decodeEntity)
    .replace(/\u0000CODE(\d+)\u0000/g, (_match, index: string) => codeSpans[Number(index)] ?? '')
    .trim();
}

const quietMinutes = (since: string) => Math.floor((Date.now() - Date.parse(since)) / 60_000);

const idleWords = [
  'noddingAlong',
  'noddingThoughtfully',
  'connectingTheNodes',
  'wiringItUp',
  'untanglingTheWires',
  'pluggingIn',
  'workflowing',
  'tracingTheFlow',
  'followingTheThread',
  'joiningTheDots',
  'liningUpTheDominoes',
  'liningThingsUp',
  'sketchingAPlan',
  'doodlingOnANapkin',
  'mappingItOut',
  'pickingAPath',
  'rummaging',
  'sortingThePile',
  'shufflingTheDeck',
  'squintingAtTheDetails',
  'readingBetweenTheLines',
  'turningItOver',
  'weighingItUp',
  'chasingAHunch',
  'puttingTwoAndTwoTogether',
  'countingOnFingers',
  'rollingUpSleeves',
  'lookingUnderTheHood',
  'dustingOffTheToolbox',
  'warmingUpTheGears',
  'oilingTheCogs',
  'flippingSwitches',
  'tuningIn',
  'hummingQuietly',
  'untyingKnots',
  'nudgingThePieces',
  'polishingThePlan',
  'gatheringThreads',
  'findingTheRightDrawer',
  'fittingThePuzzleTogether',
];

function useQuietMinutes(since: string, enabled: boolean) {
  const [minutes, setMinutes] = useState(() => quietMinutes(since));
  useEffect(() => {
    setMinutes(quietMinutes(since));
    if (!enabled) return;
    const timer = setInterval(() => setMinutes(quietMinutes(since)), 15_000);
    return () => clearInterval(timer);
  }, [since, enabled]);
  return enabled && minutes > 0 ? minutes : 0;
}

function useIdleWord(enabled: boolean) {
  const [order] = useState(() => {
    const words = [...idleWords];
    for (let index = words.length - 1; index > 0; index--) {
      const pick = Math.floor(Math.random() * (index + 1));
      [words[index], words[pick]] = [words[pick]!, words[index]!];
    }
    return words;
  });
  const [index, setIndex] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => setIndex((current) => (current + 1) % order.length), 2500);
    return () => clearInterval(timer);
  }, [enabled, order]);
  return order[index]!;
}

export function LiveLine({
  item,
  quiet = true,
  history = true,
  clipped = false,
}: {
  item?: Activity;
  quiet?: boolean;
  history?: boolean;
  clipped?: boolean;
}) {
  const labelId = useId();
  const { t } = useTranslation('common');
  const label = useRef<HTMLSpanElement>(null);
  const step = item?.step?.trim();
  const site = item?.doing === 'tool' ? item.site : null;
  const minutes = useQuietMinutes(item?.quietSince ?? '', quiet && Boolean(item));
  const work =
    item?.doing === 'tool'
      ? item.tool
      : item?.doing === 'model' && minutes && item.model
        ? t('liveLine.waitingForModel', { model: item.model })
        : undefined;
  const described = step || (site && t('liveLine.using', { site })) || work;
  const queued = item?.doing === 'queued';
  const word = useIdleWord(!described && !queued);
  const meta = [step ? site || work : null, minutes ? t('liveLine.minutes', { minutes }) : null]
    .filter(Boolean)
    .join(' · ');
  useEffect(() => {
    if (label.current) label.current.title = described ? (label.current.textContent ?? '') : '';
  }, [described, meta]);
  const current = (
    <span className="live-line-current" id={labelId} role="status" ref={label}>
      {described ? (
        plainText(described)
      ) : queued ? (
        t('liveLine.working')
      ) : (
        <>
          <span className="sr-only">{t('liveLine.working')}</span>
          <span aria-hidden="true">{t(`liveLine.idle.${word}`)}</span>
        </>
      )}
      {meta && ` · ${meta}`}
    </span>
  );
  const recent = item?.recent ?? [];
  if (!history || !item || !(recent.length || (clipped && described))) return current;
  return (
    <details className="live-line" key={item.turnId}>
      <summary aria-labelledby={labelId}>
        {current}
        <ChevronDown size={14} aria-hidden="true" />
      </summary>
      {recent.length > 0 && (
        <ol aria-label={t('liveLine.recentActivity')}>
          {recent.map((entry) => (
            <li key={entry.id}>
              <Check size={12} aria-hidden="true" />
              <span>
                {plainText(entry.summary)}
                {entry.site && <span className="live-line-site"> · {entry.site}</span>}
              </span>
            </li>
          ))}
        </ol>
      )}
    </details>
  );
}
