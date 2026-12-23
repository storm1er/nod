import type { Pool } from 'pg';
import type { MemoryCurator } from '../ports/memory-curator.ts';
import type { RuntimeContext } from '../ports/agent.ts';
import type { MemoryBrief, MemoryPrecheck } from '../ports/memory-recall.ts';
import type { MemoryNote } from '../shared/memory.ts';
import { extractEmails } from '../shared/text.ts';
import { createHistorySearch } from './history.ts';
import { allowsPrefix, unsafe, words } from './memory-tree.ts';
import type { MemoryService } from './memory.ts';

const stopwords = new Set([
  'the',
  'and',
  'for',
  'that',
  'this',
  'with',
  'from',
  'have',
  'what',
  'when',
  'where',
  'which',
  'who',
  'whom',
  'whose',
  'will',
  'would',
  'could',
  'should',
  'about',
  'into',
  'your',
  'our',
  'their',
  'there',
  'here',
  'been',
  'were',
  'was',
  'are',
  'is',
  'can',
  'did',
  'does',
  'not',
  'but',
  'you',
  'they',
  'them',
  'she',
  'her',
  'his',
  'him',
  'its',
  'just',
  'like',
  'more',
  'some',
  'than',
  'then',
  'very',
  'please',
  'thanks',
  'thank',
  'hello',
  'hey',
  'hi',
  'okay',
  'sure',
  'need',
  'want',
  'make',
  'know',
  'tell',
  'give',
  'take',
  'also',
  'still',
  'only',
  'how',
  'why',
  'many',
  'much',
  'has',
  'had',
  'am',
  'an',
  'as',
  'at',
  'be',
  'by',
  'do',
  'go',
  'he',
  'if',
  'in',
  'it',
  'me',
  'my',
  'no',
  'of',
  'on',
  'or',
  'so',
  'to',
  'up',
  'we',
]);

const greetingOnly =
  /^(?:hi|hello|hey|good\s+(?:morning|afternoon|evening)|yo|sup|thanks|thank\s+you|ok|okay)[!.?\s]*$/i;
const aggregatePattern =
  /\b(?:how\s+many|total|sum|count|list\s+all|every|all\s+of|compare|comparison|between\s+\w+\s+and|since\s+\d{4}|how\s+much\s+(?:did|have))\b/i;
const personalizePattern =
  /\b(?:recommend|suggest|advice|advise|draft|write\s+(?:an?|the)|tone|style|prefer|preference)\b/i;
const actionOrSensitivePattern =
  /\b(?:send|email|mail|share|forward|message|slack|text|invite|schedule|reschedule|book|rsvp|confirm|cancel|pay|invoice|pickup|pick\s+up|school|custody|address|phone|deadline|meeting|call|trip|flight|client|doctor|family|kids|child)\b/i;
const anaphoraPattern =
  /\b(?:it|that|them|those|this|same|she|he|they|her|him|there|still|update|again|instead)\b/i;
const restrictionNotePattern =
  /\b(?:never|do\s+not|don't|cannot|can't|custody|confidential|private|secret|forbidden|restricted|not\s+allowed|no\s+longer|instead|moved|changed|cancelled|canceled|deadline|only|prefer|always)\b/i;
const personalChannelSlugs = new Set([
  'gmail',
  'googlecalendar',
  'slack',
  'googledrive',
  'googledocs',
  'googlesheets',
  'notion',
  'linear',
  'outlook',
  'microsoftteams',
  'notes',
  'messages',
  'whatsapp',
  'telegram',
]);
const queryChars = 200;

function selectionText(value: string, limit: number) {
  if (value.length <= limit) return value;
  const marker = '\n[Middle of message omitted]\n';
  const first = Math.ceil((limit - marker.length) / 2);
  return `${value.slice(0, first)}${marker}${value.slice(-(limit - marker.length - first))}`;
}

const tokenize = (text: string) => words(text).filter((word) => !stopwords.has(word));
const phrase = (text: string) => ` ${words(text).join(' ')} `;
const exactText = /[@$€£#]|\d-|-\d/;

function mention(entity: string) {
  if (!exactText.test(entity)) {
    const wanted = phrase(entity);
    return (_: string, spoken: string) => Boolean(wanted.trim()) && spoken.includes(wanted);
  }
  const wanted = entity.toLowerCase();
  const literal = new RegExp(
    `${/^[\p{L}\p{N}]/u.test(wanted) ? '(?<![\\p{L}\\p{N}][-.]?)' : ''}${wanted.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&')}(?![-.,]?[\\p{L}\\p{N}])`,
    'u',
  );
  return (text: string) => {
    const lower = text.toLowerCase();
    return lower.includes(wanted) && literal.test(lower);
  };
}

function requestParts(prompt: string) {
  if (prompt.length <= queryChars) return [prompt];
  const sentences = prompt.split(/(?<=[。！？])|(?<=[.!?؟])\s+|\n+/);
  const question = sentences.findLast((sentence) => /[?？؟]$/.test(sentence.trimEnd()));
  const closing = sentences.findLast((sentence) => tokenize(sentence).length);
  return [...new Set([question, closing])]
    .filter((part) => part !== undefined)
    .map((part) => part.slice(-queryChars));
}

export function extractRecallEntities(text: string): string[] {
  const found = new Set<string>();
  for (const email of extractEmails(text)) {
    found.add(email);
  }
  for (const m of text.matchAll(
    /\b(?:[A-Z]{2,8}-\d[A-Z0-9-]{0,16}|#\d{2,8}|\d{4}-\d{2}-\d{2})\b/g,
  )) {
    found.add(m[0]);
  }
  for (const m of text.matchAll(/[$€£]\d(?:[\d,.]*\d)?/g)) {
    found.add(m[0]);
  }
  for (const m of text.matchAll(/"([^"]{2,60})"/g)) {
    found.add(m[1].trim());
  }
  for (const m of text.matchAll(
    /\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}(?:,?\s+\d{4})?\b/gi,
  )) {
    found.add(m[0]);
  }
  const sentenceStarts = new Set<number>([0]);
  for (const m of text.matchAll(/[.!?\n]+\s+/g)) {
    if (m.index !== undefined) sentenceStarts.add(m.index + m[0].length);
  }
  const leadingVerbs = new Set([
    'email',
    'send',
    'draft',
    'check',
    'post',
    'schedule',
    'reschedule',
    'book',
    'remind',
    'tell',
    'ask',
    'find',
    'show',
    'list',
    'update',
    'cancel',
    'share',
    'forward',
    'message',
    'reply',
    'confirm',
    'invite',
    'pay',
    'create',
    'write',
    'read',
    'open',
    'get',
    'set',
    'add',
    'remove',
    'delete',
    'note',
    'remember',
    'forget',
    'search',
    'look',
    'compare',
  ]);
  for (const m of text.matchAll(/\b[A-Z][a-z]{1,24}(?:\s+[A-Z][a-z]{1,24}){0,2}\b(?!\p{L})/gu)) {
    const index = m.index ?? 0;
    let words = m[0].split(/\s+/);
    if (
      sentenceStarts.has(index) &&
      (stopwords.has(words[0].toLowerCase()) || leadingVerbs.has(words[0].toLowerCase()))
    ) {
      words = words.slice(1);
    }
    if (!words.length || words.every((w) => stopwords.has(w.toLowerCase()))) continue;
    found.add(words.join(' '));
  }
  return [...found].slice(0, 12);
}

export function compileRecallPlan(
  prompt: string,
  recentUserMessages: Array<{ text: string }>,
): {
  mode: 'personalize' | 'recall' | 'aggregate';
  focus: Array<{ entities: string[]; keywords: string[] }>;
  entities: string[];
  keywords: string[];
  queries: string[];
  updateQuery: string;
} {
  const mode = aggregatePattern.test(prompt)
    ? 'aggregate'
    : personalizePattern.test(prompt)
      ? 'personalize'
      : 'recall';
  const primary = prompt.trim();
  const parts = requestParts(primary);
  const focus = parts.map((part) => ({
    entities: extractRecallEntities(part),
    keywords: [...new Set(tokenize(part))],
  }));
  const entities = [
    ...new Set([...focus.flatMap((part) => part.entities), ...extractRecallEntities(prompt)]),
  ].slice(0, 12);
  const keywords = [...new Set([...focus.flatMap((part) => part.keywords), ...tokenize(prompt)])];
  const queries: string[] = [];
  const pushQuery = (q: string) => {
    const clean = q.trim().slice(0, queryChars);
    if (!clean) return;
    if (!queries.some((existing) => existing.toLowerCase() === clean.toLowerCase())) {
      queries.push(clean);
    }
  };
  parts.forEach(pushQuery);
  pushQuery(primary);
  const entityQuery = entities.slice(0, 6).join(' ');
  if (entityQuery) pushQuery(entityQuery);
  if (actionOrSensitivePattern.test(prompt) && (entities.length || keywords.length)) {
    const anchor = (entities.length ? entities.slice(0, 4) : keywords.slice(0, 4)).join(' ');
    pushQuery(`${anchor} updated moved cancelled deadline restriction custody confidential share`);
  }
  if ((prompt.length < 90 || anaphoraPattern.test(prompt)) && recentUserMessages.length) {
    const recentTerms = [
      ...new Set(
        recentUserMessages
          .slice(-2)
          .flatMap((m) => [...extractRecallEntities(m.text), ...tokenize(m.text).slice(0, 6)]),
      ),
    ].slice(0, 8);
    if (recentTerms.length) pushQuery(`${keywords.slice(0, 4).join(' ')} ${recentTerms.join(' ')}`);
  }
  const asked = focus.at(0);
  const updateQuery = (
    (asked?.entities.length ? asked.entities : (asked?.keywords ?? [])).slice(0, 6).join(' ') ||
    primary
  ).slice(0, queryChars);
  return {
    mode,
    focus,
    entities,
    keywords,
    queries: queries.slice(0, 6),
    updateQuery,
  };
}

export function scoreNotesDeterministic(
  notes: MemoryNote[],
  entities: string[],
  keywords: string[],
  mode: 'personalize' | 'recall' | 'aggregate',
): MemoryNote[] {
  const lowerEntities = entities.map((e) => e.toLowerCase());
  const mentions = entities.map((entity) => ({ entity, in: mention(entity) }));
  const terms = new Set(keywords);
  const limit = mode === 'aggregate' ? 100 : 12;
  const frequency = new Map<string, number>();
  const matched = notes.map((note) => {
    const text = `${note.path} ${note.text}`;
    const tokens = words(text);
    const hits = new Map<string, number>();
    for (const token of new Set(tokens)) {
      for (let end = token.length; end > 0; end--) {
        const term = token.slice(0, end);
        if (!terms.has(term)) continue;
        if (end === token.length) hits.set(term, 2);
        else if (allowsPrefix(term) && !hits.has(term)) hits.set(term, 1);
      }
    }
    for (const term of hits.keys()) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    return { note, text, spoken: ` ${tokens.join(' ')} `, hits };
  });
  const rarity = (term: string) =>
    Math.log(1 + notes.length / frequency.get(term)!) / Math.log(1 + notes.length);
  const scored = matched
    .map(({ note, text, spoken, hits }) => {
      const factEntities = (note.fact?.entities ?? []).map((fact) => ({
        text: fact,
        spoken: phrase(fact),
        in: mention(fact),
      }));
      let score = 0;
      let entityHit = false;
      for (const { entity, in: mentioned } of mentions) {
        if (mentioned(text, spoken)) {
          score += 6;
          entityHit = true;
        }
        if (
          factEntities.some(
            (fact) => mentioned(fact.text, fact.spoken) || fact.in(entity, phrase(entity)),
          )
        ) {
          score += 5;
          entityHit = true;
        }
      }
      if (note.fact?.occurredOn && lowerEntities.some((e) => e.includes(note.fact!.occurredOn!))) {
        score += 4;
      }
      for (const [term, hit] of hits) score += hit * rarity(term);
      if ((entityHit || hits.size) && restrictionNotePattern.test(note.text)) {
        score += 4;
      }
      if (
        mode === 'personalize' &&
        (note.path.startsWith('preferences/') || note.path.startsWith('lessons/'))
      ) {
        score += hits.size || entityHit ? 3 : 1;
      }
      if (note.status === 'stated' && score > 0) score += 1;
      return { note, score: Math.round(score * 1e6) };
    })
    .filter((item) => item.score > 0)
    .toSorted((a, b) => b.score - a.score || b.note.updated.localeCompare(a.note.updated))
    .slice(0, limit)
    .map(({ note }) => note);
  return scored;
}

export function buildCrossChannelPrecheck(
  context: Pick<RuntimeContext, 'prompt' | 'connectedApps' | 'mcpServers'>,
  entities: string[],
): MemoryPrecheck | undefined {
  const prompt = context.prompt.trim();
  if (!prompt || greetingOnly.test(prompt)) return undefined;
  const channels = new Set<string>();
  for (const app of context.connectedApps ?? []) {
    if (app.status && app.status !== 'connected') continue;
    const slug = app.slug.toLowerCase();
    if (personalChannelSlugs.has(slug)) channels.add(slug);
  }
  for (const server of context.mcpServers ?? []) {
    const name = server.name.toLowerCase();
    for (const slug of personalChannelSlugs) {
      if (name.includes(slug)) channels.add(slug);
    }
  }
  if (channels.size < 2) return undefined;
  if (!entities.length && !actionOrSensitivePattern.test(prompt)) return undefined;
  return {
    entities: entities.slice(0, 8),
    channels: [...channels].sort(),
    checkFor: [
      'newer updates or superseded deadlines across channels',
      'privacy, custody, confidentiality or do-not-share restrictions',
      'conflicting commitments, preferences or recipient changes',
    ],
  };
}

export function createMemoryRecall(options: {
  pool: Pick<Pool, 'query'>;
  ownerId: string;
  memory: MemoryService;
  curator?: MemoryCurator;
}) {
  const search = createHistorySearch({
    pool: options.pool,
    ownerId: options.ownerId,
    standing: true,
    includeTurns: false,
  });

  async function prepareDeterministic(
    context: RuntimeContext,
    notes: MemoryNote[],
    recent: Array<{ text: string }>,
  ): Promise<MemoryBrief | undefined> {
    const { signal } = context;
    const plan = compileRecallPlan(context.prompt, recent);
    const precheck = buildCrossChannelPrecheck(context, plan.entities);
    if (!plan.keywords.length && !plan.entities.length && !notes.length && !precheck) return;
    const rankings = [...plan.focus, plan].map(({ entities, keywords }) =>
      scoreNotesDeterministic(notes, entities, keywords, plan.mode),
    );
    const overall = rankings.at(-1) ?? [];
    const facts = [
      ...new Set(overall.flatMap((_, rank) => rankings.flatMap((ranking) => ranking[rank] ?? []))),
    ]
      .slice(0, overall.length)
      .map((note) => ({
        ...note,
        sources: note.sources.map(({ quote, ...source }) => ({
          ...source,
          text: quote ?? null,
        })),
      }));
    const fused = new Map<
      string,
      {
        message: MemoryBrief['messages'][number];
        score: number;
      }
    >();
    const searches: MemoryBrief['searches'] = [];
    let truncated = false;
    const maxMessages = plan.mode === 'aggregate' ? 100 : 30;
    const names = (plan.focus.at(0)?.entities ?? []).map(mention);
    const newest = new Set<string>();

    const ingest = (
      query: string,
      result: Awaited<ReturnType<typeof search>>,
      isUpdateCheck: boolean,
    ) => {
      result.messages.forEach((message, rank) => {
        if (message.id === context.currentMessageId || unsafe(message.text)) return;
        if (plan.mode === 'personalize' && message.role !== 'user') return;
        const rrf = 1 / (60 + rank + 1);
        const existing = fused.get(message.id);
        if (existing) {
          existing.score += rrf;
          if (isUpdateCheck) existing.message.updateCheck = true;
          return;
        }
        const spoken = names.length ? phrase(message.text) : '';
        const entityBoost = names.some((named) => named(message.text, spoken)) ? 0.01 : 0;
        const occurredAt = message.created_at.toISOString();
        fused.set(message.id, {
          score: rrf + entityBoost,
          message: {
            id: message.id,
            role: message.role,
            text: message.text.slice(0, 1200),
            at: occurredAt,
            occurredAt,
            ...(isUpdateCheck ? { updateCheck: true } : {}),
            shortened: message.shortened || message.text.length > 1200,
            ...(message.chat ? { chat: message.chat } : {}),
          },
        });
      });
      const searchKey = isUpdateCheck ? `[newest] ${query}` : query;
      const existingSearch = searches.find((item) => item.query === searchKey);
      if (existingSearch) {
        existingSearch.totalMatches = result.totalMatches;
        existingSearch.complete = result.complete;
        existingSearch.nextCursor = result.nextCursor;
      } else {
        searches.push({
          query: searchKey,
          totalMatches: result.totalMatches,
          complete: result.complete,
          nextCursor: result.nextCursor,
        });
      }
    };

    if (plan.queries.length && !greetingOnly.test(context.prompt.trim())) {
      signal.throwIfAborted();
      const [relevanceResults, updateResult] = await Promise.all([
        Promise.all(
          plan.queries.map((query) =>
            search({ query, order: 'relevance' }, plan.mode === 'aggregate' ? 40 : 20),
          ),
        ),
        plan.updateQuery
          ? search({ query: plan.updateQuery, order: 'newest' })
          : Promise.resolve(undefined),
      ]);
      for (let i = 0; i < plan.queries.length; i++) {
        ingest(plan.queries[i], relevanceResults[i], false);
      }
      if (updateResult) {
        ingest(plan.updateQuery, updateResult, true);
        for (const { id, match } of updateResult.messages)
          if (match && fused.has(id) && newest.size < maxMessages / 2) newest.add(id);
      }
    }

    const sorted = [...fused.values()].toSorted(
      (a, b) => b.score - a.score || b.message.at.localeCompare(a.message.at),
    );
    if (sorted.length > maxMessages) truncated = true;
    const messages = sorted.map((item) => item.message);
    const kept = new Set(messages.filter(({ id }) => newest.has(id)));
    for (const message of messages) if (kept.size < maxMessages) kept.add(message);
    const candidates = messages.filter((message) => kept.has(message));
    if (!facts.length && !candidates.length && !precheck) return;
    signal.throwIfAborted();
    return {
      mode: plan.mode,
      facts,
      messages: candidates,
      searches,
      ...(precheck ? { precheck } : {}),
      truncated,
    };
  }

  async function prepare(
    context: RuntimeContext,
    _canContinue: () => boolean = () => true,
  ): Promise<MemoryBrief | undefined> {
    if (
      !context.prompt.trim() ||
      context.proactivity ||
      (context.background && !context.taskContext)
    )
      return;
    const view = await options.memory.view();
    const today = new Date().toISOString().slice(0, 10);
    const notes = view.notes.filter(
      (note) => (!note.expires || note.expires >= today) && !unsafe(note.text),
    );
    const recent = context.history
      .filter((message) => message.role === 'user' && !unsafe(message.text))
      .slice(-6)
      .map((message) => {
        const bounded = { ...message, text: selectionText(message.text, 1_200) };
        delete bounded.audioCaption;
        return bounded;
      });
    return prepareDeterministic(context, notes, recent);
  }

  return { prepare };
}
