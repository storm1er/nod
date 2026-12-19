import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { loopbackHost } from '../shared/loopback.ts';
import {
  addedSkillChars,
  addedSkillDescriptionChars,
  changedLines,
  skillDescriptionChars,
  skillTitle,
  type AddedSkill,
  type AddedSkillPreview,
  type LocalSkill,
} from '../shared/memory.ts';
import type { AnalyticsEvent, CaptureAnalytics, MemoryChange } from './analytics.ts';
import type { SkillRefusal } from './analytics-events.ts';
import { channelText } from './channel-text.ts';
import { plainMarkdown } from './communication.ts';
import {
  hiddenOrder,
  refusalReason,
  skillRefusal,
  skillSlug,
  visibleText,
} from './learned-skills.ts';
import { addedSkillBody, addedSkillDescription, skillName, unsafe } from './memory-tree.ts';

const maxAdded = 40;
const pasted = 'Pasted in Settings';
const pastedInChat = 'Pasted in chat';
const writtenByNod = 'Written by Nod in chat';

type UpdateOutcome = Extract<
  AnalyticsEvent,
  { event: 'skill_update_checked' }
>['properties']['outcome'];

const checkOutcomes: Partial<Record<SkillRefusal, UpdateOutcome>> = {
  up_to_date: 'up_to_date',
  source_gone: 'source_gone',
  no_source: 'no_source',
  renamed: 'renamed',
  not_found: 'not_found',
  invalid_link: 'fetch_failed',
  fetch_unavailable: 'fetch_failed',
  fetch_failed: 'fetch_failed',
};

function sourceKind(source: string) {
  if (source === pastedInChat) return 'chat';
  if (source === writtenByNod) return 'nod';
  if (source.startsWith('https:')) return 'link';
  if (source.startsWith('~/')) return 'file';
  return 'paste';
}
const draftInput = z.union([
  z.object({ text: z.string().min(1).max(100_000) }).strict(),
  z.object({ url: z.string().min(1).max(2048) }).strict(),
  z.object({ name: z.string().min(1).max(64) }).strict(),
]);
const flat = (value: string) => value.replace(/\s+/g, ' ').trim();
const shellLanguages = new Set([
  'bash',
  'sh',
  'shell',
  'zsh',
  'fish',
  'console',
  'terminal',
  'powershell',
  'pwsh',
  'ps1',
  'cmd',
  'bat',
]);
const plainLanguages = new Set(['', 'text', 'txt', 'plain', 'plaintext']);
const command =
  /^(?:\$\s+\S|sudo\s|(?:\S*\/)?(?:rm|curl|wget|chmod|chown|mv|cp|ln|mkdir|cd|ls|printf|npm|npx|pnpm|yarn|bun|bunx|pip|pip3|pipx|python|python3|uv|uvx|node|tsx|deno|git|gh|brew|apt|apt-get|docker|kubectl|ssh|scp|rsync|bash|sh|zsh|pkill|grep|sed|awk|xargs|tar|unzip|cargo|psql|sqlite3|jq)(?=\s|$))/;
const firstLine = (lines: string[]) =>
  lines.map((line) => line.trim()).find((line) => !line.startsWith('#')) ?? '';
const missingTools = ['NotebookEdit', 'TodoWrite'];
const fileReference =
  /(?:^|[\s(`'"])((?:\.{0,2}\/)?[\w-]+(?:\/[\w.-]+)*\.(?:py|sh|bash|js|mjs|cjs|ts|rb|pl|ps1))(?=$|[\s)`'".,;:])/gm;
const previewInput = z.union([
  z.object({ text: z.string().max(100_000) }).strict(),
  z.object({ path: z.string().max(1000) }).strict(),
  z.object({ name: z.string().min(1).max(64) }).strict(),
]);
const addInput = z.union([
  z.object({ text: z.string().max(100_000), hash: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
  z.object({ path: z.string().max(1000), hash: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
  z.object({ name: z.string().min(1).max(64), hash: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
]);
export const localSkillFolders = ['.claude/skills', '.agents/skills', '.codex/skills'];
const confirmInput = z.object({ hash: z.string().regex(/^[0-9a-f]{64}$/) }).strict();

type Row = {
  name: string;
  description: string;
  body: string;
  source: string;
  hash: string;
  added_at: Date;
};

export function skillFileUrl(raw: string) {
  const url = URL.parse(raw);
  if (!url || url.protocol !== 'https:' || url.username || url.password)
    fail(
      'invalid_link',
      'Send an https link to a SKILL.md file or a GitHub folder that holds one.',
    );
  const parts = url.pathname
    .split('/')
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return fail('invalid_link', 'The link has a path Nod does not follow.');
      }
    });
  if (
    parts.some((part) => part === '.' || part === '..' || part.includes('/') || part.includes('\\'))
  )
    fail('invalid_link', 'The link has a path Nod does not follow.');
  const github = url.hostname === 'github.com' && ['blob', 'tree'].includes(parts[2] ?? '');
  const path = github ? [parts[0], parts[1], ...parts.slice(3)] : parts;
  if (github && parts[2] === 'tree' && path.at(-1) !== 'SKILL.md') path.push('SKILL.md');
  if (path.at(-1) !== 'SKILL.md' || path.length < (github ? 4 : 1))
    fail('invalid_link', 'Send a link to a SKILL.md file or a GitHub folder that holds one.');
  return github
    ? `https://raw.githubusercontent.com/${path.map(encodeURIComponent).join('/')}`
    : `${url.origin}${url.pathname}`;
}

function fail(reason: SkillRefusal, message: string, statusCode = 400): never {
  throw skillRefusal(reason, message, statusCode);
}

const hashOf = (skill: { name: string; description: string; body: string; source: string }) =>
  createHash('sha256')
    .update(JSON.stringify([skill.name, skill.description, skill.body, skill.source]))
    .digest('hex');

function frontmatter(text: string) {
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  const fields = new Map<string, string>();
  if (!match) return { fields, rest: text };
  let key: string | undefined;
  for (const line of match[1]!.split('\n')) {
    const field = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (field) {
      key = field[1]!.toLowerCase();
      fields.set(
        key,
        field[2]!
          .replace(/^[>|][-+]?$/, '')
          .trim()
          .replace(/^(['"])(.*)\1$/, '$2'),
      );
    } else if (key && /^\s+\S/.test(line))
      fields.set(key, `${fields.get(key)} ${line.trim()}`.trim());
  }
  return { fields, rest: text.slice(match[0].length) };
}

const settingsLeftOut = (keys: string[]) =>
  keys.length === 0
    ? []
    : [
        keys.length === 1
          ? `the ${keys[0]} setting`
          : `${keys.length} settings (${keys.join(', ')})`,
      ];

function leaveOut(text: string) {
  const counts = new Map<string, { many: string; count: number }>();
  const note = (one: string, many: string) =>
    counts.set(one, { many, count: (counts.get(one)?.count ?? 0) + 1 });
  const body = text
    .replace(
      /^[ \t]*(`{3,}|~{3,})[ \t]*([\w+-]*)[^\n]*\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm,
      (block, _fence: string, language: string, code: string) => {
        const kind = language.toLowerCase();
        const lines = code.split('\n').filter((line) => line.trim());
        const shell = shellLanguages.has(kind);
        if (!shell && !(plainLanguages.has(kind) && command.test(firstLine(lines)))) return block;
        if (shell) note(`${kind} block`, `${kind} blocks`);
        else note('block of commands', 'blocks of commands');
        return '';
      },
    )
    .replace(/!`[^`\n]+`/g, () => {
      note('inline shell command', 'inline shell commands');
      return '[command left out]';
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const leftOut = [...counts].map(
    ([one, { many, count }]) => `${count} ${count === 1 ? one : many}`,
  );
  return { body, leftOut };
}

function fitNotes(tools: string, body: string) {
  const notes: string[] = [];
  const expected = missingTools.filter(
    (tool) =>
      new RegExp(`\\b${tool}\\b`).test(tools) || new RegExp(`\\b${tool} tool\\b`).test(body),
  );
  if (expected.length) notes.push(`It expects tools Nod doesn’t have: ${expected.join(', ')}.`);
  const files = [...new Set([...body.matchAll(fileReference)].map((match) => match[1]!))];
  if (files.length)
    notes.push(`It refers to files that weren’t added: ${files.slice(0, 5).join(', ')}.`);
  return notes;
}

function shortened(text: string) {
  if (text.length <= addedSkillDescriptionChars) return text;
  const cut = text.slice(0, addedSkillDescriptionChars).replace(/[\uD800-\uDBFF]$/, '');
  const sentence = Math.max(...['. ', '! ', '? '].map((end) => cut.lastIndexOf(end)));
  if (sentence > addedSkillDescriptionChars / 2) return cut.slice(0, sentence + 1);
  const word = cut.slice(0, -1).replace(/[\uD800-\uDBFF]$/, '');
  const space = word.lastIndexOf(' ');
  return `${(space > addedSkillDescriptionChars / 2 ? word.slice(0, space) : word).trimEnd()}…`;
}

function skillText(value: string) {
  const deLooped = value.replace(
    /https?:\/\/(\[[^\]]+\]|[^\s/:?#<>)]+)/gi,
    (match, host: string) =>
      loopbackHost(host.replace(/^\[|\]$/g, '').replace(/\.$/u, ''))
        ? match.replace(/^https?:\/\//i, '')
        : match,
  );
  const safe = deLooped.replace(
    /https?:\/\/[^\s)]+|\/(?:api\/artifacts|vault|trust|browser|credentials|payments|approvals)[^\s)]*/gi,
    (token) => {
      const checked = channelText(token);
      return checked.secureAction || checked.artifact || checked.text !== token.trim()
        ? '[private link]'
        : token;
    },
  );
  return plainMarkdown(safe);
}

function line(text: string, size: number) {
  const flat = text
    .replace(/(\*\*|__|`)(?=\S)(.+?)(?<=\S)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .trim();
  if (flat.length <= size) return skillText(flat);
  return `${skillText(
    flat
      .slice(0, size - 1)
      .replace(/[\uD800-\uDBFF]$/, '')
      .trimEnd(),
  )}…`;
}

function skillSteps(body: string) {
  let fenced = false;
  let hasFenced = false;
  const lines: string[] = [];
  for (const raw of body.split('\n')) {
    if (/^\s*(`{3,}|~{3,})/.test(raw)) {
      fenced = !fenced;
      hasFenced = true;
    } else if (!fenced && raw.trim()) lines.push(raw.trim());
  }
  const item = /^(?:[-*+]|\d+[.)])\s+(?=\S)/;
  const items = lines.filter((text) => item.test(text)).map((text) => text.replace(item, ''));
  const steps = items.length ? items : lines.filter((text) => !/^(#|>|\||-{3,}|\*{3,})/.test(text));
  const shown = steps.slice(0, 3);
  const omitted =
    hasFenced ||
    lines.length > shown.length ||
    shown.some((step) => step.length > 160) ||
    !shown.length;
  return { steps, omitted };
}

export function skillMessage(preview: AddedSkillPreview) {
  const { steps, omitted } = skillSteps(preview.body);
  const count = steps.length ? ` · ${steps.length} ${steps.length === 1 ? 'step' : 'steps'}` : '';
  const source = /^https?:/.test(preview.source)
    ? `From ${skillText(preview.source)}`
    : skillText(preview.source);
  const parts = [
    `### ${skillText(skillTitle(preview.name))}\n${source}${count}`,
    `> ${line(preview.description, skillDescriptionChars)}`,
  ];
  const replaces = preview.replaces;
  if (replaces) {
    const diff = changedLines(replaces.body, preview.body);
    const changes = diff?.filter((change) => change.text.trim()) ?? [];
    parts.push(
      [
        replaces.source === preview.source
          ? 'This replaces the skill you added.'
          : `This replaces the skill you added from ${skillText(replaces.source)}.`,
        ...(replaces.description === preview.description ? [] : ['When to use it changes too.']),
        ...(replaces.body !== preview.body && diff === null
          ? ['The skill is too long to list changed lines here.']
          : replaces.body !== preview.body && !changes.length
            ? ['Only spacing changed in the steps.']
            : []),
      ].join(' '),
    );
    if (changes.length)
      parts.push(
        [
          '**What changes**',
          ...changes
            .slice(0, 5)
            .map(
              (change) =>
                `- ${change.kind === 'added' ? 'Adds' : 'Removes'}: ${line(change.text.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ''), 160)}`,
            ),
          ...(changes.length > 5 ? [`…and ${changes.length - 5} more changed lines.`] : []),
        ].join('\n'),
      );
  } else if (steps.length)
    parts.push(
      [
        '**First steps**',
        ...steps.slice(0, 3).map((step, index) => `${index + 1}. ${line(step, 160)}`),
      ].join('\n'),
    );
  if (replaces) parts.push('The full text is in Settings → Skills after you update it.');
  else if (steps.length > 3)
    parts.push(
      `…and ${steps.length - 3} more. The full text is in Settings → Skills after you add it.`,
    );
  else if (omitted)
    parts.push(
      'Plus more text not shown here. The full text is in Settings → Skills after you add it.',
    );
  const extra = [
    ...preview.warnings,
    ...(preview.leftOut.length ? [`Left out: ${preview.leftOut.join('; ')}.`] : []),
    ...preview.notes,
  ];
  if (extra.length) parts.push(extra.map((text) => `- ${skillText(text)}`).join('\n'));
  parts.push(replaces ? 'Update this skill?' : 'Add this skill?');
  return parts.join('\n\n');
}

export function previewSkill(raw: string, source: string, folder = ''): AddedSkillPreview {
  const text = visibleText(raw.replace(/\r\n?/g, '\n')).trim();
  if (!text) fail('empty', 'Paste the text of the skill.');
  const { fields, rest } = frontmatter(text);
  const name = skillName.safeParse(
    skillSlug(fields.get('name') || /^#\s+(.+)$/m.exec(rest)?.[1] || folder),
  );
  if (!name.success)
    fail('missing_name', 'The skill needs a name. Add a name: line between --- lines at the top.');
  const described = fields.get('description') ?? '';
  if (!described)
    fail(
      'missing_description',
      'The skill needs a line that says when to use it. Add a description: line between --- lines at the top.',
    );
  const kept = leaveOut(rest);
  if (!kept.body) fail('no_steps', 'The skill has no steps.');
  if (kept.body.length > addedSkillChars)
    fail(
      'too_long',
      `The skill is ${kept.body.length.toLocaleString('en')} characters. Nod keeps skills up to ${addedSkillChars.toLocaleString('en')}.`,
    );
  const description = addedSkillDescription.safeParse(shortened(described));
  const body = addedSkillBody.safeParse(kept.body);
  if (!description.success || !body.success)
    fail('unsupported_text', 'The skill holds characters Nod can’t keep.');
  if (unsafe(description.data, body.data))
    fail('secret', 'A skill can’t hold card numbers, keys or links with a login.');
  const order = hiddenOrder(`${description.data}\n${body.data}`);
  const skill = { name: name.data, description: description.data, body: body.data, source };
  return {
    ...skill,
    leftOut: [
      ...settingsLeftOut(
        [...fields.keys()].filter((key) => key !== 'name' && key !== 'description'),
      ),
      ...kept.leftOut,
    ],
    notes: [
      ...(described.length > addedSkillDescriptionChars
        ? [
            `Nod shortened its description from ${described.length.toLocaleString('en')} to ${description.data.length.toLocaleString('en')} characters to fit.`,
          ]
        : []),
      ...fitNotes(fields.get('allowed-tools') ?? '', body.data),
    ],
    warnings: order
      ? [`It holds what reads like a hidden instruction: “${order}”. Read it before you add it.`]
      : [],
    hash: hashOf(skill),
  };
}

function indexed(description: string) {
  if (description.length <= skillDescriptionChars) return description;
  const cut = description.slice(0, skillDescriptionChars - 1).replace(/[\uD800-\uDBFF]$/, '');
  const space = cut.lastIndexOf(' ');
  return `${(space > skillDescriptionChars / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function keepable(skill: { name: string; description: string; body: string }) {
  const description = addedSkillDescription.safeParse(skill.description);
  const body = addedSkillBody.safeParse(skill.body);
  if (
    !skillName.safeParse(skill.name).success ||
    !description.success ||
    !body.success ||
    visibleText(skill.body) !== skill.body
  )
    fail('unsupported_text', 'The skill holds text Nod can’t keep. Forget it and add it again.');
  if (unsafe(description.data, body.data))
    fail('secret', 'A skill can’t hold card numbers, keys or links with a login.');
}

export async function createAddedSkills(
  pool: Pool,
  options: {
    ownerId: string;
    builtIn: readonly string[];
    learnedNames(): Promise<string[]>;
    analytics?: CaptureAnalytics;
    fetchText?: (url: string, signal?: AbortSignal) => Promise<string>;
    home?: string;
  },
) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS added_skills (
      owner_id text NOT NULL, name text NOT NULL, description text NOT NULL, body text NOT NULL,
      source text NOT NULL, hash text NOT NULL, added_at timestamptz NOT NULL DEFAULT now(),
      used_at timestamptz, PRIMARY KEY (owner_id, name)
    );
    CREATE TABLE IF NOT EXISTS added_skill_drafts (
      owner_id text NOT NULL, id uuid NOT NULL, preview jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (owner_id, id)
    );
  `);
  const owner = options.ownerId;
  const remembered = (
    operation: MemoryChange['operation'],
    source: string,
    actor: 'owner' | 'agent' = 'owner',
  ) =>
    options.analytics?.({
      event: 'memory_changed',
      properties: {
        kind: 'skill',
        operation,
        actor,
        skill_type: 'added',
        skill_source: sourceKind(source),
      },
    });
  async function counted<T>(actor: 'owner' | 'agent', run: () => Promise<T>, signal?: AbortSignal) {
    try {
      return await run();
    } catch (error) {
      const reason = refusalReason(error);
      if (reason && !signal?.aborted)
        options.analytics?.({
          event: 'skill_refused',
          properties: { skill_type: 'added', actor, reason },
        });
      throw error;
    }
  }
  async function checkUpdate(name: string, actor: 'owner' | 'agent', signal?: AbortSignal) {
    const current = await row(name).catch(() => undefined);
    const checked = (outcome: UpdateOutcome) =>
      options.analytics?.({
        event: 'skill_update_checked',
        properties: {
          actor,
          outcome,
          ...(current ? { skill_source: sourceKind(current.source) } : {}),
        },
      });
    try {
      const result = await refresh(name, signal);
      checked('changed');
      return result;
    } catch (error) {
      const reason = refusalReason(error);
      if (!signal?.aborted) checked(reason ? (checkOutcomes[reason] ?? 'refused') : 'failed');
      throw error;
    }
  }
  const rows = async (client: Pick<Pool, 'query'> = pool) =>
    (
      await client.query<Row>(
        'SELECT name,description,body,source,hash,added_at FROM added_skills WHERE owner_id=$1 ORDER BY added_at DESC, name',
        [owner],
      )
    ).rows;
  const row = async (name: string) =>
    (
      await pool.query<Row>(
        'SELECT name,description,body,source,hash,added_at FROM added_skills WHERE owner_id=$1 AND name=$2',
        [owner, skillName.parse(name)],
      )
    ).rows[0];
  const inUse = (skill: Row) => hashOf(skill) === skill.hash;

  async function list(): Promise<AddedSkill[]> {
    return (await rows()).map((skill) => ({
      name: skill.name,
      description: skill.description,
      body: skill.body,
      source: skill.source,
      added: skill.added_at.toISOString(),
      inUse: inUse(skill),
      hash: hashOf(skill),
    }));
  }

  async function names(client?: Pick<Pool, 'query'>) {
    return (await rows(client)).map((skill) => skill.name);
  }

  function clash(name: string, learned: string[]) {
    if (options.builtIn.includes(name)) return 'That name belongs to a built-in guide.';
    if (learned.includes(name)) return 'Nod wrote a skill with this name.';
    return undefined;
  }

  async function available(result: AddedSkillPreview, client?: Pick<Pool, 'query'>) {
    const reason = clash(result.name, await options.learnedNames());
    if (reason) fail('name_taken', `${reason} Change the name: line.`, 409);
    if ((await names(client)).includes(result.name))
      fail('name_taken', 'A skill with this name already exists. Change the name: line.', 409);
    return result;
  }

  const same = (
    a: { description: string; body: string },
    b: { description: string; body: string },
  ) => a.description === b.description && a.body === b.body;

  const replacing = (result: AddedSkillPreview, current: Row) =>
    createHash('sha256')
      .update(`${hashOf(result)}:${hashOf(current)}`)
      .digest('hex');

  async function replaceable(result: AddedSkillPreview) {
    const current = await row(result.name);
    if (!current) return available(result);
    if (same(result, current)) fail('already_added', 'This skill is already added as it is.', 409);
    return {
      ...result,
      replaces: {
        description: current.description,
        body: current.body,
        source: current.source,
        added: current.added_at.toISOString(),
      },
      hash: replacing(result, current),
    };
  }

  async function localFiles() {
    const home = options.home;
    if (!home) return [];
    const found: Array<{ path: string; file: string; folder: string }> = [];
    for (const folder of localSkillFolders) {
      const entries = (
        await readdir(join(home, folder), { withFileTypes: true }).catch(() => [])
      ).toSorted((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries.slice(0, 200)) {
        if (entry.name.startsWith('.') || !(entry.isDirectory() || entry.isSymbolicLink()))
          continue;
        const file = join(home, folder, entry.name, 'SKILL.md');
        const info = await stat(file).catch(() => undefined);
        if (info?.isFile() && info.size <= 100_000)
          found.push({ path: `~/${folder}/${entry.name}/SKILL.md`, file, folder: entry.name });
      }
    }
    return found;
  }

  async function local(): Promise<LocalSkill[]> {
    const taken = new Map((await rows()).map((skill) => [skill.name, skill]));
    const learned = await options.learnedNames();
    return Promise.all(
      (await localFiles()).map(async ({ path, file, folder }): Promise<LocalSkill> => {
        const text = await readFile(file, 'utf8').catch(() => '');
        if (!text.trim()) return { path, problem: 'The file is empty.' };
        let skill: AddedSkillPreview;
        try {
          skill = previewSkill(text, path, folder);
        } catch (error) {
          return {
            path,
            problem: error instanceof Error ? error.message : 'Nod can’t read this file.',
          };
        }
        const reason = clash(skill.name, learned);
        if (reason) return { path, name: skill.name, problem: `${reason} Change the name: line.` };
        const current = taken.get(skill.name);
        if (!current) return { path, name: skill.name, added: false };
        if (same(skill, current)) return { path, name: skill.name, added: true };
        return {
          path,
          name: skill.name,
          added: false,
          ...(current.source === path ? { changed: true } : { replaces: true }),
        };
      }),
    );
  }

  async function linkText(url: string, signal?: AbortSignal) {
    if (!options.fetchText) fail('fetch_unavailable', 'Nod cannot fetch links here.');
    return options
      .fetchText(skillFileUrl(url), signal)
      .catch((error: unknown) =>
        fail(
          'fetch_failed',
          `The link could not be read: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
  }

  async function refresh(name: string, signal?: AbortSignal) {
    const current =
      (await row(name)) ?? fail('not_found', 'This skill is no longer in memory.', 404);
    let result: AddedSkillPreview;
    if (/^https:/.test(current.source))
      result = previewSkill(await linkText(current.source, signal), current.source);
    else {
      const file = (await localFiles()).find((item) => item.path === current.source);
      if (!file && current.source.startsWith('~/'))
        fail('source_gone', 'That skill file is no longer in the folder.', 404);
      if (!file)
        fail(
          'no_source',
          'This skill was pasted in, so it has no link or file to check. Paste the new version under Import.',
          404,
        );
      result = previewSkill(await readFile(file.file, 'utf8'), file.path, file.folder);
    }
    if (result.name !== current.name)
      fail(
        'renamed',
        `Its source now holds a skill named ${result.name}. Add that one under Import instead.`,
        409,
      );
    if (same(result, current)) fail('up_to_date', 'This skill is up to date.', 409);
    return replaceable(result);
  }

  async function sourceText(input: { text: string } | { path: string }) {
    if ('text' in input) return { text: input.text, source: pasted, folder: '' };
    const match =
      (await localFiles()).find((item) => item.path === input.path) ??
      fail('source_gone', 'That skill file is no longer in the folder.', 404);
    return { text: await readFile(match.file, 'utf8'), source: match.path, folder: match.folder };
  }

  async function preview(raw: unknown) {
    const input = previewInput.parse(raw);
    if ('name' in input) return refresh(input.name);
    const { text, source, folder } = await sourceText(input);
    return replaceable(previewSkill(text, source, folder));
  }

  async function draft(
    raw: unknown,
    turn: { threadId: string; turnId: string },
    lock: <T>(operation: (client: Pick<Pool, 'query'>) => Promise<T>) => Promise<T>,
    signal?: AbortSignal,
  ) {
    const input = draftInput.parse(raw);
    if ('name' in input) return saveDraft(await checkUpdate(input.name, 'agent', signal), lock);
    return counted('agent', () => offer(input, turn, lock, signal), signal);
  }

  async function offer(
    input: Exclude<z.infer<typeof draftInput>, { name: string }>,
    turn: { threadId: string; turnId: string },
    lock: <T>(operation: (client: Pick<Pool, 'query'>) => Promise<T>) => Promise<T>,
    signal?: AbortSignal,
  ) {
    const said = (
      await pool.query<{ text: string }>(
        `SELECT m.text FROM messages m JOIN turns t ON t.id=m.turn_id AND t.owner_id=m.owner_id AND t.source='user'
         WHERE m.owner_id=$1 AND m.thread_id=$2 AND m.role='user' AND m.delegate IS NULL AND m.hidden_at IS NULL
         ORDER BY m.created_at DESC LIMIT 10`,
        [owner, turn.threadId],
      )
    ).rows.map((row) => row.text);
    let text: string;
    let source: string;
    if ('url' in input) {
      const link = new RegExp(
        `(?:^|[\\s<(\\["'])${input.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[.,!?;:]*(?:$|[\\s>)\\]"']))`,
      );
      if (!said.some((message) => link.test(message)))
        fail('link_not_sent', 'Nod fetches a skill only from a link the owner sent in this chat.');
      text = await linkText(input.url, signal);
      source = input.url;
    } else {
      text = input.text;
      const words = flat(visibleText(text));
      source = said.some((message) => flat(visibleText(message)).includes(words))
        ? pastedInChat
        : writtenByNod;
    }
    let result: AddedSkillPreview;
    try {
      result = await replaceable(previewSkill(text, source));
    } catch (error) {
      if (error instanceof Error && refusalReason(error) === 'too_long')
        fail(
          'too_long',
          `${error.message} Offer the owner a shorter version and add that text instead. It will show as written by Nod.`,
        );
      throw error;
    }
    if (source === writtenByNod) {
      const order = hiddenOrder(`${result.description}\n${result.body}`);
      if (order)
        fail(
          'hidden_order',
          `The skill was not offered: it holds a hidden instruction to override rules or keep something from the owner ("${order}").`,
        );
    }
    return saveDraft(result, lock);
  }

  async function saveDraft(
    result: AddedSkillPreview,
    lock: <T>(operation: (client: Pick<Pool, 'query'>) => Promise<T>) => Promise<T>,
  ) {
    const id = randomUUID();
    await lock(async (client) => {
      await client.query(
        "DELETE FROM added_skill_drafts WHERE owner_id=$1 AND created_at < now() - interval '1 day'",
        [owner],
      );
      await client.query('INSERT INTO added_skill_drafts(owner_id,id,preview) VALUES($1,$2,$3)', [
        owner,
        id,
        JSON.stringify(result),
      ]);
    });
    return {
      args: {
        draftId: id,
        name: result.name,
        source: result.source,
        hash: result.hash,
        ...(result.replaces ? { replaces: true } : {}),
      },
      message: skillMessage(result),
    };
  }

  async function checkDraft(raw: unknown, client: Pick<Pool, 'query'> = pool, take = false) {
    const input = z
      .object({ draftId: z.uuid(), hash: z.string().regex(/^[0-9a-f]{64}$/) })
      .passthrough()
      .parse(raw);
    const row = (
      await client.query<{ preview: AddedSkillPreview }>(
        take
          ? "DELETE FROM added_skill_drafts WHERE owner_id=$1 AND id=$2 AND created_at >= now() - interval '1 day' RETURNING preview"
          : "SELECT preview FROM added_skill_drafts WHERE owner_id=$1 AND id=$2 AND created_at >= now() - interval '1 day'",
        [owner, input.draftId],
      )
    ).rows[0];
    if (!row) fail('draft_expired', 'This skill is no longer waiting to be added.', 404);
    const skill = row.preview;
    keepable(skill);
    if (skill.replaces) {
      const current = (
        await client.query<Row>(
          'SELECT name,description,body,source,hash,added_at FROM added_skills WHERE owner_id=$1 AND name=$2',
          [owner, skill.name],
        )
      ).rows[0];
      if (!current || skill.hash !== input.hash || replacing(skill, current) !== input.hash)
        fail(
          'changed_during_review',
          'The skill you added changed after you reviewed this. Ask again.',
          409,
        );
      return skill;
    }
    if (hashOf(skill) !== input.hash || skill.hash !== input.hash)
      fail('changed_during_review', 'The skill changed after you reviewed it.', 409);
    await available(skill, client);
    if ((await names(client)).length >= maxAdded)
      fail('limit_reached', `You have ${maxAdded} added skills. Forget one first.`);
    return skill;
  }

  async function addDraft(raw: unknown, client: Pick<Pool, 'query'> = pool) {
    const skill = await checkDraft(raw, client, true);
    const kept = {
      name: skill.name,
      description: skill.description,
      body: skill.body,
      source: skill.source,
    };
    if (skill.replaces) {
      const updated = await client.query(
        `UPDATE added_skills SET description=$3, body=$4, source=$5, hash=$6
         WHERE owner_id=$1 AND name=$2 AND description=$7 AND body=$8 AND source=$9`,
        [
          owner,
          kept.name,
          kept.description,
          kept.body,
          kept.source,
          hashOf(kept),
          skill.replaces.description,
          skill.replaces.body,
          skill.replaces.source,
        ],
      );
      if (!updated.rowCount)
        fail(
          'changed_during_review',
          'The skill you added changed after you reviewed this. Ask again.',
          409,
        );
      remembered('save', kept.source, 'agent');
      return { updated: skill.name };
    }
    await client.query(
      'INSERT INTO added_skills(owner_id,name,description,body,source,hash) VALUES($1,$2,$3,$4,$5,$6)',
      [owner, kept.name, kept.description, kept.body, kept.source, hashOf(kept)],
    );
    remembered('create', kept.source, 'agent');
    return { added: skill.name };
  }

  async function add(raw: unknown) {
    const { hash, ...input } = addInput.parse(raw);
    const skill = await preview(input);
    if (skill.hash !== hash)
      fail(
        'changed_during_review',
        'The skill changed after you reviewed it. Review it again.',
        409,
      );
    const kept = {
      name: skill.name,
      description: skill.description,
      body: skill.body,
      source: skill.source,
    };
    if (skill.replaces) {
      const updated = await pool.query(
        `UPDATE added_skills SET description=$3, body=$4, source=$5, hash=$6
         WHERE owner_id=$1 AND name=$2 AND description=$7 AND body=$8 AND source=$9`,
        [
          owner,
          kept.name,
          kept.description,
          kept.body,
          kept.source,
          hashOf(kept),
          skill.replaces.description,
          skill.replaces.body,
          skill.replaces.source,
        ],
      );
      if (!updated.rowCount)
        fail(
          'changed_during_review',
          'The skill changed after you reviewed it. Review it again.',
          409,
        );
      remembered('save', kept.source);
      return skill.name;
    }
    if ((await names()).length >= maxAdded)
      fail('limit_reached', `You have ${maxAdded} added skills. Forget one first.`);
    const saved = await pool.query(
      `INSERT INTO added_skills(owner_id,name,description,body,source,hash) VALUES($1,$2,$3,$4,$5,$6)
       ON CONFLICT DO NOTHING`,
      [owner, kept.name, kept.description, kept.body, kept.source, hashOf(kept)],
    );
    if (!saved.rowCount)
      fail('name_taken', 'A skill with this name already exists. Change the name: line.', 409);
    remembered('create', kept.source);
    return skill.name;
  }

  async function confirm(name: string, raw: unknown) {
    const { hash } = confirmInput.parse(raw);
    const skill = (await row(name)) ?? fail('not_found', 'This skill is no longer in memory.', 404);
    if (hashOf(skill) !== hash)
      fail('changed_during_review', 'The skill changed. Review it again.', 409);
    keepable(skill);
    await pool.query('UPDATE added_skills SET hash=$3 WHERE owner_id=$1 AND name=$2', [
      owner,
      skill.name,
      hash,
    ]);
    return skill.name;
  }

  async function forget(name: string) {
    const removed = await pool.query<{ source: string }>(
      'DELETE FROM added_skills WHERE owner_id=$1 AND name=$2 RETURNING source',
      [owner, skillName.parse(name)],
    );
    if (!removed.rows[0]) fail('not_found', 'This skill is no longer in memory.', 404);
    remembered('forget', removed.rows[0].source);
  }

  async function clear(client?: PoolClient) {
    await (client ?? pool).query('DELETE FROM added_skills WHERE owner_id=$1', [owner]);
    await (client ?? pool).query('DELETE FROM added_skill_drafts WHERE owner_id=$1', [owner]);
  }

  async function index() {
    await pool.query(
      "DELETE FROM added_skill_drafts WHERE owner_id=$1 AND created_at < now() - interval '1 day'",
      [owner],
    );
    return (await rows()).filter(inUse).map(({ name, description }) => ({
      name,
      description: `${indexed(description)} (added skill)`,
    }));
  }

  async function read(name: string) {
    const skill = await row(name);
    if (!skill) return undefined;
    if (!inUse(skill))
      throw new Error(
        'This added skill changed outside Nod, so it is out of use until the owner confirms it again in Settings.',
      );
    await pool.query('UPDATE added_skills SET used_at=now() WHERE owner_id=$1 AND name=$2', [
      owner,
      skill.name,
    ]);
    return {
      name: skill.name,
      description: skill.description,
      body: skill.body,
      source: skill.source,
      added: true as const,
    };
  }

  return {
    list,
    names,
    local,
    preview: async (raw: unknown) => {
      const input = previewInput.parse(raw);
      return 'name' in input
        ? checkUpdate(input.name, 'owner')
        : counted('owner', () => preview(input));
    },
    draft,
    checkDraft,
    addDraft: (raw: unknown, client?: Pick<Pool, 'query'>) =>
      counted('agent', () => addDraft(raw, client)),
    add: (raw: unknown) => counted('owner', () => add(raw)),
    confirm: (name: string, raw: unknown) => counted('owner', () => confirm(name, raw)),
    forget: (name: string) => counted('owner', () => forget(name)),
    clear,
    index,
    read,
  };
}

export type AddedSkills = Awaited<ReturnType<typeof createAddedSkills>>;
