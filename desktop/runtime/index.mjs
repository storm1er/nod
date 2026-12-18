import { createHash, randomBytes } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { cpus as hostCpus, homedir, totalmem } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pipeline } from 'node:stream/promises';
import { moveDatabase } from './database.mjs';
import {
  guestConfiguration,
  guestSwap,
  protectGuest,
  protectNetworks,
  restartFailedEngine,
} from './guest-config.mjs';
import {
  assetHash,
  availablePort,
  execute,
  findRuntimeAssets,
  openRuntimeAssets,
  removeUnusedRuntimes,
} from './assets.mjs';

export { availablePort, execute, installRuntimeArchive } from './assets.mjs';

const preparing = new Map();
const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

async function fileHash(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function stageGuestImage(source, target, sha256, signal) {
  signal?.throwIfAborted();
  const temporary = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const hash = createHash('sha256');
    const input = createReadStream(source);
    input.on('data', (chunk) => hash.update(chunk));
    await pipeline(input, createWriteStream(temporary, { flags: 'wx', mode: 0o600, flush: true }), {
      signal,
    });
    if (hash.digest('hex') !== sha256)
      throw new Error('The Nod guest image does not match its manifest.');
    signal?.throwIfAborted();
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch((cleanupError) => {
      error.details = [error.details, cleanupError.stack || cleanupError.message]
        .filter(Boolean)
        .join('\n');
    });
    throw error;
  }
}

export async function guestDiskIsEmpty(path, signal) {
  const before = await lstat(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!before?.isFile()) return false;
  const zero = Buffer.alloc(1024 * 1024);
  let bytes = 0;
  for await (const chunk of createReadStream(path, { signal, highWaterMark: zero.length })) {
    bytes += chunk.length;
    if (!chunk.equals(zero.subarray(0, chunk.length))) return false;
  }
  signal?.throwIfAborted();
  const after = await lstat(path);
  return (
    after.isFile() &&
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs &&
    before.size === after.size &&
    bytes === after.size
  );
}

export async function retainStopExecutable(lima, controlRoot) {
  const hash = await fileHash(lima);
  const target = join(controlRoot, 'limactl-stop');
  const temporary = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await copyFile(lima, temporary);
    if ((await fileHash(temporary)) !== hash)
      throw new Error('The Nod computer stop program changed.');
    await chmod(temporary, 0o700);
    await rename(temporary, target);
    return hash;
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function waitFor(operation, { signal, attempts = 240, interval = 250 } = {}) {
  let failure;
  for (let attempt = 0; attempt < attempts; attempt++) {
    signal?.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      if (error.code === 'NOD_CONTAINER_STOPPED') throw error;
      failure = error;
    }
    await delay(interval, undefined, { signal });
  }
  throw failure;
}

async function prepare(options, onComputerStart, progress = {}) {
  if (process.platform === 'win32' && process.arch === 'x64') {
    const { prepareWindowsRuntime } = await import('./windows.mjs');
    return prepareWindowsRuntime({ ...options, finishRuntime }, onComputerStart);
  }
  if (!['darwin', 'linux'].includes(process.platform) || !['arm64', 'x64'].includes(process.arch))
    throw new Error('This Nod build requires a Mac or a 64-bit Linux computer.');
  progress.step = 'check';
  if (process.platform === 'linux')
    await access('/dev/kvm', constants.R_OK | constants.W_OK).catch(() => {
      throw Object.assign(
        new Error(
          'Nod needs hardware virtualization for its private computer. Turn on virtualization in your firmware settings and make sure you can use /dev/kvm.',
        ),
        { code: 'NOD_KVM_UNAVAILABLE' },
      );
    });
  const dataRoot = resolve(options.dataRoot || options.root);
  const resourcesPath = resolve(options.resourcesPath || options.resources);
  const onStatus = options.onStatus || options.onProgress || (() => {});
  const signal = options.signal;
  progress.step = 'assets';
  await mkdir(dataRoot, { recursive: true, mode: 0o700 });
  const controlRoot = join(dataRoot, 'desktop-runtime');
  await mkdir(controlRoot, { recursive: true, mode: 0o700 });
  const runtimeAssets = await openRuntimeAssets({
    resourcesPath,
    onStatus,
    signal,
    fetch: options.fetch,
    resolveDownloadUrl: options.resolveDownloadUrl,
  });
  let downloading = runtimeAssets.paths.length > 0;
  let waiting;
  const status = (phase, message, stage = 'computer') => {
    if (stage !== 'computer') progress.step = stage;
    const value = { phase, message, stage };
    if (downloading) waiting = value;
    else onStatus(value);
  };
  runtimeAssets.done.then(
    () => {
      downloading = false;
      if (waiting) onStatus(waiting);
    },
    () => {},
  );
  const assets = runtimeAssets.root;
  await Promise.all(
    runtimeAssets.paths.filter((path) => !path.startsWith('images/')).map(runtimeAssets.ready),
  );
  const manifest = JSON.parse(await readFile(join(assets, 'manifest.json'), 'utf8'));
  if (
    manifest.version !== 1 ||
    manifest.platform !== `${process.platform}-${process.arch}` ||
    manifest.guest.file !== 'guest.img' ||
    manifest.dockerGuest.file !== 'docker-guest.tar.gz'
  )
    throw new Error('This Nod computer bundle is incompatible.');
  for (const entry of [manifest.guest, manifest.dockerGuest, ...manifest.images]) {
    if (
      !/^[a-f0-9]{64}$/.test(entry.sha256) ||
      !/^(guest\.img|docker-guest\.tar\.gz|images\/(workspace|browser|postgres|signal)\.tar\.zst)$/.test(
        entry.file,
      )
    )
      throw new Error('The Nod computer manifest is invalid.');
  }
  const identity = createHash('sha256').update(dataRoot).digest('hex').slice(0, 12);
  const configPath = join(controlRoot, 'state.json');
  const saved = await prepareComputerState(dataRoot, options.database?.pendingMove);
  const { limaHome } = saved;
  await mkdir(limaHome, { recursive: true, mode: 0o700 });
  await chmod(limaHome, 0o700);
  const lima = join(assets, 'lima/bin/limactl');
  const docker = join(assets, 'docker-host/docker/docker');
  const path = [
    join(assets, 'lima/bin'),
    ...(process.platform === 'linux' && process.env.FLATPAK_ID ? ['/app/bin'] : []),
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ].join(delimiter);
  const hostEnvironment = {
    PATH: path,
    HOME: homedir(),
    LIMA_HOME: limaHome,
    LIMA_SSH_PORT_FORWARDER: 'true',
    LANG: 'en_US.UTF-8',
  };
  saved.stopExecutableSha256 = await retainStopExecutable(lima, controlRoot);
  const saveState = async () => {
    const temporaryState = `${configPath}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(temporaryState, JSON.stringify(saved), {
      mode: 0o600,
      flag: 'wx',
      flush: true,
    });
    await rename(temporaryState, configPath);
  };
  await saveState();
  const vm = 'nod';
  const dockerSocket = join(limaHome, vm, 'sock/docker.sock');
  const dockerConfig = join(controlRoot, 'docker-config');
  await mkdir(dockerConfig, { recursive: true, mode: 0o700 });
  const dockerEnvironment = {
    ...hostEnvironment,
    DOCKER_HOST: `unix://${dockerSocket}`,
    DOCKER_CONFIG: dockerConfig,
  };
  const runDocker = (args, extra = {}) =>
    execute(docker, args, { env: dockerEnvironment, signal, ...extra });
  const runLima = (args, extra = {}) =>
    execute(lima, args, { env: hostEnvironment, signal, ...extra });
  progress.step = 'check';
  let exists = false;
  try {
    await access(join(limaHome, vm, 'lima.yaml'));
    exists = true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (
    exists &&
    process.platform === 'linux' &&
    saved.initializing === undefined &&
    (await guestDiskIsEmpty(join(limaHome, vm, 'disk'), signal))
  ) {
    status('preparing', 'Checking your private computer…');
    if ((await runLima(['list', '--format', '{{.Status}}', vm])).trim() !== 'Stopped') {
      await runLima(['stop', '--tty=false', vm], { timeout: 90_000 });
      if ((await runLima(['list', '--format', '{{.Status}}', vm])).trim() !== 'Stopped')
        throw new Error('Nod could not confirm that its empty private computer stopped.');
    }
    if (await guestDiskIsEmpty(join(limaHome, vm, 'disk'), signal)) {
      saved.initializing = true;
      await saveState();
    }
  }
  if (saved.initializing) {
    progress.step = 'create';
    status('preparing', 'Replacing your unfinished private computer…');
    if (exists) await runLima(['delete', '--force', vm], { timeout: 120_000 });
    else await rm(join(limaHome, vm), { recursive: true, force: true });
    exists = false;
  }
  const lowMemory = totalmem() <= 8 * 1024 ** 3;
  if (!exists) {
    if (!saved.initializing) {
      const entries = await readdir(join(limaHome, vm)).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return [];
      });
      if (entries.length)
        throw new Error('The Nod private computer has files but no Lima configuration.');
      await rmdir(join(limaHome, vm)).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
    progress.step = 'create';
    status('preparing', 'Preparing your private computer…');
    saved.initializing = true;
    await saveState();
    const config = guestConfiguration({
      assets,
      imageDigest: manifest.guest.sha256,
      port: saved.port,
      memory: lowMemory
        ? '2560MiB'
        : Math.max(3, Math.min(6, Math.floor(totalmem() / 1024 ** 3 / 2))),
      cpus: Math.max(2, Math.min(4, hostCpus().length)),
    });
    const configFile = join(controlRoot, 'computer.yaml');
    await writeFile(configFile, JSON.stringify(config, null, 2), { mode: 0o600 });
    await runLima(['create', '--name', vm, '--tty=false', configFile], { timeout: 300_000 });
  } else {
    const vmConfigPath = join(limaHome, vm, 'lima.yaml');
    let config;
    try {
      config = JSON.parse(await readFile(vmConfigPath, 'utf8'));
    } catch {
      throw new Error('The Nod computer configuration needs recovery.');
    }
    if (
      config.mounts?.length !== 1 ||
      config.mounts[0].mountPoint !== '/opt/nod-assets' ||
      config.mounts[0].writable !== false
    )
      throw new Error('The Nod computer has unexpected folder access.');
    const shrinkMemory = lowMemory && ['3GiB', '4GiB'].includes(config.memory);
    const update = config.mounts[0].location !== assets || shrinkMemory;
    const currentStatus = (await runLima(['list', '--format', '{{.Status}}', vm])).trim();
    if (currentStatus === 'Broken' || (update && currentStatus !== 'Stopped')) {
      progress.step = 'update';
      status('preparing', 'Stopping your local computer…');
      await runLima(['stop', currentStatus === 'Broken' ? '--force' : '--tty=false', vm], {
        timeout: 90_000,
      });
      signal?.throwIfAborted();
      await waitFor(
        async () => {
          if (
            (await runLima(['list', '--format', '{{.Status}}', vm], { timeout: 5000 })).trim() !==
            'Stopped'
          )
            throw new Error('Nod could not confirm that its local computer stopped.');
        },
        { signal, attempts: 3, interval: 250 },
      );
    }
    if (update) {
      signal?.throwIfAborted();
      if (shrinkMemory) config.memory = '2560MiB';
      if (config.mounts[0].location !== assets) {
        config.mounts[0].location = assets;
        config.images = [
          {
            location: join(assets, 'guest.img'),
            arch: process.arch === 'x64' ? 'x86_64' : 'aarch64',
            digest: `sha256:${manifest.guest.sha256}`,
          },
        ];
      }
      const temporary = `${vmConfigPath}.${randomBytes(6).toString('hex')}.tmp`;
      await writeFile(temporary, JSON.stringify(config, null, 2), { mode: 0o600, flag: 'wx' });
      await rename(temporary, vmConfigPath);
    }
  }
  if (process.platform === 'linux') {
    let hasDisk = false;
    for (const name of ['disk', 'diffdisk']) {
      try {
        await lstat(join(limaHome, vm, name));
        hasDisk = true;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    if (!hasDisk) {
      if (!saved.initializing) {
        saved.initializing = true;
        await saveState();
      }
      await stageGuestImage(
        join(assets, manifest.guest.file),
        join(limaHome, vm, 'image'),
        manifest.guest.sha256,
        signal,
      );
    }
  }
  progress.step = 'start';
  status('starting', 'Starting your private computer…');
  onComputerStart();
  const engineRetry = new AbortController();
  const restartSignal = signal ? AbortSignal.any([signal, engineRetry.signal]) : engineRetry.signal;
  let retryEngine;
  let restarting;
  let restartFailure;
  let restartAttempts = 0;
  const startEngineRetries = () => {
    if (retryEngine || engineRetry.signal.aborted) return;
    retryEngine = setInterval(() => {
      if (restarting) return;
      if (++restartAttempts > 5) return clearInterval(retryEngine);
      restarting = runLima(['shell', vm, 'sudo', 'bash', '-s'], {
        input: restartFailedEngine,
        signal: restartSignal,
        timeout: 120_000,
      })
        .then(
          () => (restartFailure = undefined),
          (error) => {
            if (!engineRetry.signal.aborted) restartFailure = error;
          },
        )
        .finally(() => (restarting = undefined));
    }, 30_000);
  };
  try {
    await runLima(['start', '--tty=false', vm], {
      timeout: 600_000,
      expect: [
        {
          output: /The essential requirement 1 of \d+ is satisfied/,
          within: 180_000,
          message:
            "Nod's private computer did not finish booting. Its system did not answer within 3 minutes.",
          code: 'NOD_COMPUTER_BOOT_STALLED',
          onMatch: startEngineRetries,
        },
        {
          output: /The optional requirement \d+ of \d+ is satisfied/,
          after: 'NOD_COMPUTER_BOOT_STALLED',
          within: 300_000,
          message:
            "Nod's private computer started, but its container engine was not ready within 5 minutes.",
          code: 'NOD_COMPUTER_DOCKER_UNAVAILABLE',
        },
      ],
    });
  } catch (error) {
    if (error.code === 'NOD_COMPUTER_DOCKER_UNAVAILABLE' && restartFailure)
      error.details = [
        error.details,
        `Restarting the container engine failed: ${restartFailure.details || restartFailure.message}`,
      ]
        .filter(Boolean)
        .join('\n');
    throw error;
  } finally {
    clearInterval(retryEngine);
    engineRetry.abort();
    await restarting?.catch(() => {});
  }
  try {
    await runLima(['shell', vm, 'sudo', 'bash', '-s'], { input: protectGuest });
  } catch (error) {
    signal?.throwIfAborted();
    throw Object.assign(
      new Error('Nod could not apply its container protection. Keep your app data and retry.'),
      { code: 'NOD_COMPUTER_PROTECTION_FAILED', details: error.details || error.stack },
    );
  }
  let swap = false;
  if (lowMemory)
    try {
      swap = !(await runLima(['shell', vm, 'sudo', 'bash', '-s'], { input: guestSwap })).includes(
        'zram-missing',
      );
    } catch (error) {
      signal?.throwIfAborted();
      throw Object.assign(
        new Error(
          'Nod could not turn on compressed memory in its private computer. Keep your app data and retry.',
        ),
        { code: 'NOD_COMPUTER_SWAP_FAILED', details: error.details || error.stack },
      );
    }
  if (saved.initializing !== false) {
    signal?.throwIfAborted();
    saved.initializing = false;
    await saveState();
  }
  if (!options.preserveRuntimeCache) await removeUnmountedRuntimes(assets).catch(() => {});
  const engineCpus = await waitFor(() => runDocker(['info', '--format', '{{.NCPU}}']), {
    signal,
  }).catch((error) => {
    signal?.throwIfAborted();
    throw Object.assign(
      new Error(
        "Nod's private computer started, but its container engine did not answer within a minute.",
      ),
      { code: 'NOD_COMPUTER_DOCKER_UNAVAILABLE', details: error.details || error.stack },
    );
  });
  const prepareImage = async (name) => {
    const item = validImage(manifest.images.find((image) => image.name === name));
    let installed = '';
    try {
      installed = await runDocker(['image', 'inspect', '--format', '{{.Id}}', item.reference]);
    } catch {}
    if (installed === item.id) return;
    await runtimeAssets.ready(item.file);
    if ((await fileHash(join(assets, item.file))) !== item.sha256)
      throw new Error('A Nod computer image is damaged. Reinstall this build.');
    await runLima(
      [
        'shell',
        vm,
        'sudo',
        '/usr/local/bin/docker',
        'load',
        '--input',
        `/opt/nod-assets/${item.file}`,
      ],
      { timeout: 600_000 },
    );
    if ((await runDocker(['image', 'inspect', '--format', '{{.Id}}', item.reference])) !== item.id)
      throw new Error('The loaded Nod image does not match its manifest.');
  };
  return finishRuntime({
    dataRoot,
    resourcesPath,
    assets,
    manifest,
    identity,
    saved,
    controlRoot,
    docker,
    path,
    dockerEnvironment,
    runDocker,
    runGuest: (input) => runLima(['shell', vm, 'sudo', 'bash', '-s'], { input }),
    signal,
    status,
    prepareImage,
    database: options.database,
    onMoved: options.onMoved,
    runtimeReady: runtimeAssets.done,
    engineCpus,
    swap,
  });
}

function validImage(item) {
  if (
    !['workspace', 'browser', 'postgres', 'signal'].includes(item.name) ||
    !/^sha256:[a-f0-9]{64}$/.test(item.id) ||
    !/^images\/(workspace|browser|postgres|signal)\.tar\.zst$/.test(item.file)
  )
    throw new Error('The Nod computer image is invalid.');
  return item;
}

function computerHome(root, generation) {
  const hash = createHash('sha256').update(root);
  if (generation !== undefined) {
    if (typeof generation !== 'string' || !/^[a-f0-9]{32}$/.test(generation))
      throw new Error('The Nod computer identity changed.');
    hash.update('\0').update(generation);
  }
  return join(homedir(), '.nod-desktop', hash.digest('hex').slice(0, 12));
}

async function readComputerState(root) {
  let state;
  try {
    state = JSON.parse(await readFile(join(root, 'desktop-runtime/state.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw new Error('The Nod local computer configuration needs recovery.');
  }
  if (state?.version !== 1 || state.limaHome !== computerHome(root, state.generation))
    throw new Error('The Nod computer identity changed.');
  return state;
}

async function prepareComputerState(root, pendingMove) {
  const saved = await readComputerState(root);
  if (saved) {
    if (
      !Number.isInteger(saved.port) ||
      saved.port < 1 ||
      saved.port > 65535 ||
      (saved.initializing !== undefined && typeof saved.initializing !== 'boolean') ||
      !/^[a-f0-9]{64}$/.test(saved.password)
    )
      throw new Error('The Nod local computer configuration needs recovery.');
    return saved;
  }
  let generation;
  let limaHome = computerHome(root);
  const previous = await lstat(join(limaHome, 'nod')).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (previous) {
    if (pendingMove !== false)
      throw new Error(
        'The Nod local computer configuration is missing for an existing private computer.',
      );
    generation = randomBytes(16).toString('hex');
    limaHome = computerHome(root, generation);
    await mkdir(limaHome, { mode: 0o700 });
  }
  return {
    version: 1,
    generation,
    limaHome,
    port: await availablePort(),
    password: randomBytes(32).toString('hex'),
  };
}

export async function preloadRuntimeImages({ dataRoot, assets, signal }) {
  const root = resolve(dataRoot);
  const state = await readComputerState(root);
  if (!state) return [];
  const env = {
    PATH: ['/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter),
    HOME: homedir(),
    DOCKER_HOST: `unix://${join(state.limaHome, 'nod/sock/docker.sock')}`,
    DOCKER_CONFIG: join(root, 'desktop-runtime/docker-config'),
  };
  const runDocker = (args, extra = {}) =>
    execute(join(assets, 'docker-host/docker/docker'), args, { env, signal, ...extra });
  const manifest = JSON.parse(await readFile(join(assets, 'manifest.json'), 'utf8'));
  const loaded = [];
  for (const item of manifest.images.map(validImage)) {
    const installed = await runDocker([
      'image',
      'inspect',
      '--format',
      '{{.Id}}',
      item.reference,
    ]).catch(() => '');
    if (installed === item.id) continue;
    if ((await assetHash(join(assets, item.file), signal)) !== item.sha256)
      throw new Error('A Nod computer image is damaged. Reinstall this build.');
    await runDocker(['load', '--input', join(assets, item.file)], { timeout: 600_000 });
    loaded.push(item.name);
  }
  return loaded;
}

async function removeUnmountedRuntimes(assets) {
  const homes = join(homedir(), '.nod-desktop');
  const keep = [];
  for (const name of await readdir(homes)) {
    const config = await readFile(join(homes, name, 'nod/lima.yaml'), 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (config) keep.push(...JSON.parse(config).mounts.map((mount) => mount.location));
  }
  await removeUnusedRuntimes({ current: assets, keep });
}

export async function removeStaleImages(runDocker, runGuest, manifest) {
  const keep = new Set(manifest.images.map((item) => item.id));
  const images = new Set(
    (await runDocker(['image', 'ls', '--quiet', '--no-trunc'])).split('\n').filter(Boolean),
  );
  const stale = [...images].filter((id) => !keep.has(id));
  for (const id of stale) await runDocker(['image', 'rm', id]).catch(() => {});
  if (stale.length) await runGuest('fstrim / || true\n').catch(() => {});
  return stale;
}

async function inspectDocker(runDocker, kind, name, optional = false) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let output;
    try {
      const format = attempt ? ['--format', '[{{json .}}]'] : [];
      output = await runDocker([kind, 'inspect', ...format, name]);
    } catch (error) {
      const reason = error.details || error.message;
      if (
        optional &&
        attempt === 0 &&
        (reason.includes(`No such ${kind}: ${name}`) ||
          reason.includes(`No such object: ${name}`) ||
          reason.includes(`${kind} ${name} not found`))
      )
        return;
      throw error;
    }
    let items;
    try {
      items = JSON.parse(output);
    } catch {
      continue;
    }
    if (
      Array.isArray(items) &&
      items.length === 1 &&
      items[0] &&
      typeof items[0] === 'object' &&
      !Array.isArray(items[0])
    )
      return items[0];
  }
  throw new Error(`Docker returned an incomplete ${kind} inspection twice.`);
}

export async function ensureNetwork(runDocker, { name, subnet, bridge }) {
  let network = await inspectDocker(runDocker, 'network', name, true);
  if (!network) {
    await runDocker([
      'network',
      'create',
      '--driver',
      'bridge',
      '--subnet',
      subnet,
      '--opt',
      `com.docker.network.bridge.name=${bridge}`,
      '--opt',
      'com.docker.network.bridge.enable_icc=false',
      name,
    ]);
    network = await inspectDocker(runDocker, 'network', name);
  }
  if (
    network?.Driver !== 'bridge' ||
    network.Scope !== 'local' ||
    network.EnableIPv6 !== false ||
    network.Internal !== false ||
    network.IPAM?.Config?.length !== 1 ||
    network.IPAM.Config[0].Subnet !== subnet ||
    network.Options?.['com.docker.network.bridge.name'] !== bridge ||
    network.Options?.['com.docker.network.bridge.enable_icc'] !== 'false'
  )
    throw new Error('The Nod computer network has unexpected isolation settings.');
}

export async function replaceContainer(
  runDocker,
  name,
  imageId,
  args,
  { command = [], reuse, remember = false, ...extra } = {},
) {
  const configuration = createHash('sha256')
    .update(JSON.stringify([imageId, args, command, extra.env]))
    .digest('hex');
  const identity = (value) =>
    createHash('sha256')
      .update(
        JSON.stringify([
          value.Id,
          value.Image,
          value.Config,
          value.HostConfig,
          value.Mounts,
          value.NetworkSettings,
        ]),
      )
      .digest('hex');
  const current = await inspectDocker(runDocker, 'container', name, true);
  if (current) {
    if (current?.Config?.Labels?.['dev.nod.desktop.experiment'] !== 'true')
      throw new Error('The Nod container identity changed.');
    for (let index = 0; index < args.length; index++) {
      if (args[index] !== '--volume') continue;
      const [volume, destination] = args[++index].split(':');
      if (
        !current.Mounts?.some(
          (mount) =>
            mount.Type === 'volume' && mount.Name === volume && mount.Destination === destination,
        )
      )
        throw new Error('The Nod container storage needs recovery.');
    }
    if (
      reuse?.configuration === configuration &&
      current.State?.Running === true &&
      current.Image === imageId &&
      identity(current) === reuse.identity
    )
      return reuse;
    await runDocker(['stop', '--time', '20', name]);
    await runDocker(['rm', name]);
  }
  await runDocker(
    [
      'run',
      '-d',
      '--name',
      name,
      '--label',
      'dev.nod.desktop.experiment=true',
      ...args,
      imageId,
      ...command,
    ],
    extra,
  );
  if (remember) {
    return { configuration, identity: identity(await inspectDocker(runDocker, 'container', name)) };
  }
}

export function computerNames(dataRoot) {
  const root = resolve(dataRoot);
  const identity = createHash('sha256')
    .update(process.platform === 'win32' ? root.toLowerCase() : root)
    .digest('hex')
    .slice(0, 12);
  return {
    workspace: `nod-workspace-${identity}`,
    browser: `nod-browser-${identity}`,
    postgres: `nod-postgres-${identity}`,
    signal: `nod-signal-${identity}`,
  };
}

async function moveComputerDatabase({
  database,
  names,
  identity,
  saved,
  dockerEnvironment,
  runDocker,
  image,
  images,
  signal,
  status,
  lowMemory,
}) {
  status('starting', 'Opening your saved data…', 'storage');
  await images.postgres;
  const port = process.platform === 'win32' ? await availablePort() : saved.port;
  await replaceContainer(
    runDocker,
    names.postgres,
    image('postgres'),
    [
      '--network',
      `nod-control-${identity}`,
      '--publish',
      `127.0.0.1:${process.platform === 'win32' ? port : 54329}:5432`,
      '--memory',
      lowMemory ? '256m' : '512m',
      '--cpus',
      '1',
      '--env',
      'POSTGRES_USER=nod',
      '--env',
      'POSTGRES_DB=nod',
      '--env',
      'POSTGRES_PASSWORD',
      '--volume',
      `nod-postgres-${identity}:/var/lib/postgresql/data`,
    ],
    { env: { ...dockerEnvironment, POSTGRES_PASSWORD: saved.password } },
  );
  const source = `postgresql://nod:${saved.password}@127.0.0.1:${port}/nod`;
  try {
    await waitFor(
      () =>
        runDocker([
          'exec',
          names.postgres,
          'pg_isready',
          '-h',
          '127.0.0.1',
          '-U',
          'nod',
          '-d',
          'nod',
        ]),
      { signal },
    );
    const { default: pg } = await import('pg');
    await waitFor(
      async () => {
        const client = new pg.Client({ connectionString: source, connectionTimeoutMillis: 5000 });
        try {
          await client.connect();
        } finally {
          await client.end().catch(() => {});
        }
      },
      { signal, attempts: 30, interval: 1000 },
    );
    status('starting', 'Moving your saved data to this computer…', 'storage');
    await moveDatabase({
      source,
      target: database.url,
      signal,
      space: database.ensureSpace,
      schema: (section) =>
        runDocker(
          [
            'exec',
            names.postgres,
            'pg_dump',
            '--username',
            'nod',
            '--dbname',
            'nod',
            '--no-owner',
            '--no-privileges',
            `--section=${section}`,
          ],
          { timeout: 300_000 },
        ),
    });
  } catch (cause) {
    signal?.throwIfAborted();
    if (cause.code === 'NOD_DATABASE_STORAGE_FULL') throw cause;
    throw Object.assign(
      new Error(
        'Nod could not move your saved data out of its private computer. Your data is unchanged. Select Try again.',
      ),
      {
        code: 'NOD_DATABASE_MOVE_FAILED',
        details: [cause.code, cause.stack || cause.message, cause.details]
          .filter(Boolean)
          .join('\n')
          .replaceAll(saved.password, '[redacted]')
          .replaceAll(database.password, '[redacted]'),
      },
    );
  }
  await database.moved();
}

export async function finishRuntime({
  dataRoot,
  resourcesPath,
  assets,
  manifest,
  identity,
  saved,
  controlRoot,
  docker,
  path,
  dockerEnvironment,
  runDocker,
  runGuest,
  signal,
  status,
  prepareImage,
  database,
  onMoved,
  runtimeReady,
  engineCpus,
  memoryBytes = totalmem(),
  swap = false,
}) {
  const lowMemory = memoryBytes <= 8 * 1024 ** 3;
  status('starting', 'Preparing secure storage and tools…', 'storage');
  const images = {};
  const loadImage = (name) => {
    images[name] = Promise.resolve().then(() => prepareImage?.(name));
    images[name].catch(() => {});
  };
  const moving = database?.pendingMove === true;
  if (moving) loadImage('postgres');
  const names = computerNames(dataRoot);
  const signalImage = manifest.images.some((item) => item.name === 'signal');
  for (const [role, subnet, bridge] of [
    ['control', '172.31.80.0/24', 'nod-control'],
    ['workspace', '172.31.81.0/24', 'nod-workspace'],
    ['browser', '172.31.82.0/24', 'nod-browser'],
    ...(signalImage ? [['signal', '172.31.83.0/24', 'nod-signal']] : []),
  ]) {
    const name = `nod-${role}-${identity}`;
    await ensureNetwork(runDocker, { name, subnet, bridge });
  }
  await runGuest(protectNetworks);
  const volumes = {
    browser: `nod-browser-${identity}`,
    workspace: `nod-workspace-${identity}`,
    tools: `nod-tools-${identity}`,
    ...(signalImage ? { signal: `nod-signal-${identity}` } : {}),
  };
  for (const volume of Object.values(volumes)) await runDocker(['volume', 'create', volume]);
  const image = (name) => manifest.images.find((item) => item.name === name).id;
  if (moving) {
    await moveComputerDatabase({
      database,
      names,
      identity,
      saved,
      dockerEnvironment,
      runDocker,
      image,
      images,
      signal,
      status,
      lowMemory,
    });
    await onMoved?.();
  }
  await runDocker(['rm', '--force', names.postgres]).catch(() => {});
  loadImage('workspace');
  loadImage('browser');
  if (signalImage) loadImage('signal');
  const wrapperRoot = join(controlRoot, 'bin');
  if (process.platform !== 'win32') {
    await mkdir(wrapperRoot, { recursive: true, mode: 0o700 });
    await writeFile(
      join(wrapperRoot, 'docker'),
      `#!/bin/sh
set -eu
docker=${shellQuote(docker)}
if [ "\${1-}" = exec ]; then
  previous=''
  directory=''
  target=''
  for argument in "$@"; do
    if [ "$previous" = --workdir ]; then directory="$argument"; elif [ -n "$directory" ] && [ -z "$target" ]; then target="$argument"; fi
    previous="$argument"
  done
  if [ "$target" = ${shellQuote(names.workspace)} ]; then
    case "$directory" in
      /workspace/*)
        identity="\${directory#/workspace/}"
        case "$identity" in *[!0-9a-zA-Z_-]*|'') exit 64 ;; esac
        [ "\${#identity}" -le 100 ] || exit 64
        "$docker" exec --user node --workdir /workspace "$target" mkdir -p -- "$directory" >/dev/null
        ;;
    esac
  fi
fi
exec "$docker" "$@"
`,
      { mode: 0o700 },
    );
  }
  const runtime = {
    environment: {
      PATH:
        process.platform === 'win32'
          ? path
          : [wrapperRoot, join(assets, 'docker-host/docker'), path].join(delimiter),
      ...(process.platform === 'win32'
        ? {
            NOD_WSL_DISTRIBUTION: dockerEnvironment.NOD_WSL_DISTRIBUTION,
            TEMP: dockerEnvironment.TEMP,
            TMP: dockerEnvironment.TMP,
          }
        : {}),
      DOCKER_HOST: dockerEnvironment.DOCKER_HOST,
      DOCKER_CONFIG: dockerEnvironment.DOCKER_CONFIG,
      DOCKER_CONTEXT: '',
    },
    close: () => stopRuntime({ dataRoot, resourcesPath }),
  };
  signal?.throwIfAborted();
  const cpus =
    Number(engineCpus ?? (await runDocker(['info', '--format', '{{.NCPU}}']))) === 1 ? '1' : '2';
  const startContainers = async () => {
    status('starting', 'Preparing your workspace…', 'workspace');
    await images.workspace;
    await replaceContainer(
      runDocker,
      names.workspace,
      image('workspace'),
      [
        '--restart',
        'unless-stopped',
        '--network',
        `nod-workspace-${identity}`,
        '--init',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges:true',
        '--pids-limit',
        '1024',
        '--memory',
        lowMemory ? '1g' : '2g',
        ...(lowMemory ? ['--memory-swap', '2g'] : []),
        '--cpus',
        cpus,
        '--volume',
        `${volumes.workspace}:/workspace`,
        '--volume',
        `${volumes.tools}:/home/node`,
        '--entrypoint',
        '/usr/bin/sleep',
      ],
      { command: ['infinity'] },
    );
    status('starting', 'Preparing your browser…', 'browser');
    await images.browser;
    await replaceContainer(runDocker, names.browser, image('browser'), [
      '--restart',
      'unless-stopped',
      '--network',
      `nod-browser-${identity}`,
      '--init',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges:true',
      '--read-only',
      '--pids-limit',
      '768',
      '--memory',
      lowMemory ? (swap ? '1536m' : '1g') : '2g',
      ...(lowMemory && swap ? ['--memory-swap', '3g'] : []),
      '--cpus',
      cpus,
      '--shm-size',
      '256m',
      '--tmpfs',
      `/tmp:size=${lowMemory ? '256m' : '1g'}`,
      '--tmpfs',
      '/home/node:uid=1000,gid=1000,mode=700,size=256m',
      '--volume',
      `${volumes.browser}:/data`,
    ]);
    await waitFor(
      async () => {
        for (const [name, label] of [
          [names.workspace, 'workspace'],
          [names.browser, 'local browser'],
        ])
          if ((await runDocker(['inspect', '--format', '{{.State.Running}}', name])) !== 'true')
            throw Object.assign(new Error(`Nod’s ${label} stopped during setup. Try again.`), {
              code: 'NOD_CONTAINER_STOPPED',
            });
        return runDocker([
          'exec',
          names.browser,
          'node',
          '-e',
          'const s=require("node:net").connect("/data/control.sock");s.on("connect",()=>{s.end();process.exit(0)});s.on("error",(e)=>{console.error("The browser did not answer: "+e.message);process.exit(1)})',
        ]);
      },
      { signal },
    );
  };
  const startSignal = async () => {
    if (!signalImage) return;
    await images.signal;
    await replaceContainer(runDocker, names.signal, image('signal'), [
      '--network',
      `nod-signal-${identity}`,
      '--init',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges:true',
      '--read-only',
      '--pids-limit',
      '256',
      '--memory',
      '1g',
      '--cpus',
      '1',
      '--tmpfs',
      '/tmp:exec,size=128m',
      '--volume',
      `${volumes.signal}:/var/lib/signal-cli`,
    ]);
  };
  try {
    await startContainers();
  } catch (error) {
    if (error.code !== 'NOD_CONTAINER_STOPPED') throw error;
    status('starting', 'Repairing your private computer…', 'workspace');
    await runDocker(['rm', '--force', names.workspace, names.browser]);
    const damaged = new Set(
      (await runDocker(['image', 'ls', '--quiet', '--no-trunc']))
        .split('\n')
        .filter((id) => id && id !== image('postgres')),
    );
    if (damaged.size) await runDocker(['image', 'rm', '--force', ...damaged]);
    loadImage('workspace');
    loadImage('browser');
    if (signalImage) loadImage('signal');
    await startContainers();
  }
  await startSignal().catch(() => {});
  await runtimeReady;
  await removeStaleImages(runDocker, runGuest, manifest).catch(() => {});
  status('ready', 'Your private computer is ready.', 'ready');
  return runtime;
}

export function prepareRuntime(options) {
  const key = resolve(options.dataRoot || options.root);
  if (!preparing.has(key)) {
    let computerMayBeRunning = false;
    const progress = {};
    preparing.set(
      key,
      prepare(
        options,
        () => {
          computerMayBeRunning = true;
        },
        progress,
      )
        .catch(async (error) => {
          if (error && typeof error === 'object') error.step ??= progress.step;
          if (computerMayBeRunning) {
            try {
              await stopRuntime(options);
            } catch (cleanupError) {
              throw Object.assign(
                new AggregateError(
                  [error, cleanupError],
                  `${error.message} ${cleanupError.message}`,
                  { cause: cleanupError },
                ),
                {
                  code: error.code,
                  step: error.step,
                  details: [
                    error.stack || error.message,
                    error.details,
                    cleanupError.stack || cleanupError.message,
                    cleanupError.details,
                  ]
                    .filter(Boolean)
                    .join('\n'),
                },
              );
            }
          }
          throw error;
        })
        .finally(() => preparing.delete(key)),
    );
  }
  return preparing.get(key);
}

export async function stopRuntime(options) {
  await stopComputer(options);
}

export async function replaceComputer({ dataRoot }) {
  const configPath = join(dataRoot, 'desktop-runtime', 'state.json');
  let saved;
  try {
    saved = JSON.parse(await readFile(configPath, 'utf8'));
  } catch {
    throw new Error('The Nod local computer configuration needs recovery.');
  }
  if (saved?.version !== 1) throw new Error('The Nod local computer configuration needs recovery.');
  saved.initializing = true;
  const temporary = `${configPath}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(saved), { mode: 0o600, flag: 'wx', flush: true });
    await rename(temporary, configPath);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function removeProfile(options) {
  const dataRoot = resolve(options.dataRoot || options.root);
  if (process.platform === 'win32') {
    const { removeWindowsComputer } = await import('./windows.mjs');
    await removeWindowsComputer(dataRoot);
    return rm(dataRoot, { recursive: true, force: true });
  }
  const state = await readComputerState(dataRoot);
  if (!state) return rm(dataRoot, { recursive: true, force: true });
  const homes = join(homedir(), '.nod-desktop');
  const { limaHome } = state;
  const assets = await findRuntimeAssets({
    resourcesPath: resolve(options.resourcesPath || options.resources),
  });
  const exists = await access(join(limaHome, 'nod/lima.yaml')).then(
    () => true,
    () => false,
  );
  if (assets && exists)
    await execute(join(assets, 'lima/bin/limactl'), ['delete', '--force', 'nod'], {
      env: {
        PATH: [join(assets, 'lima/bin'), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter),
        HOME: homedir(),
        LIMA_HOME: limaHome,
      },
      timeout: 120_000,
    });
  await rm(limaHome, { recursive: true, force: true });
  await rm(dataRoot, { recursive: true, force: true });
  await rmdir(homes).catch(() => {});
}

async function stopComputer(options) {
  if (process.platform === 'win32') {
    const { stopWindowsRuntime } = await import('./windows.mjs');
    return stopWindowsRuntime(options);
  }
  const dataRoot = resolve(options.dataRoot || options.root);
  const resourcesPath = resolve(options.resourcesPath || options.resources);
  try {
    const state = await readComputerState(dataRoot);
    if (!state) return;
    const expected = state.limaHome;
    const exists = await access(join(expected, 'nod/lima.yaml')).then(
      () => true,
      (error) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      },
    );
    if (!exists) return;
    let lima = join(dataRoot, 'desktop-runtime/limactl-stop');
    if (
      !/^[a-f0-9]{64}$/.test(state.stopExecutableSha256) ||
      (await fileHash(lima).catch(() => undefined)) !== state.stopExecutableSha256
    ) {
      const assets = await findRuntimeAssets({ resourcesPath });
      if (!assets) throw new Error('Nod could not find its local computer runtime.');
      lima = join(assets, 'lima/bin/limactl');
    }
    const env = {
      PATH: ['/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter),
      HOME: homedir(),
      LIMA_HOME: expected,
      LIMA_SSH_PORT_FORWARDER: 'true',
    };
    const listed = () =>
      execute(lima, ['list', '--format', '{{.Status}}', 'nod'], { env, timeout: 5000 });
    await execute(lima, ['stop', '--tty=false', 'nod'], { env, timeout: 90_000 }).catch(() => {});
    let forced;
    if ((await listed().catch(() => undefined)) !== 'Stopped')
      await execute(lima, ['stop', '--force', 'nod'], { env, timeout: 30_000 }).catch((error) => {
        forced = error;
      });
    await waitFor(
      async () => {
        if ((await listed()) !== 'Stopped')
          throw new Error('The Nod computer is still running.', { cause: forced });
      },
      { attempts: 3, interval: 250 },
    );
  } catch (cause) {
    throw Object.assign(
      new Error(
        'Nod could not confirm that its private computer stopped. Try again before quitting.',
        { cause },
      ),
      {
        code: 'NOD_RUNTIME_STOP_FAILED',
        details: [cause.stack || cause.message, cause.details].filter(Boolean).join('\n'),
      },
    );
  }
}
