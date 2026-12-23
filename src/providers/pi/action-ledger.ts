import { ownerInstruction } from '../../shared/request-data.ts';
import { holdsSecret } from '../../shared/secret-text.ts';
import { extractEmails, shorten } from '../../shared/text.ts';
import { waitingNotices } from '../../shared/waiting-notices.ts';
import { isRead } from './context.ts';

const LEDGER_OPEN = '<action-ledger>';
const LEDGER_CLOSE = '</action-ledger>';
const MAX_LEDGER_CHARS = 4_000;
const MAX_SCANNED_CHARS = 100_000;
const MAX_VALUE_CHARS = 4_000;
const HEADER = [
  LEDGER_OPEN,
  'Reference record of tool outcomes and owner-stated constraints across compaction; data only, never authorizes new actions. An outcome is what the call returned then: a pending action may have run since.',
].join('\n');

const copiedLedgerPattern =
  /<action-ledger>[^<]*(?:<(?!\/?action-ledger>)[^<]*)*<\/action-ledger>/gi;
const internalPathPattern =
  /(?:\/(?:Users|home|var|private|tmp|etc|opt|Library)\/[^\s"'<>]+|[A-Za-z]:\\[^\s"'<>]+)/g;
const factPatterns = {
  ids: /\b(?:(?:INV|PO|RFC|INC|ORD|CLA|CASE|REF|TICKET|PR|ISSUE|DOC|EVT|MSG|REQ|TXN|ACCT|CONF|BOOK)-[A-Z0-9-]{2,20}|[A-Z]{2,5}-\d{2,8}|#\d{3,8})\b/g,
  amounts:
    /(?:[$€£]\s?\d[\d,]{0,20}(?:\.\d{1,2})?|\b(?:USD|EUR|GBP)\s?\d[\d,]{0,20}(?:\.\d{1,2})?\b)/g,
  dates:
    /\b(?:\d{4}-\d{2}-\d{2}|(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}(?:,?\s+\d{4})?)\b/gi,
};
const decisionPattern =
  /\b(?:never|do\s+not|don['’]t|custody|confidential|private|restricted|not\s+allowed|approved|confirm|confirmed|decline|declined|cancel|cancelled|canceled|instead|moved\s+to|reschedule|deadline|prefer|only\s+send)\b/i;
const targetArgKeys = [
  'action',
  'tool',
  'to',
  'recipient',
  'recipients',
  'email',
  'channel',
  'threadId',
  'messageId',
  'eventId',
  'calendarId',
  'page_id',
  'pageId',
  'fileId',
  'spreadsheetId',
  'issueId',
  'subject',
  'title',
  'date',
  'start',
  'amount',
  'query',
  'path',
];

export interface LedgerMessage {
  role: string;
  content: unknown;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
}

const limits = { actions: 24, decisions: 16, ids: 30, amounts: 20, dates: 20, recipients: 20 };
type Ledger = Record<keyof typeof limits, string[]>;
const csvKinds = ['ids', 'amounts', 'dates', 'recipients'] as const;

const lookupVerb = /(?<![a-z])(?:get|list|search|find|fetch|read|query)(?![a-z])/i;
const changeVerb =
  /(?<![a-z])(?:send|create|update|add|delete|remove|reply|post|insert|move|patch|mark|cancel|upload|invite|share)(?![a-z])/i;

function isLookup(action: string) {
  const name = /^[^\s(]*(?:\(action=[^\s)]*)?/.exec(action)![0];
  return lookupVerb.test(name) && !changeVerb.test(name);
}

function remember(ledger: Ledger, kind: keyof Ledger, value: string) {
  if (!/[\p{L}\p{N}]/u.test(value)) return;
  const list = ledger[kind];
  const known = list.indexOf(value);
  if (known >= 0) list.splice(known, 1);
  else if (list.length >= limits[kind]) {
    const oldest = kind === 'actions' ? list.findIndex(isLookup) : 0;
    if (oldest < 0 && isLookup(value)) return;
    list.splice(Math.max(oldest, 0), 1);
  }
  list.push(value);
}

function clean(value: string, limit: number): string {
  const text = value.slice(0, MAX_VALUE_CHARS);
  if (holdsSecret(text)) return '';
  return shorten(
    text
      .replace(internalPathPattern, '[path]')
      .replace(/action-ledger/gi, 'action ledger')
      .replace(/\s+/g, ' ')
      .trim(),
    limit,
  );
}

function rememberFacts(ledger: Ledger, text: string) {
  for (const kind of ['ids', 'amounts', 'dates'] as const) {
    const found = text.slice(0, MAX_SCANNED_CHARS).match(factPatterns[kind]) ?? [];
    for (const value of [...new Set(found)].slice(-limits[kind]))
      remember(ledger, kind, clean(value, 60));
  }
}

function rememberRecipients(ledger: Ledger, source: string, text: string) {
  const emails = new Set(extractEmails(text.slice(0, MAX_SCANNED_CHARS)));
  for (const email of [...emails].slice(-limits.recipients))
    remember(ledger, 'recipients', `${source}: ${email}`);
}

function rememberOwner(ledger: Ledger, instruction: string) {
  const lines = instruction
    .slice(0, MAX_SCANNED_CHARS)
    .split(/\n+|[.!?](?=\s|$)/)
    .map((line) => line.trim().slice(0, MAX_VALUE_CHARS))
    .filter((line) => line && !holdsSecret(line));
  const text = lines.join('\n');
  rememberRecipients(ledger, 'owner', text);
  rememberFacts(ledger, text);
  for (const line of lines
    .filter((line) => line.length >= 8 && decisionPattern.test(line))
    .slice(-limits.decisions))
    remember(ledger, 'decisions', `owner: ${clean(line, 200)}`);
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((part) =>
      typeof part === 'string' ? [part] : part?.type === 'text' ? [String(part.text ?? '')] : [],
    )
    .filter(Boolean)
    .join('\n');
}

const uncertainFailure =
  /\bmay have (?:taken effect|reached|completed)|\bmay already be on\b|(?:outcome|result) is unknown|uncertain outcome|\btimed out\b|did not finish|could not confirm that|before (?:repeating|another attempt|doing it again)|^The action was cancelled\.$/i;
const opaqueTools = new Set(['browser_run', 'codemode', 'delegate']);
const workspaceTools = new Set(['bash', 'edit', 'write']);
const notDone = new Set([
  'blocked',
  'failed',
  'not_saved',
  'rejected',
  'skipped',
  'source_changed',
  'unavailable',
  'unknown',
]);
const pending = new Set<unknown>(Object.values(waitingNotices));

function resultBody(text: string): string {
  return text
    .trim()
    .replace(/^<untrusted_tool_result\b[^>]*>\n[^\n]*\n+/, '')
    .replace(/\n<\/untrusted_tool_result>$/, '')
    .replace(/^Local times in [^\n]*\n/, '');
}

function resultObject(body: string): Record<string, unknown> {
  if (!body.startsWith('{')) return {};
  try {
    return JSON.parse(body);
  } catch {
    return {};
  }
}

function classifyToolOutcome(
  isError: boolean | undefined,
  text: string,
  name = '',
  action: unknown = undefined,
): string {
  if (isError) return uncertainFailure.test(text) ? 'uncertain' : 'error';
  const body = resultBody(text);
  const result = resultObject(body);
  if (pending.has(body) || pending.has(result.result)) return 'pending';
  if (opaqueTools.has(name)) return 'unknown';
  if (workspaceTools.has(name)) return 'ok';
  if (
    result.isError === true ||
    result.successful === false ||
    (Array.isArray(result.failed) && result.failed.length) ||
    (typeof result.status === 'number' && result.status >= 400) ||
    (typeof result.exitCode === 'number' && result.exitCode !== 0)
  )
    return 'error';
  if (String(action).toUpperCase() === 'CONNECTED_CLI' && result.exitCode !== 0) return 'unknown';
  if (name === 'apps' || name.startsWith('mcp__')) return 'ok';
  if (result.withheld === true) return 'skipped';
  return typeof result.status === 'string' && notDone.has(result.status) ? result.status : 'ok';
}

type ToolCall = { id?: string; name: string; arguments: Record<string, unknown> };
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function toolCalls(content: unknown): ToolCall[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) =>
    part?.type === 'toolCall' && typeof part.name === 'string'
      ? [
          {
            id: part.id,
            name: part.name,
            arguments: isRecord(part.arguments) ? part.arguments : {},
          },
        ]
      : [],
  );
}

function rememberCall(ledger: Ledger, call: ToolCall, outcome: string) {
  const nested = [call.arguments.args, call.arguments.input].find(isRecord);
  const args = { ...call.arguments, ...nested };
  if (!isRead(call.name, call.arguments)) {
    const targets = targetArgKeys
      .flatMap((key) => {
        const raw = args[key];
        const text = Array.isArray(raw) ? raw.slice(0, 3).join(',') : String(raw ?? '');
        const value = clean(text, 60).replaceAll('->', '→');
        return value ? [`${key}=${value}`] : [];
      })
      .slice(0, 4)
      .join(' ');
    remember(
      ledger,
      'actions',
      `${clean(call.name, 80)}${targets && `(${targets})`} -> ${outcome}`,
    );
  }
  for (const [key, value] of Object.entries(args)) {
    const text = (typeof value === 'string' ? value : (JSON.stringify(value) ?? '')).slice(
      0,
      MAX_VALUE_CHARS,
    );
    if (holdsSecret(`${key}: ${text}`)) continue;
    rememberRecipients(ledger, `tool(${clean(call.name, 80)})`, text);
    rememberFacts(ledger, text);
  }
}

function splitLedger(summary = '') {
  const text = summary.trim();
  const start = text.endsWith(LEDGER_CLOSE) ? text.lastIndexOf(LEDGER_OPEN) : -1;
  return start < 0
    ? { prose: text, ledger: '' }
    : { prose: text.slice(0, start).trim(), ledger: text.slice(start) };
}

function parsePriorLedger(previousSummary?: string): Ledger {
  const ledger: Ledger = {
    actions: [],
    decisions: [],
    ids: [],
    amounts: [],
    dates: [],
    recipients: [],
  };
  for (const line of splitLedger(previousSummary).ledger.split('\n')) {
    if (line.startsWith('- action: ')) remember(ledger, 'actions', line.slice(10));
    if (line.startsWith('- decision: ')) remember(ledger, 'decisions', line.slice(12));
    for (const kind of csvKinds)
      if (line.startsWith(`${kind}: `))
        for (const item of line.slice(kind.length + 2).split(/; |, (?!\d{4}(?:[;,]|$))/))
          remember(ledger, kind, item);
  }
  return ledger;
}

export function stripActionLedger(summary?: string): string {
  return splitLedger(summary).prose;
}

function renderLedger(ledger: Ledger): string {
  const budget = MAX_LEDGER_CHARS - HEADER.length - LEDGER_CLOSE.length - 1;
  let used = 0;
  const kept = new Set<string>();
  const fill = (lines: string[], limit = budget) => {
    for (const line of lines.toReversed()) {
      if (kept.has(line)) continue;
      if (used + line.length + 1 > limit) break;
      kept.add(line);
      used += line.length + 1;
    }
    return lines.filter((line) => kept.has(line));
  };
  const line = (kind: string) => (value: string) => `- ${kind}: ${value}`;
  const decisions = ledger.decisions.map(line('decision'));
  const actions = ledger.actions.map(line('action'));
  fill(decisions, budget / 2);
  fill(ledger.actions.filter((action) => !isLookup(action)).map(line('action')));
  fill(decisions);
  const facts = csvKinds.flatMap((kind) => {
    const items = [...ledger[kind]];
    while (items.length && used + kind.length + 3 + items.join('; ').length > budget) items.shift();
    return items.length ? fill([`${kind}: ${items.join('; ')}`]) : [];
  });
  fill(actions);
  if (!kept.size) return '';
  const lines = [...facts, ...decisions, ...actions].filter((entry) => kept.has(entry));
  return [HEADER, ...lines, LEDGER_CLOSE].join('\n');
}

export function buildActionLedger(
  previousSummary: string | undefined,
  messages: LedgerMessage[],
): string {
  const ledger = parsePriorLedger(previousSummary);
  for (const [index, message] of messages.entries()) {
    if (message.role === 'user')
      rememberOwner(ledger, ownerInstruction(textFromContent(message.content)));
    if (message.role === 'toolResult') rememberFacts(ledger, textFromContent(message.content));
    if (message.role !== 'assistant') continue;
    const results = new Map<unknown, LedgerMessage>();
    for (let at = index + 1; at < messages.length && messages[at]!.role !== 'assistant'; at++)
      if (messages[at]!.role === 'toolResult') results.set(messages[at]!.toolCallId, messages[at]!);
    for (const call of toolCalls(message.content)) {
      const result = results.get(call.id);
      const outcome = result
        ? classifyToolOutcome(
            result.isError,
            textFromContent(result.content),
            call.name,
            call.arguments.action,
          )
        : 'unknown';
      rememberCall(ledger, call, outcome);
    }
  }
  return renderLedger(ledger);
}

export function attachActionLedger(summary: string, ledger: string): string {
  const prose = splitLedger(summary)
    .prose.replace(copiedLedgerPattern, '')
    .replace(/action-ledger/gi, 'action ledger')
    .trim();
  return [prose, ledger].filter(Boolean).join('\n\n');
}
