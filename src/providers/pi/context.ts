import { contentText, type ToolResultMessage } from '@earendil-works/pi-ai';
import type { SessionContext } from '@earendil-works/pi-coding-agent';
import { toolOutputReference } from './context-output.ts';
import { untrustedParts } from '../../shared/untrusted.ts';

const keptResultCharacters = 2000;

export function largeResultSize(result: ToolResultMessage) {
  const size = contentText(result.content).length;
  return size > keptResultCharacters ? size : 0;
}

const reads = new Set([
  'nod_tool_search',
  'read',
  'read_source',
  'web_search',
  'fetch_content',
  'get_search_content',
]);
const readActions = new Map([
  ['apps', ['SEARCH_TOOLS']],
  ['skills', ['list', 'read']],
  ['files', ['list', 'read']],
  ['memory', ['memory_find', 'memory_read', 'history_search', 'notification_preferences_get']],
  [
    'nod',
    [
      'docs_search',
      'docs_read',
      'prepared_list',
      'usage_get',
      'models_get',
      'schedule_list',
      'channels_get',
    ],
  ],
]);

export function isRead(name: string, args: Record<string, unknown>) {
  return (
    reads.has(name) ||
    (typeof args.action === 'string' && Boolean(readActions.get(name)?.includes(args.action)))
  );
}

function readKey(name: string, args: Record<string, unknown>) {
  if (!isRead(name, args)) return;
  try {
    return JSON.stringify([name, args], (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, value[key]]),
          )
        : value,
    );
  } catch {
    return;
  }
}

export function toolResultView(messages: SessionContext['messages'], started: number) {
  const calls = new Map<string, { name: string; arguments: Record<string, unknown> }>();
  const previous = new Map<string, { text: string }>();
  const recent: { text: string }[] = [];
  return messages.map((message) => {
    if (message.role !== 'toolResult') {
      calls.clear();
      if (message.role === 'assistant') {
        for (const part of message.content) if (part.type === 'toolCall') calls.set(part.id, part);
      } else if (message.role !== 'system') {
        previous.clear();
        recent.length = 0;
      }
      return message;
    }
    const { toolName, content } = message;
    const call = calls.get(message.toolCallId);
    calls.delete(message.toolCallId);
    const replace = (text: string) => ({ ...message, content: [{ type: 'text' as const, text }] });
    if (message.timestamp < started) {
      const size = largeResultSize(message);
      return size
        ? replace(
            `This ${toolName} result (${size.toLocaleString('en-US')} characters) came from an earlier request and is no longer in context. If you need its details, read the source again. Never repeat an action only to see its result.`,
          )
        : message;
    }
    const part = content.length === 1 ? content[0] : undefined;
    const key =
      !message.isError && call?.name === toolName && call.arguments
        ? readKey(toolName, call.arguments)
        : undefined;
    if (!key || part?.type !== 'text') {
      previous.clear();
      recent.length = 0;
      return message;
    }
    const { text } = part;
    const prior = previous.get(key);
    const current = prior?.text === text ? prior : { text };
    previous.set(key, current);
    recent.push(current);
    if (recent.length > 4) recent.shift();
    if (prior !== current) return message;
    const loop =
      recent.at(-3) === current && (recent.at(-2) === current || recent.at(-4) === recent.at(-2));
    const note = 'Use the result you have or try a different approach.';
    if (toolName !== 'nod_tool_search' && text.length > keptResultCharacters)
      return replace(
        toolOutputReference(
          toolName,
          content,
          'Same text as the most recent full result for this tool and these arguments.' +
            (loop ? ' ' + note : ''),
        ),
      );
    return loop
      ? { ...message, content: [...content, { type: 'text' as const, text: note }] }
      : message;
  });
}

export function appResult(message: ToolResultMessage): ToolResultMessage {
  const { toolName: tool, content } = message;
  const [part] = content;
  if (
    message.isError ||
    content.length !== 1 ||
    part?.type !== 'text' ||
    (tool !== 'apps' && !tool.startsWith('mcp__')) ||
    part.text.length < 4096
  )
    return message;
  const { text } = part;
  const { open, close } = untrustedParts(tool);
  if (!text.startsWith(open + '\n\n') || !text.endsWith('\n' + close)) return message;
  const end = text.length - close.length - 1;
  const start = text.lastIndexOf('\n', end - 1) + 1;
  const source = text.slice(start, end);
  try {
    const data = JSON.parse(source);
    if (JSON.stringify(data) !== source) return message;
    const body = data?.data ?? data;
    if (!body || typeof body !== 'object') return message;
    const lists = Array.isArray(body)
      ? []
      : Object.keys(body).filter((key) => Array.isArray(body[key]) && body[key].length >= 10);
    const [key] = lists;
    if (lists.length > 1 || (key && !/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(key))) return message;
    const list = key ? body[key] : body;
    if (!Array.isArray(list) || list.length < 10) return message;
    if (list.some((item) => !item || typeof item !== 'object' || Array.isArray(item)))
      return message;
    const path = '$' + (body === data ? '' : '.data') + (key ? '.' + key : '');
    const columns = Object.keys(list[0]);
    if (
      columns.length < 2 ||
      columns.length > 24 ||
      !list.every(
        (row) =>
          Object.keys(row).length === columns.length &&
          columns.every((key) => Object.hasOwn(row, key)),
      )
    )
      return message;
    const group = (values: unknown[]) =>
      columns.length > 12
        ? Array.from({ length: Math.ceil(values.length / 6) }, (_, i) =>
            values.slice(i * 6, i * 6 + 6),
          )
        : values;
    const table = {
      columns: group(columns),
      rows: list.map((row) => group(columns.map((key) => row[key]))),
    };
    const view =
      `The array of objects at ${path} is shown as a table. Each row follows the column order.` +
      (columns.length > 12
        ? ' Match each group of values to the same group of column names.'
        : '') +
      '\n' +
      JSON.stringify(data, (_, value) => (value === list ? table : value));
    if (view.length >= source.length * 0.8) return message;
    return {
      ...message,
      content: [{ ...part, text: text.slice(0, start) + view + text.slice(end) }],
    };
  } catch {
    return message;
  }
}

export function modelContext<
  T extends { provider: string; id: string; contextWindow: number; maxTokens: number },
>(model: T, companion?: Pick<T, 'contextWindow' | 'maxTokens'>) {
  const routed =
    model.provider === 'openrouter' && ['openrouter/free', 'openrouter/auto'].includes(model.id);
  const window = Math.min(
    model.contextWindow,
    companion?.contextWindow ?? Infinity,
    routed ? 8192 : Infinity,
  );
  const compact = window < 65_536;
  return {
    model: {
      ...model,
      contextWindow: window,
      maxTokens: Math.min(
        model.maxTokens,
        companion?.maxTokens ?? Infinity,
        model.provider === 'openrouter' || model.provider === 'hostinger' ? 32_768 : Infinity,
        Math.floor(window / (compact ? 4 : 2)),
      ),
    },
    compact,
    margin: Math.min(2048, Math.max(128, Math.floor(window / 16))),
    compaction: {
      enabled: true,
      reserveTokens: compact ? Math.floor(window / 2) : Math.max(16_384, window - 140_000),
      keepRecentTokens: compact
        ? Math.floor(window / 8)
        : Math.round(Math.min(140_000, window - 16_384) / 3),
    },
    toolOutput: {
      maxBytes: Math.min(64_000, Math.floor(window / 2)),
      maxTokens: Math.min(16_000, Math.floor(window / 8)),
      previewCharacters: 1000,
    },
  };
}
