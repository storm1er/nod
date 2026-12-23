import { lookup } from 'node:dns/promises';
import { ownerText } from './texts.ts';
import { isIP } from 'node:net';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { ChromeBridge } from '../ports/chrome.ts';
import { isPublicHttpUrl, isPublicIpv4Address } from '../shared/public-address.ts';
import { events } from './events.ts';
import { IntegrationError } from './integration-connection.ts';
import type { OwnedTurn } from './owner-started.ts';
import { redactSecretText } from './redaction.ts';

type Query = Pick<Pool, 'query'>;

const hostLimit = 100;
const rootLimit = 20;
const tabLimitPerRoot = 20;
const tabId = z.number().int().positive();
const ref = z
  .string()
  .regex(/^@c:e\d{1,5}$/, 'Use a ref like @c:e12 from your latest Chrome snapshot.');
const urlString = z.string().trim().min(1).max(2048);

const schemas = {
  CHROME_STATUS: z.object({}).strict(),
  CHROME_TABS: z.object({}).strict(),
  CHROME_OPEN: z.object({ url: urlString }).strict(),
  CHROME_NAVIGATE: z.object({ tabId, url: urlString }).strict(),
  CHROME_SNAPSHOT: z.object({ tabId }).strict(),
  CHROME_CLICK: z.object({ tabId, ref }).strict(),
  CHROME_TYPE: z.object({ tabId, ref, text: z.string().max(10_000) }).strict(),
  CHROME_PRESS: z.object({ tabId, ref, key: z.string().min(1).max(40).default('Enter') }).strict(),
  CHROME_FOCUS: z.object({ tabId }).strict(),
  CHROME_CLOSE: z.object({ tabId }).strict(),
};

type Action = keyof typeof schemas;

const observing = new Set<Action>(['CHROME_STATUS', 'CHROME_TABS', 'CHROME_SNAPSHOT']);
const targeted = new Set<Action>(['CHROME_CLICK', 'CHROME_TYPE', 'CHROME_PRESS']);
const beforeDelivery =
  /^(OWNER_ACTIVE|STALE_REF|POLICY_DENIED|STOPPED|CANCELLED|EXTENSION_NOT_CONNECTED|SITE_ACCESS_REQUIRED):/;

export const chromeInternalArgs = ['tabId', 'ref', 'tabBinding'];
export const chromeRequestArgs = [...chromeInternalArgs, 'pageContext', 'browser', 'profile'];

export function isChromeAction(action: string): action is Action {
  return Object.hasOwn(schemas, action);
}

function normalizeHost(raw: string): string {
  const trimmed =
    raw
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .split('/')[0] ?? '';
  const withoutPort = trimmed.startsWith('[')
    ? trimmed.replace(/\]:\d+$/, ']')
    : (trimmed.split(':')[0] ?? '');
  const checked = isPublicHttpUrl(`https://${withoutPort}`);
  if (!checked.ok) throw new IntegrationError(checked.reason, 400);
  return checked.host;
}

function unavailable() {
  return new IntegrationError('Chrome browser access works in the Nod desktop app.', 503);
}

function disabled() {
  return new IntegrationError(
    'Chrome browser access is turned off. Turn it on in Settings > Computer use to let Nod use your Chrome browser.',
    403,
  );
}

function notRun(message: string, status = 409) {
  return Object.assign(new IntegrationError(message, status), { notRun: true });
}

function isPublicResolvedIp(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isPublicIpv4Address(address);
  if (family === 6) return isPublicHttpUrl(`http://[${address}]/`).ok;
  return false;
}

async function resolvePublicHost(
  host: string,
  resolveHost?: (host: string) => Promise<Array<{ address: string }>>,
): Promise<void> {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (isIP(bare)) {
    if (!isPublicResolvedIp(bare)) {
      throw notRun('POLICY_DENIED: Private or loopback IP addresses are not allowed.', 403);
    }
    return;
  }
  const resolver =
    resolveHost ?? ((target: string) => lookup(target, { all: true, order: 'ipv4first' }));
  let addresses: Array<{ address: string }>;
  try {
    addresses = await resolver(bare);
  } catch {
    throw notRun(`POLICY_DENIED: Could not resolve ${host} to a public address.`, 403);
  }
  if (!addresses.length || addresses.some((entry) => !isPublicResolvedIp(entry.address))) {
    throw notRun(`POLICY_DENIED: ${host} resolves to a local or private network address.`, 403);
  }
}

function redactSnapshot(result: Record<string, unknown>): Record<string, unknown> {
  const controls = Array.isArray(result.controls)
    ? result.controls.map((item) => {
        if (!item || typeof item !== 'object') return item;
        const entry = item as Record<string, unknown>;
        return {
          ...entry,
          ...(typeof entry.label === 'string' ? { label: redactSecretText(entry.label) } : {}),
          ...(typeof entry.value === 'string' ? { value: redactSecretText(entry.value) } : {}),
        };
      })
    : result.controls;
  return {
    ...result,
    ...(typeof result.title === 'string' ? { title: redactSecretText(result.title) } : {}),
    ...(typeof result.text === 'string' ? { text: redactSecretText(result.text) } : {}),
    controls,
  };
}

function markPreDeliveryError(error: unknown): never {
  if (error instanceof Error && beforeDelivery.test(error.message)) {
    throw notRun(error.message, 409);
  }
  throw error;
}

async function assertInteractiveOwnerTurn(
  database: Query,
  ownerId: string,
  turn: OwnedTurn | undefined,
  refusal: string,
): Promise<string> {
  const { rows } = turn
    ? await database.query<{
        id: string;
        parent_turn_id: string | null;
        source: string;
        message_id: string | null;
        proactive: boolean;
      }>(
        `WITH RECURSIVE lineage AS (
          SELECT id,parent_turn_id,source,message_id,proactive,0 AS depth FROM turns WHERE id=$1 AND owner_id=$2 AND thread_id=$3
          UNION ALL SELECT p.id,p.parent_turn_id,p.source,p.message_id,p.proactive,c.depth+1 FROM turns p JOIN lineage c ON c.parent_turn_id=p.id WHERE p.owner_id=$2 AND p.thread_id=$3 AND c.depth<100
        ) SELECT id,parent_turn_id,source,message_id,bool_or(proactive) OVER () AS proactive FROM lineage ORDER BY depth DESC LIMIT 1`,
        [turn.turnId, ownerId, turn.threadId],
      )
    : { rows: [] };
  const root = rows[0];
  const owned = Boolean(
    root && !root.parent_turn_id && !root.proactive && root.source === 'user' && root.message_id,
  );
  if (!owned) throw new IntegrationError(refusal, 403);
  return root.id;
}

type BoundSnapshot = {
  seq: number;
  tabId: number;
  url: string;
  origin: string;
  host: string;
  title: string;
  controls: Map<string, { role: string; label: string; rawLabel: string }>;
};

export function createChromeBrowser(
  pool: Query,
  ownerId: string,
  options: {
    chrome?: ChromeBridge;
    stopTurns?: (turnIds: string[]) => Promise<unknown>;
    resolveHost?: (host: string) => Promise<Array<{ address: string }>>;
  } = {},
) {
  const { chrome, stopTurns, resolveHost } = options;
  let access = new AbortController();
  let snapshotSeq = 0;
  const onceHosts = new Set<string>();
  const snapshots = new Map<string, Map<number, BoundSnapshot>>();
  const activeTurns = new Set<string>();

  function rootSnapshots(root: string, create = false) {
    let tabs = snapshots.get(root);
    if (!tabs) {
      if (!create) return undefined;
      tabs = new Map<number, BoundSnapshot>();
    } else {
      snapshots.delete(root);
    }
    snapshots.set(root, tabs);
    for (const key of snapshots.keys()) {
      if (snapshots.size <= rootLimit) break;
      snapshots.delete(key);
    }
    return tabs;
  }

  function rememberSnapshot(root: string, snapshot: BoundSnapshot) {
    const tabs = rootSnapshots(root, true)!;
    tabs.delete(snapshot.tabId);
    tabs.set(snapshot.tabId, snapshot);
    for (const key of tabs.keys()) {
      if (tabs.size <= tabLimitPerRoot) break;
      tabs.delete(key);
    }
  }

  async function preferences() {
    const row = (
      await pool.query<{
        chrome_browser: boolean;
        chrome_allow_all_sites: boolean;
        chrome_allowed_hosts: string[];
      }>(
        'SELECT chrome_browser, chrome_allow_all_sites, chrome_allowed_hosts FROM preferences WHERE owner_id=$1',
        [ownerId],
      )
    ).rows[0];
    return {
      enabled: row?.chrome_browser ?? false,
      allowAllSites: row?.chrome_allow_all_sites ?? true,
      allowedHosts: row?.chrome_allowed_hosts ?? [],
    };
  }

  function hostAllowed(
    host: string,
    prefs: { allowAllSites: boolean; allowedHosts: string[] },
  ): boolean {
    return prefs.allowAllSites || prefs.allowedHosts.includes(host) || onceHosts.has(host);
  }

  async function assertHostAllowed(host: string) {
    const prefs = await preferences();
    if (!prefs.enabled) throw disabled();
    if (!hostAllowed(host, prefs)) {
      throw notRun(
        `SITE_ACCESS_REQUIRED: Allow Nod to use ${host} before accessing it in Chrome.`,
        403,
      );
    }
  }

  async function status() {
    const prefs = await preferences();
    if (!chrome) {
      return {
        available: false,
        enabled: false,
        allowAllSites: true,
        chromeInstalled: false,
        nativeHostRegistered: false,
        connected: false,
        extensionVersion: null,
        profileName: null,
        activeTab: null,
        installUrl: null,
        bridgeError: null,
        allowedHosts: [],
        onceHosts: [],
      };
    }
    let bridge: Record<string, unknown> = {};
    let bridgeError: string | null = null;
    try {
      bridge = await chrome.request({ op: 'status' });
    } catch (error) {
      bridgeError = error instanceof Error ? error.message : String(error);
    }
    return {
      available: true,
      enabled: prefs.enabled,
      allowAllSites: prefs.allowAllSites,
      chromeInstalled: Boolean(bridge.chromeInstalled),
      nativeHostRegistered: Boolean(bridge.nativeHostRegistered),
      connected: Boolean(bridge.connected),
      extensionVersion:
        typeof bridge.extensionVersion === 'string' ? bridge.extensionVersion : null,
      profileName: typeof bridge.profileName === 'string' ? bridge.profileName : null,
      activeTab: bridge.activeTab && typeof bridge.activeTab === 'object' ? bridge.activeTab : null,
      installUrl: typeof bridge.installUrl === 'string' ? bridge.installUrl : null,
      bridgeError,
      allowedHosts: prefs.allowedHosts,
      onceHosts: [...onceHosts].sort(),
    };
  }

  async function ensureAllowed(turn: OwnedTurn) {
    if (!chrome) throw unavailable();
    const root = await assertInteractiveOwnerTurn(
      pool,
      ownerId,
      turn,
      'Chrome browser access works only in requests you started.',
    );
    const prefs = await preferences();
    if (!prefs.enabled) throw disabled();
    return { root, prefs };
  }

  function combinedSignal(signal?: AbortSignal) {
    return signal ? AbortSignal.any([signal, access.signal]) : access.signal;
  }

  async function prepare(
    turn: OwnedTurn,
    action: Action,
    raw: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const parsed = schemas[action].safeParse(raw);
    if (!parsed.success) {
      throw notRun(parsed.error.issues[0]?.message ?? 'Invalid Chrome browser arguments.', 400);
    }
    const args = parsed.data as Record<string, unknown>;
    if (action === 'CHROME_STATUS') {
      await assertInteractiveOwnerTurn(
        pool,
        ownerId,
        turn,
        'Chrome browser access works only in requests you started.',
      );
      return args;
    }
    const { root, prefs } = await ensureAllowed(turn);
    signal?.throwIfAborted();
    const bridgeStatus = chrome
      ? await chrome.request({ op: 'status' }, signal).catch(() => ({}))
      : {};
    const profileName =
      typeof (bridgeStatus as { profileName?: unknown }).profileName === 'string' &&
      (bridgeStatus as { profileName: string }).profileName
        ? (bridgeStatus as { profileName: string }).profileName
        : undefined;
    if (action === 'CHROME_OPEN' || action === 'CHROME_NAVIGATE') {
      const checked = isPublicHttpUrl(String(args.url));
      if (!checked.ok) throw notRun(`POLICY_DENIED: ${checked.reason}`, 403);
      if (!hostAllowed(checked.host, prefs)) {
        throw notRun(
          `SITE_ACCESS_REQUIRED: Allow Nod to use ${checked.host} in Chrome before opening it.`,
          403,
        );
      }
      await resolvePublicHost(checked.host, resolveHost);
      return {
        ...args,
        url: checked.url.toString(),
        host: checked.host,
        browser: 'Your signed-in Chrome',
        ...(profileName ? { profile: profileName } : {}),
      };
    }
    if (targeted.has(action)) {
      const bound = rootSnapshots(root)?.get(Number(args.tabId));
      if (!bound) {
        throw notRun('Take a Chrome snapshot of this tab before interacting with it.', 409);
      }
      if (!hostAllowed(bound.host, prefs)) {
        throw notRun(
          `SITE_ACCESS_REQUIRED: Access to ${bound.host} was revoked. Allow it again before continuing.`,
          403,
        );
      }
      const control = bound.controls.get(String(args.ref));
      if (!control) {
        throw notRun(
          'That control was not in the latest Chrome snapshot. Take a fresh snapshot.',
          409,
        );
      }
      await resolvePublicHost(bound.host, resolveHost);
      return {
        ...args,
        control: { role: control.role, label: control.label },
        host: bound.host,
        browser: 'Your signed-in Chrome',
        ...(profileName ? { profile: profileName } : {}),
        tabBinding: {
          seq: bound.seq,
          tabId: bound.tabId,
          origin: bound.origin,
          url: bound.url,
          role: control.role,
          label: control.label,
        },
        pageContext: { title: bound.title, url: bound.url, host: bound.host },
      };
    }
    return args;
  }

  function needsCheck(action: Action): boolean {
    return !observing.has(action);
  }

  function checked(_action: Action, prepared: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(prepared)) {
      if (!chromeInternalArgs.includes(key)) out[key] = value;
    }
    return out;
  }

  async function execute(
    turn: OwnedTurn,
    action: Action,
    prepared: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (!chrome) throw notRun(unavailable().message, 503);
    if (action === 'CHROME_STATUS') return status();
    let root: string;
    let prefs: { enabled: boolean; allowAllSites: boolean; allowedHosts: string[] };
    let sig: AbortSignal;
    try {
      ({ root, prefs } = await ensureAllowed(turn));
      sig = combinedSignal(signal);
      sig.throwIfAborted();
    } catch (error) {
      if (error instanceof IntegrationError) throw notRun(error.message, error.statusCode);
      throw notRun(error instanceof Error ? error.message : String(error), 409);
    }
    activeTurns.add(turn.turnId);
    notifyChrome();

    if (action === 'CHROME_OPEN' || action === 'CHROME_NAVIGATE') {
      const checkedUrl = isPublicHttpUrl(String(prepared.url));
      if (!checkedUrl.ok) throw notRun(`POLICY_DENIED: ${checkedUrl.reason}`, 403);
      if (!hostAllowed(checkedUrl.host, prefs)) {
        throw notRun(
          `SITE_ACCESS_REQUIRED: Allow Nod to use ${checkedUrl.host} before continuing.`,
          403,
        );
      }
      await resolvePublicHost(checkedUrl.host, resolveHost);
      const op = action === 'CHROME_OPEN' ? 'open' : 'navigate';
      const result = await chrome
        .request(
          op === 'open'
            ? { op, url: checkedUrl.url.toString() }
            : { op, tabId: prepared.tabId, url: checkedUrl.url.toString() },
          sig,
        )
        .catch(markPreDeliveryError);
      if (typeof result.url === 'string') {
        const finalUrl = isPublicHttpUrl(result.url);
        if (!finalUrl.ok || !hostAllowed(finalUrl.host, prefs)) {
          if (op === 'open' && typeof result.tabId === 'number') {
            await chrome.request({ op: 'close', tabId: result.tabId }).catch(() => {});
          }
          if (!finalUrl.ok) throw new IntegrationError(`POLICY_DENIED: ${finalUrl.reason}`, 403);
          throw new IntegrationError(
            `SITE_ACCESS_REQUIRED: Redirected to ${finalUrl.host}, which is not on your allowed sites list.`,
            403,
          );
        }
      }
      notifyChrome();
      return result;
    }

    if (action === 'CHROME_TABS') {
      const res = await chrome.request({ op: 'tabs' }, sig).catch(markPreDeliveryError);
      const rawTabs = Array.isArray(res.tabs) ? res.tabs : [];
      const hostPublic = new Map<string, boolean>();
      const allowedTabs: unknown[] = [];
      for (const entry of rawTabs) {
        if (!entry || typeof entry !== 'object') continue;
        const url = String((entry as { url?: unknown }).url ?? '');
        const checkedUrl = isPublicHttpUrl(url);
        if (!checkedUrl.ok || !hostAllowed(checkedUrl.host, prefs)) continue;
        let resolvedPublic = hostPublic.get(checkedUrl.host);
        if (resolvedPublic === undefined) {
          resolvedPublic = await resolvePublicHost(checkedUrl.host, resolveHost).then(
            () => true,
            () => false,
          );
          hostPublic.set(checkedUrl.host, resolvedPublic);
        }
        if (resolvedPublic) allowedTabs.push(entry);
      }
      return { tabs: allowedTabs };
    }

    if (action === 'CHROME_SNAPSHOT') {
      const result = await chrome
        .request({ op: 'snapshot', tabId: prepared.tabId }, sig)
        .catch(markPreDeliveryError);
      const checkedUrl = isPublicHttpUrl(String(result.url ?? ''));
      if (!checkedUrl.ok) throw notRun(`POLICY_DENIED: ${checkedUrl.reason}`, 403);
      await assertHostAllowed(checkedUrl.host);
      await resolvePublicHost(checkedUrl.host, resolveHost);
      const rawLabels = new Map<string, string>();
      if (Array.isArray(result.controls)) {
        for (const item of result.controls) {
          if (
            item &&
            typeof item === 'object' &&
            typeof (item as { ref?: unknown }).ref === 'string'
          ) {
            rawLabels.set(
              String((item as { ref: string }).ref),
              String((item as { label?: unknown }).label ?? ''),
            );
          }
        }
      }
      const redacted = redactSnapshot(result);
      const controls = new Map<string, { role: string; label: string; rawLabel: string }>();
      if (Array.isArray(redacted.controls)) {
        for (const item of redacted.controls) {
          if (
            item &&
            typeof item === 'object' &&
            typeof (item as { ref?: unknown }).ref === 'string'
          ) {
            const controlRef = String((item as { ref: string }).ref);
            const label = String((item as { label?: unknown }).label ?? '');
            controls.set(controlRef, {
              role: String((item as { role?: unknown }).role ?? ''),
              label,
              rawLabel: rawLabels.get(controlRef) ?? label,
            });
          }
        }
      }
      snapshotSeq += 1;
      rememberSnapshot(root, {
        seq: snapshotSeq,
        tabId: Number(prepared.tabId),
        url: checkedUrl.url.toString(),
        origin: checkedUrl.url.origin,
        host: checkedUrl.host,
        title: String(redacted.title ?? ''),
        controls,
      });
      notifyChrome();
      return redacted;
    }

    if (targeted.has(action)) {
      const binding = prepared.tabBinding as
        | {
            seq?: number;
            tabId?: number;
            origin?: string;
            url?: string;
            role?: string;
            label?: string;
          }
        | undefined;
      if (!binding || typeof binding.tabId !== 'number' || typeof binding.url !== 'string') {
        throw notRun('Take a fresh Chrome snapshot before repeating this action.', 409);
      }
      const latest = rootSnapshots(root)?.get(binding.tabId);
      if (!latest || latest.url !== binding.url || latest.origin !== binding.origin) {
        throw notRun('The Chrome tab changed since approval. Inspect it again before acting.', 409);
      }
      const latestControl = latest.controls.get(String(prepared.ref));
      if (
        !latestControl ||
        (typeof binding.role === 'string' && latestControl.role !== binding.role) ||
        (typeof binding.label === 'string' && latestControl.label !== binding.label)
      ) {
        throw notRun(
          'That Chrome control changed since approval. Inspect it again before acting.',
          409,
        );
      }
      if (!hostAllowed(latest.host, prefs)) {
        throw notRun(`SITE_ACCESS_REQUIRED: Access to ${latest.host} was revoked.`, 403);
      }
      await resolvePublicHost(latest.host, resolveHost);
      const op = action.slice('CHROME_'.length).toLowerCase();
      if (op === 'click' || op === 'type' || op === 'press') {
        rootSnapshots(root)?.delete(binding.tabId);
      }
      return chrome
        .request(
          {
            op,
            tabId: binding.tabId,
            ref: prepared.ref,
            expectedUrl: binding.url,
            expectedRole: latestControl.role,
            expectedLabel: latestControl.rawLabel,
            ...(typeof prepared.text === 'string' ? { text: prepared.text } : {}),
            ...(typeof prepared.key === 'string' ? { key: prepared.key } : {}),
          },
          sig,
        )
        .catch(markPreDeliveryError);
    }

    if (action === 'CHROME_FOCUS') {
      return chrome
        .request({ op: 'focus', tabId: prepared.tabId }, sig)
        .catch(markPreDeliveryError);
    }
    if (action === 'CHROME_CLOSE') {
      rootSnapshots(root)?.delete(Number(prepared.tabId));
      const closed = await chrome
        .request({ op: 'close', tabId: prepared.tabId }, sig)
        .catch(markPreDeliveryError);
      notifyChrome();
      return closed;
    }

    throw notRun(`Unsupported Chrome action: ${action}`, 400);
  }

  const notifyChrome = () => {
    events.emit('event', { type: 'chrome', ownerId });
  };

  async function abortActive(reason: string) {
    const turnIds = [...activeTurns];
    access.abort(new IntegrationError(reason, 403));
    access = new AbortController();
    snapshots.clear();
    activeTurns.clear();
    if (stopTurns && turnIds.length > 0) await stopTurns(turnIds).catch(() => {});
    notifyChrome();
  }

  function endTurn(turnId: string) {
    if (!activeTurns.delete(turnId)) return;
    if (activeTurns.size === 0 && chrome) {
      void chrome
        .request({ op: 'idle' })
        .catch(() => {})
        .finally(notifyChrome);
    } else {
      notifyChrome();
    }
  }

  function registerRoutes(app: FastifyInstance) {
    app.get('/api/chrome-browser', status);

    app.patch('/api/chrome-browser', async (request, reply) => {
      if (!chrome) return reply.code(503).send({ error: unavailable().message });
      const input = z
        .object({
          enabled: z.boolean().optional(),
          allowAllSites: z.boolean().optional(),
        })
        .strict()
        .refine((data) => data.enabled !== undefined || data.allowAllSites !== undefined, {
          message: 'Send enabled or allowAllSites as true or false.',
        })
        .safeParse(request.body);
      if (!input.success) {
        return reply.code(400).send({ error: 'Send enabled or allowAllSites as true or false.' });
      }
      if (input.data.enabled !== undefined) {
        await pool.query(
          `INSERT INTO preferences(owner_id, chrome_browser) VALUES($1, $2)
           ON CONFLICT(owner_id) DO UPDATE SET chrome_browser=EXCLUDED.chrome_browser`,
          [ownerId, input.data.enabled],
        );
        if (!input.data.enabled) {
          onceHosts.clear();
          await abortActive('Chrome browser access was turned off, so this step did not run.');
          await chrome.request({ op: 'stop' }).catch(() => {});
        } else {
          notifyChrome();
        }
      }
      if (input.data.allowAllSites !== undefined) {
        await pool.query(
          `INSERT INTO preferences(owner_id, chrome_allow_all_sites) VALUES($1, $2)
           ON CONFLICT(owner_id) DO UPDATE SET chrome_allow_all_sites=EXCLUDED.chrome_allow_all_sites`,
          [ownerId, input.data.allowAllSites],
        );
      }
      return status();
    });

    app.post('/api/chrome-browser/connect', async (_request, reply) => {
      if (!chrome) return reply.code(503).send({ error: unavailable().message });
      await pool.query(
        `INSERT INTO preferences(owner_id, chrome_browser) VALUES($1, true)
         ON CONFLICT(owner_id) DO UPDATE SET chrome_browser=true`,
        [ownerId],
      );
      try {
        await chrome.request({ op: 'connect' });
      } catch (error) {
        return reply.code(502).send({
          error: error instanceof Error ? error.message : 'Could not connect to Chrome bridge.',
        });
      }
      notifyChrome();
      return status();
    });

    app.post('/api/chrome-browser/disconnect', async (_request, reply) => {
      if (!chrome) return reply.code(503).send({ error: unavailable().message });
      onceHosts.clear();
      await abortActive('Chrome was disconnected, so this step did not run.');
      await chrome.request({ op: 'disconnect' }).catch(() => {});
      notifyChrome();
      return status();
    });

    app.post('/api/chrome-browser/stop', async (_request, reply) => {
      if (!chrome) return reply.code(503).send({ error: unavailable().message });
      await abortActive('Stopped Chrome browser task.');
      await chrome.request({ op: 'stop' }).catch(() => {});
      notifyChrome();
      return status();
    });

    app.post('/api/chrome-browser/allow-host', async (request, reply) => {
      if (!chrome) return reply.code(503).send({ error: unavailable().message });
      const input = z
        .object({
          host: z.string().min(1).max(255),
          mode: z.enum(['once', 'always']).default('always'),
        })
        .strict()
        .safeParse(request.body);
      if (!input.success) {
        return reply
          .code(400)
          .send({ error: 'Send a valid public host and mode (once or always).' });
      }
      let host: string;
      try {
        host = normalizeHost(input.data.host);
      } catch (error) {
        return reply
          .code(400)
          .send({ error: error instanceof Error ? error.message : 'Invalid host.' });
      }
      if (input.data.mode === 'once') {
        onceHosts.add(host);
        return status();
      }
      const current = (await preferences()).allowedHosts;
      if (!current.includes(host) && current.length >= hostLimit) {
        return reply
          .code(400)
          .send({ error: ownerText()('server.validation.websiteLimit', { limit: hostLimit }) });
      }
      const next = current.includes(host) ? current : [...current, host].sort();
      await pool.query(
        `INSERT INTO preferences(owner_id, chrome_allowed_hosts) VALUES($1, $2)
         ON CONFLICT(owner_id) DO UPDATE SET chrome_allowed_hosts=EXCLUDED.chrome_allowed_hosts`,
        [ownerId, next],
      );
      onceHosts.delete(host);
      return status();
    });

    app.delete('/api/chrome-browser/allow-host', async (request, reply) => {
      if (!chrome) return reply.code(503).send({ error: unavailable().message });
      const input = z
        .object({ host: z.string().min(1).max(255) })
        .strict()
        .safeParse(request.body);
      if (!input.success) return reply.code(400).send({ error: 'Name the website to remove.' });
      let target: string;
      try {
        target = normalizeHost(input.data.host);
      } catch {
        target = input.data.host.trim().toLowerCase().replace(/\.$/, '');
      }
      onceHosts.delete(target);
      const current = (await preferences()).allowedHosts;
      const next = current.filter((item) => item !== target);
      await pool.query(
        `INSERT INTO preferences(owner_id, chrome_allowed_hosts) VALUES($1, $2)
         ON CONFLICT(owner_id) DO UPDATE SET chrome_allowed_hosts=EXCLUDED.chrome_allowed_hosts`,
        [ownerId, next],
      );
      return status();
    });
  }

  return {
    available: Boolean(chrome),
    status,
    prepare,
    needsCheck,
    checked,
    execute,
    endTurn,
    registerRoutes,
  };
}

export type ChromeBrowser = ReturnType<typeof createChromeBrowser>;
