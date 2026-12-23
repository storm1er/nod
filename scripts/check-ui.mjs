import { existsSync, statSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { posix, relative, resolve } from 'node:path';
import ts from 'typescript';

const root = resolve(import.meta.dirname, '..');
const webRoot = resolve(root, 'src/web');

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  return (
    await Promise.all(
      entries.map((entry) =>
        entry.isDirectory()
          ? walk(resolve(directory, entry.name))
          : [resolve(directory, entry.name)],
      ),
    )
  ).flat();
}

function toRel(absPath) {
  return relative(root, absPath).replaceAll('\\', '/');
}

function resolveCss(fromRel, specifier) {
  if (!specifier.startsWith('.')) return null;
  const target = posix.normalize(posix.join(posix.dirname(fromRel), specifier));
  const abs = resolve(root, target);
  return existsSync(abs) && statSync(abs).isFile() ? target : null;
}

function resolveCode(fromRel, specifier) {
  if (!specifier.startsWith('.')) return null;
  const base = posix.normalize(posix.join(posix.dirname(fromRel), specifier));
  const candidates = [
    base,
    base.replace(/\.js$/, '.ts'),
    base.replace(/\.js$/, '.tsx'),
    `${base}.ts`,
    `${base}.tsx`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
  ];
  for (const candidate of candidates) {
    const abs = resolve(root, candidate);
    if (existsSync(abs) && statSync(abs).isFile()) return candidate;
  }
  return null;
}

const animKeywords = new Set([
  'none',
  'infinite',
  'linear',
  'ease',
  'ease-in',
  'ease-out',
  'ease-in-out',
  'step-start',
  'step-end',
  'forwards',
  'backwards',
  'both',
  'normal',
  'reverse',
  'alternate',
  'alternate-reverse',
  'running',
  'paused',
  'initial',
  'inherit',
  'unset',
  'revert',
]);

function extractProperties(body) {
  const properties = new Set();
  for (const part of body.split(';')) {
    const colon = part.indexOf(':');
    if (colon === -1) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    if (/^--?[a-z][a-z0-9-]*$/.test(prop) || /^[a-z][a-z0-9-]*$/.test(prop)) {
      properties.add(prop);
    }
  }
  return properties;
}

function splitSelectors(header) {
  const parts = [];
  let current = '';
  let quote = null;
  let depth = 0;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i];
    if (quote) {
      if (ch === '\\') {
        current += ch + (header[++i] ?? '');
        continue;
      }
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

function parseCss(file, raw) {
  const src = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  const imports = [];
  for (const match of src.matchAll(/@import\s+['"]([^'"]+)['"]/g)) {
    const resolved = resolveCss(file, match[1]);
    if (resolved) imports.push(resolved);
  }
  const keyframes = new Set();
  for (const match of src.matchAll(/@keyframes\s+([A-Za-z_-][A-Za-z0-9_-]*)/g)) {
    keyframes.add(match[1]);
  }
  const animRefs = new Set();
  for (const match of src.matchAll(/\banimation(?:-name)?\s*:\s*([^;{}]+)/g)) {
    const value = match[1].replace(/\([^)]*\)/g, ' ');
    for (const part of value.split(',')) {
      for (const token of part.trim().split(/\s+/)) {
        if (!token) continue;
        if (animKeywords.has(token.toLowerCase())) continue;
        if (/^-?[\d.]+(?:ms|s|%)?$/.test(token)) continue;
        if (/^[A-Za-z_-][A-Za-z0-9_-]*$/.test(token)) animRefs.add(token);
      }
    }
  }

  const classes = new Set();
  const primaryClasses = new Set();
  const selectorProps = new Map();
  let index = 0;
  const length = src.length;

  function walkBlock() {
    let buffer = '';
    while (index < length) {
      const ch = src[index++];
      if (ch === '}') return;
      if (ch === ';') {
        buffer = '';
        continue;
      }
      if (ch === '{') {
        const header = buffer.trim();
        buffer = '';
        if (
          header.startsWith('@keyframes') ||
          header.startsWith('@font-face') ||
          header.startsWith('@property')
        ) {
          let depth = 1;
          while (index < length && depth > 0) {
            const next = src[index++];
            if (next === '{') depth++;
            else if (next === '}') depth--;
          }
        } else if (header.startsWith('@')) {
          walkBlock();
        } else {
          const bodyStart = index;
          let depth = 1;
          while (index < length && depth > 0) {
            const next = src[index++];
            if (next === '{') depth++;
            else if (next === '}') depth--;
          }
          const body = src.slice(bodyStart, index - 1);
          const props = extractProperties(body);
          for (const selector of splitSelectors(header)) {
            const normalized = selector.replace(/\s+/g, ' ').trim();
            if (!normalized) continue;
            if (!selectorProps.has(normalized)) selectorProps.set(normalized, new Set());
            const existing = selectorProps.get(normalized);
            for (const prop of props) existing.add(prop);
            const unquoted = normalized.replace(/(['"])(?:\\.|[^\\])*?\1/g, '');
            for (const match of unquoted.matchAll(/\.([A-Za-z_-][A-Za-z0-9_-]*)/g)) {
              classes.add(match[1]);
            }
            const firstCompound = unquoted.split(/[\s>+~]/)[0];
            for (const match of firstCompound.matchAll(/\.([A-Za-z_-][A-Za-z0-9_-]*)/g)) {
              primaryClasses.add(match[1]);
            }
          }
        }
      } else {
        buffer += ch;
      }
    }
  }

  walkBlock();
  return { imports, keyframes, animRefs, classes, primaryClasses, selectorProps };
}

function extractStringClasses(node, out) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    for (const token of node.text.trim().split(/\s+/)) {
      if (token && /^[A-Za-z_-][A-Za-z0-9_-]*$/.test(token)) out.add(token);
    }
  } else if (ts.isConditionalExpression(node)) {
    extractStringClasses(node.whenTrue, out);
    extractStringClasses(node.whenFalse, out);
  } else if (ts.isBinaryExpression(node)) {
    if (
      node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      node.operatorToken.kind === ts.SyntaxKind.BarBarToken
    ) {
      extractStringClasses(node.right, out);
    }
  } else if (ts.isParenthesizedExpression(node)) {
    extractStringClasses(node.expression, out);
  } else if (ts.isTemplateExpression(node)) {
    const headParts = node.head.text.split(/\s+/);
    if (!/\s$/.test(node.head.text)) headParts.pop();
    for (const token of headParts) {
      if (/^[A-Za-z_-][A-Za-z0-9_-]*$/.test(token)) out.add(token);
    }
    for (const span of node.templateSpans) {
      extractStringClasses(span.expression, out);
      const parts = span.literal.text.split(/\s+/);
      if (!/^\s/.test(span.literal.text)) parts.shift();
      if (span.literal.kind === ts.SyntaxKind.TemplateMiddle && !/\s$/.test(span.literal.text)) {
        parts.pop();
      }
      for (const token of parts) {
        if (/^[A-Za-z_-][A-Za-z0-9_-]*$/.test(token)) out.add(token);
      }
    }
  } else if (ts.isCallExpression(node)) {
    for (const arg of node.arguments) extractStringClasses(arg, out);
  } else if (ts.isArrayLiteralExpression(node)) {
    for (const element of node.elements) extractStringClasses(element, out);
  }
}

const allFiles = (await walk(webRoot)).map(toRel);
const cssFiles = allFiles.filter((file) => file.endsWith('.css'));
const codeFiles = allFiles.filter((file) => /\.(ts|tsx)$/.test(file) && !file.endsWith('.d.ts'));

const cssData = new Map();
await Promise.all(
  cssFiles.map(async (file) => {
    const raw = await readFile(resolve(root, file), 'utf8');
    cssData.set(file, parseCss(file, raw));
  }),
);

const codeData = new Map();

await Promise.all(
  codeFiles.map(async (file) => {
    const raw = await readFile(resolve(root, file), 'utf8');
    const source = ts.createSourceFile(
      file,
      raw,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const cssImports = [];
    const codeImports = [];
    const dynamicImports = [];
    const usedClasses = new Set();

    function visit(node) {
      if (
        ts.isImportDeclaration(node) &&
        !node.importClause?.isTypeOnly &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const spec = node.moduleSpecifier.text;
        if (spec.endsWith('.css')) {
          const resolved = resolveCss(file, spec);
          if (resolved) cssImports.push(resolved);
        } else {
          const resolved = resolveCode(file, spec);
          if (resolved) codeImports.push(resolved);
        }
      } else if (
        ts.isExportDeclaration(node) &&
        !node.isTypeOnly &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const resolved = resolveCode(file, node.moduleSpecifier.text);
        if (resolved) codeImports.push(resolved);
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length === 1 &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        const spec = node.arguments[0].text;
        if (spec.endsWith('.css')) {
          const resolved = resolveCss(file, spec);
          if (resolved) cssImports.push(resolved);
        } else {
          const resolved = resolveCode(file, spec);
          if (resolved) dynamicImports.push(resolved);
        }
      } else if (
        ts.isJsxAttribute(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'className' &&
        node.initializer
      ) {
        if (ts.isStringLiteral(node.initializer)) {
          extractStringClasses(node.initializer, usedClasses);
        } else if (ts.isJsxExpression(node.initializer) && node.initializer.expression) {
          extractStringClasses(node.initializer.expression, usedClasses);
        }
      }
      ts.forEachChild(node, visit);
    }

    visit(source);
    codeData.set(file, { cssImports, codeImports, dynamicImports, usedClasses });
  }),
);

function expandCss(start) {
  const seen = new Set();
  const stack = [...start];
  while (stack.length) {
    const current = stack.pop();
    if (seen.has(current)) continue;
    seen.add(current);
    for (const next of cssData.get(current)?.imports ?? []) stack.push(next);
  }
  return seen;
}

function syncReachable(entry) {
  const codeSeen = new Set();
  const cssStart = new Set();
  const dynTargets = new Set();
  const stack = [entry];
  while (stack.length) {
    const current = stack.pop();
    if (codeSeen.has(current)) continue;
    codeSeen.add(current);
    const data = codeData.get(current);
    if (!data) continue;
    for (const sheet of data.cssImports) cssStart.add(sheet);
    for (const next of data.codeImports) stack.push(next);
    for (const target of data.dynamicImports) dynTargets.add(target);
  }
  return { codeSeen, cssSeen: expandCss(cssStart), dynTargets };
}

const mainReach = syncReachable('src/web/main.tsx');
const foundationCss = mainReach.cssSeen;

const boundaryCache = new Map();
function getBoundary(entry) {
  if (!boundaryCache.has(entry)) boundaryCache.set(entry, syncReachable(entry));
  return boundaryCache.get(entry);
}

const guaranteedCss = new Map();
const queue = ['src/web/main.tsx'];
guaranteedCss.set('src/web/main.tsx', new Set(foundationCss));

while (queue.length) {
  const entry = queue.shift();
  const entryCss = guaranteedCss.get(entry);
  const { dynTargets } = getBoundary(entry);
  for (const target of dynTargets) {
    if (!codeData.has(target) || target.startsWith('src/web/style-guide/')) continue;
    const targetOwnCss = getBoundary(target).cssSeen;
    const pathCss = new Set([...entryCss, ...targetOwnCss]);
    if (!guaranteedCss.has(target)) {
      guaranteedCss.set(target, pathCss);
      queue.push(target);
    } else {
      const prev = guaranteedCss.get(target);
      let changed = false;
      for (const sheet of [...prev]) {
        if (!pathCss.has(sheet)) {
          prev.delete(sheet);
          changed = true;
        }
      }
      if (changed) queue.push(target);
    }
  }
}

const primaryClassDefs = new Map();
for (const [file, data] of cssData) {
  if (file.startsWith('src/web/style-guide/')) continue;
  for (const cls of data.primaryClasses) {
    if (!primaryClassDefs.has(cls)) primaryClassDefs.set(cls, new Set());
    primaryClassDefs.get(cls).add(file);
  }
}

const failures = [];
const seenClassIssues = new Set();

for (const [entry, availCss] of guaranteedCss) {
  const { codeSeen } = getBoundary(entry);
  const availableClasses = new Set();
  for (const sheet of availCss) {
    for (const cls of cssData.get(sheet)?.classes ?? []) availableClasses.add(cls);
  }
  for (const file of codeSeen) {
    const entryData = codeData.get(file);
    if (!entryData) continue;
    for (const cls of entryData.usedClasses) {
      if (availableClasses.has(cls)) continue;
      const defs = primaryClassDefs.get(cls);
      if (!defs || defs.size === 0) continue;
      const key = `${file}::${cls}`;
      if (seenClassIssues.has(key)) continue;
      seenClassIssues.add(key);
      failures.push(
        `${file}: uses .${cls} (defined in ${[...defs].sort().join(', ')}) without importing it along the ${entry} path.`,
      );
    }
  }
}

const keyframeDefs = new Map();
for (const [file, data] of cssData) {
  for (const name of data.keyframes) {
    if (!keyframeDefs.has(name)) keyframeDefs.set(name, new Set());
    keyframeDefs.get(name).add(file);
  }
}

const seenKeyframeIssues = new Set();
for (const [entry, availCss] of guaranteedCss) {
  const availableKeyframes = new Set();
  for (const sheet of availCss) {
    for (const name of cssData.get(sheet)?.keyframes ?? []) availableKeyframes.add(name);
  }
  for (const sheet of availCss) {
    if (sheet.startsWith('src/web/style-guide/')) continue;
    const data = cssData.get(sheet);
    if (!data) continue;
    for (const name of data.animRefs) {
      if (availableKeyframes.has(name)) continue;
      const defs = keyframeDefs.get(name);
      if (!defs || defs.size === 0) continue;
      const key = `${sheet}::${name}`;
      if (seenKeyframeIssues.has(key)) continue;
      seenKeyframeIssues.add(key);
      failures.push(
        `${sheet}: references @keyframes ${name} (defined in ${[...defs].sort().join(', ')}) without importing it along the ${entry} path.`,
      );
    }
  }
}

const selectorDefs = new Map();
for (const [file, data] of cssData) {
  if (file.startsWith('src/web/style-guide/')) continue;
  for (const [selector, props] of data.selectorProps) {
    if (!selector.includes('.')) continue;
    if (!selectorDefs.has(selector)) selectorDefs.set(selector, []);
    selectorDefs.get(selector).push({ file, props });
  }
}

for (const [selector, entries] of selectorDefs) {
  const nonFoundation = entries
    .filter((entry) => !foundationCss.has(entry.file))
    .sort((a, b) => a.file.localeCompare(b.file));
  if (nonFoundation.length < 2) continue;
  const conflictingFiles = new Set();
  const overlappingProps = new Set();
  for (let a = 0; a < nonFoundation.length; a++) {
    for (let b = a + 1; b < nonFoundation.length; b++) {
      const left = nonFoundation[a];
      const right = nonFoundation[b];
      if (expandCss([left.file]).has(right.file) || expandCss([right.file]).has(left.file)) {
        continue;
      }
      for (const prop of left.props) {
        if (right.props.has(prop)) {
          conflictingFiles.add(left.file);
          conflictingFiles.add(right.file);
          overlappingProps.add(prop);
        }
      }
    }
  }
  if (conflictingFiles.size > 0) {
    failures.push(
      `Conflicting selector "${selector}" (${[...overlappingProps].sort().join(', ')}) across independent stylesheets: ${[...conflictingFiles].sort().join(', ')}.`,
    );
  }
}

if (failures.length) {
  console.error(failures.sort().join('\n'));
  process.exitCode = 1;
} else {
  console.log('UI stylesheet checks passed.');
}
