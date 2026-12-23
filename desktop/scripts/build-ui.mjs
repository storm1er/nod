import { readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { prerender } from 'react-dom/static';
import { tsImport } from 'tsx/esm/api';
import { build } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

async function buildScript(output, name, entry) {
  await build({
    configFile: join(root, 'vite.config.ts'),
    mode: 'desktop',
    publicDir: false,
    root,
    base: './',
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    logLevel: 'error',
    build: {
      outDir: output,
      emptyOutDir: name === 'setup',
      lib: {
        entry: join(root, 'desktop', 'ui', entry),
        name: 'NodStartup',
        formats: ['iife'],
        fileName: () => name + '.js',
        cssFileName: name,
      },
    },
  });
}

export async function buildDesktopUI(output = join(root, 'dist', 'desktop-ui')) {
  await buildScript(output, 'setup', 'setup.tsx');
  await buildScript(output, 'launch', 'launch.ts');
  const sizes = await Promise.all(
    ['launch.js', 'setup.js', 'setup.css'].map(
      async (name) => (await stat(join(output, name))).size,
    ),
  );
  const [launch, setup, css] = sizes;
  const initial = launch + css;
  if (initial > 38000 || initial + setup > 2_300_000)
    throw new Error(
      `The desktop launcher uses ${initial}/38000 initial and ${initial + setup}/2300000 total script and style bytes. Check the startup imports.`,
    );
  const { Progress } = await tsImport('../ui/progress.tsx', {
    parentURL: import.meta.url,
    tsconfig: join(root, 'tsconfig.json'),
  });
  let html = await readFile(join(root, 'desktop', 'ui', 'index.html'), 'utf8');
  for (const id of ['local', 'remote']) {
    const { prelude } = await prerender(
      createElement(Progress, { title: 'Starting Nod…', description: ' ', local: id === 'local' }),
    );
    const opening = `<template id="${id}">`;
    if (!html.includes(opening))
      throw new Error(`The desktop launcher has no ${id} progress template.`);
    const content = await new Response(prelude).text();
    html = html.replace(opening, () => opening + content);
  }
  await writeFile(join(output, 'index.html'), html);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await buildDesktopUI();
