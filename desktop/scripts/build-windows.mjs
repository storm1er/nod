import { copyEngineSource } from './engine-source.mjs';
import { cp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';
import { assetHash } from '../runtime/assets.mjs';
import { windowsDatabaseLibraries, windowsSystemLibraries } from '../runtime/database.mjs';
import { copyBundleSource, copyEngineDependencies } from './engine-dependencies.mjs';
import { buildDesktopUI } from './build-ui.mjs';
import { copyPostgres, copyWindowsRuntime } from './postgres-binaries.mjs';
import { copyAgentDesktop, desktopBuildOptions, hardenElectron, run } from './release-tools.mjs';
import { signWindowsFiles, windowsCodeFiles } from './windows-signing.mjs';
import { checkRelease } from '../../.github/scripts/prepare-desktop-release.mjs';

if (process.platform !== 'win32' || process.arch !== 'x64')
  throw new Error('Build the Windows app on Windows x64.');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const output = join(root, 'dist/windows');
const stage = join(root, 'dist/windows-staging');
const source = join(stage, 'app');
const engine = join(stage, 'engine');
const assets = resolve(
  process.env.NOD_RUNTIME_ASSETS || join(root, '.local/windows-runtime-assets'),
);
const configuration = JSON.parse(await readFile(join(root, 'desktop/package.json'), 'utf8'));
const electronChecksums = JSON.parse(
  await readFile(join(root, 'desktop/node_modules/electron/checksums.json')),
);
const signed = process.env.NOD_RELEASE_BUILD === 'true';
const buildOptions = desktopBuildOptions();
const updateSourceUrl = process.env.NOD_DESKTOP_UPDATE_SOURCE_URL;
if (
  updateSourceUrl &&
  (!URL.canParse(updateSourceUrl) ||
    new URL(updateSourceUrl).protocol !== 'https:' ||
    new URL(updateSourceUrl).username ||
    new URL(updateSourceUrl).password ||
    /[?#]/.test(updateSourceUrl))
)
  throw new Error('The desktop update source must be a credential-free HTTPS URL.');
const manifest = JSON.parse(await readFile(join(assets, 'manifest.json'), 'utf8'));
if (
  manifest.platform !== 'win32-x64' ||
  (await stat(join(assets, 'guest.tar.gz'))).size !== manifest.guest.bytes ||
  (await assetHash(join(assets, 'guest.tar.gz'))) !== manifest.guest.sha256
)
  throw new Error('The Windows runtime failed its integrity check.');
await rm(stage, { recursive: true, force: true });
await mkdir(source, { recursive: true });
await mkdir(engine, { recursive: true });
await mkdir(output, { recursive: true });
await copyEngineSource({ root, target: engine, platform: 'win32' });
await copyEngineDependencies({ root, target: engine, platform: 'win32', arch: 'x64' });
await copyPostgres({ target: engine, platform: 'win32', arch: 'x64' });
const visualRuntime = await copyWindowsRuntime(engine);
const windowsLibraries = await windowsSystemLibraries(
  join(process.env.SystemRoot || 'C:\\Windows', 'System32'),
);
for (const name of windowsLibraries)
  if (/^(?:vcruntime|msvcp|concrt|vccorlib|vcomp)\d/.test(name)) windowsLibraries.delete(name);
const postgresLibraries = await windowsDatabaseLibraries(
  join(engine, 'postgres/bin'),
  windowsLibraries,
);
if (postgresLibraries.missing.length)
  throw new Error(
    `The Windows build is missing libraries that PostgreSQL loads: ${postgresLibraries.missing.join(', ')}.`,
  );
const postgresFiles = join(stage, 'postgres-files.nsh');
await writeFile(
  postgresFiles,
  postgresLibraries.files
    .map(
      (file) =>
        `IfFileExists "$INSTDIR\\resources\\engine\\postgres\\bin\\${file}" 0 install_failed\n`,
    )
    .join(''),
);
console.log('Windows engine files prepared.');
for (const path of ['main', 'preload'])
  await copyBundleSource(join(root, 'desktop', path), join(source, path));
await buildDesktopUI(join(source, 'ui'));
const runtime = join(engine, 'windows-runtime');
await mkdir(join(runtime, 'bin'), { recursive: true });
await run(
  'go',
  [
    'build',
    '-trimpath',
    '-ldflags=-s -w -H=windowsgui',
    '-o',
    join(runtime, 'bin/docker.exe'),
    join(root, 'desktop/runtime/wsl-docker_windows.go'),
  ],
  { env: { ...process.env, GOOS: 'windows', GOARCH: 'amd64', CGO_ENABLED: '0' }, timeout: 300_000 },
);
console.log('Windows transport built.');
configuration.version = process.env.NOD_DESKTOP_VERSION || configuration.version;
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(configuration.version))
  throw new Error('The Windows release version is invalid.');
manifest.releaseTag = `nod-v${configuration.version}`;
const electronVersion = configuration.devDependencies.electron;
configuration.nodBuild = {
  source: await run('git', ['-C', root, 'rev-parse', 'HEAD'], { output: 'stdout' }),
  builtAt: new Date().toISOString(),
  platform: 'win32-x64',
  ...(updateSourceUrl ? { updateSourceUrl } : {}),
  ...buildOptions,
};
delete configuration.devDependencies;
delete configuration.scripts;
await writeFile(join(source, 'package.json'), JSON.stringify(configuration, null, 2));
const [application] = await packager({
  dir: source,
  out: output,
  name: configuration.productName,
  executableName: 'nod',
  appVersion: configuration.version,
  electronVersion,
  download: { checksums: electronChecksums },
  platform: 'win32',
  arch: 'x64',
  win32metadata: { CompanyName: 'n8n GmbH', ProductName: 'Nod', FileDescription: 'Nod' },
  icon: join(root, 'desktop/assets/nod.ico'),
  asar: false,
  prune: false,
  overwrite: true,
});
console.log('Windows application packaged.');
await rename(engine, join(application, 'resources/engine'));
await cp(visualRuntime, application, { recursive: true });
await hardenElectron(join(application, 'nod.exe'));
await copyAgentDesktop(application, 'win32', 'x64');
if (signed) await signWindowsFiles(await windowsCodeFiles(application));
const installedRuntime = join(application, 'resources/engine/windows-runtime');
manifest.transport = {
  file: 'bin/docker.exe',
  sha256: await assetHash(join(installedRuntime, 'bin/docker.exe')),
};
await writeFile(join(installedRuntime, 'manifest.json'), JSON.stringify(manifest, null, 2));
await cp(join(assets, 'guest.tar.gz'), join(output, 'nod-Runtime-win32-x64.tar.gz'));
const installer = join(output, 'nod-Setup-x64.exe');
const nsis =
  process.env.NOD_NSIS ||
  join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'NSIS/makensis.exe');
console.log('Building the Windows installer.');
await run(
  nsis,
  [
    `/DAPP_DIR=${application}`,
    `/DOUTPUT=${installer}`,
    `/DVERSION=${configuration.version}`,
    `/DICON=${join(root, 'desktop/assets/nod.ico')}`,
    `/DPOSTGRES_FILES=${postgresFiles}`,
    ...(signed
      ? [
          `/DNODE=${process.execPath}`,
          `/DSIGNER=${join(root, 'desktop/scripts/windows-signing.mjs')}`,
        ]
      : []),
    join(root, 'desktop/scripts/windows-installer.nsi'),
  ],
  { timeout: 1_200_000 },
);
if (signed) await signWindowsFiles([installer]);
await writeFile(
  join(output, 'SHA256SUMS'),
  `${await assetHash(installer)}  nod-Setup-x64.exe\n${await assetHash(join(output, 'nod-Runtime-win32-x64.tar.gz'))}  nod-Runtime-win32-x64.tar.gz\n`,
);
console.log(`Windows installer ready: ${installer}`);

let releaseHighlights;
if (signed && process.env.NOD_RELEASE_PLAN)
  releaseHighlights = (await checkRelease(root, configuration.version)).highlights;
else {
  try {
    const releaseManifest = JSON.parse(await readFile(join(root, 'desktop/release.json'), 'utf8'));
    if (
      releaseManifest.version === configuration.version &&
      typeof releaseManifest.highlights === 'string' &&
      releaseManifest.highlights.trim()
    )
      releaseHighlights = releaseManifest.highlights.trim();
  } catch {}
}
const guest = join(output, 'nod-Runtime-win32-x64.tar.gz');
await writeFile(
  join(output, 'release-win32-x64.json'),
  JSON.stringify(
    {
      version: configuration.version,
      source: configuration.nodBuild.source,
      platform: 'win32-x64',
      ...(releaseHighlights ? { highlights: releaseHighlights } : {}),
      ...(updateSourceUrl ? { updateSourceUrl } : {}),
      signing: { mode: signed ? 'artifact-signing' : 'unsigned' },
      installer: {
        file: 'nod-Setup-x64.exe',
        bytes: (await stat(installer)).size,
        sha256: await assetHash(installer),
      },
      runtime: {
        file: 'nod-Runtime-win32-x64.tar.gz',
        bytes: (await stat(guest)).size,
        sha256: await assetHash(guest),
      },
    },
    null,
    2,
  ) + '\n',
);
