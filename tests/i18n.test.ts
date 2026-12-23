import assert from 'node:assert/strict';
import test from 'node:test';
import { IntlMessageFormat } from 'intl-messageformat';
import {
  fallbackLanguage,
  isLanguageCode,
  languageDir,
  languages,
  resolveLanguage,
  translations,
} from '../src/shared/locales/index.ts';

function flatten(value: unknown, prefix = ''): Map<string, string> {
  const leaves = new Map<string, string>();
  if (typeof value === 'string') leaves.set(prefix, value);
  else if (value && typeof value === 'object')
    for (const [key, child] of Object.entries(value))
      for (const [path, leaf] of flatten(child, prefix ? `${prefix}.${key}` : key))
        leaves.set(path, leaf);
  return leaves;
}

function countPounds(node: unknown): number {
  if (Array.isArray(node)) {
    let total = 0;
    for (const child of node) total += countPounds(child);
    return total;
  }
  if (!node || typeof node !== 'object') return 0;
  const entry = node as Record<string, unknown>;
  let total = entry.type === 'pound' ? 1 : 0;
  for (const child of Object.values(entry)) total += countPounds(child);
  return total;
}

function collect(
  node: unknown,
  out: {
    args: Set<string>;
    tags: Set<string>;
    plurals: Map<string, Set<string>>;
    casePounds: Map<string, number>;
    pounds: number;
  },
): void {
  if (Array.isArray(node)) {
    for (const child of node) collect(child, out);
    return;
  }
  if (!node || typeof node !== 'object') return;
  const entry = node as Record<string, unknown>;
  if (typeof entry.variableName === 'string') out.args.add(entry.variableName);
  if (typeof entry.tag === 'string') out.tags.add(entry.tag);
  if (typeof entry.pluralType === 'string' && typeof entry.value === 'string') {
    const cases = out.plurals.get(entry.value) ?? new Set<string>();
    for (const [name, option] of Object.entries((entry.options ?? {}) as Record<string, unknown>)) {
      cases.add(name);
      const key = `${entry.value}\u0000${name}`;
      out.casePounds.set(key, (out.casePounds.get(key) ?? 0) + countPounds(option));
    }
    out.plurals.set(entry.value, cases);
  }
  if (entry.type === 'pound') out.pounds++;
  for (const child of Object.values(entry)) collect(child, out);
}

function messageArguments(locale: string, message: string) {
  const formatter = new IntlMessageFormat(message, locale, undefined, { ignoreTag: true });
  const ast = (formatter as unknown as { ast: unknown }).ast;
  const out = {
    args: new Set<string>(),
    tags: new Set<string>(),
    plurals: new Map<string, Set<string>>(),
    casePounds: new Map<string, number>(),
    pounds: 0,
  };
  collect(ast, out);
  for (const match of message.matchAll(/<\/?([a-zA-Z][\w-]*|\d+)>/g)) out.tags.add(match[1]);
  return out;
}

test('every language registers a resource file per namespace of English', () => {
  const namespaces = Object.keys(translations.en);
  assert.ok(namespaces.length > 0);
  for (const code of Object.keys(translations)) {
    assert.deepEqual(
      Object.keys(translations[code as keyof typeof translations]).sort(),
      [...namespaces].sort(),
      `${code} must ship exactly the namespaces of English`,
    );
    for (const namespace of namespaces) {
      const english = flatten(translations.en[namespace]);
      const translated = flatten(translations[code as keyof typeof translations][namespace]);
      const missing = [...english.keys()].filter((key) => !translated.has(key));
      const extra = [...translated.keys()].filter((key) => !english.has(key));
      assert.deepEqual(missing, [], `${code}/${namespace} is missing keys`);
      assert.deepEqual(extra, [], `${code}/${namespace} has keys English does not`);
    }
  }
});

test('translations keep exactly the placeholders of English', () => {
  const samples = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 17, 20, 21, 100, 101, 1000, 1000001];
  for (const code of Object.keys(translations)) {
    if (code === fallbackLanguage) continue;
    const observed = new Set<string>(
      samples.map((value) => new Intl.PluralRules(code).select(value)),
    );
    for (const namespace of Object.keys(translations.en)) {
      const english = flatten(translations.en[namespace]);
      const translated = flatten(translations[code as keyof typeof translations][namespace]);
      for (const [key, message] of english) {
        const source = messageArguments('en', message);
        const target = messageArguments(code, translated.get(key)!);
        assert.deepEqual(
          [...target.args].sort(),
          [...source.args].sort(),
          `${code}/${namespace}:${key} changes the placeholders of English`,
        );
        assert.deepEqual(
          [...target.tags].sort(),
          [...source.tags].sort(),
          `${code}/${namespace}:${key} changes the rich-text tags of English`,
        );
        assert.deepEqual(
          [...target.plurals.keys()].sort(),
          [...source.plurals.keys()].sort(),
          `${code}/${namespace}:${key} changes the plural arguments of English`,
        );
        for (const [argument, sourceCases] of source.plurals) {
          const targetCases = target.plurals.get(argument)!;
          assert.ok(sourceCases.has('other') && targetCases.has('other'));
          const sourceOtherPounds = source.casePounds.get(`${argument}\u0000other`) ?? 0;
          for (const pluralCase of targetCases) {
            assert.ok(
              pluralCase === 'other' || pluralCase.startsWith('=') || observed.has(pluralCase),
              `${code}/${namespace}:${key} uses plural case ${pluralCase}, which ${code} does not have`,
            );
            const expected =
              source.casePounds.get(`${argument}\u0000${pluralCase}`) ?? sourceOtherPounds;
            assert.equal(
              target.casePounds.get(`${argument}\u0000${pluralCase}`) ?? 0,
              expected,
              `${code}/${namespace}:${key} changes the # marks of plural case ${pluralCase}`,
            );
          }
        }
      }
    }
  }
});

test('every catalog message parses and every value is non-empty', () => {
  for (const [code, resources] of Object.entries(translations))
    for (const [namespace, messages] of Object.entries(resources))
      for (const [key, value] of flatten(messages, namespace)) {
        new IntlMessageFormat(value, code, undefined, { ignoreTag: true });
        assert.ok(value.trim().length > 0, `${value} ${key} is empty`);
      }
});

test('the language registry answers code, direction and browser detection', () => {
  for (const [code, name, dir] of [
    ['bg', 'Български', 'ltr'],
    ['cs', 'Čeština', 'ltr'],
    ['da', 'Dansk', 'ltr'],
    ['de', 'Deutsch', 'ltr'],
    ['el', 'Ελληνικά', 'ltr'],
    ['en', 'English', 'ltr'],
    ['es', 'Español', 'ltr'],
    ['et', 'Eesti', 'ltr'],
    ['fi', 'Suomi', 'ltr'],
    ['fr', 'Français', 'ltr'],
    ['ga', 'Gaeilge', 'ltr'],
    ['he', 'עברית', 'rtl'],
    ['hr', 'Hrvatski', 'ltr'],
    ['hu', 'Magyar', 'ltr'],
    ['it', 'Italiano', 'ltr'],
    ['lt', 'Lietuvių', 'ltr'],
    ['lv', 'Latviešu', 'ltr'],
    ['mt', 'Malti', 'ltr'],
    ['nl', 'Nederlands', 'ltr'],
    ['pl', 'Polski', 'ltr'],
    ['pt', 'Português', 'ltr'],
    ['ro', 'Română', 'ltr'],
    ['sk', 'Slovenčina', 'ltr'],
    ['sl', 'Slovenščina', 'ltr'],
    ['sv', 'Svenska', 'ltr'],
  ] as const) {
    assert.ok(isLanguageCode(code));
    assert.equal(languageDir(code), dir);
    assert.equal(languages[code].name, name);
  }
  assert.ok(!isLanguageCode('xx'));
  assert.ok(!isLanguageCode(42));
  assert.equal(fallbackLanguage, 'en');
  assert.equal(languageDir('fr'), languages.fr.dir);
  assert.equal(languageDir('he'), 'rtl');
  assert.equal(languageDir('nl'), 'ltr');
  assert.equal(languageDir('xx'), 'ltr');
  assert.equal(languageDir(null), 'ltr');
  assert.equal(resolveLanguage(['fr-FR', 'fr', 'en']), 'fr');
  assert.equal(resolveLanguage(['tr', 'fr']), 'fr');
  assert.equal(resolveLanguage(['fr', 'tr']), 'fr');
  assert.equal(resolveLanguage(['he-IL']), 'he');
  assert.equal(resolveLanguage(['nl-BE']), 'nl');
  assert.equal(resolveLanguage(['pt-PT']), 'pt');
  assert.equal(resolveLanguage([]), null);
});

test('preferences accept only registered interface languages', async () => {
  const { validatePreferences } = await import('../src/server/preferences.ts');
  assert.deepEqual(validatePreferences({ language: 'fr' }), { language: 'fr' });
  assert.deepEqual(validatePreferences({ language: null }), { language: null });
  assert.throws(() => validatePreferences({ language: 'zz' }), /supported language/);
});
