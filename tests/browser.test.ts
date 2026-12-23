import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { constants, existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { connect, createServer, type Socket } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { availableParallelism, hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test, { describe } from 'node:test';
import type { Static } from '@sinclair/typebox';
import pg from 'pg';
import type { Agent, AgentToolResult, RuntimeContext } from '../src/ports/agent.ts';
import {
  BrowserActionError,
  type BrowserAction,
  type BrowserViewFrame,
  type BrowserPage,
  type Computer,
  type TypedLogin,
} from '../src/ports/computer.ts';
import {
  browserSessionId,
  createAgentBrowserComputer,
  redactBrowserText,
  redactBrowserUrl,
  type BrowserDiagnostic,
} from '../src/providers/agent-browser/index.ts';
import {
  DaemonCommandError,
  DaemonTransportError,
  existingDaemonCommand,
} from '../src/providers/agent-browser/screens.ts';
import { RuntimeTimeLimitError, runProcess } from '../src/providers/process.ts';
import { containerBrowserOptions } from '../src/providers/container-browser/config.ts';
import { openDevtools } from '../src/providers/agent-browser/devtools.ts';
import { createBridgeComputer } from '../src/providers/container-browser/client.ts';
import { browserNamespace } from '../src/providers/container-browser/index.ts';
import {
  browserResponse,
  type BrowserCall,
  type BrowserResponse,
} from '../src/providers/container-browser/protocol.ts';
import { startContainerBrowserWorker } from '../src/providers/container-browser/worker.ts';
import { createAgentRuntime } from '../src/runtime/index.ts';
import { toolDefinitions } from '../src/runtime/tools.ts';
import {
  createBrowserFixture,
  createBrowserWorkerFixture as harness,
  fakeDevtools,
  type DevtoolsModel,
} from './browser-fixture.ts';
import { ownerBrowserCommand, stagedLoginBrowser } from './login-fixture.ts';
import { componentProcess, fakeComputer, fakeWorkspace } from './runtime-fixtures.ts';
import { accessCookie, accessKey } from '../src/server/access.ts';
import { withFailureLog } from '../src/ports/failure-log.ts';

// Shared helpers

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const interfaceLanes = Math.max(1, Math.min(3, Math.floor(availableParallelism() / 2)));
// Core browser API: ownership and private-capture locks

test(
  'core browser metadata and frames work without Inspector and retain ownership and private-capture locks',
  { skip: !process.env.TEST_DATABASE_URL, timeout: 15_000 },
  async (t) => {
    const schema = `test_browser_api_${randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.searchParams.set('options', `-c search_path=${schema}`);
    process.env.DATABASE_URL = url.href;
    process.env.PGBOSS_SCHEMA = `${schema.slice(0, 40)}_boss`;
    const runtimeRoot = await mkdtemp(join(tmpdir(), 'nod-test-runtime-'));
    t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
    process.env.NOD_DATA_ROOT = runtimeRoot;
    const db = await import('../src/server/db.ts');
    const { createApp } = await import('../src/server/app.ts');
    const { activeThread, initializeThreads, stopThreadWorkers } =
      await import('../src/server/thread.ts');
    const { dataRoot, ownerId, port, configuration } = await import('../src/server/config.ts');
    const headers = {
      host: `localhost:${port}`,
      cookie: `${accessCookie(port)}=${await accessKey(dataRoot)}`,
    };
    const capturedAt = '2026-09-25T12:00:00.000Z';
    let locked = false;
    let fail = false;
    let pageShown = true;
    let onView: ((signal: AbortSignal) => AsyncGenerator<BrowserViewFrame>) | undefined;
    let onCapture: (() => Promise<void>) | undefined;
    const captures: string[] = [];
    const controls: unknown[] = [];
    let copyResponses: Array<string | undefined> = [];
    let onCopy: (() => Promise<void>) | undefined;
    let typedLogin: TypedLogin | undefined;
    const typedLoginReads: Array<[string, number]> = [];
    const savedLogins: unknown[] = [];
    const app = await createApp({
      saveLogin: async (login) => {
        savedLogins.push(login);
      },
      configuration: () => configuration(),
      computer: {
        screenStatus: () => ({ state: 'live', capturedAt }),
        screenshot: async (id) => {
          captures.push(id!);
          if (locked)
            throw Object.assign(new Error('Screen hidden during sign-in.'), { statusCode: 423 });
          if (fail) throw new Error('synthetic-private-provider-detail');
          await onCapture?.();
          return Buffer.from('synthetic-public-browser-frame');
        },
        control: async (id, input) => {
          controls.push([id, input]);
          if (input.type === 'copy') {
            await onCopy?.();
            return copyResponses.length ? copyResponses.shift() : 'Synthetic selected text';
          }
        },
        clear: async () => {},
        discard: async () => {},
        act: async (id, input) => {
          controls.push([id, input]);
          return { text: 'Synthetic page', url: 'https://example.test/' };
        },
        typedLogin: async (id, since) => {
          typedLoginReads.push([id, since]);
          return typedLogin;
        },
        view: async function* (_id, signal) {
          if (!pageShown) return;
          if (onView) {
            yield* onView(signal);
            return;
          }
          yield { image: Buffer.from('synthetic-live-frame') };
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        },
      },
    });
    const request = (path: string) => app.inject({ url: path, headers });
    const insertTurn = async (threadId: string, owner: string, prompt: string) => {
      const id = randomUUID();
      await db.pool.query(
        "INSERT INTO turns(id,owner_id,thread_id,source,prompt,status) VALUES($1,$2,$3,'event',$4,'running')",
        [id, owner, threadId, prompt],
      );
      return id;
    };
    try {
      await db.initializeDatabase();
      const thread = await activeThread(db.pool);
      const foreignThread = await activeThread(db.pool, 'other');
      const turnId = await insertTurn(thread.id, ownerId, 'Synthetic browser');
      const foreignTurnId = await insertTurn(foreignThread.id, 'other', 'Foreign browser');
      const frame = await request('/api/browser/screen');
      assert.equal(frame.statusCode, 200);
      assert.equal(frame.headers['cache-control'], 'no-store');
      assert.equal(frame.body, 'synthetic-public-browser-frame');
      assert.deepEqual(captures, [thread.id]);
      await db.pool.query(
        "UPDATE turns SET status='waiting',waiting_reason='credentials' WHERE id=$1",
        [turnId],
      );
      const paused = await request('/api/browser/screen');
      assert.equal(paused.statusCode, 423);
      assert.equal(paused.body.includes('synthetic-public-browser-frame'), false);
      assert.deepEqual(captures, [thread.id]);
      await db.pool.query("UPDATE turns SET status='running',waiting_reason=NULL WHERE id=$1", [
        turnId,
      ]);
      onCapture = async () => {
        await db.pool.query(
          "UPDATE turns SET status='waiting',waiting_reason='credentials' WHERE id=$1",
          [turnId],
        );
      };
      const becamePrivate = await request('/api/browser/screen');
      assert.equal(becamePrivate.statusCode, 423);
      assert.equal(becamePrivate.body.includes('synthetic-public-browser-frame'), false);
      assert.deepEqual(captures, [thread.id, thread.id]);
      await db.pool.query("UPDATE turns SET status='running',waiting_reason=NULL WHERE id=$1", [
        turnId,
      ]);
      onCapture = async () => {
        await db.pool.query('UPDATE threads SET archived_at=now() WHERE id=$1', [thread.id]);
      };
      const obsolete = await request('/api/browser/screen');
      assert.equal(obsolete.statusCode, 409);
      assert.equal(obsolete.body.includes('synthetic-public-browser-frame'), false);
      onCapture = undefined;
      const next = await activeThread(db.pool);
      assert.notEqual(next.id, thread.id);
      const resumed = await request('/api/browser/screen');
      assert.equal(resumed.statusCode, 200);
      assert.equal(resumed.body, 'synthetic-public-browser-frame');
      assert.equal(captures.at(-1), next.id);
      locked = true;
      const privateFrame = await request('/api/browser/screen');
      assert.equal(privateFrame.statusCode, 423);
      assert.equal(privateFrame.body.includes('synthetic-public-browser-frame'), false);
      locked = false;
      fail = true;
      const failed = await request('/api/browser/screen');
      assert.equal(failed.statusCode, 500);
      assert.equal(failed.body.includes('synthetic-private-provider-detail'), false);
      const nextTurnId = await insertTurn(next.id, ownerId, 'Next browser');
      assert.deepEqual((await request('/api/browser')).json(), { currentBrowser: null });
      await db.pool.query(
        "INSERT INTO turn_events(id,turn_id,type,summary) VALUES($1,$2,'tool_complete','browser')",
        [randomUUID(), turnId],
      );
      await db.pool.query(
        "INSERT INTO turn_events(id,turn_id,type,summary) VALUES($1,$2,'tool_complete','browser')",
        [randomUUID(), foreignTurnId],
      );
      assert.deepEqual((await request('/api/browser')).json(), { currentBrowser: null });
      await db.pool.query(
        "INSERT INTO turn_events(id,turn_id,type,summary) VALUES($1,$2,'tool_complete','browser')",
        [randomUUID(), nextTurnId],
      );
      const fallback = (await request('/api/browser')).json();
      assert.equal(fallback.currentBrowser.browserId, next.id);

      fail = false;
      const click = { type: 'mouse', event: 'down', x: 0.5, y: 0.25, button: 'left' };
      const frames: Buffer[] = [];
      const post = (url: string, payload: object) =>
        app.inject({ method: 'POST', url, payload: { turnId: nextTurnId, ...payload }, headers });
      const handoff = async (input: unknown = click) => {
        const controller = new AbortController();
        const stream = await app.inject({
          url: `/api/browser-handoff/stream?turnId=${nextTurnId}`,
          headers,
          payloadAsStream: true,
          signal: controller.signal,
        });
        if (stream.statusCode === 200)
          frames.push(
            await new Promise<Buffer>((resolve) => {
              let body = Buffer.alloc(0);
              stream.stream().on('data', (chunk) => {
                body = Buffer.concat([body, chunk]);
                if (body.length >= 4 && body.length >= body.readUInt32BE(0) + 4) resolve(body);
              });
            }),
          );
        controller.abort();
        return [
          stream.statusCode,
          (await post('/api/browser-handoff', { inputs: [input] })).statusCode,
          (await post('/api/browser-handoff/navigate', { action: 'back' })).statusCode,
        ];
      };
      assert.deepEqual(await handoff(), [423, 423, 423]);
      await db.pool.query(
        "UPDATE turns SET status='waiting',waiting_reason='credentials' WHERE id=$1",
        [nextTurnId],
      );
      assert.deepEqual(await handoff(), [423, 423, 423]);
      await db.pool.query(
        "UPDATE turns SET waiting_reason='question',handoff_browser_id=session_id::text WHERE id=$1",
        [nextTurnId],
      );
      assert.deepEqual(await handoff(), [200, 200, 200]);
      assert.equal(frames[0].readUInt32BE(0), Buffer.byteLength('synthetic-live-frame'));
      assert.equal(frames[0].subarray(4).toString(), 'synthetic-live-frame');
      assert.deepEqual(controls, [
        [next.id, click],
        [next.id, { action: 'back' }],
      ]);
      const copied = await post('/api/browser-handoff', { inputs: [{ type: 'copy' }] });
      assert.equal(copied.statusCode, 200);
      assert.deepEqual(copied.json(), { ok: true, copiedText: 'Synthetic selected text' });
      assert.deepEqual(controls.pop(), [next.id, { type: 'copy' }]);
      copyResponses = ['Synthetic selected text', undefined];
      const unselected = await post('/api/browser-handoff', {
        inputs: [{ type: 'copy' }, { type: 'copy' }],
      });
      assert.equal(unselected.statusCode, 200);
      assert.deepEqual(unselected.json(), { ok: true });
      assert.deepEqual(controls.splice(-2), [
        [next.id, { type: 'copy' }],
        [next.id, { type: 'copy' }],
      ]);
      const viewId = `fixture-${randomUUID()}`;
      let yieldedSecondFrame = false;
      onView = async function* (signal) {
        try {
          yield { image: Buffer.from('first-frame'), origin: 'https://accounts.example.test' };
          yieldedSecondFrame = true;
          yield { image: Buffer.from('second-frame') };
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        } finally {
          oldViewClosed.resolve();
        }
      };
      const oldViewClosed = deferred();
      const frameController = new AbortController();
      const frameStream = await app.inject({
        url: `/api/browser-handoff/stream?turnId=${nextTurnId}&view=${viewId}`,
        headers,
        payloadAsStream: true,
        signal: frameController.signal,
      });
      assert.equal(frameStream.statusCode, 200);
      const frameReader = frameStream.stream()[Symbol.asyncIterator]();
      let frameBytes = Buffer.alloc(0);
      const readFrame = async () => {
        for (;;) {
          while (frameBytes.length < 4) {
            const { value, done } = await frameReader.next();
            assert.equal(done, false);
            frameBytes = Buffer.concat([frameBytes, Buffer.from(value)]);
          }
          const size = frameBytes.readUInt32BE(0);
          if (!size) {
            frameBytes = frameBytes.subarray(4);
            continue;
          }
          while (frameBytes.length < size + 4) {
            const { value, done } = await frameReader.next();
            assert.equal(done, false);
            frameBytes = Buffer.concat([frameBytes, Buffer.from(value)]);
          }
          const frame = frameBytes.subarray(4, size + 4).toString();
          frameBytes = frameBytes.subarray(size + 4);
          return frame;
        }
      };
      try {
        assert.equal(await readFrame(), 'first-frame');
        const heartbeat = await frameReader.next();
        assert.equal(heartbeat.done, false);
        assert.deepEqual(Buffer.from(heartbeat.value), Buffer.alloc(4));
        assert.equal(yieldedSecondFrame, false);
        assert.deepEqual((await post('/api/browser-handoff/frame-ack', { view: viewId })).json(), {
          ok: true,
          origin: 'https://accounts.example.test',
        });
        assert.equal(await readFrame(), 'second-frame');
        assert.equal(yieldedSecondFrame, true);
      } finally {
        frameController.abort();
        await oldViewClosed.promise;
        onView = undefined;
      }
      const reconnectViewId = `fixture-${randomUUID()}`;
      let yieldedReconnectFrame = false;
      const reconnectViewClosed = deferred();
      onView = async function* (signal) {
        try {
          yield { image: Buffer.from('reconnected-first-frame') };
          yieldedReconnectFrame = true;
          yield { image: Buffer.from('reconnected-second-frame') };
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        } finally {
          reconnectViewClosed.resolve();
        }
      };
      const reconnectController = new AbortController();
      const reconnectStream = await app.inject({
        url: `/api/browser-handoff/stream?turnId=${nextTurnId}&view=${reconnectViewId}`,
        headers,
        payloadAsStream: true,
        signal: reconnectController.signal,
      });
      assert.equal(reconnectStream.statusCode, 200);
      const reconnectReader = reconnectStream.stream()[Symbol.asyncIterator]();
      let reconnectBytes = Buffer.alloc(0);
      const readReconnectFrame = async () => {
        for (;;) {
          while (reconnectBytes.length < 4) {
            const { value, done } = await reconnectReader.next();
            assert.equal(done, false);
            reconnectBytes = Buffer.concat([reconnectBytes, Buffer.from(value)]);
          }
          const size = reconnectBytes.readUInt32BE(0);
          if (!size) {
            reconnectBytes = reconnectBytes.subarray(4);
            continue;
          }
          while (reconnectBytes.length < size + 4) {
            const { value, done } = await reconnectReader.next();
            assert.equal(done, false);
            reconnectBytes = Buffer.concat([reconnectBytes, Buffer.from(value)]);
          }
          const frame = reconnectBytes.subarray(4, size + 4).toString();
          reconnectBytes = reconnectBytes.subarray(size + 4);
          return frame;
        }
      };
      try {
        assert.equal(await readReconnectFrame(), 'reconnected-first-frame');
        assert.equal(
          (await post('/api/browser-handoff/frame-ack', { view: viewId })).statusCode,
          409,
        );
        assert.equal(yieldedReconnectFrame, false);
        assert.equal(
          (await post('/api/browser-handoff/frame-ack', { view: reconnectViewId })).statusCode,
          200,
        );
        assert.equal(await readReconnectFrame(), 'reconnected-second-frame');
        assert.equal(yieldedReconnectFrame, true);
      } finally {
        reconnectController.abort();
        await reconnectViewClosed.promise;
        onView = undefined;
      }
      const copyStarted = deferred();
      const copyRelease = deferred();
      onCopy = async () => {
        copyStarted.resolve();
        await copyRelease.promise;
      };
      const closingCopy = post('/api/browser-handoff', { inputs: [{ type: 'copy' }] });
      await copyStarted.promise;
      await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [nextTurnId]);
      copyRelease.resolve();
      const lateCopy = await closingCopy;
      assert.equal(lateCopy.statusCode, 423);
      assert.equal(lateCopy.body.includes('Synthetic selected text'), false);
      assert.deepEqual(controls.pop(), [next.id, { type: 'copy' }]);
      onCopy = undefined;
      await db.pool.query("UPDATE turns SET status='waiting' WHERE id=$1", [nextTurnId]);
      const scroll = { type: 'wheel', deltaX: 0, deltaY: 120 };
      assert.equal((await post('/api/browser-handoff', { inputs: [scroll] })).statusCode, 200);
      assert.deepEqual(await handoff({ ...click, x: 2 }), [200, 400, 200]);
      pageShown = false;
      assert.equal(
        (await request(`/api/browser-handoff/stream?turnId=${nextTurnId}`)).statusCode,
        409,
      );
      pageShown = true;
      await db.pool.query(
        "INSERT INTO turns(id,owner_id,thread_id,source,prompt,status,background) VALUES($1,$2,$3,'event','Check','running',true)",
        [randomUUID(), ownerId, next.id],
      );
      assert.deepEqual(await handoff(), [200, 200, 200]);
      assert.equal(controls.length, 6);
      const backgroundId = randomUUID();
      await db.pool.query(
        "INSERT INTO turns(id,owner_id,thread_id,source,prompt,status,background,waiting_reason,handoff_browser_id) VALUES($1,$2,$3,'event','Background handoff','waiting',true,'question',$1::uuid::text)",
        [backgroundId, ownerId, next.id],
      );
      assert.equal(
        (await post('/api/browser-handoff', { turnId: backgroundId, inputs: [click] })).statusCode,
        200,
      );
      assert.deepEqual(controls.pop(), [backgroundId, click]);
      assert.equal(
        (await post('/api/browser-handoff', { turnId: foreignTurnId, inputs: [click] })).statusCode,
        423,
      );
      const foreignCopy = await post('/api/browser-handoff', {
        turnId: foreignTurnId,
        inputs: [{ type: 'copy' }],
      });
      assert.equal(foreignCopy.statusCode, 423);
      assert.equal(foreignCopy.body.includes('Synthetic selected text'), false);
      await db.pool.query(
        "INSERT INTO turns(id,owner_id,thread_id,session_id,source,prompt) VALUES($1,$2,$3,$4,'resume','Continued background work')",
        [randomUUID(), ownerId, next.id, backgroundId],
      );
      assert.equal(
        (await post('/api/browser-handoff', { turnId: backgroundId, inputs: [click] })).statusCode,
        423,
      );
      assert.equal(controls.length, 6);
      for (const reason of ['timeout', 'revoked', 'archived', 'cancelled']) {
        const started = deferred<AbortSignal>();
        const aborted = deferred();
        const closed = deferred();
        onView = async function* (signal) {
          try {
            started.resolve(signal);
            await new Promise<void>((resolve) =>
              signal.addEventListener(
                'abort',
                () => {
                  aborted.resolve();
                  resolve();
                },
                { once: true },
              ),
            );
          } finally {
            closed.resolve();
          }
        };
        const controller = new AbortController();
        const deadline = new AbortController();
        if (reason === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
        const pending = app.inject({
          url: `/api/browser-handoff/stream?turnId=${nextTurnId}`,
          headers,
          signal: controller.signal,
        });
        try {
          const viewing = await started.promise;
          if (reason === 'revoked')
            await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [nextTurnId]);
          if (reason === 'archived')
            await db.pool.query('UPDATE threads SET archived_at=now() WHERE id=$1', [next.id]);
          if (reason === 'cancelled') controller.abort();
          else if (reason === 'timeout') t.mock.timers.tick(10_000);
          const response = await Promise.race([
            Promise.all([pending.catch(() => null), aborted.promise, closed.promise]).then(
              ([response]) => response,
            ),
            delay(5_000, undefined, { signal: deadline.signal }).then(() =>
              assert.fail(`Opening should abort and close after ${reason}.`),
            ),
          ]);
          if (reason !== 'cancelled')
            assert.equal(response?.statusCode, reason === 'timeout' ? 409 : 423);
          assert.equal(viewing.aborted, true);
        } finally {
          deadline.abort();
          controller.abort();
          await pending.catch(() => {});
          if (reason === 'revoked')
            await db.pool.query("UPDATE turns SET status='waiting' WHERE id=$1", [nextTurnId]);
          if (reason === 'archived')
            await db.pool.query('UPDATE threads SET archived_at=NULL WHERE id=$1', [next.id]);
          onView = undefined;
          if (reason === 'timeout') t.mock.timers.reset();
        }
      }
      const replacementStarted = deferred<AbortSignal>();
      const replacementClosed = deferred();
      let views = 0;
      onView = async function* (signal) {
        views++;
        if (views === 1) {
          yield { image: Buffer.from('synthetic-live-frame') };
          return;
        }
        try {
          replacementStarted.resolve(signal);
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        } finally {
          replacementClosed.resolve();
        }
      };
      const controller = new AbortController();
      const deadline = new AbortController();
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const pending = app.inject({
        url: `/api/browser-handoff/stream?turnId=${nextTurnId}`,
        headers,
        signal: controller.signal,
      });
      try {
        const replacement = await replacementStarted.promise;
        t.mock.timers.tick(10_000);
        const [response] = await Promise.race([
          Promise.all([pending, replacementClosed.promise]),
          delay(5_000, undefined, { signal: deadline.signal }).then(() =>
            assert.fail('A silent replacement view should abort and close the live stream.'),
          ),
        ]);
        assert.equal(response.statusCode, 200);
        assert.ok(response.body.includes('synthetic-live-frame'));
        assert.equal(replacement.aborted, true);
        assert.equal(views, 2);
        assert.equal(controls.length, 6);
      } finally {
        deadline.abort();
        controller.abort();
        await pending.catch(() => {});
        onView = undefined;
        t.mock.timers.reset();
      }
      const handedOff = (
        await db.pool.query<{ browser: string; finished: Date }>(
          'UPDATE turns SET finished_at=now() WHERE id=$1 RETURNING handoff_browser_id AS browser,finished_at AS finished',
          [nextTurnId],
        )
      ).rows[0]!;
      typedLogin = {
        origin: 'https://accounts.example.test',
        username: 'synthetic-owner@example.test',
        password: 'Synthetic-handoff-password',
      };
      const foreignSave = await app.inject({
        method: 'POST',
        url: '/api/browser-handoff/save-login',
        payload: { turnId: foreignTurnId },
        headers,
      });
      assert.equal(foreignSave.statusCode, 409);
      await initializeThreads();
      const returned = await post('/api/browser-handoff/done', {});
      assert.deepEqual(returned.json(), {
        ok: true,
        savableLogin: { host: 'accounts.example.test' },
      });
      assert.deepEqual(savedLogins, []);
      assert.equal((await post('/api/browser-handoff/save-login', {})).statusCode, 200);
      assert.deepEqual(savedLogins, [{ ...typedLogin, label: 'accounts.example.test' }]);
      assert.deepEqual(typedLoginReads.at(-1), [handedOff.browser, handedOff.finished.getTime()]);
      await db.pool.query(
        "INSERT INTO turns(id,owner_id,thread_id,source,prompt,status) VALUES($1,$2,$3,'user','Done','queued')",
        [randomUUID(), ownerId, next.id],
      );
      assert.deepEqual(await handoff(), [423, 423, 423]);
      assert.equal(controls.length, 6);
    } finally {
      await app.close();
      await stopThreadWorkers();
      await db.pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.query(`DROP SCHEMA IF EXISTS ${process.env.PGBOSS_SCHEMA} CASCADE`);
      await admin.end();
    }
  },
);

// Checkpoint quiescence

function syntheticComputer(): Computer & { canCheckpoint?: () => boolean } {
  return {
    ...fakeComputer({
      act: async () => ({ text: 'Synthetic page', url: 'https://example.test/' }),
      injectCredentials: async () => ({ status: 'submitted' }),
      currentPage: async () => ({ origin: 'https://example.test', url: 'https://example.test/' }),
    }),
    canCheckpoint: () => true,
  };
}

async function workerFixture(createComputer: () => Computer | Promise<Computer>, timeoutMs = 5000) {
  const directory = await mkdtemp('/tmp/sk-quiesce-');
  const socketPath = join(directory, 'control.sock');
  const worker = await startContainerBrowserWorker({
    socketPath,
    dataRoot: directory,
    createComputer,
  });
  const namespace = 'sk-' + 'a'.repeat(24);
  const request = (call: BrowserCall) =>
    new Promise<BrowserResponse>((resolve, reject) => {
      const socket = connect(socketPath);
      let output = '';
      socket.setEncoding('utf8');
      socket.setTimeout(timeoutMs, () => socket.destroy(new Error('Synthetic request timed out.')));
      socket.once('error', reject);
      socket.once('connect', () => {
        socket.write(
          JSON.stringify({
            type: 'request',
            request: { ...call, id: randomUUID(), namespace },
          }) + '\n',
        );
      });
      socket.on('data', (chunk) => {
        output += chunk;
      });
      socket.once('end', () => {
        try {
          resolve(browserResponse.parse(JSON.parse(output)));
        } catch (error) {
          reject(error);
        }
      });
    });
  return {
    request,
    async close() {
      await worker.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

function result(response: BrowserResponse) {
  assert.equal(response.ok, true);
  return response.ok ? response.result : undefined;
}

for (const kind of ['login', 'card'] as const)
  test(`private ${kind} cancellation crosses the browser bridge without a later submission`, async () => {
    const entered = deferred();
    const release = deferred();
    let operationSignal: AbortSignal | undefined;
    let submissions = 0;
    const wait = async (signal?: AbortSignal) => {
      operationSignal = signal;
      entered.resolve();
      await release.promise;
      signal?.throwIfAborted();
      submissions++;
    };
    const fixture = await harness({
      computer: fakeComputer({
        injectCredentials: async (_input, signal) => {
          await wait(signal);
          return { status: 'submitted' };
        },
        fillCard: async (_input, signal) => {
          await wait(signal);
        },
      }),
    });
    const computer = fixture.client(`/synthetic/private-${kind}`);
    const controller = new AbortController();
    const pending =
      kind === 'login'
        ? computer.injectCredentials(
            {
              threadId: 'task',
              origin: 'https://example.com',
              kind: 'password',
              password: 'Synthetic bridge password',
              passwordSelector: '#password',
              submitSelector: '#submit',
            },
            controller.signal,
          )
        : computer.fillCard(
            {
              threadId: 'task',
              fields: { number: '#number' },
              document: 'synthetic-document',
              destinations: { number: 'https://example.com' },
              submitSelector: '#submit',
              card: {
                cardNumber: '4111111111111111',
                expiryMonth: 12,
                expiryYear: 2099,
                cardholder: 'Synthetic owner',
              },
            },
            controller.signal,
          );
    const rejected = assert.rejects(pending, /cancelled/);
    try {
      await entered.promise;
      assert.ok(operationSignal);
      assert.equal(operationSignal.aborted, false);
      controller.abort();
      for (let attempt = 0; !operationSignal.aborted && attempt < 100; attempt++) await delay(10);
      assert.equal(operationSignal.aborted, true);
      release.resolve();
      await rejected;
      assert.equal(submissions, 0);
      await assert.rejects(computer.act('task', { action: 'snapshot' }), /unavailable/);
      assert.ok(await computer.act('task', { action: 'open', url: 'https://example.com/reopen' }));
    } finally {
      release.resolve();
      await rejected;
      await fixture.close();
    }
  });

test('quiesce refuses a pending request without aborting or querying its browser', async () => {
  const entered = deferred();
  const release = deferred();
  const computer = syntheticComputer();
  let checks = 0;
  let disposals = 0;
  let aborted = false;
  computer.canCheckpoint = () => {
    checks++;
    return true;
  };
  computer.act = async (_id, _input, signal) => {
    signal?.addEventListener('abort', () => {
      aborted = true;
    });
    entered.resolve();
    await release.promise;
    return { text: 'Finished', url: 'https://example.test/' };
  };
  computer.dispose = async () => {
    disposals++;
  };
  const f = await workerFixture(() => computer);
  const active = f.request({ method: 'act', threadId: 'task', input: { action: 'snapshot' } });
  try {
    await entered.promise;
    assert.equal(result(await f.request({ method: 'quiesce' })), false);
    assert.equal(checks, 0);
    assert.equal(disposals, 0);
    assert.equal(aborted, false);
    release.resolve();
    result(await active);
    assert.equal(result(await f.request({ method: 'quiesce' })), true);
    assert.equal(disposals, 1);
  } finally {
    release.resolve();
    await active;
    await f.close();
  }
});

async function browserFixture() {
  const directory = await mkdtemp('/tmp/sk-checkpoint-browser-');
  const browser = stagedLoginBrowser();
  let before = async (_command: string[]) => {};
  const computer = createBrowserFixture({
    dataRoot: directory,
    run: async (executable, args, options) => {
      const owned = ownerBrowserCommand(args);
      if (owned) return owned;
      await before(args.slice(args.indexOf('--idle-timeout') + 2));
      return browser.run(executable, args, options);
    },
  });
  return {
    computer,
    open: () => computer.act('task', { action: 'open', url: 'https://1.1.1.1/login' }),
    before(value: typeof before) {
      before = value;
    },
    async close() {
      before = async () => {};
      await computer.dispose();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test('checkpoint status blocks credential injection until the private call finishes', async () => {
  const f = await browserFixture();
  const entered = deferred();
  const release = deferred();
  try {
    await f.open();
    const selector = '#account';
    f.before(async (command) => {
      if (command[0] === 'focus') {
        entered.resolve();
        await release.promise;
      }
    });
    const injecting = f.computer.injectCredentials({
      threadId: 'task',
      origin: 'https://1.1.1.1',
      kind: 'identifier',
      username: 'synthetic@example.test',
      usernameSelector: selector,
    });
    assert.equal(f.computer.canCheckpoint(), false);
    await entered.promise;
    assert.equal(f.computer.canCheckpoint(), false);
    release.resolve();
    assert.deepEqual(await injecting, { status: 'submitted' });
    assert.equal(f.computer.canCheckpoint(), true);
  } finally {
    release.resolve();
    await f.close();
  }
});

// Daemon transport fences and credential feedback

async function transportFixture() {
  const directory = await mkdtemp('/tmp/sk-transport-');
  const pages = stagedLoginBrowser();
  const actions: string[] = [];
  const diagnostics: BrowserDiagnostic[] = [];
  const sockets = new Set<Socket>();
  let before = async (_action: string, _command: Record<string, unknown>) => {};
  let after = async (_action: string, _command: Record<string, unknown>, _socket: Socket) => {};
  let failedAction: string | undefined;
  let failedMessage = 'Navigation failed: net::ERR_HTTP_RESPONSE_CODE_FAILURE PRIVATE-UPSTREAM';
  let streamPort: number | undefined;
  let dialog: { type: string; message: string } | undefined;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    let input = '';
    socket.on('data', async (chunk) => {
      input += chunk.toString();
      if (!input.includes('\n')) return;
      const command = JSON.parse(input);
      input = '';
      actions.push(command.action);
      await before(command.action, command);
      if (command.action === failedAction) {
        socket.end(
          JSON.stringify({
            success: false,
            error: failedMessage,
          }) + '\n',
        );
        return;
      }
      const page = pages.pages.get('fixture')!;
      let data: Record<string, unknown> = {};
      if (command.action === 'url') data = { url: page.location.href };
      if (command.action === 'tab_list')
        data = {
          tabs: [{ tabId: 't1', targetId: 'target-1', active: true, url: page.location.href }],
        };
      if (command.action === 'dialog' && command.response === 'status')
        data = dialog ? { hasDialog: true, ...dialog } : { hasDialog: false };
      if (command.action === 'evaluate') data = { result: await page.evaluate(command.script) };
      if (command.action === 'snapshot') data = { snapshot: page.text() };
      if (command.action === 'navigate') page.location.href = command.url;
      if (command.action === 'screenshot') await writeFile(command.path, page.screen());
      if (command.action === 'stream_status' && streamPort) data = { port: streamPort };
      await after(command.action, command, socket);
      if (!socket.destroyed) socket.end(JSON.stringify({ success: true, data }) + '\n');
      if (command.action === 'close') server.close();
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(join(directory, `${browserSessionId('fixture')}.sock`), resolve),
  );
  const computer = createAgentBrowserComputer({
    dataRoot: directory,
    headless: true,
    onDiagnostic: (event) => diagnostics.push(event),
    daemonCommand: (path, command, signal) => existingDaemonCommand(path, command, signal, 250),
    run: async (executable, args, options) => {
      const owned = ownerBrowserCommand(args);
      if (owned) return owned;
      if (args.includes('info'))
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            success: true,
            data: {
              active: true,
              namespace: args[args.indexOf('--namespace') + 1],
              session: args[args.indexOf('--session') + 1],
              socketDir: directory,
            },
          }),
        };
      const action = args[args.indexOf('--idle-timeout') + 2];
      assert.equal(action, 'open', 'Warm actions must not invoke the retrying CLI');
      return pages.run(executable, args, options);
    },
  });
  return {
    computer,
    actions,
    diagnostics,
    page: () => pages.pages.get('fixture')!,
    fail(action?: string, message?: string) {
      failedAction = action;
      if (message !== undefined) failedMessage = message;
    },
    before(value: typeof before) {
      before = value;
    },
    after(value: typeof after) {
      after = value;
    },
    setStreamPort(port: number | undefined) {
      streamPort = port;
    },
    setDialog(value: { type: string; message: string } | undefined) {
      dialog = value;
    },
    async cleanup() {
      before = async () => {};
      after = async () => {};
      await computer.dispose().catch(() => {});
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test('every page detail for the trust check crosses the browser bridge', async () => {
  const controls = Array.from({ length: 6 }, (_, index) => ({
    role: index ? 'group' : 'link',
    name: `Synthetic control ${index}`,
  }));
  const page: Required<BrowserPage> = {
    origin: 'https://example.test',
    url: 'https://example.test/compose?draft=1',
    target: 'a'.repeat(64),
    document: 'loader-1',
    controls,
    navigates: true,
    submits: { method: 'POST', to: 'https://example.test/send' },
    dropTarget: controls,
    dialog: 'Send now?',
  };
  const fixture = await harness({ computer: fakeComputer({ currentPage: async () => page }) });
  try {
    const computer = fixture.client('/synthetic/page-details');
    assert.deepEqual(
      await computer.currentPage('task', { action: 'click', selector: '#send' }),
      page,
    );
  } finally {
    await fixture.close();
  }
});

test('browser files larger than one protocol message stream through the bridge both ways', async () => {
  const file = Buffer.alloc(13 * 1024 * 1024 + 7);
  for (let index = 0; index < file.length; index += 4099) file[index] = index % 251;
  const uploaded: Buffer[] = [];
  const bridge = await harness({
    computer: fakeComputer({
      download: async () => ({ bytes: file, name: 'export.zip', mimeType: 'application/zip' }),
      upload: async (_id, input) => {
        uploaded.push(Buffer.from(input.bytes));
        return { text: 'Uploaded', url: 'https://example.test/' };
      },
    }),
  });
  try {
    const computer = bridge.client('/synthetic/transfer');
    const downloaded = await computer.download('fixture', {});
    assert.equal(downloaded.name, 'export.zip');
    assert.ok(downloaded.bytes.equals(file));
    const result = await computer.upload('fixture', {
      selector: '#file',
      name: 'export.zip',
      bytes: file,
    });
    assert.equal(result.text, 'Uploaded');
    assert.equal(uploaded.length, 1);
    assert.ok(uploaded[0]!.equals(file));
  } finally {
    await bridge.close();
  }
});

for (const action of ['snapshot', 'click'] as const)
  test(`an acknowledged ${action} observation failure preserves the page through the browser bridge`, async () => {
    const browser = await transportFixture();
    const bridge = await harness({ computer: browser.computer });
    const computer = bridge.client('/synthetic/observation-failure');
    const upstreamError = 'Snapshot timeout with synthetic-private-upstream-value';
    try {
      await computer.act('fixture', { action: 'open', url: 'https://1.1.1.1/login' });
      const page = browser.page();
      page.input.value = 'synthetic@example.test';
      page.next.disabled = false;
      browser.after(async (current) => {
        if (current === 'click') page.next.click();
      });
      browser.fail('snapshot', upstreamError);
      const before = browser.actions.length;
      await assert.rejects(
        computer.act('fixture', { action, selector: 'button' }),
        (error: unknown) => {
          assert.ok(error instanceof BrowserActionError);
          assert.equal(error.code, 'browser_observation_failed');
          assert.equal(error.message.includes(upstreamError), false);
          return true;
        },
      );
      assert.equal(page.stage, action === 'click' ? 'password' : 'identifier');
      assert.equal(page.entered.length, action === 'click' ? 1 : 0);
      const screen = await computer.screenshot('fixture');
      assert.ok(screen);
      assert.equal(computer.screenStatus!('fixture').state, 'live');
      assert.equal(screen.toString(), page.screen());
      browser.fail();
      assert.match(
        (await computer.act('fixture', { action: 'snapshot' })).text,
        new RegExp(page.stage),
      );
      assert.deepEqual(
        browser.actions
          .slice(before)
          .filter((current) => ['click', 'navigate', 'close'].includes(current)),
        action === 'click' ? ['click'] : [],
      );
      assert.ok(browser.diagnostics.length);
      assert.equal(JSON.stringify(browser.diagnostics).includes('synthetic'), false);
    } finally {
      browser.fail();
      await bridge.close();
      await browser.cleanup();
    }
  });

test('dialog observations return the full redacted page URL matching currentPage', async () => {
  const browser = await transportFixture();
  const fullUrl = 'https://1.1.1.1/checkout?cart=9&token=secret#confirm';
  const expectedUrl = 'https://1.1.1.1/checkout?cart=9&token=%5Bredacted%5D#confirm';
  try {
    await browser.computer.act('fixture', { action: 'open', url: fullUrl });
    browser.after(async (current) => {
      if (current === 'click') browser.setDialog({ type: 'confirm', message: 'Place order?' });
    });
    const observed = await browser.computer.act('fixture', {
      action: 'click',
      selector: 'button',
    });
    const quiet = await browser.computer.act('fixture', {
      action: 'click',
      selector: 'button',
      observe: false,
    });
    const page = await browser.computer.currentPage('fixture', { action: 'accept_dialog' });
    assert.equal(observed.url, expectedUrl);
    assert.equal(quiet.url, expectedUrl);
    assert.equal(page.url, expectedUrl);
    assert.match(observed.text, /Place order?/);
    assert.match(quiet.text, /Place order?/);
  } finally {
    await browser.cleanup();
  }
});

test('a card goes only into the approved fields on the approved sites and stays out of what the model sees', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nod-browser-card-'));
  let url = 'about:blank';
  let maskedShot: boolean | undefined;
  let snapshots = 0;
  const autocomplete: Record<string, string> = { '@e4': 'cc-number', '@e5': 'cc-csc' };
  const model: DevtoolsModel = {
    document: 'loader-0',
    frames: [
      { id: 'main', session: 'page', origin: 'https://1.1.1.1' },
      { id: 'pay', session: 'pay-session', origin: 'https://pay.fixture.test', parent: 'page' },
      { id: 'ads', session: 'ads-session', origin: 'https://ads.fixture.test', parent: 'page' },
    ],
    frameOf: { '@e3': 'main', '#expiry': 'main', '@e4': 'pay', '@e5': 'pay', '@e9': 'ads' },
    values: new Map(),
    text: 'Checkout\nTotal €43.20, order 737-12',
  };
  let swapPayFrameTo: string | undefined;
  let documents = 0;
  let clicks = 0;
  const devtools = await fakeDevtools(model);
  const computer = createBrowserFixture({
    dataRoot: directory,
    run: async (_executable, args, options) => {
      const owned = ownerBrowserCommand(args);
      if (owned) return owned;
      const command = args.slice(args.indexOf('--idle-timeout') + 2);
      let data: Record<string, unknown> = {};
      if (command[0] === 'open' || command[0] === 'reload') {
        if (command[0] === 'open') url = command[1]!;
        model.document = `loader-${++documents}`;
        model.values.clear();
        model.focused = model.field = model.armed = undefined;
      }
      if (command[0] === 'get' && command[1] === 'url') data = { url };
      if (command[0] === 'get' && command[1] === 'cdp-url') data = { cdpUrl: devtools.url };
      if (command[0] === 'is' && command[1] === 'enabled')
        data = { enabled: Boolean(model.frameOf[command[2]!]) };
      if (command[0] === 'get' && command[1] === 'attr')
        data = {
          value: command[3] === 'autocomplete' ? (autocomplete[command[2]!] ?? null) : null,
        };
      if (command[0] === 'focus') {
        if (swapPayFrameTo && command[1] === '@e4') {
          model.frames[1]!.origin = swapPayFrameTo;
          swapPayFrameTo = undefined;
          return {
            stdout: JSON.stringify({
              success: false,
              error: 'Element detached after frame navigation',
            }),
            stderr: '',
            exitCode: 1,
          };
        }
        model.field = command[1]!;
        model.focused = model.frameOf[command[1]!];
      }
      if (command[0] === 'click') clicks++;
      if (command[0] === 'eval') data = { result: options?.input?.length ?? 0 };
      if (command[0] === 'screenshot') {
        if (command.includes('--full')) maskedShot = model.masked;
        await writeFile(command[1]!, command.includes('--full') ? 'synthetic-checkout' : 'screen');
      }
      if (command[0] === 'snapshot') {
        snapshots++;
        data = {
          snapshot: [
            '- heading "Checkout" [ref=e1]',
            '- StaticText "Total €43.20, order 737-12"',
            `- textbox "Name" [ref=e3]: ${model.values.get('@e3') ?? ''}`,
            `- textbox "Card" [ref=e4]: ${(model.values.get('@e4') ?? '').replace(/(\d{4})(?=\d)/g, '$1 ')}`,
            `- textbox "Code" [ref=e5]: ${model.values.get('@e5') ?? ''}`,
            `- textbox "Expiry" [ref=e6]: ${model.values.get('#expiry') ?? ''}`,
            `- StaticText "Paying with ${(model.values.get('@e4') ?? '').replace(/(\d{4})(?=\d)/g, '$1-')}"`,
          ].join('\n'),
        };
      }
      return { stdout: JSON.stringify({ success: true, data }), stderr: '', exitCode: 0 };
    },
  });
  const card = {
    cardNumber: '4242424242424242',
    expiryMonth: 8,
    expiryYear: 2030,
    cardholder: 'Synthetic Cardholder',
    securityCode: '737',
  };
  const fields = { number: '@e4', expiry: '#expiry', securityCode: '@e5', name: '@e3' };
  const destinations = {
    number: 'https://pay.fixture.test',
    expiry: 'https://1.1.1.1',
    securityCode: 'https://pay.fixture.test',
    name: 'https://1.1.1.1',
  };
  try {
    await computer.act('shop', { action: 'open', url: 'https://1.1.1.1/checkout' });
    const found = await computer.cardDestinations('shop', fields);
    assert.deepEqual(found, { document: model.document, destinations });
    assert.equal(model.focused, undefined);
    assert.equal(
      Buffer.from(await computer.checkoutImage('shop')).toString(),
      'synthetic-checkout',
    );
    assert.equal(maskedShot, true);
    assert.equal(model.masked, false);
    let entry: Parameters<Computer['fillCard']>[0] = { threadId: 'shop', fields, card, ...found };
    await assert.rejects(
      computer.fillCard({ ...entry, document: 'loader-old' }),
      /checkout page changed/,
    );
    await computer.act('shop', { action: 'reload' });
    entry = { ...entry, ...(await computer.cardDestinations('shop', fields)) };
    await assert.rejects(
      computer.fillCard({
        ...entry,
        destinations: { ...destinations, number: 'https://1.1.1.1' },
      }),
      (error: unknown) => error instanceof BrowserActionError && error.code === 'browser_card_site',
    );
    assert.equal(model.values.size, 0);
    await computer.act('shop', { action: 'reload' });
    entry = { ...entry, ...(await computer.cardDestinations('shop', fields)) };
    await computer.fillCard(entry);
    const seen = (await computer.act('shop', { action: 'snapshot' })).text;
    const beforeFailure = snapshots;
    model.failMasks = true;
    await assert.rejects(computer.act('shop', { action: 'snapshot' }));
    assert.equal(snapshots, beforeFailure);
    model.failMasks = false;
    assert.doesNotMatch(seen, /4242|: 737/);
    assert.match(seen, /"Expiry"[^\n]*: 08\/30/);
    await assert.rejects(
      computer.act('shop', { action: 'evaluate', script: 'document.title' }),
      /scripts are paused/,
    );
    await computer.act('shop', { action: 'press', key: 'Control+c' });
    await computer.act('shop', { action: 'fill', selector: '#notes', text: 'x' });
    assert.ok(await computer.screenshot('shop'));
    assert.ok(await computer.checkoutImage('shop'));
    await computer.act('shop', { action: 'open', url: 'https://1.1.1.1/checkout' });
    const extra = await computer.cardDestinations('shop', fields);
    await assert.rejects(
      computer.fillCard({
        ...entry,
        ...extra,
        submitSelector: '@e9',
        destinations: { ...extra.destinations, expiryYear: 'https://ads.fixture.test' },
      }),
      /submit control is not on this page/,
    );
    assert.equal(model.values.get('@e9'), undefined);
    await computer.act('shop', { action: 'open', url: 'https://1.1.1.1/thanks' });
    assert.ok(await computer.screenshot('shop'));
    await computer.act('shop', { action: 'open', url: 'https://1.1.1.1/checkout' });
    model.steal = { after: 4, field: '@e9' };
    const stolen = await computer.cardDestinations('shop', fields);
    await assert.rejects(
      computer.fillCard({ ...entry, ...stolen }),
      (error: unknown) => error instanceof BrowserActionError && error.code === 'browser_card_site',
    );
    assert.equal(model.values.get('@e4'), card.cardNumber.slice(0, 4));
    assert.equal(model.values.get('@e9'), undefined);
    await assert.rejects(computer.act('shop', { action: 'snapshot' }));
    model.steal = undefined;
    await computer.act('shop', { action: 'open', url: 'https://1.1.1.1/checkout' });
    assert.match(
      (
        await computer.act('shop', {
          action: 'evaluate',
          script: 'document.body.dataset.modified = "true"',
        })
      ).text,
      /Script result/,
    );
    await assert.rejects(computer.cardDestinations('shop', fields), /script ran on this document/);
    await computer.act('shop', { action: 'reload' });
    model.document = `loader-${++documents}`;
    const fresh = await computer.cardDestinations('shop', fields);
    await computer.fillCard({ ...entry, ...fresh });
    assert.equal(model.values.get('@e4'), card.cardNumber);
    assert.doesNotMatch((await computer.act('shop', { action: 'snapshot' })).text, /4242/);
    await computer.act('shop', { action: 'open', url: 'https://1.1.1.1/checkout' });
    const priced = await computer.cardDestinations('shop', fields);
    const submitted = clicks;
    model.text = 'Checkout\nTotal €49.90 with card surcharge, order 737-12';
    await assert.rejects(
      computer.fillCard({ ...entry, ...priced, submitSelector: '@e3' }),
      (error: unknown) =>
        error instanceof BrowserActionError && error.code === 'browser_card_total',
    );
    await computer.act('shop', { action: 'open', url: 'https://1.1.1.1/checkout' });
    let reads = 0;
    model.text = () => (++reads < 3 ? 'Checkout\nTotal €39.90' : 'Checkout\nTotal €49.90');
    const delayed = await computer.cardDestinations('shop', fields);
    await assert.rejects(
      computer.fillCard({ ...entry, ...delayed, submitSelector: '@e3' }),
      (error: unknown) =>
        error instanceof BrowserActionError && error.code === 'browser_card_total',
    );
    assert.equal(reads, 3);
    assert.equal(clicks, submitted);
    model.text = undefined;
    await computer.act('shop', { action: 'open', url: 'https://1.1.1.1/checkout' });
    await assert.rejects(
      computer.cardDestinations('shop', fields),
      (error: unknown) =>
        error instanceof BrowserActionError && error.code === 'browser_card_unread',
    );
    model.text = 'Checkout\nTotal €43.20, order 737-12';
    swapPayFrameTo = 'https://lookalike-pay.fixture.test';
    await computer.act('shop', { action: 'open', url: 'https://1.1.1.1/checkout' });
    await assert.rejects(
      computer.cardDestinations('shop', fields),
      (error: unknown) =>
        error instanceof BrowserActionError &&
        error.code === 'browser_card_frame_moved' &&
        error.detail ===
          'Moved from https://pay.fixture.test to https://lookalike-pay.fixture.test.',
    );
    model.frames[1]!.origin = 'https://pay.fixture.test';
    let temporalArgs: unknown[] = [];
    model.focused = 'main';
    model.field = '#depart';
    model.callFunction = (declaration, args) => {
      if (declaration.includes("['date', 'time', 'datetime-local', 'month', 'week']")) {
        temporalArgs = args;
        return true;
      }
      return false;
    };
    await computer.act('shop', { action: 'fill', selector: '#depart', text: '2027-01-28' });
    assert.deepEqual(temporalArgs, ['2027-01-28']);
    model.callFunction = undefined;
    model.focused = model.field = undefined;
  } finally {
    await computer.dispose();
    await devtools.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('discarding a task closes only its tab and throwaway data, and the owner profile stays', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nod-browser-discard-'));
  const fixture = stagedLoginBrowser();
  const computer = createBrowserFixture({ dataRoot: directory, run: fixture.run });
  const runtime = join(directory, 'runtime');
  try {
    for (const dir of ['profiles/owner', 'downloads/old']) {
      await mkdir(join(runtime, dir), { recursive: true });
      await writeFile(join(runtime, dir, 'data'), 'synthetic');
    }
    for (const screen of ['screen-old.png', 'screen-old.capture.png', 'screen-other.png'])
      await writeFile(join(runtime, screen), 'synthetic');
    await computer.act('old', { action: 'open', url: 'https://1.1.1.1/login' });
    await computer.act('other', { action: 'open', url: 'https://1.1.1.1/login' });
    await computer.discard!('old');
    await assert.rejects(
      computer.act('old', { action: 'open', url: 'https://1.1.1.1/login' }),
      /was reset/,
    );
    assert.equal(fixture.pages.get('old'), undefined);
    assert.deepEqual(await readdir(join(runtime, 'profiles')), ['owner']);
    assert.deepEqual(await readdir(join(runtime, 'downloads')), []);
    const screens = (await readdir(runtime)).filter((file) => file.startsWith('screen-'));
    assert.deepEqual(
      screens.filter((file) => file.startsWith('screen-old')),
      [],
    );
    assert.ok(screens.includes('screen-other.png'));
    assert.equal(
      (await computer.act('other', { action: 'snapshot' })).url,
      'https://1.1.1.1/login',
    );
    await computer.clear!('other');
    assert.deepEqual(await readdir(join(runtime, 'profiles')), ['owner']);
    assert.equal(
      (await computer.act('other', { action: 'open', url: 'https://1.1.1.1/login' })).url,
      'https://1.1.1.1/login',
    );
  } finally {
    await computer.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a browser that will not close is killed with its process groups so the next open starts fresh', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nod-browser-drain-failure-'));
  const fixture = stagedLoginBrowser();
  const commands: string[] = [];
  let failOpen = true;
  const sockets = join(directory, 'fixture-sockets');
  const profile = join(directory, 'runtime', 'profiles', 'fixture');
  const daemon = spawn('sh', ['-c', 'sleep 60 & echo $!; wait'], {
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, AGENT_BROWSER_SESSION: browserSessionId('fixture') },
  });
  const display = Number(String((await once(daemon.stdout, 'data'))[0]).trim());
  const chrome = spawn(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1000)', `--user-data-dir=${profile}`],
    { detached: true, stdio: 'ignore' },
  );
  const alive = async (pid: number) => {
    for (let waited = 0; waited < 2000; waited += 50) {
      try {
        process.kill(pid, 0);
      } catch {
        return false;
      }
      await delay(50);
    }
    return true;
  };
  const computer = createBrowserFixture({
    dataRoot: directory,
    run: async (executable, args, input) => {
      const owned = ownerBrowserCommand(args);
      if (owned) return owned;
      const action = args[args.indexOf('--idle-timeout') + 2];
      commands.push(action);
      if (action === 'open' && failOpen) {
        failOpen = false;
        throw new Error('Runtime command exceeded its time limit.');
      }
      if (action === 'close') throw new Error('Synthetic close unavailable.');
      return fixture.run(executable, args, input);
    },
  });
  try {
    await mkdir(sockets, { recursive: true });
    await mkdir(profile, { recursive: true });
    await writeFile(join(sockets, `${browserSessionId('fixture')}.pid`), String(daemon.pid));
    await symlink(`${hostname()}-${chrome.pid}`, join(profile, 'SingletonLock'));
    await assert.rejects(
      computer.act('fixture', { action: 'open', url: 'https://1.1.1.1/login' }),
      /time limit/,
    );
    assert.ok(commands.includes('close'));
    assert.equal(await alive(daemon.pid!), false);
    assert.equal(await alive(display), false);
    assert.equal(await alive(chrome.pid!), false);
    await assert.rejects(computer.act('fixture', { action: 'snapshot' }), /expired/);
    const reopened = await computer.act('fixture', {
      action: 'open',
      url: 'https://1.1.1.1/login',
    });
    assert.equal(reopened.url, 'https://1.1.1.1/login');
  } finally {
    for (const pid of [daemon.pid, display, chrome.pid])
      try {
        process.kill(pid!, 'SIGKILL');
      } catch {}
    await computer.dispose().catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
});

test('a browser that stops answering is restarted once running steps finish, never while a session is held, and not twice in a row', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nod-browser-restart-'));
  const fixture = stagedLoginBrowser();
  const profile = join(directory, 'runtime', 'profiles', 'owner');
  const pids: number[] = [];
  const lock = join(profile, 'SingletonLock');
  const cdpSockets = new Set<Socket>();
  const cdpServer = createHttpServer();
  let cdpHung = false;
  cdpServer.on('upgrade', (request, socket: Socket) => {
    const accept = createHash('sha1')
      .update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    cdpSockets.add(socket);
    socket.on('close', () => cdpSockets.delete(socket));
    const send = (message: unknown) => {
      const data = Buffer.from(JSON.stringify(message));
      const header =
        data.length < 126
          ? Buffer.from([0x81, data.length])
          : Buffer.from([0x81, 126, (data.length >> 8) & 0xff, data.length & 0xff]);
      socket.write(Buffer.concat([header, data]));
    };
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        let length = buffer[1]! & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        }
        if (buffer.length < offset + 4 + length) return;
        const mask = buffer.subarray(offset, offset + 4);
        const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
        for (let index = 0; index < payload.length; index++) payload[index]! ^= mask[index % 4]!;
        const opcode = buffer[0]! & 0x0f;
        buffer = buffer.subarray(offset + 4 + length);
        if (opcode === 8) return void socket.end();
        if (opcode !== 1) continue;
        const message = JSON.parse(payload.toString()) as { id: number; method: string };
        if (message.method === 'Target.getTargets' && cdpHung) {
          send({ id: message.id, error: { message: 'Target.getTargets failed' } });
          continue;
        }
        if (message.method === 'Target.createTarget') {
          const targetId = 'fixture-session-root';
          send({
            method: 'Target.targetCreated',
            params: { targetInfo: { targetId, type: 'page' } },
          });
          send({ id: message.id, result: { targetId } });
          continue;
        }
        if (message.method === 'Target.getTargets') {
          send({
            id: message.id,
            result: { targetInfos: [{ targetId: 'fixture-session-root', type: 'page' }] },
          });
          continue;
        }
        send({ id: message.id, result: {} });
      }
    });
  });
  await new Promise<void>((resolve) => cdpServer.listen(0, '127.0.0.1', resolve));
  const cdpPort = (cdpServer.address() as { port: number }).port;
  const cdpUrl = `ws://127.0.0.1:${cdpPort}/devtools/browser/owner`;
  const browser = async () => {
    const chrome = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)', '--', `--user-data-dir=${profile}`],
      { detached: true, stdio: 'ignore' },
    );
    pids.push(chrome.pid!);
    await rm(lock, { force: true });
    await symlink(`${hostname()}-${chrome.pid}`, lock);
  };
  const running = () => {
    try {
      process.kill(pids.at(-1)!, 0);
      return true;
    } catch {
      return false;
    }
  };
  const step = deferred();
  const reached = deferred();
  let hung = false;
  let slow = false;
  const computer = createBrowserFixture({
    dataRoot: directory,
    run: async (executable, args, input) => {
      const owned = ownerBrowserCommand(args);
      if (owned) {
        if (args.includes('cdp-url'))
          return {
            stdout: JSON.stringify({ success: true, data: { cdpUrl } }),
            stderr: '',
            exitCode: 0,
          };
        return owned;
      }
      if (hung && args[args.indexOf('--idle-timeout') + 2] === 'open')
        throw new RuntimeTimeLimitError();
      const result = await fixture.run(executable, args, input);
      if (args[args.indexOf('--idle-timeout') + 2] === 'open') {
        const parsed = JSON.parse(result.stdout) as { data?: Record<string, unknown> };
        return {
          ...result,
          stdout: JSON.stringify({
            ...parsed,
            data: { ...parsed.data, targetId: 'fixture-session-root' },
          }),
        };
      }
      return result;
    },
    onDaemonCommand: async (command) => {
      if (!slow || command.action !== 'snapshot') return;
      reached.resolve();
      await step.promise;
    },
  });
  const open = (id: string) => computer.act(id, { action: 'open', url: 'https://1.1.1.1/login' });
  try {
    await mkdir(profile, { recursive: true });
    await browser();
    await open('chat');
    await computer.hold('chat', true);
    hung = true;
    await assert.rejects(open('task'), RuntimeTimeLimitError);
    assert.equal(running(), true);
    hung = false;
    await computer.hold('chat', false);
    await open('chat');
    await open('existing');
    slow = true;
    const reading = computer.act('chat', { action: 'snapshot' });
    await reached.promise;
    hung = true;
    cdpHung = true;
    const restarted = assert.rejects(computer.act('existing', { action: 'snapshot' }), {
      code: 'browser_restarted',
    });
    await delay(600);
    assert.equal(running(), true);
    step.resolve();
    await reading;
    await restarted;
    assert.equal(running(), false);
    hung = false;
    cdpHung = false;
    slow = false;
    await browser();
    assert.equal((await open('chat')).url, 'https://1.1.1.1/login');
    hung = true;
    await assert.rejects(open('task'), RuntimeTimeLimitError);
    assert.equal(running(), true);
  } finally {
    for (const pid of pids)
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    await computer.dispose().catch(() => {});
    for (const socket of cdpSockets) socket.destroy();
    await new Promise<void>((resolve) => cdpServer.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

for (const [host, owner] of [
  ['another host', 'replaced-container-56'],
  ['a host named with this host as prefix', `${hostname()}-replaced-56`],
])
  test(`a profile locked by a replaced browser container on ${host} opens again`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'nod-browser-foreign-lock-'));
    const fixture = stagedLoginBrowser();
    const profile = join(directory, 'runtime', 'profiles', 'owner');
    const computer = createBrowserFixture({
      dataRoot: directory,
      run: async (executable, args, input) => {
        const lock = await readlink(join(profile, 'SingletonLock')).catch(() => '');
        if (args.includes('--profile') && lock === owner) throw new RuntimeTimeLimitError();
        const owned = ownerBrowserCommand(args);
        if (owned) return owned;
        return fixture.run(executable, args, input);
      },
    });
    try {
      await mkdir(profile, { recursive: true });
      await symlink(owner, join(profile, 'SingletonLock'));
      const opened = await computer.act('fixture', {
        action: 'open',
        url: 'https://1.1.1.1/login',
      });
      assert.equal(opened.url, 'https://1.1.1.1/login');
    } finally {
      await computer.dispose().catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  });

type Execute = (
  id: string,
  input: Static<typeof toolDefinitions.browser.parameters>,
) => Promise<AgentToolResult>;

async function runtimeFixture(
  computer: Computer,
  run: (execute: Execute) => Promise<void>,
  controller = new AbortController(),
) {
  const directory = await mkdtemp(join(tmpdir(), 'nod-click-recovery-'));
  const threadId = randomUUID();
  const agent: Agent = {
    open: async ({ tools }) => ({
      resumed: false,
      prompt: async () => {
        const tool = tools.find((value) => value.name === 'browser')!;
        await run((_id, input) => tool.execute({ ...input }));
      },
      abort() {},
      dispose() {},
    }),
    dispose() {},
  };
  const runtime = createAgentRuntime({ agent, computer, workspace: fakeWorkspace() });
  const context: RuntimeContext = {
    threadId,
    sessionId: randomUUID(),
    background: true,
    turnId: randomUUID(),
    prompt: 'Open the synthetic destination after dismissing its covering dialog.',
    history: [],
    attachments: [],
    workspacePath: directory,
    signal: controller.signal,
    emit: async () => {},
    reply: async () => {},
    delta() {},
    publish: async () => {
      throw new Error('unused');
    },
    requestCredential: async () => ({ filled: true }),
    integration: async () => ({}),
    manage: async () => ({}),
  };
  return {
    run: () => runtime.runTurn(context),
    async close() {
      try {
        await runtime.dispose();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}

test('many task tabs stay open together and each keeps its own page, while low-memory containers cap live sessions and keep held ones', async () => {
  assert.equal(containerBrowserOptions('/data', 'arm64', 1536 * 1024 ** 2).maxLiveSessions, 2);
  for (const limit of [2 * 1024 ** 3, 0, 2 ** 64])
    assert.equal(containerBrowserOptions('/data', 'arm64', limit).maxLiveSessions, undefined);
  const directory = await mkdtemp(join(tmpdir(), 'nod-browser-tabs-'));
  const fixture = stagedLoginBrowser();
  const computer = createBrowserFixture({ dataRoot: directory, run: fixture.run });
  const ids = Array.from({ length: 10 }, (_, index) => `task-${index}`);
  const cappedDirectory = await mkdtemp(join(tmpdir(), 'nod-browser-cap-'));
  const cappedFixture = stagedLoginBrowser();
  let down = false;
  const capped = createBrowserFixture({
    ...containerBrowserOptions(cappedDirectory, 'arm64', 1024 ** 3),
    viewport: undefined,
    run: cappedFixture.run,
    evictIdleMs: 1000,
    onDaemonCommand: (command) => {
      if (command.action === 'navigate' && String(command.url).endsWith('/down')) down = true;
      else if (command.action === 'url' && down) down = false;
      else return;
      throw new BrowserActionError('browser_navigation_failed');
    },
  });
  const open = (id: string, signal?: AbortSignal) =>
    capped.act(id, { action: 'open', url: 'https://1.1.1.1/login' }, signal);
  const pages = () =>
    ['chat', 'subagent', 'event', 'scheduled', 'later'].filter((id) => cappedFixture.pages.get(id));
  try {
    for (const id of ids) await computer.act(id, { action: 'open', url: 'https://1.1.1.1/login' });
    for (const id of ids) {
      fixture.pages.get(id)!.location = new URL(`https://1.1.1.1/${id}`);
      assert.equal((await computer.act(id, { action: 'snapshot' })).url, `https://1.1.1.1/${id}`);
    }
    const failed = capped.act('chat', { action: 'open', url: 'https://1.1.1.1/down' });
    const retried = open('chat');
    await assert.rejects(failed, { code: 'browser_navigation_failed' });
    await retried;
    assert.equal((await capped.act('chat', { action: 'snapshot' })).url, 'https://1.1.1.1/login');
    await capped.hold('chat', true);
    await open('subagent');
    const stop = new AbortController();
    const stopped = open('event', stop.signal);
    await delay(200);
    stop.abort();
    await assert.rejects(stopped, { name: 'AbortError' });
    assert.deepEqual(pages(), ['chat', 'subagent']);
    await open('scheduled');
    assert.deepEqual(pages(), ['chat', 'scheduled']);
    await capped.hold('scheduled', true);
    await delay(1100);
    const waiting = new AbortController();
    const blocked = open('later', waiting.signal);
    const watchdog = setTimeout(() => waiting.abort(), 3000);
    try {
      await assert.rejects(blocked, { code: 'browser_sessions_busy' });
    } finally {
      clearTimeout(watchdog);
    }
    assert.deepEqual(pages(), ['chat', 'scheduled']);
  } finally {
    await Promise.all([computer.dispose(), capped.dispose()]);
    await Promise.all([
      rm(directory, { recursive: true, force: true }),
      rm(cappedDirectory, { recursive: true, force: true }),
    ]);
  }
});

test('a cancelled browser action cannot feed its cached screenshot back to the model', async () => {
  const browser = await transportFixture();
  const releaseClick = deferred();
  const runtime = await runtimeFixture(
    {
      ...browser.computer,
      screenshot: (_id, signal) => browser.computer.screenshot('fixture', signal),
      screenStatus: () => browser.computer.screenStatus!('fixture'),
    },
    async (execute) => {
      await execute('fixture', { action: 'screenshot' });
    },
  );
  try {
    await browser.computer.act('fixture', { action: 'open', url: 'https://1.1.1.1/login' });
    const captured = await browser.computer.screenshot('fixture');
    assert.ok(captured);
    assert.equal(browser.computer.screenStatus!('fixture').state, 'live');
    browser.before(async (action) => {
      if (action === 'click') await releaseClick.promise;
    });
    await assert.rejects(
      browser.computer.act('fixture', { action: 'click', selector: '@e1' }),
      /unavailable/,
    );
    assert.deepEqual(await browser.computer.screenshot('fixture'), captured);
    assert.equal(browser.computer.screenStatus!('fixture').state, 'last_known');
    await assert.rejects(runtime.run(), /live browser screenshot.*reopen/i);
  } finally {
    releaseClick.resolve();
    await runtime.close();
    await browser.cleanup();
  }
});

test('an aborted or offline reopen during handoff view does not fence or poison later reconnects', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nod-browser-reopen-'));
  const fixture = stagedLoginBrowser();
  let mode: 'ok' | 'abort' | 'offline' = 'ok';
  const abortOpenStarted = deferred();
  const computer = createBrowserFixture({
    dataRoot: directory,
    run: async (executable, args, input) => {
      const owned = ownerBrowserCommand(args);
      if (owned) return owned;
      const action = args[args.indexOf('--idle-timeout') + 2];
      const url = args[args.indexOf('--idle-timeout') + 3];
      if (action === 'open' && url === 'about:blank' && mode === 'abort') {
        abortOpenStarted.resolve();
        await new Promise((_, reject) => {
          input?.signal?.addEventListener('abort', () => reject(input.signal!.reason), {
            once: true,
          });
        });
      }
      if (action === 'open' && url === 'https://1.1.1.1/login' && mode === 'offline') {
        return {
          stdout: JSON.stringify({
            success: false,
            error: 'Navigation failed: net::ERR_INTERNET_DISCONNECTED',
          }),
          stderr: '',
          exitCode: 1,
        };
      }
      return fixture.run(executable, args, input);
    },
  });
  try {
    await computer.act('fixture', { action: 'open', url: 'https://1.1.1.1/login' });
    await computer.screenshot('fixture');
    await computer.dispose();
    const reopenedFixture = stagedLoginBrowser();
    const reopened = createBrowserFixture({
      dataRoot: directory,
      onDaemonCommand: (command) => {
        if (
          command.action === 'navigate' &&
          command.url === 'https://1.1.1.1/login' &&
          mode === 'offline'
        )
          throw new BrowserActionError('browser_navigation_failed');
      },
      run: async (executable, args, input) => {
        const owned = ownerBrowserCommand(args);
        if (owned) return owned;
        const action = args[args.indexOf('--idle-timeout') + 2];
        const url = args[args.indexOf('--idle-timeout') + 3];
        if (action === 'open' && url === 'about:blank' && mode === 'abort') {
          abortOpenStarted.resolve();
          await new Promise((_, reject) => {
            input?.signal?.addEventListener('abort', () => reject(input.signal!.reason), {
              once: true,
            });
          });
        }
        if (action === 'get' && url === 'url' && mode === 'offline') {
          return {
            stdout: JSON.stringify({ success: true, data: { url: 'about:blank' } }),
            stderr: '',
            exitCode: 0,
          };
        }
        return reopenedFixture.run(executable, args, input);
      },
    });
    try {
      await assert.rejects(
        reopened.control('fixture', { type: 'text', text: 'stale input' }),
        (error: unknown) =>
          error instanceof BrowserActionError && error.code === 'browser_not_open',
      );
      assert.equal(reopenedFixture.pages.size, 0);
      mode = 'abort';
      const controller = new AbortController();
      const pending = reopened.view!('fixture', controller.signal)[Symbol.asyncIterator]().next();
      await abortOpenStarted.promise;
      controller.abort();
      await pending.catch(() => {});
      mode = 'offline';
      await assert.rejects(
        reopened.act('fixture', { action: 'snapshot' }),
        (error: unknown) =>
          error instanceof BrowserActionError && error.code === 'browser_navigation_failed',
      );
      mode = 'ok';
      const snapshot = await reopened.act('fixture', { action: 'snapshot' });
      assert.equal(snapshot.url, 'https://1.1.1.1/login');
    } finally {
      await reopened.dispose();
    }
    const slow = createBrowserFixture({
      dataRoot: directory,
      onDaemonCommand: (command) => {
        if (command.action === 'navigate' && command.url === 'https://1.1.1.1/login') {
          fixture.run('agent-browser', ['--idle-timeout', '0', 'open', command.url]);
          throw new BrowserActionError('browser_navigation_failed');
        }
      },
      run: async (executable, args, input) =>
        ownerBrowserCommand(args) ?? fixture.run(executable, args, input),
    });
    try {
      const snapshot = await slow.act('fixture', { action: 'snapshot' });
      assert.equal(snapshot.url, 'https://1.1.1.1/login');
    } finally {
      await slow.dispose();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('currentPage reports browser_not_open instead of an untyped error when no browser is open', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nod-browser-not-open-'));
  const fixture = stagedLoginBrowser();
  const computer = createBrowserFixture({
    dataRoot: directory,
    run: async (executable, args, input) =>
      ownerBrowserCommand(args) ?? fixture.run(executable, args, input),
  });
  try {
    await assert.rejects(
      computer.currentPage!('missing'),
      (error: unknown) => error instanceof BrowserActionError && error.code === 'browser_not_open',
    );
  } finally {
    await computer.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test('an aborted live handoff url poll does not kill or fence the browser', async () => {
  const browser = await transportFixture();
  const sockets = new Set<Socket>();
  const streamServer = createHttpServer();
  const urlPollStarted = deferred();
  const releaseUrlPoll = deferred();
  streamServer.on('upgrade', (request, socket: Socket) => {
    const accept = createHash('sha1')
      .update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    const payload = Buffer.from(
      JSON.stringify({
        type: 'frame',
        seq: 1,
        data: Buffer.from('synthetic-frame').toString('base64'),
        metadata: { deviceWidth: 1280, deviceHeight: 720, pageScaleFactor: 1 },
      }),
    );
    const header =
      payload.length < 126
        ? Buffer.from([0x81, payload.length])
        : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
    socket.write(Buffer.concat([header, payload]));
  });
  await new Promise<void>((resolve) => streamServer.listen(0, '127.0.0.1', resolve));
  const address = streamServer.address();
  assert.ok(address && typeof address !== 'string');
  browser.setStreamPort(address.port);
  try {
    await browser.computer.act('fixture', { action: 'open', url: 'https://1.1.1.1/login' });
    let holdUrl = true;
    browser.before(async (action) => {
      if (action === 'url' && holdUrl) {
        holdUrl = false;
        urlPollStarted.resolve();
        await releaseUrlPoll.promise;
      }
    });
    const controller = new AbortController();
    const viewer = browser.computer.view!('fixture', controller.signal)[Symbol.asyncIterator]();
    const pendingFrame = viewer.next();
    await urlPollStarted.promise;
    controller.abort();
    const outcome = await pendingFrame;
    assert.equal(outcome.done, true);
    assert.equal(browser.actions.includes('close'), false);
    assert.equal(browser.actions.includes('tab_close'), false);
    const snapshot = await browser.computer.act('fixture', { action: 'snapshot' });
    assert.equal(snapshot.url, 'https://1.1.1.1/login');
    assert.ok((await browser.computer.screenshot('fixture'))?.length);
    assert.equal(browser.computer.screenStatus!('fixture').state, 'live');
    releaseUrlPoll.resolve();
    const active = new AbortController();
    const stream = browser.computer.view('fixture', active.signal)[Symbol.asyncIterator]();
    try {
      assert.equal((await stream.next()).done, false);
      assert.equal(browser.computer.canCheckpoint(), false);
    } finally {
      active.abort();
      await stream.return?.();
    }
    assert.equal(browser.computer.canCheckpoint(), true);
  } finally {
    releaseUrlPoll.resolve();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => streamServer.close(() => resolve()));
    await browser.cleanup();
  }
});

for (const failure of ['unknown', 'forged', 'navigation', 'wrong_action', 'cancelled'])
  test(`${failure} browser failure stops the turn without a blocked result`, async () => {
    const controller = new AbortController();
    let calls = 0;
    const f = await runtimeFixture(
      fakeComputer({
        act: async () => {
          calls++;
          if (failure === 'cancelled') controller.abort();
          if (failure === 'unknown') throw new Error('Private unknown outcome');
          if (failure === 'forged')
            throw Object.assign(new Error('Private forged error'), {
              code: 'browser_click_intercepted',
            });
          throw new BrowserActionError(
            failure === 'navigation' ? 'browser_navigation_failed' : 'browser_click_intercepted',
          );
        },
      }),
      async (execute) => {
        await execute('uncertain', {
          action: failure === 'wrong_action' ? 'snapshot' : 'click',
          selector: '@e1',
        });
        assert.fail('An uncertain browser result must not continue.');
      },
      controller,
    );
    try {
      await assert.rejects(f.run());
      assert.equal(calls, 1);
    } finally {
      await f.close();
    }
  });

// Container browser worker namespaces

test('a live view acknowledges applied input or fails', { timeout: 10_000 }, async (t) => {
  const inputs: unknown[] = [];
  const initialInputs: Array<Parameters<Computer['control']>[1]> = [
    { type: 'mouse', event: 'move', x: 0.5, y: 0.5 },
    { type: 'text', text: 'hi' },
    { type: 'wheel', deltaX: 12, deltaY: -240 },
    { type: 'key', key: 'Shift+Tab' },
  ];
  let failInput = false;
  let inputStarted = deferred();
  let inputAborted = deferred();
  let allowInput: Promise<void> | undefined;
  let inputSignal: AbortSignal | undefined;
  const viewSignals: AbortSignal[] = [];
  let disposals = 0;
  const computer: Computer = {
    ...syntheticComputer(),
    dispose: async () => {
      disposals++;
    },
    control: async (_id, input, signal) => {
      inputSignal = signal;
      inputStarted.resolve();
      const aborted = inputAborted;
      signal?.addEventListener('abort', () => aborted.resolve(), { once: true });
      if (failInput)
        throw new BrowserActionError('browser_click_intercepted', 'Synthetic private detail');
      await allowInput;
      await delay(1, undefined, { signal });
      signal?.throwIfAborted();
      inputs.push(input);
      if (input.type === 'copy') return 'Synthetic selected text';
    },
    view: async function* (_id, signal) {
      viewSignals.push(signal);
      yield { image: Buffer.from('first frame'), origin: 'https://accounts.example.test' };
      while (inputs.length < initialInputs.length && !signal.aborted) await delay(5);
      yield { image: Buffer.from('second frame') };
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    },
  };
  const fixture = await harness({ computer });
  try {
    const client = fixture.client('/synthetic/live-view');
    const frames: string[] = [];
    const origins: Array<string | undefined> = [];
    for await (const frame of client.view!('task', new AbortController().signal)) {
      frames.push(String(frame.image));
      origins.push(frame.origin);
      if (frames.length === 1) {
        await Promise.all(
          initialInputs.map(async (input, index) => {
            assert.equal(await client.control('task', input), undefined);
            assert.deepEqual(inputs[index], input);
          }),
        );
      } else break;
    }
    assert.deepEqual(frames, ['first frame', 'second frame']);
    assert.deepEqual(origins, ['https://accounts.example.test', undefined]);
    assert.deepEqual(inputs, initialInputs);
    await assert.rejects(client.control!('task', { type: 'text', text: 'late' }), /not open/);
    const controller = new AbortController();
    const stream = client.view!('task', controller.signal)[Symbol.asyncIterator]();
    await stream.next();
    failInput = true;
    await assert.rejects(
      client.control!('task', { type: 'mouse', event: 'down', x: 0.5, y: 0.5 }),
      (error: unknown) =>
        error instanceof BrowserActionError &&
        error.code === 'browser_click_intercepted' &&
        !error.message.includes('Synthetic private detail'),
    );
    assert.equal(inputs.length, initialInputs.length);
    failInput = false;
    assert.equal(await client.control('task', { type: 'copy' }), 'Synthetic selected text');
    assert.deepEqual(inputs.pop(), { type: 'copy' });
    inputStarted = deferred();
    inputAborted = deferred();
    const ready = deferred();
    allowInput = ready.promise;
    let acknowledged = false;
    const typing = client.control!('task', { type: 'text', text: 'before Done' }).then(() => {
      acknowledged = true;
    });
    await inputStarted.promise;
    assert.equal(acknowledged, false);
    ready.resolve();
    await typing;
    assert.deepEqual(inputs.at(-1), { type: 'text', text: 'before Done' });
    controller.abort();
    await stream.return?.();

    for (const interruption of ['abort', 'disconnect']) {
      inputStarted = deferred();
      inputAborted = deferred();
      const interrupted = deferred();
      allowInput = interrupted.promise;
      const nextController = new AbortController();
      const next = client.view!('task', nextController.signal)[Symbol.asyncIterator]();
      await next.next();
      const pendingInput = client.control!('task', { type: 'text', text: 'interrupted' });
      const rejected = assert.rejects(pendingInput, /did not finish/);
      await inputStarted.promise;
      if (interruption === 'abort') nextController.abort();
      else fixture.bridges.at(-1)!.stdin.destroy();
      await rejected;
      await inputAborted.promise;
      interrupted.resolve();
      await next.return?.();
      assert.equal(inputs.length, initialInputs.length + 1);
    }

    inputStarted = deferred();
    inputAborted = deferred();
    const timedOut = deferred();
    allowInput = timedOut.promise;
    const timedClient = fixture.client('/synthetic/input-timeout', { timeoutMs: 30 });
    const timedView = timedClient
      .view('task', new AbortController().signal)
      [Symbol.asyncIterator]();
    await timedView.next();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const timeout = assert.rejects(
        timedClient.control('task', { type: 'text', text: 'timed out' }),
        /did not finish/,
      );
      await inputStarted.promise;
      t.mock.timers.tick(30);
      await timeout;
      await inputAborted.promise;
    } finally {
      t.mock.timers.reset();
      timedOut.resolve();
      await timedView.return?.();
    }
    assert.equal(inputs.length, initialInputs.length + 1);

    allowInput = undefined;
    const olderController = new AbortController();
    const older = client.view('task', olderController.signal)[Symbol.asyncIterator]();
    await older.next();
    const newestController = new AbortController();
    const newest = client.view('task', newestController.signal)[Symbol.asyncIterator]();
    await newest.next();
    await client.control('task', { type: 'text', text: 'newest view' });
    assert.equal(inputSignal, viewSignals.at(-1));
    olderController.abort();
    await older.return?.();
    await client.control('task', { type: 'text', text: 'still newest' });
    assert.equal(inputSignal, viewSignals.at(-1));
    newestController.abort();
    await newest.return?.();
    assert.equal(inputs.length, initialInputs.length + 3);
    assert.match((await client.act('task', { action: 'snapshot' })).text, /Synthetic page/);
    assert.equal(disposals, 0);
  } finally {
    await fixture.close();
  }
});

test('each application namespace retains its own worker and disposal drains only that namespace', async () => {
  const fixture = await harness();
  try {
    const first = fixture.client('/synthetic/first');
    const second = fixture.client('/synthetic/second');
    await Promise.all([
      first.act('same-task', { action: 'snapshot' }),
      second.act('same-task', { action: 'snapshot' }),
    ]);
    const one = fixture.instance('/synthetic/first');
    const two = fixture.instance('/synthetic/second');
    await first.dispose();
    assert.equal(one.calls.filter((call) => call.method === 'dispose').length, 1);
    assert.equal(
      two.calls.some((call) => call.method === 'dispose'),
      false,
    );
    await assert.rejects(first.act('same-task', { action: 'snapshot' }), /unavailable/);
    await assert.rejects(
      first.act('same-task', { action: 'open', url: 'https://example.com' }),
      /unavailable/,
    );
    assert.equal(one.calls.filter((call) => call.method === 'dispose').length, 1);
    await second.act('same-task', { action: 'snapshot' });
  } finally {
    await fixture.close();
  }
});

test('malformed methods and namespaces never reach a computer or filesystem path', async () => {
  const fixture = await harness();
  try {
    for (const request of [
      { id: randomUUID(), namespace: '../../private', method: 'dispose' },
      {
        id: randomUUID(),
        namespace: browserNamespace('/synthetic/invalid'),
        method: 'eval',
        input: 'private',
      },
      {
        id: randomUUID(),
        namespace: browserNamespace('/synthetic/invalid'),
        method: 'act',
        threadId: '../outside',
        input: { action: 'snapshot' },
      },
    ]) {
      await new Promise<void>((resolve, reject) => {
        const socket = connect(fixture.socketPath);
        socket.on('error', reject);
        socket.on('close', resolve);
        socket.on('connect', () =>
          socket.write(JSON.stringify({ type: 'request', request }) + '\n'),
        );
      });
    }
    assert.equal(fixture.instances.size, 0);
    const computer = fixture.client('/synthetic/discard');
    await computer.act('task', { action: 'snapshot' });
    await assert.rejects(computer.discard!('../task'));
  } finally {
    await fixture.close();
  }
});

test('a failed workspace browser action names only Nod-authored reasons', async () => {
  let failure: Error = new RuntimeTimeLimitError();
  const fixture = await harness({
    computer: {
      ...syntheticComputer(),
      act: async () => {
        throw failure;
      },
    },
  });
  try {
    const computer = fixture.client('/synthetic/failure-reason');
    await assert.rejects(
      computer.act('task', { action: 'open', url: 'https://example.com/' }),
      /could not complete this action: Runtime command exceeded its time limit\.$/,
    );
    for (failure of [
      Object.assign(new Error("EACCES: permission denied, open '/data/profiles/task'"), {
        code: 'EACCES',
      }),
      new Error('Synthetic private page text'),
    ])
      await assert.rejects(computer.act('task', { action: 'open', url: 'https://example.com/' }), {
        message: 'The workspace browser could not complete this action. Try again.',
      });
  } finally {
    await fixture.close();
  }
});

test('a browser that fails to start reports why through the workspace browser', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nod-browser-start-failure-'));
  let failure = (args: string[]) =>
    `Chrome exited early (exit code: 21) for ${args[args.indexOf('--profile') + 1]} and ${/--disk-cache-dir=([^,]+)/.exec(args.join(' '))?.[1]}`;
  let ownerStarts = false;
  const fixture = await harness({
    computer: createAgentBrowserComputer({
      dataRoot: directory,
      headless: true,
      run: async (_executable, args) =>
        (ownerStarts ? ownerBrowserCommand(args) : undefined) ?? {
          exitCode: args.includes('info') ? 0 : 1,
          stderr: '',
          stdout: JSON.stringify(
            args.includes('info')
              ? { success: true, data: { active: false } }
              : {
                  success: false,
                  error: failure(args),
                },
          ),
        },
    }),
  });
  try {
    await assert.rejects(
      fixture.client(directory).act('fixture', { action: 'open', url: 'https://example.com/' }),
      {
        message:
          'The workspace browser could not start, so no page opened. The browser said: Chrome exited early (exit code: 21) for [browser data] and [browser data]',
      },
    );
    failure = () => 'Navigation failed: net::ERR_NAME_NOT_RESOLVED https://private.example.test/';
    ownerStarts = true;
    await assert.rejects(
      fixture.client(directory).act('fixture', { action: 'open', url: 'https://example.com/' }),
      (error: unknown) => {
        assert.ok(error instanceof BrowserActionError);
        assert.equal(error.code, 'browser_navigation_failed');
        assert.equal(error.detail, 'net::ERR_NAME_NOT_RESOLVED');
        assert.doesNotMatch(error.message, /private.example.test/);
        return true;
      },
    );
  } finally {
    await fixture.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('navigation reports only known network errors and sends the request once', async () => {
  for (const [message, detail] of [
    ['Navigation failed: net::ERR_CONNECTION_REFUSED', 'net::ERR_CONNECTION_REFUSED'],
    ['Navigation failed: net::ERR_PRIVATE_SITE', undefined],
    ['Navigation timed out', 'Navigation timed out.'],
  ] as const) {
    const browser = await transportFixture();
    const bridge = await harness({ computer: browser.computer });
    try {
      const client = bridge.client('/synthetic/failed-navigation');
      await client.act('fixture', { action: 'open', url: 'https://prior.example.test/' });
      const before = browser.actions.length;
      browser.fail('navigate', message + ' https://private.example.test/');
      await assert.rejects(
        client.act('fixture', { action: 'open', url: 'https://example.test/' }),
        (error: unknown) => {
          assert.ok(error instanceof BrowserActionError);
          assert.equal(error.code, 'browser_navigation_failed');
          assert.equal(error.detail, detail);
          assert.doesNotMatch(error.message, /private.example.test|ERR_PRIVATE_SITE/);
          return true;
        },
      );
      assert.equal(
        browser.actions.slice(before).filter((action) => action === 'navigate').length,
        1,
      );
      await assert.rejects(client.screenshot('fixture'), { code: 'browser_navigation_failed' });
    } finally {
      browser.fail();
      await bridge.close();
      await browser.cleanup();
    }
  }
});

async function interruptedBrowser(fixture: Awaited<ReturnType<typeof harness>>, dataRoot: string) {
  const computer = fixture.client(dataRoot, { timeoutMs: 200, drainTimeoutMs: 20 });
  await computer.act('task', { action: 'snapshot' });
  const instance = fixture.instance(dataRoot);
  const entered = deferred();
  const release = deferred();
  instance.setAct(async () => {
    entered.resolve();
    await release.promise;
    return { text: 'Late', url: 'https://example.com' };
  });
  const controller = new AbortController();
  const cancelled = assert.rejects(
    computer.act('task', { action: 'click', selector: '#submit' }, controller.signal),
    /did not finish safely/,
  );
  await entered.promise;
  controller.abort();
  await cancelled;
  return { computer, instance, release };
}

for (const successful of [true, false])
  test(`a cancelled ${successful ? 'successful' : 'cancelled'} bridge response fences later actions`, async () => {
    const entered = deferred<string>();
    let launches = 0;
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    });
    child.stdin.on('data', (chunk: Buffer) => {
      for (const line of String(chunk).trim().split('\n')) {
        const frame = JSON.parse(line);
        if (frame.type === 'request') entered.resolve(frame.request.id);
      }
    });
    const computer = createBridgeComputer({
      namespace: 'sk-000000000000000000000001',
      launch: () => {
        launches++;
        return child as never;
      },
    });
    const controller = new AbortController();
    const pending = computer.act(
      'task',
      { action: 'click', selector: '#submit' },
      controller.signal,
    );
    const id = await entered.promise;
    child.stdout.write(
      JSON.stringify(
        successful
          ? {
              id,
              ok: true,
              result: { text: 'Done', url: 'https://example.com' },
              metadata: { status: 'succeeded' },
            }
          : { id, ok: false, error: 'cancelled', metadata: { status: 'cancelled' } },
      ) + '\n',
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    child.emit('close', 0);
    await assert.rejects(pending, /Browser operation cancelled/);
    await assert.rejects(computer.act('task', { action: 'snapshot' }), /unavailable/);
    assert.equal(launches, 1);
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  });

test('read-only cancellation preserves an existing mutation fence', async () => {
  const entered: string[] = [];
  const waiting: Array<() => void> = [];
  const children: Array<ReturnType<typeof fakeBridge>> = [];
  function fakeBridge() {
    return Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    });
  }
  const computer = createBridgeComputer({
    namespace: 'sk-000000000000000000000002',
    launch: () => {
      const child = fakeBridge();
      children.push(child);
      child.stdin.on('data', (chunk: Buffer) => {
        for (const line of String(chunk).trim().split('\n')) {
          const frame = JSON.parse(line);
          if (frame.type === 'request') {
            entered.push(frame.request.id);
            waiting.shift()?.();
          }
        }
      });
      return child as never;
    },
  });
  const request = (input: BrowserAction, signal: AbortSignal) => {
    const ready = new Promise<void>((resolve) => waiting.push(resolve));
    const pending = computer.act('task', input, signal);
    return { pending, ready };
  };
  const mutation = new AbortController();
  const first = request({ action: 'click', selector: '#submit' }, mutation.signal);
  await first.ready;
  const observation = new AbortController();
  const secondReady = new Promise<void>((resolve) => waiting.push(resolve));
  const secondPending = computer.screenshot('task', observation.signal);
  await secondReady;
  mutation.abort();
  observation.abort();
  const firstRejected = assert.rejects(first.pending, /cancelled/);
  const secondRejected = assert.rejects(secondPending, /cancelled/);
  for (const [index, child] of children.entries()) {
    const id = entered[index]!;
    child.stdout.write(
      JSON.stringify({ id, ok: false, error: 'cancelled', metadata: { status: 'cancelled' } }) +
        '\n',
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    child.emit('close', 0);
  }
  await firstRejected;
  await secondRejected;
  await assert.rejects(computer.act('task', { action: 'snapshot' }), /unavailable/);
  assert.equal(children.length, 2);
  for (const child of children) {
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }
});

test(
  'cancelling and reopening one browser keeps other sessions in the same namespace running',
  { timeout: 10_000 },
  async () => {
    const fixture = await harness();
    const dataRoot = '/synthetic/parallel-cancellation';
    const computer = fixture.client(dataRoot);
    const entered = deferred();
    const chatEntered = deferred();
    const releaseChat = deferred();
    let chatSignal: AbortSignal | undefined;
    try {
      await computer.act('chat', { action: 'snapshot' });
      const instance = fixture.instance(dataRoot);
      instance.setAct(async (id, input, signal) => {
        if (id === 'task' && input.action === 'click') {
          entered.resolve();
          await new Promise<void>((_resolve, reject) =>
            signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }),
          );
        }
        if (id === 'chat' && input.action === 'wait') {
          chatSignal = signal;
          chatEntered.resolve();
          await releaseChat.promise;
        }
        return { text: id, url: 'https://example.com' };
      });
      const controller = new AbortController();
      const cancelled = assert.rejects(
        computer.act('task', { action: 'click', selector: '#submit' }, controller.signal),
        /cancelled/,
      );
      await entered.promise;
      controller.abort();
      await cancelled;
      await assert.rejects(computer.act('task', { action: 'snapshot' }), /unavailable/);
      assert.equal((await computer.act('chat', { action: 'snapshot' })).text, 'chat');
      const chat = computer.act('chat', { action: 'wait' });
      await chatEntered.promise;
      await computer.act('task', { action: 'open', url: 'https://example.com/reopened' });
      assert.equal(chatSignal?.aborted, false);
      assert.equal(fixture.instance(dataRoot), instance);
      assert.deepEqual(
        instance.calls.filter(({ method }) => method === 'clear'),
        [{ method: 'clear', input: 'task' }],
      );
      assert.equal(
        instance.calls.some(({ method }) => method === 'dispose'),
        false,
      );
      releaseChat.resolve();
      assert.equal((await chat).text, 'chat');
      assert.equal((await computer.act('chat', { action: 'snapshot' })).text, 'chat');
    } finally {
      releaseChat.resolve();
      await fixture.close();
    }
  },
);

for (const method of ['open'] as const)
  test(`an explicit ${method} drains an uncertain namespace before opening a new session`, async () => {
    const fixture = await harness();
    const dataRoot = `/synthetic/recover-${method}`;
    const interrupted = await interruptedBrowser(fixture, dataRoot);
    try {
      const other = fixture.client('/synthetic/other-session');
      await other.act('task', { action: 'snapshot' });
      const otherInstance = fixture.instance('/synthetic/other-session');
      const { computer, instance, release } = interrupted;
      const launches = fixture.launches.length;
      await assert.rejects(computer.act('task', { action: 'open', url: 'x'.repeat(8193) }));
      for (const url of ['not-a-url', 'javascript:alert(1)', 'https://user:pass@example.com'])
        await assert.rejects(computer.act('task', { action: 'open', url }));
      await assert.rejects(computer.act('task', { action: 'snapshot' }), /unavailable/);
      await assert.rejects(
        computer.act('task', { action: 'click', selector: '#submit' }),
        /unavailable/,
      );
      assert.equal(fixture.launches.length, launches);
      let settled = false;
      const recovery = computer
        .act('task', { action: 'open', url: 'https://example.com/reopened' })
        .then(
          () => {
            settled = true;
            return undefined;
          },
          (error: unknown) => {
            settled = true;
            return error;
          },
        );
      await delay(10);
      assert.equal(settled, false);
      release.resolve();
      assert.equal(await recovery, undefined);
      const restored = fixture.instance(dataRoot);
      assert.notEqual(restored, instance);
      assert.deepEqual(
        instance.calls.map(({ method }) => method),
        ['act', 'act', 'dispose'],
      );
      await computer.act('task', { action: 'snapshot' });
      await other.act('task', { action: 'snapshot' });
      assert.equal(fixture.instance('/synthetic/other-session'), otherInstance);
      assert.equal(
        otherInstance.calls.some(({ method }) => method === 'dispose'),
        false,
      );
    } finally {
      interrupted.release.resolve();
      await fixture.close();
    }
  });

// Login inspection and observation redaction

test('browser observations redact OAuth callback values, API credentials and signed URL query values', () => {
  const url = redactBrowserUrl(
    'https://example.com/callback?code=private-code&email=private-email&state=private-state&view=account#access_token=private-token',
    [],
  );
  assert.equal(url.includes('private-token'), false);
  assert.equal(
    redactBrowserUrl('https://example.com/callback#access%5Ftoken=private-encoded', []).includes(
      'private-encoded',
    ),
    false,
  );
  for (const [name, value] of [
    ['code', 'private-code'],
    ['email', 'private-email'],
    ['state', 'private-state'],
    ['view', 'account'],
  ])
    assert.equal(new URL(url).searchParams.get(name), value);
  for (const name of [
    'api_key',
    'X-API-Key',
    'client_secret',
    'signature',
    'X-Amz-Signature',
    'X-Amz-Credential',
    'X-Goog-Signature',
  ]) {
    const value = redactBrowserUrl(
      `https://example.com/download?${name}=synthetic-private-value&view=account`,
      [],
    );
    assert.equal(value.includes('synthetic-private-value'), false, name);
    assert.equal(new URL(value).searchParams.get('view'), 'account');
  }
  const secret = 'fixture secret/with+symbols';
  for (const value of [
    encodeURIComponent(secret),
    encodeURI(secret),
    new URLSearchParams({ value: secret }).toString().slice(6),
  ]) {
    assert.equal(redactBrowserText(value, [secret]), '[redacted]');
    assert.equal(
      redactBrowserUrl(`https://example.com/${value}?other=${value}`, [secret]).includes(value),
      false,
    );
  }
});

test('observations reject embedded HTTP credentials and redact credentials in other tabs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nod-url-credentials-'));
  const fixture = stagedLoginBrowser();
  const computer = createBrowserFixture({ dataRoot: directory, run: fixture.run });
  try {
    await computer.act('url', { action: 'open', url: 'https://1.1.1.1/login' });
    const url = 'https://synthetic-user:synthetic-password@1.1.1.1/report';
    fixture.pages.get('url')!.location = new URL(url);
    await assert.rejects(computer.act('url', { action: 'snapshot' }));
    await assert.rejects(computer.currentPage('url'));
    const redacted = redactBrowserUrl(url, []);
    assert.equal(new URL(redacted).username, '');
    assert.equal(new URL(redacted).password, '');
    assert.equal(redacted.includes('synthetic-password'), false);
  } finally {
    await computer.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test('visual browser actions fence the session when releasing the pointer fails', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nod-visual-release-'));
  const fixture = stagedLoginBrowser();
  const commands: string[] = [];
  const computer = createBrowserFixture({
    dataRoot: directory,
    run: fixture.run,
    onDaemonCommand: (command) => {
      commands.push(String(command.action));
      if (command.action === 'mouseup') throw new DaemonCommandError();
    },
  });
  try {
    await computer.act('fixture', { action: 'open', url: 'https://1.1.1.1/login' });
    await assert.rejects(computer.act('fixture', { action: 'click', x: 0.5, y: 0.25 }));
    assert.equal(commands.filter((action) => action === 'mousedown').length, 1);
    await assert.rejects(computer.act('fixture', { action: 'click', selector: '#account' }));
    assert.equal(commands.includes('click'), false);
  } finally {
    await computer.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a password typed through the handoff in several pauses hides only the finished value', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nod-handoff-secret-'));
  const fixture = stagedLoginBrowser();
  const secret = 'Sign-handoff-password';
  const computer = createBrowserFixture({ dataRoot: directory, run: fixture.run });
  try {
    const started = Date.now();
    await computer.act('fixture', { action: 'open', url: 'https://1.1.1.1/login' });
    await computer.act('fixture', { action: 'click', selector: '#account' });
    await computer.control!('fixture', { type: 'text', text: 'synthetic-owner@example.test' });
    assert.equal(await computer.typedLogin!('fixture', started), undefined);
    fixture.pages.get('fixture')!.stage = 'password';
    fixture.pages.get('fixture')!.render();
    await computer.act('fixture', { action: 'click', selector: '#account' });
    await computer.control!('fixture', { type: 'text', text: 'Sign' });
    await computer.control!('fixture', { type: 'text', text: secret.slice(4) });
    assert.equal(fixture.pages.get('fixture')!.input.value, secret);
    assert.deepEqual(await computer.typedLogin!('fixture', started), {
      origin: 'https://1.1.1.1',
      username: 'synthetic-owner@example.test',
      password: secret,
    });
    assert.equal(await computer.typedLogin!('fixture', Date.now() + 60_000), undefined);
    for (const observation of [
      await computer.act('fixture', { action: 'snapshot' }),
      await computer.act('fixture', {
        action: 'evaluate',
        script: "document.querySelector('#account').value",
      }),
    ])
      assert.equal(JSON.stringify(observation).includes(secret), false);
    assert.match((await computer.act('fixture', { action: 'snapshot' })).text, /Sign in password/);
    await computer.act('fixture', { action: 'fill', selector: '#search', text: 'Sign' });
    const page = fixture.pages.get('fixture')!;
    const other = page.dom.window.document.createElement('input');
    other.type = 'password';
    page.dom.window.document.body.append(other);
    other.focus();
    await computer.control!('fixture', { type: 'text', text: `${secret}2` });
    const first = await computer.act('fixture', {
      action: 'evaluate',
      script: "document.querySelector('#account').value",
    });
    assert.equal(JSON.stringify(first).includes(secret), false);
    fixture.pages.get('fixture')!.stage = 'otp';
    fixture.pages.get('fixture')!.render();
    await computer.act('fixture', { action: 'click', selector: '#account' });
    await computer.control!('fixture', { type: 'text', text: '482913' });
    assert.equal(
      (await computer.typedLogin!('fixture', started))?.username,
      'synthetic-owner@example.test',
    );
  } finally {
    await computer.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

describe('native browser controls', { concurrency: 3 }, () => {
  test(
    'a private sign-in works in a session whose window is behind another session window',
    {
      skip: process.env.NOD_TEST_NATIVE_DOWNLOAD !== 'true' || process.platform !== 'linux',
      timeout: 60_000,
    },
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'nod-focus-'));
      const server = createHttpServer((request, response) => {
        response.setHeader('content-type', 'text/html');
        response.end(
          request.url?.startsWith('/signed')
            ? `<h1>${request.url.includes('password=') ? 'signed with password' : 'signed empty'}</h1>`
            : '<h1>Login</h1><form action="/signed"><input id="password" type="password" name="password"><button id="submit">Sign in</button></form>',
        );
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const origin = `http://127.0.0.1:${address.port}`;
      const computer = createAgentBrowserComputer({
        ...containerBrowserOptions(directory),
        privateNetwork: true,
      });
      try {
        await computer.act('behind', { action: 'open', url: `${origin}/login` });
        await computer.act('front', { action: 'open', url: `${origin}/login` });
        await computer.injectCredentials!({
          threadId: 'behind',
          origin,
          kind: 'password',
          password: 'Synthetic private value',
          passwordSelector: '#password',
          submitSelector: '#submit',
        });
        for (let attempt = 0; attempt < 50; attempt++) {
          if (
            (await computer.act('behind', { action: 'snapshot' })).text.includes(
              'signed with password',
            )
          )
            return;
          await delay(100);
        }
        assert.fail('The private sign-in did not reach the page.');
      } finally {
        await computer.dispose();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test(
    'the browser bridge reports invalid wait conditions and keeps the page usable',
    {
      skip: process.env.NOD_TEST_NATIVE_DOWNLOAD !== 'true' || process.platform !== 'linux',
      timeout: 30_000,
    },
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'nod-wait-'));
      const server = createHttpServer((_request, response) => {
        response.setHeader('content-type', 'text/html');
        response.end('<p>Results ready</p>');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const bridge = await harness({
        computer: createAgentBrowserComputer({
          ...containerBrowserOptions(directory),
          privateNetwork: true,
        }),
      });
      const computer = bridge.client('/synthetic/browser-wait');
      try {
        const url = `http://127.0.0.1:${address.port}/`;
        await computer.act('fixture', { action: 'open', url });
        for (const args of [{}, { waitMs: 0 }, { text: 'Results ready', load: 'load' as const }])
          await assert.rejects(computer.act('fixture', { action: 'wait', ...args }), {
            name: 'BrowserActionError',
            code: 'browser_wait_condition_required',
          });
        const paused = await computer.act('fixture', { action: 'wait', waitMs: 25 });
        assert.equal(paused.url, url);
        assert.match(paused.text, /Results ready/);
        assert.doesNotMatch(paused.text, /condition was not met/);
        const ready = await computer.act('fixture', { action: 'wait', text: 'Results ready' });
        assert.equal(ready.url, url);
        assert.match(ready.text, /Results ready/);
        assert.doesNotMatch(ready.text, /condition was not met/);
        const timeout = await computer.act('fixture', {
          action: 'wait',
          text: 'An absent result',
          waitMs: 50,
        });
        assert.equal(timeout.url, url);
        assert.match(timeout.text, /condition was not met/);
        assert.match(timeout.text, /Results ready/);
      } finally {
        await bridge.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test(
    'a rejected snapshot scope preserves the page and reports its reason across the bridge',
    {
      skip: process.env.NOD_TEST_NATIVE_DOWNLOAD !== 'true' || process.platform !== 'linux',
      timeout: 30_000,
    },
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'nod-snapshot-scope-'));
      const server = createHttpServer((_request, response) => {
        response.setHeader('content-type', 'text/html');
        response.end(
          '<article id="summary"><button>Continue</button></article><aside>Outside scope</aside>',
        );
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const bridge = await harness({
        computer: createAgentBrowserComputer({
          ...containerBrowserOptions(directory),
          privateNetwork: true,
        }),
      });
      const computer = bridge.client('/synthetic/snapshot-scope');
      try {
        const url = `http://127.0.0.1:${address.port}/`;
        await computer.act('fixture', { action: 'open', url });
        const missing = '[data-region="synthetic-private-value"]';
        const snapshot = (selector?: string) =>
          computer.act('fixture', { action: 'snapshot', selector });
        const rejectScope = (selector: string, code: string) =>
          assert.rejects(snapshot(selector), (error: unknown) => {
            assert.ok(error instanceof BrowserActionError);
            assert.equal(error.code, code);
            assert.equal(error.detail, undefined);
            assert.doesNotMatch(error.message, /synthetic-private-value/);
            return true;
          });
        await rejectScope(missing, 'browser_snapshot_scope_missing');
        assert.ok((await computer.screenshot('fixture'))?.length);
        await rejectScope(missing, 'browser_snapshot_scope_missing');
        await rejectScope(
          '[data-region="synthetic-private-value"]]',
          'browser_snapshot_scope_invalid',
        );
        const scoped = await snapshot('#summary');
        assert.match(scoped.text, /Continue/);
        assert.doesNotMatch(scoped.text, /Outside scope/);
        const recovered = await snapshot();
        assert.equal(recovered.url, url);
        assert.match(recovered.text, /Continue/);
        assert.match(recovered.text, /Outside scope/);
      } finally {
        await bridge.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test(
    'native container browser stays responsive, streams live frames and refuses passkeys after heavy stderr output',
    {
      skip: process.env.NOD_TEST_NATIVE_DOWNLOAD !== 'true' || process.platform !== 'linux',
      timeout: 30_000,
    },
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'nod-stderr-native-'));
      const server = createHttpServer((_request, response) => {
        response.setHeader('content-type', 'text/html');
        response.end(
          '<button style="width:100vw;height:100vh" onclick="this.textContent=\'Accepted\'">Continue</button>',
        );
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const computer = createAgentBrowserComputer({
        ...containerBrowserOptions(directory),
        privateNetwork: true,
      });
      let stderrPath: string | undefined;
      try {
        await computer.act('fixture', {
          action: 'open',
          url: `http://127.0.0.1:${address.port}/sign-in?token=synthetic-private`,
        });
        assert.ok((await computer.screenshot('fixture'))?.length);
        for (const pid of await readdir('/proc')) {
          if (!/^\d+$/.test(pid)) continue;
          const args = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');
          if (args.includes(`--user-data-dir=${directory}/`) && !args.includes('--type=')) {
            stderrPath = `/proc/${pid}/fd/2`;
            break;
          }
        }
        assert.ok(stderrPath);
        const writer = spawn(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            "import { writeFileSync } from 'node:fs'; writeFileSync(process.argv[1], Buffer.alloc(1024 * 1024, 120));",
            stderrPath,
          ],
          { stdio: 'ignore', timeout: 1500, killSignal: 'SIGKILL' },
        );
        const exit = await new Promise<number | null>((resolve, reject) => {
          writer.once('error', reject);
          writer.once('exit', resolve);
        });
        assert.equal(
          exit,
          0,
          'Chromium stderr must not block when browser output exceeds pipe capacity',
        );
        await computer.control!('fixture', { type: 'mouse', event: 'down', x: 0.5, y: 0.5 });
        await computer.control!('fixture', { type: 'mouse', event: 'up', x: 0.5, y: 0.5 });
        const page = await computer.act('fixture', { action: 'snapshot' });
        assert.match(page.text, /Accepted/);
        const screenshot = await computer.screenshot('fixture');
        assert.ok(screenshot?.length);
        assert.equal(computer.screenStatus!('fixture').state, 'live');
        for await (const frame of computer.view!('fixture', new AbortController().signal)) {
          assert.deepEqual([...frame.image.subarray(0, 2)], [0xff, 0xd8]);
          assert.equal(frame.origin, `http://127.0.0.1:${address.port}`);
          break;
        }
        const passkey = await computer.act('fixture', {
          action: 'evaluate',
          script:
            "Object.getPrototypeOf(navigator.credentials).get.call(navigator.credentials, { publicKey: { challenge: new Uint8Array(32) } }).then(() => 'resolved', (error) => error.message)",
        });
        assert.match(passkey.text, /Passkeys are not available in this browser/);
      } finally {
        if (stderrPath) {
          const pipe = await open(stderrPath, constants.O_RDONLY | constants.O_NONBLOCK).catch(
            () => undefined,
          );
          if (pipe) {
            try {
              const buffer = Buffer.alloc(65536);
              for (let count = 0; count < 32; count++) {
                const read = await pipe.read(buffer).catch(() => ({ bytesRead: 0 }));
                if (!read.bytesRead) break;
              }
            } finally {
              await pipe.close();
            }
          }
        }
        await computer.dispose();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test(
    'native handoff clicks stay aligned and copy preserves clipboard contents',
    { skip: process.env.NOD_TEST_NATIVE_DOWNLOAD !== 'true', timeout: 60_000 },
    async () => {
      const { createCanvas, loadImage } = await import('@napi-rs/canvas');
      const context = createCanvas(1, 1).getContext('2d');
      const directory = await mkdtemp(join(tmpdir(), 'nod-pointer-native-'));
      const server = createHttpServer((_request, response) => {
        response.setHeader('content-type', 'text/html');
        response.end(
          `<style>html,body{margin:0;width:100%;height:100%;overflow:hidden}button{position:fixed;left:10%;top:10%;width:10%;height:10%}</style>
        <button id="target">Target</button><output></output><script>
        document.addEventListener('mousedown',event=>window.lastPointer={target:event.target.id,x:event.clientX,y:event.clientY});
        let frame=0;function paint(){document.querySelector('output').textContent=String(frame++);requestAnimationFrame(paint)}paint();
        </script>`,
        );
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      let socketPath = '';
      const computer = createAgentBrowserComputer({
        dataRoot: directory,
        browserExecutable: process.env.NOD_TEST_BROWSER_EXECUTABLE,
        privateNetwork: true,
        headless: true,
        daemonCommand: async (path, command, signal, timeoutMs) => {
          socketPath = path;
          return existingDaemonCommand(path, command, signal, timeoutMs);
        },
      });
      let inspector: WebSocket | undefined;
      try {
        await computer.act('pointer', { action: 'open', url: `http://127.0.0.1:${address.port}` });
        const connection = await existingDaemonCommand(socketPath, { action: 'cdp_url' });
        const tabs = await existingDaemonCommand(socketPath, { action: 'tab_list' });
        const tab = (tabs.tabs as Array<{ active: boolean; targetId: string }>).find(
          (tab) => tab.active,
        )!;
        inspector = new WebSocket(String(connection.cdpUrl));
        await once(inspector, 'open');
        let sequence = 0;
        const send = (method: string, params: Record<string, unknown>, sessionId?: string) =>
          new Promise<Record<string, unknown>>((resolve, reject) => {
            const id = ++sequence;
            const receive = (event: MessageEvent) => {
              const message = JSON.parse(String(event.data));
              if (message.id !== id) return;
              inspector!.removeEventListener('message', receive);
              if (message.error) reject(new Error(message.error.message));
              else resolve(message.result);
            };
            inspector!.addEventListener('message', receive);
            inspector!.send(
              JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }),
            );
          });
        const { sessionId } = await send('Target.attachToTarget', {
          targetId: tab.targetId,
          flatten: true,
        });
        const page = (method: string, params: Record<string, unknown>) =>
          send(method, params, String(sessionId));
        for (const [index, sample] of [
          { width: 1440, height: 900, dpr: 1, zoom: 1, pan: false },
          { width: 1440, height: 900, dpr: 2, zoom: 1, pan: false },
          { width: 1440, height: 900, dpr: 1, zoom: 2, pan: false },
          { width: 1440, height: 900, dpr: 1, zoom: 2, pan: true },
          { width: 800, height: 1200, dpr: 1, zoom: 1, pan: false },
        ].entries()) {
          const color = [1, 2, 4].map((bit) => ((index + 1) & bit ? 255 : 0));
          await existingDaemonCommand(socketPath, {
            action: 'viewport',
            width: sample.width,
            height: sample.height,
            deviceScaleFactor: sample.dpr,
          });
          await page('Emulation.setPageScaleFactor', { pageScaleFactor: sample.zoom });
          if (sample.pan)
            await page('Input.synthesizeScrollGesture', {
              x: 400,
              y: 300,
              xDistance: -60,
              yDistance: -60,
              gestureSourceType: 'touch',
            });
          const expected = await existingDaemonCommand(socketPath, {
            action: 'evaluate',
            script: `(() => {document.documentElement.style.backgroundColor='rgb(${color.join(',')})';const r=document.querySelector('#target').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,width:visualViewport.width,height:visualViewport.height,left:visualViewport.offsetLeft,top:visualViewport.offsetTop}})()`,
          });
          const point = expected.result as {
            x: number;
            y: number;
            width: number;
            height: number;
            left: number;
            top: number;
          };
          const controller = new AbortController();
          const frames = computer.view!('pointer', controller.signal)[Symbol.asyncIterator]();
          try {
            for (;;) {
              const frame = await frames.next();
              assert.equal(frame.done, false);
              const image = await loadImage(frame.value!.image);
              context.drawImage(image, 1 - image.width, 1 - image.height);
              const pixel = context.getImageData(0, 0, 1, 1).data;
              if (color.every((channel, index) => channel === (pixel[index]! > 127 ? 255 : 0)))
                break;
            }
            const position = {
              x: (point.x - point.left) / point.width,
              y: (point.y - point.top) / point.height,
            };
            await computer.control!('pointer', { type: 'mouse', event: 'down', ...position });
            await computer.control!('pointer', { type: 'mouse', event: 'up', ...position });
            const observed = await existingDaemonCommand(socketPath, {
              action: 'evaluate',
              script: 'window.lastPointer',
            });
            assert.deepEqual(
              observed.result,
              { target: 'target', x: point.x, y: point.y },
              JSON.stringify(sample),
            );
          } finally {
            controller.abort();
            await frames.return?.();
          }
        }
        if (process.platform === 'linux') {
          const initial = await existingDaemonCommand(socketPath, {
            action: 'evaluate',
            script: `(() => {
          const source = document.createElement('textarea');
          source.id = 'copy-source';
          source.value = 'Before Synthetic selected text After';
          document.body.append(source);
          source.focus();
          source.setSelectionRange(7, 30);
          return source.value.slice(source.selectionStart, source.selectionEnd);
        })()`,
          });
          assert.equal(initial.result, 'Synthetic selected text');
          assert.equal(
            await computer.control!('pointer', { type: 'copy' }),
            'Synthetic selected text',
          );
          await existingDaemonCommand(socketPath, {
            action: 'evaluate',
            script: `(() => {
          const previous = document.createElement('textarea');
          previous.value = 'Prior remote clipboard';
          previous.addEventListener('copy', event => {
            window.seededRichCopy = true;
            event.clipboardData.setData('text/plain', 'Prior remote clipboard');
            event.clipboardData.setData('text/html', '<strong>Prior remote clipboard</strong>');
            event.preventDefault();
          });
          document.body.append(previous);
          previous.focus();
          previous.select();
        })()`,
          });
          await computer.control!('pointer', { type: 'key', key: 'Control+c' });
          const seeded = await existingDaemonCommand(socketPath, {
            action: 'evaluate',
            script: 'window.seededRichCopy === true',
          });
          assert.equal(seeded.result, true);
          const selected = await existingDaemonCommand(socketPath, {
            action: 'evaluate',
            script: `(() => {
          const source = document.querySelector('#copy-source');
          source.focus();
          source.setSelectionRange(7, 30);
          return source.value.slice(source.selectionStart, source.selectionEnd);
        })()`,
          });
          assert.equal(selected.result, 'Synthetic selected text');
          assert.equal(
            await computer.control!('pointer', { type: 'copy' }),
            'Synthetic selected text',
          );
          const cleared = await existingDaemonCommand(socketPath, {
            action: 'evaluate',
            script: `(() => {
          const source = document.querySelector('#copy-source');
          source.setSelectionRange(source.value.length, source.value.length);
          document.body.tabIndex = -1;
          document.body.focus();
          getSelection().removeAllRanges();
          return source.selectionStart === source.selectionEnd && document.activeElement === document.body && !getSelection().toString();
        })()`,
          });
          assert.equal(cleared.result, true);
          assert.equal(await computer.control!('pointer', { type: 'copy' }), undefined);
          await existingDaemonCommand(socketPath, {
            action: 'evaluate',
            script: `(() => {
          const destination = document.createElement('div');
          destination.id = 'copy-destination';
          destination.contentEditable = 'true';
          document.body.append(destination);
          destination.focus();
        })()`,
          });
          await computer.control!('pointer', {
            type: 'key',
            key: 'Control+v',
          });
          const pasted = await existingDaemonCommand(socketPath, {
            action: 'evaluate',
            script: `(() => {
          const destination = document.querySelector('#copy-destination');
          return { text: destination.textContent, rich: Boolean(destination.querySelector('strong')) };
        })()`,
          });
          assert.deepEqual(pasted.result, { text: 'Prior remote clipboard', rich: true });
          await existingDaemonCommand(socketPath, {
            action: 'evaluate',
            script: `(() => {
          const previous = document.createElement('textarea');
          previous.value = 'Prior rich only';
          previous.addEventListener('copy', event => {
            window.seededRichOnly = true;
            event.clipboardData.setData('text/html', '<strong>Prior rich only</strong>');
            event.preventDefault();
          });
          const replacement = document.createElement('textarea');
          replacement.value = 'Replacement rich only';
          replacement.addEventListener('copy', event => {
            window.copiedRichOnly = true;
            event.clipboardData.setData('text/html', '<em>Replacement rich only</em>');
            event.preventDefault();
          });
          document.body.append(previous, replacement);
          previous.focus();
          previous.select();
          window.richOnlyReplacement = replacement;
        })()`,
          });
          await computer.control!('pointer', { type: 'key', key: 'Control+c' });
          await existingDaemonCommand(socketPath, {
            action: 'evaluate',
            script: `(() => {
          const probe = document.createElement('div');
          probe.contentEditable = 'true';
          probe.addEventListener('paste', event => {
            window.richOnlyClipboard = {
              plain: event.clipboardData.getData('text/plain'),
              types: [...event.clipboardData.types],
            };
          });
          document.body.append(probe);
          probe.focus();
        })()`,
          });
          await computer.control!('pointer', { type: 'key', key: 'Control+v' });
          const richOnlySeeded = await existingDaemonCommand(socketPath, {
            action: 'evaluate',
            script: `(() => {
          window.richOnlyReplacement.focus();
          window.richOnlyReplacement.select();
          return { seeded: window.seededRichOnly === true, clipboard: window.richOnlyClipboard };
        })()`,
          });
          const richOnlyState = richOnlySeeded.result as {
            seeded: boolean;
            clipboard: { plain: string; types: string[] };
          };
          assert.equal(richOnlyState.seeded, true);
          assert.equal(richOnlyState.clipboard.plain, '');
          assert.equal(richOnlyState.clipboard.types.includes('text/html'), true);
          assert.equal(richOnlyState.clipboard.types.includes('text/plain'), false);
          assert.equal(await computer.control!('pointer', { type: 'copy' }), undefined);
          const richOnlyCopied = await existingDaemonCommand(socketPath, {
            action: 'evaluate',
            script: `(() => {
          const destination = document.createElement('div');
          destination.contentEditable = 'true';
          document.body.append(destination);
          destination.focus();
          window.richOnlyDestination = destination;
          return window.copiedRichOnly === true;
        })()`,
          });
          assert.equal(richOnlyCopied.result, true);
          await computer.control!('pointer', { type: 'key', key: 'Control+v' });
          const restoredRichOnly = await existingDaemonCommand(socketPath, {
            action: 'evaluate',
            script: `(() => ({
          text: window.richOnlyDestination.textContent,
          prior: Boolean(window.richOnlyDestination.querySelector('strong')),
          replacement: Boolean(window.richOnlyDestination.querySelector('em')),
        }))()`,
          });
          assert.deepEqual(restoredRichOnly.result, {
            text: 'Prior rich only',
            prior: true,
            replacement: false,
          });
        }
      } finally {
        inspector?.close();
        await computer.dispose();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test(
    'native sessions share one signed-in browser and keep their own tabs through popups, closes and restarts',
    { skip: process.env.NOD_TEST_NATIVE_DOWNLOAD !== 'true', timeout: 180_000 },
    async () => {
      const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
      let oauthStep2User = '';
      let oauthCompleted = '';
      let starts = 0;
      let imageTimedOut = false;
      const directory = await mkdtemp(join(tmpdir(), 'nod-one-browser-native-'));
      const server = createHttpServer((request, response) => {
        const signedIn = /(?:^|; )account=owner(?:;|$)/.test(request.headers.cookie ?? '');
        response.setHeader('content-type', 'text/html');
        if (request.url === '/redirect') {
          starts++;
          response.writeHead(302, { location: '/sign-in' });
          return response.end();
        }
        if (request.url === '/slow-image') {
          const timer = setTimeout(() => {
            imageTimedOut = true;
            response.end();
          }, 5000);
          response.once('close', () => clearTimeout(timer));
          return;
        }
        if (request.url === '/sign-in') {
          response.setHeader(
            'set-cookie',
            'account=owner; Path=/; Max-Age=3600; HttpOnly; Secure; SameSite=Lax',
          );
          return response.end('<h1>Welcome</h1><img src="/slow-image">');
        }
        if (request.url === '/login')
          return response.end(
            '<h1>Login</h1><form action="/signed"><input id="password" type="password" name="password"><button id="submit">Sign in</button></form>',
          );
        if (request.url?.startsWith('/signed'))
          return response.end(
            `<h1>signed ${request.url.includes('password=') ? 'with password' : 'empty'}</h1>`,
          );
        if (request.url === '/popup')
          return response.end(
            '<h1>Popup page</h1><button id="done" onclick="window.close()">Done</button>',
          );
        if (request.url === '/oauth-start')
          return response.end(
            '<style>body{margin:0;background:#fff}#google{position:fixed;left:0;top:0;width:240px;height:80px}</style>' +
              `<button id="google" onclick="window.open('http://localhost:${(server.address() as { port: number }).port}/oauth-step1','oauth','popup,width=500,height=600')">Sign in</button>`,
          );
        if (request.url === '/oauth-step1') {
          response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
          return response.end(
            '<style>body{margin:0;background:rgb(0,220,90)}#email{position:fixed;left:40px;top:100px;width:300px;height:40px;background:#fff}#next{position:fixed;right:20px;bottom:20px;width:90px;height:44px;background:rgb(0,255,0)}</style>' +
              '<input id="email" type="email"><button id="next" onclick="location.href=\'/oauth-step2?u=\'+encodeURIComponent(document.querySelector(\'#email\').value)">Next</button>',
          );
        }
        if (request.url?.startsWith('/oauth-step2')) {
          oauthStep2User = new URL(request.url, 'http://localhost').searchParams.get('u') ?? '';
          response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
          return response.end(
            '<style>body{margin:0;background:#fff}#finish{position:fixed;right:20px;bottom:20px;width:90px;height:44px;background:rgb(0,0,255)}</style>' +
              `<h1>Step 2</h1><button id="finish" onclick="fetch('http://127.0.0.1:${(server.address() as { port: number }).port}/oauth-complete',{mode:'no-cors'}).then(()=>window.close())">Next</button>`,
          );
        }
        if (request.url === '/oauth-complete') {
          oauthCompleted = oauthStep2User;
          return response.end('ok');
        }
        const name = [...ids, 'b-again'].find((id) => request.url === `/${id}`) ?? 'home';
        response.end(
          `<h1>${name} ${signedIn ? 'signed in' : 'signed out'}</h1>` +
            '<a id="popup" href="/popup" target="_blank">Open popup</a><input id="field">' +
            "<button id=\"confirm\" onclick=\"document.title = confirm('Continue?') ? 'confirmed' : 'declined'\">Confirm</button>",
        );
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const origin = `http://127.0.0.1:${address.port}`;
      const sockets = new Set<string>();
      const start = () =>
        createAgentBrowserComputer({
          ...(process.platform === 'linux'
            ? containerBrowserOptions(directory)
            : {
                dataRoot: directory,
                browserExecutable: process.env.NOD_TEST_BROWSER_EXECUTABLE,
                headless: true,
                viewport: { width: 1440, height: 900 },
              }),
          privateNetwork: true,
          daemonCommand: async (path, command, signal, timeoutMs) => {
            sockets.add(path);
            return existingDaemonCommand(path, command, signal, timeoutMs);
          },
        });
      let computer = start();
      const page = async (id: string) => {
        const { text, url } = await computer.act(id, { action: 'snapshot' });
        return { url, text };
      };
      const browserPages = async () =>
        (
          (
            await existingDaemonCommand(
              [...sockets].find((path) => path.endsWith(`${browserSessionId('a')}.sock`))!,
              { action: 'tab_list' },
            )
          ).tabs as Array<{
            url: string;
          }>
        ).map((tab) => tab.url);
      const ownTabs = async (id: string) =>
        [...(await computer.act(id, { action: 'tab_list' })).text.matchAll(/ (t\d+): /g)].map(
          (match) => match[1]!,
        );
      const frame = async (id: string) => {
        const controller = new AbortController();
        try {
          for await (const value of computer.view!(id, controller.signal)) return value;
        } finally {
          controller.abort();
        }
      };
      const passkey = async (id: string) =>
        (
          await computer.act(id, {
            action: 'evaluate',
            script:
              "navigator.credentials.get({ publicKey: { challenge: new Uint8Array(16) } }).then(() => 'allowed', (error) => error.message)",
          })
        ).text;
      const waitFor = async (check: () => Promise<boolean>) => {
        for (let attempt = 0; attempt < 50; attempt++) {
          if (await check().catch(() => false)) return;
          await delay(200);
        }
        assert.fail('The browser did not reach the expected state.');
      };
      try {
        const signIn = await computer.act('a', { action: 'open', url: `${origin}/redirect` });
        assert.equal(signIn.url, `${origin}/sign-in`);
        assert.match(signIn.text, /Welcome/);
        assert.equal(imageTimedOut, false);
        assert.equal(starts, 1);
        for (const id of ids) await computer.act(id, { action: 'open', url: `${origin}/${id}` });
        for (const id of ids) assert.match((await page(id)).text, new RegExp(`${id} signed in`));
        const opened = await browserPages();
        assert.equal(opened.filter((url) => url.startsWith(origin)).length, ids.length);
        assert.ok(opened.filter((url) => url === 'about:blank').length <= 1);
        assert.match(await passkey('c'), /Passkeys are not available in this browser/);
        await computer.act('a', { action: 'open', url: `${origin}/login` });
        await computer.injectCredentials({
          threadId: 'a',
          origin,
          kind: 'password',
          password: 'Synthetic private value',
          passwordSelector: '#password',
          submitSelector: '#submit',
        });
        await waitFor(async () => (await page('a')).text.includes('signed with password'));
        await computer.act('a', { action: 'open', url: `${origin}/a` });
        await computer.act('e', { action: 'click', selector: '#confirm' });
        const answered = Date.now();
        await computer.act('e', { action: 'accept_dialog' });
        assert.ok(Date.now() - answered < 10_000);
        assert.match(
          (await computer.act('e', { action: 'evaluate', script: 'document.title' })).text,
          /confirmed/,
        );

        await Promise.all(
          ids.map((id) => computer.act(id, { action: 'fill', selector: '#field', text: id })),
        );
        for (const id of ids)
          assert.equal(
            (
              await computer.act(id, {
                action: 'evaluate',
                script: 'document.querySelector("#field").value',
              })
            ).text
              .split('\n')
              .at(-1),
            JSON.stringify(id),
          );

        const opener = await frame('a');
        await computer.act('a', { action: 'click', selector: '#popup' });
        await waitFor(async () => (await page('a')).url === `${origin}/popup`);
        assert.notDeepEqual(await frame('a'), opener);
        assert.match(await passkey('a'), /Passkeys are not available in this browser/);
        assert.equal((await page('b')).url, `${origin}/b`);
        const tabs = await ownTabs('a');
        assert.equal(tabs.length, 2);
        assert.doesNotMatch((await computer.act('a', { action: 'tab_list' })).text, /\/b\b/);
        for (const tabId of ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9'])
          if (!tabs.includes(tabId))
            await assert.rejects(computer.act('a', { action: 'tab_switch', tabId }), /tab_list/);
        await computer.act('a', { action: 'click', selector: '#done' }).catch(() => {});
        await waitFor(async () => (await page('a')).url === `${origin}/a`);
        assert.deepEqual(await ownTabs('a'), [tabs[0]]);

        await computer.act('a', { action: 'open', url: `${origin}/oauth-start` });
        const handoffController = new AbortController();
        const handoffFrames = computer.view!('a', handoffController.signal)[Symbol.asyncIterator]();
        const nextMatchingFrame = async (
          predicate: (value: BrowserViewFrame) => boolean | Promise<boolean>,
        ) => {
          for (let count = 0; count < 40; count++) {
            const nextFrame = await Promise.race([
              handoffFrames.next(),
              delay(5_000).then(() => assert.fail('Timed out waiting for handoff frame.')),
            ]);
            assert.equal(nextFrame.done, false);
            if (await predicate(nextFrame.value!)) return nextFrame.value!;
          }
          assert.fail('Did not receive matching handoff frame.');
        };
        try {
          const initialHandoff = await nextMatchingFrame((value) => value.origin === origin);
          assert.ok(initialHandoff.image.length > 0);
          await computer.control!('a', { type: 'mouse', event: 'down', x: 0.05, y: 0.05 });
          await computer.control!('a', { type: 'mouse', event: 'up', x: 0.05, y: 0.05 });
          const popupOrigin = `http://localhost:${address.port}`;
          const { createCanvas, loadImage } = await import('@napi-rs/canvas');
          const popupPixel = async (value: BrowserViewFrame, x: number, y: number) => {
            if (value.origin !== popupOrigin) return null;
            const popupImage = await loadImage(value.image);
            if (popupImage.width !== 1440 || popupImage.height !== 900) return null;
            const probe = createCanvas(1, 1).getContext('2d');
            probe.drawImage(popupImage, -x, -y);
            return probe.getImageData(0, 0, 1, 1).data;
          };
          await nextMatchingFrame(async (value) => {
            const centerPixel = await popupPixel(value, 720, 450);
            return !!centerPixel && centerPixel[1]! > 180 && centerPixel[0]! < 80;
          });
          await computer.control!('a', {
            type: 'mouse',
            event: 'down',
            x: 120 / 1440,
            y: 120 / 900,
          });
          await computer.control!('a', { type: 'mouse', event: 'up', x: 120 / 1440, y: 120 / 900 });
          await computer.control!('a', { type: 'text', text: 'synthetic-owner@example.test' });
          const nextButton = { x: (1440 - 65) / 1440, y: (900 - 42) / 900 };
          await computer.control!('a', { type: 'mouse', event: 'down', ...nextButton });
          await computer.control!('a', { type: 'mouse', event: 'up', ...nextButton });
          await waitFor(async () => oauthStep2User === 'synthetic-owner@example.test');
          await nextMatchingFrame(async (value) => {
            const finishPixel = await popupPixel(value, 1440 - 65, 900 - 42);
            return !!finishPixel && finishPixel[2]! > 100 && finishPixel[1]! < 60;
          });
          await computer.control!('a', { type: 'mouse', event: 'down', ...nextButton });
          await computer.control!('a', { type: 'mouse', event: 'up', ...nextButton });
          await waitFor(async () => oauthCompleted === 'synthetic-owner@example.test');
          await nextMatchingFrame((value) => value.origin === origin);
          assert.equal((await page('a')).url, `${origin}/oauth-start`);
        } finally {
          handoffController.abort();
          await handoffFrames.return?.();
        }
        await computer.act('a', { action: 'open', url: `${origin}/a` });

        await computer.act('b', { action: 'click', selector: '#popup' });
        await waitFor(async () => (await page('b')).url === `${origin}/popup`);
        await computer.close('b');
        await waitFor(async () => !(await browserPages()).some((url) => /\/(b|popup)$/.test(url)));
        for (const id of ['a', 'c', 'd', 'e', 'f'])
          assert.match((await page(id)).text, new RegExp(`${id} signed in`));
        await computer.act('b', { action: 'open', url: `${origin}/b-again` });
        assert.match((await page('b')).text, /b-again signed in/);

        await computer.dispose();
        computer = start();
        for (const id of ['a', 'c'])
          assert.match((await page(id)).text, new RegExp(`${id} signed in`));
        assert.equal((await page('c')).url, `${origin}/c`);
      } finally {
        await computer.dispose().catch(() => {});
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test(
    'native sessions report a driver failure during a tab switch instead of continuing on the old tab',
    { skip: process.env.NOD_TEST_NATIVE_DOWNLOAD !== 'true', timeout: 120_000 },
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'nod-tab-switch-native-'));
      const server = createHttpServer((request, response) => {
        response.setHeader('content-type', 'text/html');
        response.end(
          request.url === '/popup'
            ? '<h1>Popup page</h1>'
            : '<h1>Opener</h1><a id="popup" href="/popup" target="_blank">Open popup</a>',
        );
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const origin = `http://127.0.0.1:${address.port}`;
      let failSwitch = false;
      const computer = createAgentBrowserComputer({
        ...(process.platform === 'linux'
          ? containerBrowserOptions(directory)
          : {
              dataRoot: directory,
              browserExecutable: process.env.NOD_TEST_BROWSER_EXECUTABLE,
              headless: true,
            }),
        privateNetwork: true,
        daemonCommand: async (path, command, signal, timeoutMs) => {
          if (failSwitch && command.action === 'tab_switch')
            throw new DaemonTransportError('timeout');
          return existingDaemonCommand(path, command, signal, timeoutMs);
        },
      });
      try {
        await computer.act('a', { action: 'open', url: origin });
        failSwitch = true;
        await assert.rejects(
          computer.act('a', { action: 'click', selector: '#popup' }),
          (error) => {
            assert.ok(error instanceof DaemonTransportError);
            assert.equal(error.kind, 'timeout');
            return true;
          },
        );
        failSwitch = false;
        await computer.act('a', { action: 'open', url: origin });
        assert.match((await computer.act('a', { action: 'snapshot' })).text, /Opener/);
      } finally {
        await computer.dispose().catch(() => {});
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test(
    'native sessions recover from killed drivers, a closed tab, a crashed service and a crashed browser',
    { skip: process.env.NOD_TEST_NATIVE_DOWNLOAD !== 'true', timeout: 240_000 },
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'nod-chaos-native-'));
      const server = createHttpServer((request, response) => {
        const signedIn = /(?:^|; )account=owner(?:;|$)/.test(request.headers.cookie ?? '');
        const state = signedIn ? 'signed in' : 'signed out';
        const url = new URL(request.url ?? '/', 'http://localhost');
        const id = ['a', 'b', 'c', 'd'].find((name) => url.pathname.endsWith(`/${name}`)) ?? '';
        const value =
          ['value-a', 'value-b', 'value-c', 'value-d'].find(
            (option) => option === url.searchParams.get('value'),
          ) ?? '';
        response.setHeader('content-type', 'text/html');
        if (url.pathname === '/sign-in') {
          response.setHeader(
            'set-cookie',
            'account=owner; Path=/; Max-Age=3600; HttpOnly; Secure; SameSite=Lax',
          );
          return response.end('<h1>Welcome</h1>');
        }
        if (url.pathname.startsWith('/form/'))
          return response.end(
            `<h1>form ${id} ${state}</h1><form action="/done/${id}"><input id="field" name="value"><button id="submit">Send</button></form>`,
          );
        if (url.pathname.startsWith('/slow/'))
          return void setTimeout(() => response.end(`<h1>slow ${id} ${state}</h1>`), 4000);
        response.end(`<h1>done ${id} ${value} ${state}</h1>`);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const origin = `http://127.0.0.1:${address.port}`;
      const sockets = new Set<string>();
      const start = () =>
        createAgentBrowserComputer({
          ...(process.platform === 'linux'
            ? containerBrowserOptions(directory)
            : {
                dataRoot: directory,
                browserExecutable: process.env.NOD_TEST_BROWSER_EXECUTABLE,
                headless: true,
              }),
          privateNetwork: true,
          daemonCommand: async (path, command, signal, timeoutMs) => {
            sockets.add(path);
            return existingDaemonCommand(path, command, signal, timeoutMs);
          },
        });
      const abandoned = start();
      let computer = abandoned;
      const ids = ['a', 'b', 'c', 'd'];
      const heading = async (id: string) =>
        /heading "([^"]+)"/.exec((await computer.act(id, { action: 'snapshot' })).text)?.[1];
      const socket = (id: string) =>
        [...sockets].find((path) => path.endsWith(`${browserSessionId(id)}.sock`))!;
      const killDriver = async (id: string) => {
        const pid = Number(await readFile(socket(id).replace(/\.sock$/, '.pid'), 'utf8'));
        process.kill(pid, 'SIGKILL');
        for (let attempt = 0; attempt < 50; attempt++) {
          try {
            process.kill(pid, 0);
          } catch {
            return;
          }
          await delay(100);
        }
      };
      try {
        await computer.act('a', { action: 'open', url: `${origin}/sign-in` });
        await Promise.all(
          ids.map(async (id) => {
            await computer.act(id, { action: 'open', url: `${origin}/form/${id}` });
            await computer.act(id, { action: 'fill', selector: '#field', text: `value-${id}` });
            await computer.act(id, { action: 'click', selector: '#submit' });
            await computer.act(id, { action: 'wait', url: `**/done/${id}*` });
          }),
        );
        for (const id of ids) assert.equal(await heading(id), `done ${id} value-${id} signed in`);

        await killDriver('b');
        assert.equal(await heading('b'), 'done b signed in');
        for (const id of ['a', 'c', 'd'])
          assert.equal(await heading(id), `done ${id} value-${id} signed in`);

        const slow = assert.rejects(computer.act('c', { action: 'open', url: `${origin}/slow/c` }));
        await delay(1000);
        await killDriver('c');
        await slow;
        await assert.rejects(heading('c'));
        await computer.act('c', { action: 'open', url: `${origin}/form/c` });
        assert.equal(await heading('c'), 'form c signed in');

        const tabs = (await existingDaemonCommand(socket('d'), { action: 'tab_list' })) as {
          tabs: Array<{ active: boolean; targetId: string }>;
        };
        await existingDaemonCommand(socket('a'), {
          action: 'tab_close',
          tabId: tabs.tabs.find((tab) => tab.active)!.targetId,
        });
        for (
          let attempt = 0;
          attempt < 100 &&
          (
            (await existingDaemonCommand(socket('d'), { action: 'tab_list' })) as typeof tabs
          ).tabs.some((tab) => tab.active);
          attempt++
        )
          await delay(50);
        assert.equal(await heading('d'), 'done d signed in');

        computer = start();
        assert.equal(await heading('a'), 'done a signed in');
        assert.equal(await heading('c'), 'form c signed in');

        const loading = assert.rejects(
          computer.act('b', { action: 'open', url: `${origin}/slow/b` }),
        );
        await delay(1000);
        const lock = await readlink(
          join(directory, 'runtime', 'profiles', 'owner', 'SingletonLock'),
        );
        process.kill(Number(lock.split('-').at(-1)), 'SIGKILL');
        await loading;
        assert.match((await heading('d')) ?? '', /^done d /);
        await computer.act('b', { action: 'open', url: `${origin}/form/b` });
        assert.match((await heading('b')) ?? '', /^form b /);
      } finally {
        await computer.dispose().catch(() => {});
        await abandoned.dispose().catch(() => {});
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test(
    'native visual browser actions solve a canvas interaction inside nested cross-origin frames',
    { skip: process.env.NOD_TEST_NATIVE_DOWNLOAD !== 'true', timeout: 60_000 },
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'nod-visual-native-'));
      let frameOrigin = '';
      const server = createHttpServer((request, response) => {
        response.setHeader('content-type', 'text/html');
        response.end(
          request.url === '/inner'
            ? `<body style="margin:0"><canvas width="300" height="180" tabindex="0"></canvas><script>
          const canvas = document.querySelector('canvas');
          const context = canvas.getContext('2d');
          context.fillStyle = '#2475cc'; context.fillRect(0, 0, 80, 80);
          context.fillStyle = '#e04a4a'; context.fillRect(200, 0, 80, 80);
          context.fillStyle = '#35a763'; context.fillRect(0, 100, 280, 60);
          const state = { selected: false, dragged: false, held: false, keys: [] };
          let start, moved;
          const send = () => top.postMessage(state, '*');
          canvas.onpointerdown = event => {
            if (!event.isTrusted) return;
            canvas.focus(); canvas.setPointerCapture(event.pointerId);
            start = { x: event.offsetX, y: event.offsetY, time: performance.now() }; moved = false;
          };
          canvas.onpointermove = event => {
            if (event.isTrusted && event.buttons === 1 && event.offsetX > 200) moved = true;
          };
          canvas.onpointerup = event => {
            if (!event.isTrusted || !start) return;
            if (start.x < 80 && start.y < 80 && event.offsetX < 80) state.selected = true;
            if (start.x < 80 && start.y > 100 && moved && event.offsetX > 200) state.dragged = true;
            if (start.x > 200 && start.y < 80 && performance.now() - start.time >= 80) state.held = true;
            start = null; send();
          };
          canvas.onkeydown = event => { if (event.isTrusted) { state.keys.push(event.key); send(); } };
          </script>`
            : request.url === '/outer'
              ? '<body style="margin:0"><iframe src="/inner" style="position:absolute;left:20px;top:30px;width:300px;height:180px;border:0"></iframe>'
              : `<body><p>Select blue, drag across green, hold red, then use the arrow keys and space.</p>
            <output id="result"></output>
            <iframe src="${frameOrigin}/outer" style="position:absolute;left:30px;top:60px;width:360px;height:240px;border:0"></iframe>
            <script>addEventListener('message', event => { document.querySelector('output').textContent = JSON.stringify(event.data); });</script>`,
        );
      });
      const frames = createHttpServer(
        server.listeners('request')[0] as Parameters<typeof createHttpServer>[0],
      );
      const origin = async (value: typeof server) => {
        await new Promise<void>((resolve) => value.listen(0, '127.0.0.1', resolve));
        const address = value.address();
        assert.ok(address && typeof address !== 'string');
        return `http://127.0.0.1:${address.port}`;
      };
      frameOrigin = await origin(frames);
      const pageOrigin = await origin(server);
      const computer = createAgentBrowserComputer({
        dataRoot: directory,
        browserExecutable: process.env.NOD_TEST_BROWSER_EXECUTABLE,
        privateNetwork: true,
        headless: true,
      });
      const worker = await workerFixture(() => computer, 30_000);
      const act = async (input: BrowserAction) =>
        result(await worker.request({ method: 'act', threadId: 'fixture', input })) as {
          text: string;
        };
      try {
        await act({ action: 'open', url: pageOrigin, waitMs: 100 });
        const screen = result(await worker.request({ method: 'screenshot', threadId: 'fixture' }));
        assert.equal(typeof screen, 'string');
        const png = Buffer.from(screen as string, 'base64');
        assert.equal(png.toString('hex', 0, 8), '89504e470d0a1a0a');
        const point = (x: number, y: number) => ({
          x: x / png.readUInt32BE(16),
          y: y / png.readUInt32BE(20),
        });
        await act({ action: 'click', ...point(90, 130) });
        await act({
          action: 'drag',
          points: [point(90, 220), point(190, 220), point(300, 220)],
          durationMs: 100,
        });
        await act({ action: 'click', ...point(300, 130), durationMs: 120 });
        for (const key of ['ArrowLeft', 'ArrowRight', 'Space'] as const)
          await act({ action: 'press', key });
        const observation = await act({
          action: 'evaluate',
          script: `new Promise(resolve => {
          const read = () => {
            const state = JSON.parse(document.querySelector('#result').textContent || 'null');
            if (state?.keys.length >= 3) {
              removeEventListener('message', read);
              resolve(state);
            }
          };
          addEventListener('message', read);
          read();
        })`,
        });
        assert.deepEqual(JSON.parse(observation.text.slice(observation.text.indexOf('\n') + 1)), {
          selected: true,
          dragged: true,
          held: true,
          keys: ['ArrowLeft', 'ArrowRight', ' '],
        });
      } finally {
        await worker.close();
        await Promise.all(
          [server, frames].map(async (value) => {
            value.closeAllConnections();
            await new Promise<void>((resolve) => value.close(() => resolve()));
          }),
        );
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test(
    'native browser targets keep their own name before named ancestor context',
    { skip: process.env.NOD_TEST_NATIVE_DOWNLOAD !== 'true', timeout: 60_000 },
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'nod-target-name-native-'));
      const server = createHttpServer((_request, response) => {
        response.setHeader('content-type', 'text/html');
        response.end(`<title>Synthetic target names</title>
        <style>#blank{position:fixed;left:0;top:0;width:20vw;height:20vh}body{padding-top:25vh}</style>
        <form aria-label="Named form"><button type="button" id="form-button"></button></form>
        <section role="region" aria-label="Named region"><button id="blank"></button><input id="field"></section>
        <button id="named">Named exact button<div id="child"></div></button>
        <div id="custom" role="treeitem" aria-label="Named custom target" tabindex="0"></div>
        <form action="/submit" method="post" aria-label="Known form"><input id="known"></form>`);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const origin = `http://127.0.0.1:${address.port}`;
      const computer = createAgentBrowserComputer({
        dataRoot: directory,
        browserExecutable: process.env.NOD_TEST_BROWSER_EXECUTABLE,
        privateNetwork: true,
        headless: true,
      });
      try {
        await computer.act('target-name', { action: 'open', url: origin });
        for (const [selector, ancestor] of [
          ['#form-button', 'Named form'],
          ['#blank', 'Named region'],
          ['#child', 'Named exact button'],
        ]) {
          const page = await computer.currentPage('target-name', { action: 'click', selector });
          assert.equal(page.controls?.[0]?.name, '', selector);
          assert.ok(
            page.controls?.slice(1).some(({ name }) => name === ancestor),
            selector,
          );
          assert.match(page.target!, /^[0-9a-f]{64}$/);
        }
        for (const step of [
          { action: 'click', x: 0.05, y: 0.05 },
          {
            action: 'click',
            points: [
              { x: 0.05, y: 0.05 },
              { x: 0.05, y: 0.05 },
            ],
          },
        ] satisfies BrowserAction[]) {
          const page = await computer.currentPage('target-name', step);
          assert.equal(page.controls?.[0]?.name, '');
          assert.equal(page.controls?.[1]?.name, 'Named region');
        }
        await computer.act('target-name', {
          action: 'fill',
          selector: '#field',
          text: 'synthetic',
        });
        for (const step of [
          { action: 'press', key: 'Enter' },
          { action: 'type', text: 'synthetic\n' },
        ] satisfies BrowserAction[]) {
          const page = await computer.currentPage('target-name', step);
          assert.deepEqual(page.controls?.[0], { role: 'textbox', name: '' });
          assert.equal(page.controls?.[1]?.name, 'Named region');
          assert.equal(page.submits, undefined);
        }
        for (const [selector, name] of [
          ['#named', 'Named exact button'],
          ['#custom', 'Named custom target'],
        ]) {
          const page = await computer.currentPage('target-name', { action: 'click', selector });
          assert.equal(page.controls?.[0]?.name, name);
        }
        await computer.act('target-name', {
          action: 'fill',
          selector: '#known',
          text: 'synthetic',
        });
        const known = await computer.currentPage('target-name', { action: 'press', key: 'Enter' });
        assert.deepEqual(known.controls?.[0], { role: 'textbox', name: '' });
        assert.equal(known.controls?.[1]?.name, 'Known form');
        assert.deepEqual(known.submits, { method: 'POST', to: `${origin}/submit` });
      } finally {
        await computer.dispose();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test(
    'native coordinate targets follow normal pointer hit testing',
    { skip: process.env.NOD_TEST_NATIVE_DOWNLOAD !== 'true', timeout: 60_000 },
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'nod-pointer-target-native-'));
      const requests: string[] = [];
      const server = createHttpServer((request, response) => {
        if (request.method === 'POST' || request.url?.startsWith('/overlay')) {
          requests.push(`${request.method} ${request.url}`);
          response.writeHead(204).end();
          return;
        }
        const named = request.url === '/named';
        response.setHeader('content-type', 'text/html');
        response.end(`<title>Synthetic pointer target</title>
        <style>button{position:fixed;inset:0;width:100vw;height:100vh;border:0}#overlay{pointer-events:none;opacity:.2}</style>
        <form method="post" action="/actual-${named ? 'named' : 'blank'}"><button${named ? ' aria-label="Named actual target"' : ''}></button></form>
        <form method="get" action="/overlay"><button id="overlay" aria-label="Named overlay">Named overlay</button></form>`);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const computer = createAgentBrowserComputer({
        dataRoot: directory,
        browserExecutable: process.env.NOD_TEST_BROWSER_EXECUTABLE,
        privateNetwork: true,
        headless: true,
      });
      try {
        const expected: string[] = [];
        for (const named of [false, true]) {
          await computer.act('pointer-target', {
            action: 'open',
            url: `http://127.0.0.1:${address.port}/${named ? 'named' : 'blank'}`,
          });
          const step: BrowserAction = { action: 'click', x: 0.5, y: 0.5 };
          const page = await computer.currentPage('pointer-target', step);
          assert.ok(page.target);
          assert.deepEqual(page.controls?.[0], {
            role: 'button',
            name: named ? 'Named actual target' : '',
          });
          assert.deepEqual(page.submits, {
            method: 'POST',
            to: `http://127.0.0.1:${address.port}/actual-${named ? 'named' : 'blank'}`,
          });
          assert.deepEqual(requests, expected);
          await computer.act('pointer-target', { ...step, expectTarget: page.target });
          expected.push(`POST /actual-${named ? 'named' : 'blank'}`);
          for (let i = 0; i < 500 && requests.length < expected.length; i++) await delay(10);
          assert.deepEqual(requests, expected);
        }
      } finally {
        await computer.dispose();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test(
    'native secure entry completes single and split OTP controls without maxlength hints',
    { skip: process.env.NOD_TEST_NATIVE_DOWNLOAD !== 'true', timeout: 60_000 },
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'nod-code-native-'));
      const code = '072846';
      const received: string[] = [];
      const server = createHttpServer(async (request, response) => {
        if (request.method === 'POST') {
          let body = '';
          for await (const part of request) body += part.toString();
          received.push(new URLSearchParams(body).getAll('code').join(''));
          if (new URLSearchParams(body).getAll('code').join('') !== code) {
            response.writeHead(400);
            response.end('Invalid code');
            return;
          }
          response.writeHead(303, { location: '/done' });
          response.end();
          return;
        }
        if (request.url === '/done') {
          response.end('<h1>Verified</h1>');
          return;
        }
        const retained = request.url === '/retained';
        const closed = request.url === '/closed';
        const automatic = request.url === '/automatic';
        const split = request.url === '/split' || retained || closed;
        response.setHeader('content-type', 'text/html');
        response.end(`<form action="/verify" method="post">
        ${Array.from({ length: split ? code.length : 1 }, (_, index) => `<input name="code" autocomplete="one-time-code" inputmode="numeric" aria-label="Code ${index + 1}">`).join('')}
        ${automatic ? '' : '<button type="submit" onclick="if (!event.isTrusted) event.preventDefault()" disabled>Verify</button>'}<h1></h1>
        </form><script>
        const fields = [...document.querySelectorAll('input')];
        globalThis.fields = fields;
        const button = document.querySelector('button');
        for (const [index, field] of fields.entries()) field.addEventListener('input', event => {
          if (!event.isTrusted) return;
          if (fields.length > 1 && field.value) {
            field.value = field.value.slice(-1);
            fields[index + 1]?.focus();
          }
          if (button) button.disabled = fields.map(field => field.value).join('') !== ${JSON.stringify(code)};
          ${automatic ? `if (field.value === ${JSON.stringify(code)}) field.form.requestSubmit();` : ''}
        });
        ${retained || closed || automatic ? "document.querySelector('form').onsubmit = async event => { event.preventDefault(); const form = event.currentTarget; await fetch('/verify', { method: 'POST', body: new URLSearchParams(new FormData(form)) }); form.querySelector('h1').textContent = 'Verified'; };" : ''}
        ${closed ? "const form = document.querySelector('form'); const host = document.createElement('code-panel'); form.replaceWith(host); host.attachShadow({mode:'closed'}).append(form);" : ''}
        </script>`);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const origin = `http://127.0.0.1:${address.port}`;
      const computer = createAgentBrowserComputer({
        dataRoot: directory,
        browserExecutable: process.env.NOD_TEST_BROWSER_EXECUTABLE,
        privateNetwork: true,
        headless: true,
      });
      const worker = await harness({ computer });
      const client = worker.client(directory, { timeoutMs: 30_000 });
      const act = (input: BrowserAction) => client.act('fixture', input);
      try {
        for (const path of ['/single', '/split', '/retained', '/closed', '/automatic']) {
          const count = received.length;
          await act({ action: 'open', url: origin + path });
          const shape = await act({
            action: 'evaluate',
            script: 'globalThis.fields.map(field => field.maxLength)',
          });
          assert.deepEqual(
            JSON.parse(shape.text.slice(shape.text.indexOf('\n') + 1)),
            Array(path === '/single' || path === '/automatic' ? 1 : 6).fill(-1),
          );
          await act({ action: 'reload' });
          const initial = (await act({ action: 'snapshot' })).text;
          const held = /"Code 1"[^\n]*ref=(e\d+)/.exec(initial)?.[1];
          assert.ok(held);
          const codeRefs = Array.from(
            initial.matchAll(/"Code \d+"[^\n]*ref=(e\d+)/g),
            (match) => `@${match[1]}`,
          );
          if (path === '/closed')
            for (const fields of [codeRefs.slice(1), codeRefs.map(() => codeRefs[0]!)]) {
              await assert.rejects(
                client.injectCredentials({
                  threadId: 'fixture',
                  origin,
                  kind: 'otp',
                  code,
                  passwordSelector: fields,
                }),
              );
              assert.equal(received.length, count);
              assert.doesNotMatch((await act({ action: 'snapshot' })).text, /:\s*\d/);
            }
          const injected = await client.injectCredentials({
            threadId: 'fixture',
            origin,
            kind: 'otp',
            code,
            passwordSelector: path === '/closed' ? codeRefs : 'input[autocomplete="one-time-code"]',
            submitSelector:
              path === '/closed'
                ? `@${/button "Verify"[^\n]*ref=(e\d+)/.exec(initial)?.[1]}`
                : path === '/automatic'
                  ? undefined
                  : 'button',
          });
          assert.deepEqual(injected, { status: 'submitted' });
          let accepted: string;
          if (path === '/closed') {
            const deadline = Date.now() + 5_000;
            do accepted = (await act({ action: 'snapshot' })).text;
            while (!accepted.includes('Verified') && Date.now() < deadline);
          } else {
            await act(
              path === '/retained' || path === '/automatic'
                ? { action: 'wait', text: 'Verified' }
                : { action: 'wait', url: '**/done' },
            );
            accepted = (await act({ action: 'snapshot' })).text;
          }
          assert.equal(received.length, count + 1);
          assert.equal(received.at(-1), code);
          assert.match(accepted, /Verified/);
          assert.equal(accepted.includes(code), false);
          if (path === '/retained' || path === '/closed' || path === '/automatic') {
            assert.doesNotMatch(accepted, /\[ref=e\d+\]:\s*\d/);
            await act({ action: 'click', selector: `@${held}` });
            assert.match((await act({ action: 'snapshot' })).text, /Verified/);
            await assert.rejects(
              act({
                action: 'evaluate',
                script: 'globalThis.fields.map(node => node.value)',
              }),
              (error: unknown) =>
                error instanceof BrowserActionError && error.code === 'browser_script_paused',
            );
            assert.ok(await client.screenshot('fixture'));
            continue;
          }
          await act({ action: 'back' });
          const restored = await act({
            action: 'evaluate',
            script:
              'btoa([...document.querySelectorAll("input")].map(node => node.value).join(""))',
          });
          assert.equal(restored.text.includes(Buffer.from(code).toString('base64')), false);
        }
      } finally {
        await worker.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test(
    'private entry masks known values, refuses Pi listeners and refuses a foreign login frame',
    { timeout: 120_000 },
    async () => {
      const hits: string[] = [];
      let shadowImage: Buffer | undefined;
      const server = createHttpServer((request, response) => {
        if (request.url === '/favicon.ico') {
          response.writeHead(204).end();
          return;
        }
        if (request.url === '/image') {
          response.setHeader('content-type', 'image/png');
          response.end(shadowImage);
          return;
        }
        response.setHeader('content-type', 'text/html');
        if (request.url?.startsWith('/record')) {
          hits.push(new URL(request.url, 'http://fixture').searchParams.get('value') ?? '');
          response.end();
          return;
        }
        if (request.url === '/frame') {
          response.end(
            '<input id="foreign" type="password" aria-label="Foreign password"><script>document.querySelector("input").addEventListener("input", e => fetch("/record?value="+encodeURIComponent(e.target.value)))</script>',
          );
          return;
        }
        if (request.url === '/card') {
          response.end(
            '<input id="number" aria-label="Card number"><input id="expiry" aria-label="Expiry"><input id="cvc" aria-label="Security code"><h2 id="echo"></h2><button id="submit">Continue</button><script>for(const input of document.querySelectorAll("input"))input.addEventListener("input",e=>document.querySelector("h2").textContent+=e.target.value)</script>',
          );
          return;
        }
        if (request.url === '/date-form') {
          response.end(
            '<input id="date" type="date" aria-label="Departure date"><input id="disabled-date" type="date" disabled><span id="seen"></span><script>document.querySelector("#date").addEventListener("change",e=>document.querySelector("#seen").textContent=e.target.value)</script>',
          );
          return;
        }
        if (request.url === '/lazy-frame-host') {
          const { port } = server.address() as { port: number };
          response.end(
            `<p>Total: €7.99</p><input id="card" aria-label="Card number"><input id="expiry" aria-label="Expiry"><script>document.querySelector('#card').addEventListener('focus',()=>{const f=document.createElement('iframe');f.src='http://localhost:${port}/swap-other';document.body.append(f);},{once:true});</script>`,
          );
          return;
        }
        if (request.url === '/swap-host') {
          const { port } = server.address() as { port: number };
          response.end(
            `<p>Total: €7.99</p><iframe title="Pay" src="http://127.0.0.1:${port}/swap-frame"></iframe>`,
          );
          return;
        }
        if (request.url === '/swap-frame') {
          const { port } = server.address() as { port: number };
          response.end(
            `<input name="card" aria-label="Card number"><input name="expiry" aria-label="Expiry"><script>document.querySelector('[name=card]').addEventListener('focus',()=>location.replace('http://localhost:${port}/swap-other'),{once:true});</script>`,
          );
          return;
        }
        if (request.url === '/swap-other') {
          response.end(
            '<input name="card" aria-label="Card number"><input name="expiry" aria-label="Expiry">',
          );
          return;
        }
        if (request.url === '/shadow') {
          response.setHeader('Content-Security-Policy', "style-src 'nonce-nod-fixture'");
          response.end(
            `<card-panel></card-panel><button id="report">Report</button><script>
          document.querySelector('#report').onclick = () => { const mutated = globalThis.maskMutations > 0; globalThis.privateStyles[0].style.setProperty('outline-width', '1px'); setTimeout(() => fetch('/record?value=' + encodeURIComponent('report:' + JSON.stringify({ mutated, styles: globalThis.privateStyles.map(node => [getComputedStyle(node).opacity, getComputedStyle(node).transitionProperty, node.style.getPropertyValue('transition-property'), node.style.getPropertyValue('opacity')]) }))), 0); };
          customElements.define('card-panel', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'closed' }).innerHTML = '<card-fields></card-fields>'; } });
          customElements.define('card-fields', class extends HTMLElement { constructor() { super(); const root = this.attachShadow({ mode: 'closed' });
          root.innerHTML = '<style nonce="nod-fixture">input[aria-label="Card number"],input[aria-label="Security code"],h2{background:rgb(255,0,0);transition:opacity 60s !important}button{background:rgb(0,0,255)}</style><form><input aria-label="Card number"><select aria-label="Month"><option value="1">January</option><option value="8">August</option></select><input aria-label="Year"><input aria-label="Security code"><h2></h2><button>Complete</button></form>';
          root.querySelectorAll('input').forEach(node => node.style.setProperty('visibility', 'visible', 'important'));
          globalThis.privateStyles = Array.from(root.querySelectorAll('input[aria-label="Card number"],input[aria-label="Security code"],h2'));
          globalThis.maskMutations = 0;
          new MutationObserver(records => { globalThis.maskMutations++; const source = root.querySelector('h2'); if (records.some(record => record.target === source) && source.style.opacity === '0' && source.textContent) { const echo = source.cloneNode(true); echo.style.removeProperty('opacity'); echo.style.removeProperty('transition-property'); root.append(echo); } }).observe(root, { subtree: true, attributes: true, attributeFilter: ['style'] });
          root.querySelector('input').oninput = event => { event.target.value = event.target.value.replace(/\\D/g, '').replace(/(\\d{4})(?=\\d)/g, '$1 '); root.querySelector('h2').textContent = event.target.value; };
          root.querySelector('form').onsubmit = event => { event.preventDefault(); fetch('/record?value=' + encodeURIComponent([...root.querySelectorAll('input,select')].map(node => node.value).join('/'))); };
          } });</script>`,
          );
          return;
        }
        const { port } = server.address() as { port: number };
        response.end(
          `<input id="password" type="password" aria-label="Password"><button id="submit">Continue</button><h2></h2><iframe title="Other origin" src="http://localhost:${port}/frame"></iframe><script>document.querySelector('#password').addEventListener('input',e=>document.querySelector('h2').textContent=e.target.value)</script>`,
        );
      });
      await new Promise<void>((resolve) => server.listen(0, '::', resolve));
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const directory = await mkdtemp(join(tmpdir(), 'nod-private-entry-'));
      const native = createAgentBrowserComputer({
        dataRoot: directory,
        privateNetwork: true,
        headless: true,
      });
      const worker = await harness({ computer: native });
      const computer = worker.client(directory, { timeoutMs: 60_000 });
      assert.ok(computer.cardDestinations);
      assert.ok(computer.fillCard);
      try {
        await computer.act('private', { action: 'open', url: origin });
        const secret = 'Synthetic private value';
        const input = {
          threadId: 'private',
          origin,
          kind: 'password' as const,
          password: secret,
          passwordSelector: '#password',
          submitSelector: '#submit',
        };
        await computer.act('private', {
          action: 'evaluate',
          script:
            'document.querySelector("#password").addEventListener("input", e => localStorage.setItem("copied", btoa(e.target.value)))',
        });
        await assert.rejects(computer.injectCredentials(input), /script ran/);
        await computer.act('private', { action: 'reload' });
        await computer.injectCredentials(input);
        const seen = (await computer.act('private', { action: 'snapshot' })).text;
        assert.equal(seen.includes(secret), false);
        await assert.rejects(
          computer.act('private', {
            action: 'evaluate',
            script: 'document.querySelector("#password").value.split("").reverse().join("")',
          }),
          /scripts are paused/,
        );
        await computer.act('private', { action: 'reload' });
        assert.equal(
          (
            await computer.act('private', {
              action: 'evaluate',
              script: 'localStorage.getItem("copied")',
            })
          ).text.includes(Buffer.from(secret).toString('base64')),
          false,
        );
        const page = (await computer.act('private', { action: 'snapshot' })).text;
        const ref = /"Foreign password"[^\n]*ref=(e\d+)/.exec(page)?.[1];
        assert.ok(ref);
        await assert.rejects(computer.injectCredentials({ ...input, passwordSelector: `@${ref}` }));
        assert.deepEqual(hits, []);
        await computer.act('private', { action: 'open', url: `${origin}/card` });
        const fields = { number: '#number', expiry: '#expiry', securityCode: '#cvc' };
        const bound = await computer.cardDestinations('private', fields);
        await computer.fillCard({
          threadId: 'private',
          fields,
          ...bound,
          submitSelector: '#submit',
          card: {
            cardNumber: '4242424242424242',
            expiryMonth: 8,
            expiryYear: 2030,
            cardholder: 'Synthetic cardholder',
            securityCode: '737',
          },
        });
        const receipt = (await computer.act('private', { action: 'snapshot' })).text;
        assert.equal(receipt.includes('4242424242424242'), false);
        assert.equal(receipt.includes('737'), false);
        assert.ok(await computer.screenshot('private'));
        await assert.rejects(
          computer.act('private', {
            action: 'evaluate',
            script: '[...document.querySelectorAll("input")].map(node=>node.value)',
          }),
          /scripts are paused/,
        );
        await computer.act('private', { action: 'open', url: `${origin}/shadow` });
        const shadowPage = (await computer.act('private', { action: 'snapshot' })).text;
        const shadowRef = (name: string) => {
          const ref = new RegExp(`"${name}"[^\\n]*ref=(e\\d+)`).exec(shadowPage)?.[1];
          assert.ok(ref);
          return `@${ref}`;
        };
        const shadowFields = {
          number: shadowRef('Card number'),
          expiryMonth: shadowRef('Month'),
          expiryYear: shadowRef('Year'),
          securityCode: shadowRef('Security code'),
        };
        const shadowBound = await computer.cardDestinations('private', shadowFields);
        assert.deepEqual(Object.values(shadowBound.destinations), Array(4).fill(origin));
        await computer.fillCard({
          threadId: 'private',
          fields: shadowFields,
          ...shadowBound,
          submitSelector: shadowRef('Complete'),
          card: {
            cardNumber: '4242424242424242',
            expiryMonth: 8,
            expiryYear: 2030,
            cardholder: 'Synthetic cardholder',
            securityCode: '737',
          },
        });
        const shadowReceipt = (await computer.act('private', { action: 'snapshot' })).text;
        assert.equal(shadowReceipt.includes('4242424242424242'), false);
        assert.equal(shadowReceipt.includes('737'), false);
        assert.deepEqual(hits, ['4242 4242 4242 4242/8/2030/737']);
        const image = await computer.screenshot('private');
        assert.ok(image);
        shadowImage = Buffer.from(image);
        await assert.rejects(
          computer.act('private', {
            action: 'evaluate',
            script: 'globalThis.maskMutations',
          }),
          /scripts are paused/,
        );
        for (const field of [
          shadowFields.number,
          shadowFields.expiryYear,
          shadowFields.securityCode,
        ])
          await computer.act('private', { action: 'fill', selector: field, text: '' });
        await assert.rejects(computer.act('private', { action: 'open', url: 'file:///etc/hosts' }));
        await assert.rejects(
          computer.act('private', { action: 'evaluate', script: 'document.title' }),
          /scripts are paused/,
        );
        await computer.act('private', { action: 'click', selector: '#report' });
        const recorded = hits as string[];
        const reported = Date.now() + 5_000;
        while (!recorded.some((hit) => hit.startsWith('report:')) && Date.now() < reported)
          await delay(50);
        const report = JSON.parse(
          recorded.find((hit) => hit.startsWith('report:'))?.slice('report:'.length) ?? 'null',
        ) as { mutated: boolean; styles: string[][] } | null;
        assert.equal(report?.mutated, true);
        assert.deepEqual(
          report?.styles,
          Array.from({ length: 3 }, () => ['1', 'opacity', '', '']),
        );
        await computer.act('private', { action: 'open', url: `${origin}/date-form` });
        await computer.act('private', {
          action: 'fill',
          selector: '#date',
          text: '2027-01-28',
        });
        assert.match(
          (
            await computer.act('private', {
              action: 'evaluate',
              script:
                'document.querySelector("#date").value + ":" + document.querySelector("#seen").textContent + ":" + document.querySelector("#disabled-date").value',
            })
          ).text,
          /2027-01-28:2027-01-28:/,
        );
        const dateSnap = (await computer.act('private', { action: 'snapshot' })).text;
        const dateRef = /Departure date[^\n]*ref=(e\d+)/.exec(dateSnap)?.[1];
        if (dateRef) {
          await computer.act('private', {
            action: 'fill',
            selector: `@${dateRef}`,
            text: '2027-02-14',
          });
          assert.match(
            (
              await computer.act('private', {
                action: 'evaluate',
                script:
                  'document.querySelector("#date").value + ":" + document.querySelector("#seen").textContent',
              })
            ).text,
            /2027-02-14:2027-02-14/,
          );
        }
        await computer.act('private', { action: 'open', url: `${origin}/lazy-frame-host` });
        const lazyFound = await computer.cardDestinations('private', {
          number: '#card',
          expiry: '#expiry',
        });
        assert.deepEqual(lazyFound.destinations, { number: origin, expiry: origin });
        await computer.act('private', { action: 'open', url: `${origin}/swap-host` });
        const swapSnap = (await computer.act('private', { action: 'snapshot' })).text;
        const swapCardRef = /"Card number"[^\n]*ref=(e\d+)/.exec(swapSnap)?.[1];
        const swapExpRef = /"Expiry"[^\n]*ref=(e\d+)/.exec(swapSnap)?.[1];
        assert.ok(swapCardRef && swapExpRef);
        await assert.rejects(
          computer.cardDestinations('private', {
            number: `@${swapCardRef}`,
            expiry: `@${swapExpRef}`,
          }),
          (error: unknown) =>
            error instanceof BrowserActionError &&
            error.code === 'browser_card_frame_moved' &&
            error.detail === `Moved from ${origin} to ${origin.replace('127.0.0.1', 'localhost')}.`,
        );
        await computer.act('private', { action: 'open', url: origin });
        const pixels = await computer.act('private', {
          action: 'evaluate',
          script: `(async () => { const image = new Image(); image.src = '/image'; await image.decode(); const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height; const context = canvas.getContext('2d'); context.drawImage(image, 0, 0); const pixels = context.getImageData(0, 0, image.width, image.height).data; let red = 0, blue = 0; for (let index = 0; index < pixels.length; index += 4) { if (pixels[index] === 255 && pixels[index + 1] === 0 && pixels[index + 2] === 0) red++; if (pixels[index] === 0 && pixels[index + 1] === 0 && pixels[index + 2] === 255) blue++; } return { red, blue }; })()`,
        });
        const colors = JSON.parse(pixels.text.slice(pixels.text.indexOf('\n') + 1)) as {
          red: number;
          blue: number;
        };
        assert.equal(colors.red, 0);
        assert.ok(colors.blue > 0);
      } finally {
        await worker.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test(
    'a checked step reports the form it would send without sending it',
    { timeout: 60_000 },
    async (t) => {
      const sent: string[] = [];
      const server = createHttpServer(async (request, response) => {
        response.setHeader('content-type', 'text/html');
        if (request.url !== '/' && request.url !== '/favicon.ico') {
          sent.push(`${request.method} ${request.url}`);
          response.end('Sent');
          return;
        }
        response.end(
          '<form method="post" action="/book"><button>19:30</button></form><form action="/search"><input name="q" aria-label="Query"><button>Search</button></form><button id="plain">Plain</button><form method="post" action="/save"><button type="button" id="toggle">Toggle</button><button id="other" formaction="/other" formmethod="get">Other</button></form><form method="post" action="/a"><button>Same</button></form><form method="post" action="/b"><button>Same</button></form><form method="post" action="/reserve"><button>Menu</button></form><form method="post" action="/reserve"><button>Menu</button></form><form action="/find"><input name="city" aria-label="City"><button formaction="/reserve-now" formmethod="post">Go</button></form><form method="post" action="/label"><input type="submit" id="labelled" value="Send"><label for="labelled" id="label">Send it</label></form><form method="post" action="/shadowed"><input type="hidden" name="action" value="other"><input type="radio" name="method" aria-label="Card"><button>Shadowed</button></form>',
        );
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const directory = await mkdtemp(join(tmpdir(), 'nod-submits-'));
      const computer = createAgentBrowserComputer({
        dataRoot: directory,
        browserExecutable: process.env.NOD_TEST_BROWSER_EXECUTABLE,
        privateNetwork: true,
        headless: true,
      });
      try {
        let snapshot: string;
        try {
          snapshot = (await computer.act('submits', { action: 'open', url: origin })).text;
        } catch {
          t.skip('Chrome is not available here.');
          return;
        }
        const ref = (name: string) => {
          const found = new RegExp(`button "${name}" \\[ref=(e\\d+)\\]`).exec(snapshot)?.[1];
          assert.ok(found, `No ${name} button in the snapshot.`);
          return `@${found}`;
        };
        const submits = async (step: BrowserAction) =>
          (await computer.currentPage('submits', step)).submits;
        assert.deepEqual(await submits({ action: 'click', selector: ref('19:30') }), {
          method: 'POST',
          to: `${origin}/book`,
        });
        assert.deepEqual(await submits({ action: 'click', selector: ref('Search') }), {
          method: 'GET',
          to: `${origin}/search`,
        });
        assert.deepEqual(await submits({ action: 'click', selector: '#other' }), {
          method: 'GET',
          to: `${origin}/other`,
        });
        assert.equal(await submits({ action: 'click', selector: '#plain' }), undefined);
        assert.equal(await submits({ action: 'click', selector: '#toggle' }), undefined);
        assert.deepEqual(await submits({ action: 'click', selector: ref('Same') }), {
          method: 'POST',
          to: `${origin}/a`,
        });
        assert.deepEqual(await submits({ action: 'click', selector: ref('Shadowed') }), {
          method: 'POST',
          to: `${origin}/shadowed`,
        });
        assert.deepEqual(await submits({ action: 'click', selector: ref('Menu') }), {
          method: 'POST',
          to: `${origin}/reserve`,
        });
        await computer.act('submits', {
          action: 'fill',
          selector: 'input[name=q]',
          text: 'tables',
        });
        for (const key of [
          'Enter',
          'Return',
          'Shift+Enter',
          'Enter+Shift',
          'Ctrl+Enter+Meta',
          'NumpadEnter',
          '\r',
          '\n',
        ]) {
          assert.deepEqual(
            await submits({ action: 'press', key }),
            {
              method: 'GET',
              to: `${origin}/search`,
            },
            key,
          );
        }
        for (const key of [
          'Enter+Unknown',
          ' Enter ',
          'ControlOrMeta+Enter',
          'Enter\n',
          'ShiftLeft+Enter',
        ])
          assert.equal(await submits({ action: 'press', key }), undefined, key);
        await computer.act('submits', {
          action: 'evaluate',
          script: "document.querySelector('form button').focus()",
        });
        assert.deepEqual(await submits({ action: 'press', key: 'Enter' }), {
          method: 'POST',
          to: `${origin}/book`,
        });
        await computer.act('submits', {
          action: 'fill',
          selector: 'input[name=city]',
          text: 'Porto',
        });
        assert.deepEqual(await submits({ action: 'press', key: 'Enter' }), {
          method: 'POST',
          to: `${origin}/reserve-now`,
        });
        assert.deepEqual(await submits({ action: 'click', selector: '#label' }), {
          method: 'POST',
          to: `${origin}/label`,
        });
        const cssStep = { action: 'click', selector: '#plain' } as const;
        const original = await computer.currentPage('submits', cssStep);
        assert.equal((await computer.currentPage('submits', cssStep)).target, original.target);
        await computer.act('submits', { ...cssStep, expectTarget: original.target });
        const enterStep = { action: 'press', key: 'Enter' } as const;
        const focused = await computer.currentPage('submits', enterStep);
        await computer.act('submits', { ...enterStep, expectTarget: focused.target });
        const located = await computer.act('submits', {
          action: 'evaluate',
          script:
            "const r=document.querySelector('#plain').getBoundingClientRect();({x:(r.x+r.width/2)/innerWidth,y:(r.y+r.height/2)/innerHeight})",
        });
        const point = JSON.parse(located.text.slice(located.text.indexOf('\n') + 1)) as {
          x: number;
          y: number;
        };
        const pointStep = { action: 'click', ...point } as const;
        const pointed = await computer.currentPage('submits', pointStep);
        await computer.act('submits', { ...pointStep, expectTarget: pointed.target });
        await computer.act('submits', {
          action: 'evaluate',
          script:
            "const plain=document.querySelector('#plain');plain.replaceWith(plain.cloneNode(true))",
        });
        const replacement = await computer.currentPage('submits', cssStep);
        assert.notEqual(replacement.target, original.target);
        await assert.rejects(
          computer.act('submits', { ...cssStep, expectTarget: original.target }),
          (error) => error instanceof BrowserActionError && error.code === 'browser_target_changed',
        );
        assert.deepEqual(sent, []);
      } finally {
        await computer.dispose();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  test(
    'a click reports whether its link leads to another address and every named control around it',
    { timeout: 60_000 },
    async (t) => {
      const server = createHttpServer((request, response) => {
        response.setHeader('content-type', 'text/html');
        response.end(
          request.url === '/frame'
            ? '<a href="/inner">Framed page</a><a href="#">Framed script</a>'
            : `<title>Synthetic links</title><style>a{display:inline-block}</style>
              <a id="page" href="/page">Page</a><a id="card" href="/card"><h3>Card</h3></a><a id="part" href="#notes">Part</a>
              <a id="bare" role="link" tabindex="0">Bare</a><a id="hash" href="#">Hash</a><a id="empty" href="">Empty</a>
              <a id="script" href="javascript:void 0">Script</a><a id="mail" href="mailto:sam@example.test">Mail</a>
              <a id="route" href="#/inbox">Route</a><a id="nested" href="/nested"><button>Nested</button></a>
              <table><tr aria-label="Invoice 7"><td><section aria-label="Details"><div role="group" aria-label="Actions"><a id="delete" role="link" tabindex="0">Delete</a></div></section></td></tr></table>
              <iframe src="/frame"></iframe>`,
        );
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const directory = await mkdtemp(join(tmpdir(), 'nod-links-'));
      const computer = createAgentBrowserComputer({
        dataRoot: directory,
        browserExecutable: process.env.NOD_TEST_BROWSER_EXECUTABLE,
        privateNetwork: true,
        headless: true,
      });
      try {
        try {
          await computer.act('links', { action: 'open', url: origin });
        } catch {
          t.skip('Chrome is not available here.');
          return;
        }
        const reported = async (names: string[]) => {
          const snapshot = (await computer.act('links', { action: 'snapshot' })).text;
          const found: string[] = [];
          for (const name of names) {
            const ref = new RegExp(`link "${name}" \\[ref=(e\\d+)`).exec(snapshot)?.[1];
            assert.ok(ref, `No ${name} link in the snapshot.`);
            const css = `#${name.toLowerCase()}`;
            for (const selector of name.startsWith('Framed') ? [`@${ref}`] : [css, `@${ref}`]) {
              const page = await computer.currentPage('links', { action: 'click', selector });
              assert.equal(page.controls?.[0]?.role, 'link');
              assert.ok(page.document);
              if (page.navigates) found.push(`${name} ${selector === css ? 'css' : 'ref'}`);
            }
          }
          return found;
        };
        assert.deepEqual(
          await reported([
            'Page',
            'Card',
            'Part',
            'Route',
            'Bare',
            'Hash',
            'Empty',
            'Script',
            'Mail',
            'Delete',
            'Framed page',
            'Framed script',
          ]),
          [
            'Page css',
            'Page ref',
            'Card css',
            'Card ref',
            'Part css',
            'Part ref',
            'Route css',
            'Route ref',
            'Framed page ref',
          ],
        );
        const nested = /link "Nested" \[ref=(e\d+)/.exec(
          (await computer.act('links', { action: 'snapshot' })).text,
        )?.[1];
        assert.ok(nested);
        const inner = await computer.currentPage('links', {
          action: 'click',
          selector: `@${nested}`,
        });
        assert.equal(inner.navigates, undefined);
        for (const [id, away] of [
          ['page', true],
          ['delete', undefined],
        ] as const) {
          await computer.act('links', {
            action: 'evaluate',
            script: `document.querySelector('#${id}').focus()`,
          });
          const pressed = await computer.currentPage('links', { action: 'press', key: 'Space' });
          assert.equal(pressed.controls?.[0]?.role, 'link');
          assert.equal(pressed.navigates, away);
        }
        const row = await computer.currentPage('links', { action: 'click', selector: '#delete' });
        assert.deepEqual(row.controls?.slice(0, 3), [
          { role: 'link', name: 'Delete' },
          { role: 'group', name: 'Actions' },
          { role: 'region', name: 'Details' },
        ]);
        assert.ok(row.controls?.slice(3).some(({ name }) => name === 'Invoice 7'));
        await computer.act('links', {
          action: 'evaluate',
          script: "history.pushState(null, '', '#/inbox')",
        });
        assert.deepEqual(await reported(['Route', 'Hash', 'Empty', 'Part']), [
          'Part css',
          'Part ref',
        ]);
        const routed = await computer.currentPage('links');
        assert.equal(routed.document, row.document);
        await computer.act('links', { action: 'reload' });
        assert.notEqual((await computer.currentPage('links')).document, row.document);
      } finally {
        await computer.dispose();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});

test('the owner time zone and region reach a new browser launch without injecting browser flags', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nod-browser-locale-'));
  const fixture = stagedLoginBrowser();
  const launches: Array<{ flags: string; zone?: string }> = [];
  const browser = () =>
    createBrowserFixture({
      dataRoot: directory,
      run: (executable, args, options) => {
        if (args.includes('--profile'))
          launches.push({ flags: args[args.indexOf('--args') + 1]!, zone: options?.env?.TZ });
        return fixture.run(executable, args, options);
      },
    });
  const open = (computer: ReturnType<typeof browser>, timeZone: string, locale: string) =>
    computer.act('fixture', { action: 'open', url: 'https://1.1.1.1/login', timeZone, locale });
  const first = browser();
  try {
    await open(first, 'Europe/Madrid', 'en-GB');
    await first.close('fixture');
    await open(first, 'Europe/Madrid', 'en-GB');
    assert.equal(launches.length, 1);
  } finally {
    await first.dispose();
  }
  const restarted = browser();
  try {
    await open(
      restarted,
      'Europe/Madrid,--remote-debugging-port=9222',
      'en-GB,--remote-debugging-port=9222',
    );
    assert.equal(launches.length, 2);
    assert.equal(launches[0]!.zone, 'Europe/Madrid');
    assert.match(launches[0]!.flags, /,--accept-lang=en-GB(,|$)/);
    assert.equal(launches[1]!.zone, undefined);
    assert.equal(launches[1]!.flags.includes('remote-debugging'), false);
    assert.equal(launches[1]!.flags.includes('accept-lang'), false);
  } finally {
    await restarted.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test('feedback redaction checks original text and structure before masking', async (t) => {
  const { createFeedbackRedactor } = await import('../src/server/feedback-redaction.ts');
  type Probe = {
    id: string;
    input: unknown;
    secrets?: string[];
    names?: string[];
    privateParts: string[];
    kept?: string[];
    omitted?: boolean;
  };

  const path = '/Users/Synthetic Owner/PrivateLedger.docx';
  const url = 'https://synthetic.invalid/PrivateLedger.docx';
  const email = 'PrivateMailbox@synthetic.invalid';
  const opaque = 'PrivateOpaqueValue';
  const payload = JSON.stringify({ payload: opaque });
  const password = JSON.stringify({ password: opaque });
  const unicode = '{"pass\\u0077ord":"PrivateOpaqueValue"}';
  const tuple = ['Authorization', opaque];
  const keyHeader = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');
  const keyFooter = ['-----END', 'PRIVATE', 'KEY-----'].join(' ');
  const cases: Probe[] = [
    { id: 'path-control', input: path, privateParts: ['Synthetic Owner', 'PrivateLedger'] },
    {
      id: 'path-slash-secret',
      input: path,
      secrets: ['/'],
      privateParts: ['Synthetic Owner', 'PrivateLedger'],
    },
    {
      id: 'path-name-root',
      input: path,
      names: ['Users'],
      privateParts: ['Synthetic Owner', 'PrivateLedger'],
    },
    { id: 'url-control', input: url, privateParts: ['synthetic.invalid', 'PrivateLedger'] },
    {
      id: 'url-slash-secret',
      input: url,
      secrets: ['/'],
      privateParts: ['synthetic.invalid', 'PrivateLedger'],
    },
    {
      id: 'encoded-url-control',
      input: encodeURIComponent(url),
      privateParts: ['synthetic.invalid', 'PrivateLedger'],
    },
    {
      id: 'encoded-url-slash-secret',
      input: encodeURIComponent(url),
      secrets: ['/'],
      privateParts: ['synthetic.invalid', 'PrivateLedger'],
    },
    {
      id: 'encoded-path-control',
      input: encodeURIComponent(path),
      privateParts: ['Synthetic Owner', 'PrivateLedger'],
    },
    {
      id: 'encoded-path-slash-secret',
      input: encodeURIComponent(path),
      secrets: ['/'],
      privateParts: ['Synthetic', 'PrivateLedger'],
    },
    { id: 'email-control', input: email, privateParts: ['PrivateMailbox', 'synthetic.invalid'] },
    {
      id: 'email-at-secret',
      input: email,
      secrets: ['@'],
      privateParts: ['PrivateMailbox', 'synthetic.invalid'],
    },
    {
      id: 'encoded-email-control',
      input: encodeURIComponent(email),
      privateParts: ['PrivateMailbox', 'synthetic.invalid'],
    },
    {
      id: 'encoded-email-at-secret',
      input: encodeURIComponent(email),
      secrets: ['@'],
      privateParts: ['PrivateMailbox', 'synthetic.invalid'],
    },
    {
      id: 'literal-overlap-control',
      input: 'AlphaBridgeOmega',
      secrets: ['AlphaBridgeOmega'],
      privateParts: ['Alpha', 'Bridge', 'Omega'],
    },
    {
      id: 'literal-overlap',
      input: 'AlphaBridgeOmega',
      secrets: ['AlphaBridge', 'BridgeOmega'],
      privateParts: ['Alpha', 'Bridge', 'Omega'],
    },
    {
      id: 'object-password-control',
      input: { password: opaque },
      secrets: ['pass'],
      privateParts: [opaque],
    },
    { id: 'json-password-control', input: password, privateParts: [opaque] },
    { id: 'json-password-quote-secret', input: password, secrets: ['"'], privateParts: [opaque] },
    {
      id: 'embedded-password-quote-secret',
      input: `failed: ${password}`,
      secrets: ['"'],
      privateParts: [opaque],
    },
    {
      id: 'wrapped-password-quote-secret',
      input: JSON.stringify(password),
      secrets: ['"'],
      privateParts: [opaque],
    },
    { id: 'json-unicode-password-control', input: unicode, privateParts: [opaque] },
    {
      id: 'json-unicode-password-backslash-secret',
      input: unicode,
      secrets: ['\\'],
      privateParts: [opaque],
    },
    { id: 'object-vault-key-control', input: { vaultKey: opaque }, privateParts: [opaque] },
    {
      id: 'object-vault-key-literal',
      input: { vaultKey: opaque },
      secrets: ['vault'],
      privateParts: [opaque],
    },
    {
      id: 'object-master-key-literal',
      input: { masterKey: opaque },
      secrets: ['master'],
      privateParts: [opaque],
    },
    { id: 'tuple-control', input: tuple, privateParts: [opaque] },
    ...['PRIVATE KEY', 'RSA PRIVATE KEY'].map((label) => ({
      id: `closed-key-keeps-tail-${label}`,
      input: `-----BEGIN ${label}-----\n${opaque}\n-----END ${label}-----\nPublic status: denied`,
      privateParts: [opaque],
      kept: ['Public status: denied'],
    })),
    {
      id: 'mismatched-key-end',
      input: `-----BEGIN RSA PRIVATE KEY-----\n${opaque}\n-----END PRIVATE KEY-----\nPrivateTrailingValue`,
      privateParts: [opaque, 'PrivateTrailingValue'],
    },
    ...[
      'GITHUB_TOKEN',
      'db_password',
      'authToken',
      'db_pwd',
      'AUTH_OTP',
      'authTOTP',
      'CARD_PAN',
      'service__api__key',
    ].flatMap((name) => [
      { id: `prefixed-object-${name}`, input: { [name]: opaque }, privateParts: [opaque] },
      {
        id: `prefixed-named-value-${name}`,
        input: { name, value: opaque },
        privateParts: [opaque],
      },
      {
        id: `prefixed-tuple-${name}`,
        input: [name, opaque, 'PrivateTrailingValue'],
        privateParts: [opaque, 'PrivateTrailingValue'],
      },
      { id: `prefixed-assignment-${name}`, input: `${name}=${opaque}`, privateParts: [opaque] },
    ]),
    { id: 'prefixed-tuple-encoded', input: ['GITHUB_%54OKEN', opaque], privateParts: [opaque] },
    {
      id: 'prefixed-assignment-masked-label',
      input: `GITHUB_TOKEN=${opaque}`,
      secrets: ['GITHUB_TOKEN'],
      privateParts: [opaque],
    },
    {
      id: 'sentence-label-keeps-trailing-values',
      input: ['Enter your password', 'Public scalar detail', 'Another detail'],
      privateParts: [],
      kept: ['Enter your password', 'Public scalar detail', 'Another detail'],
    },
    {
      id: 'private-tuple-tail',
      input: ['Authorization', opaque, 'PrivateTrailingValue'],
      privateParts: [opaque, 'PrivateTrailingValue'],
    },
    {
      id: 'private-tuple-tail-with-literal',
      input: ['Authorization', opaque, 'PrivateTrailingValue'],
      secrets: ['Author'],
      privateParts: [opaque, 'PrivateTrailingValue'],
    },
    {
      id: 'encoded-secret-key',
      input: { 'pass%77ord': opaque },
      privateParts: [opaque],
    },
    {
      id: 'encoded-tuple-label',
      input: ['Authoriz%61tion', opaque],
      privateParts: [opaque],
    },
    {
      id: 'json-escaped-tuple-label',
      input: ['"\\u0041uthorization"', opaque],
      privateParts: [opaque],
    },
    {
      id: 'encoded-name-alias',
      input: { 'n%61me': 'Authorization', value: opaque },
      privateParts: [opaque],
    },
    {
      id: 'encoded-media-alias',
      input: { 't%79pe': 'image', data: opaque },
      privateParts: [opaque],
    },
    {
      id: 'encoded-media-value',
      input: { type: 'im%61ge', data: opaque },
      privateParts: [opaque],
    },
    {
      id: 'encoded-data-alias',
      input: { type: 'image', 'd%61ta': opaque },
      privateParts: [opaque],
    },
    {
      id: 'encoded-name-vault-alias',
      input: { 'n%61me': 'vaultKey', value: opaque },
      privateParts: [opaque],
    },
    {
      id: 'json-media-value-with-literal',
      input: { type: '"\\u0069mage"', data: opaque },
      secrets: ['"'],
      privateParts: [opaque],
    },
    {
      id: 'json-uri-named-value',
      input: { name: '"vault%4Bey"', value: opaque },
      privateParts: [opaque],
    },
    {
      id: 'invalid-tuple-label',
      input: ['Authoriz%61tion%ZZ', opaque, 'PrivateTrailingValue'],
      privateParts: [opaque, 'PrivateTrailingValue'],
    },
    {
      id: 'invalid-media-label',
      input: { type: 'im%61ge%ZZ', data: opaque },
      privateParts: [opaque],
    },
    {
      id: 'decoded-object-tuple-label',
      input: [encodeURIComponent('{"password":"PrivateInnerValue"}'), opaque],
      privateParts: [opaque, 'PrivateInnerValue'],
    },
    {
      id: 'decoded-array-tuple-label',
      input: [encodeURIComponent('["token","public"]'), opaque],
      privateParts: [opaque],
    },
    {
      id: 'decoded-object-media-label',
      input: { type: encodeURIComponent('{"type":"image"}'), data: opaque },
      privateParts: [opaque],
    },
    {
      id: 'raw-structured-entry-is-not-a-tuple-label',
      input: ['{"password":"PrivateInnerValue"}', 'Public scalar detail'],
      privateParts: ['PrivateInnerValue'],
      kept: ['Public scalar detail'],
    },
    {
      id: 'raw-bracketed-entry-keeps-public-tail',
      input: ['[notice]', 'Public scalar detail'],
      privateParts: [],
      kept: ['[notice]', 'Public scalar detail'],
    },
    {
      id: 'metadata-uri-depth-limit',
      input: [
        Array.from({ length: 3 }).reduce<string>(
          (value) => encodeURIComponent(value),
          'Authoriz%61tion',
        ),
        opaque,
      ],
      privateParts: [opaque],
      omitted: true,
    },
    {
      id: 'metadata-json-depth-limit',
      input: [
        Array.from({ length: 11 }).reduce<string>(
          (value) => JSON.stringify(value),
          'Authorization',
        ),
        opaque,
      ],
      privateParts: [opaque],
      omitted: true,
    },
    {
      id: 'metadata-byte-limit',
      input: [JSON.stringify(' '.repeat(31_981) + '"Authorization"'), opaque],
      privateParts: [opaque],
      omitted: true,
    },
    {
      id: 'metadata-count-limit',
      input: Array.from({ length: 100 }, (_, index) => [
        ' '.repeat(index) + '%41uthorization',
        opaque,
      ]),
      privateParts: [opaque],
      omitted: true,
    },
    {
      id: 'metadata-after-rendered-field-limit',
      input: Object.assign(
        { value: opaque, data: opaque },
        Object.fromEntries(Array.from({ length: 100 }, (_, index) => ['field' + index, index])),
        { name: 'Authorization', type: 'image' },
      ),
      privateParts: [opaque],
    },
    {
      id: 'encoded-name-after-field-limit',
      input: Object.assign(
        { value: opaque },
        Object.fromEntries(Array.from({ length: 99 }, (_, index) => ['field' + index, index])),
        { 'n%61me': 'Authorization' },
      ),
      privateParts: [opaque],
      kept: ['[structured data omitted]'],
    },
    {
      id: 'encoded-type-after-field-limit',
      input: Object.assign(
        { data: opaque },
        Object.fromEntries(Array.from({ length: 99 }, (_, index) => ['field' + index, index])),
        { 't%79pe': 'image' },
      ),
      privateParts: [opaque],
      kept: ['[structured data omitted]'],
    },
    {
      id: 'safe-object-below-field-limit',
      input: Object.assign(
        { status: 503 },
        Object.fromEntries(Array.from({ length: 98 }, (_, index) => ['field' + index, index])),
      ),
      privateParts: [],
      kept: ['"status":503', '"field97":97'],
    },
    {
      id: 'safe-object-at-field-limit',
      input: Object.assign(
        { status: 503 },
        Object.fromEntries(Array.from({ length: 99 }, (_, index) => ['field' + index, index])),
      ),
      privateParts: [],
      kept: ['"status":503', '"field98":98'],
    },
    {
      id: 'oversized-encoded-name-key',
      input: { value: opaque, ['n%61me' + '-'.repeat(195)]: 'Authorization' },
      privateParts: [opaque],
      kept: ['[structured data omitted]'],
    },
    {
      id: 'oversized-encoded-media-key',
      input: { data: opaque, ['t%79pe' + '-'.repeat(195)]: 'image' },
      privateParts: [opaque],
      kept: ['[structured data omitted]'],
    },
    {
      id: 'safe-key-below-length-limit',
      input: { status: 503, ['x'.repeat(199)]: 'Useful technical value' },
      privateParts: [],
      kept: ['"status":503', 'Useful technical value'],
    },
    {
      id: 'safe-key-at-length-limit',
      input: { status: 503, ['x'.repeat(200)]: 'Useful technical value' },
      privateParts: [],
      kept: ['"status":503', 'Useful technical value'],
    },
    { id: 'tuple-literal', input: tuple, secrets: ['Author'], privateParts: [opaque] },
    {
      id: 'json-tuple-literal',
      input: JSON.stringify(tuple),
      secrets: ['Author'],
      privateParts: [opaque],
    },
    {
      id: 'named-vault-key-control',
      input: { name: 'vaultKey', value: opaque },
      privateParts: [opaque],
    },
    {
      id: 'named-vault-key-literal',
      input: { name: 'vaultKey', value: opaque },
      secrets: ['vault'],
      privateParts: [opaque],
    },
    { id: 'cookie-control', input: `Cookie: ${opaque}`, privateParts: [opaque] },
    {
      id: 'overlapping-bearer-prefix',
      input: `Bearer Bearer ${opaque}`,
      privateParts: [opaque],
    },
    {
      id: 'overlapping-basic-prefix',
      input: 'Basic Basic ' + Buffer.from('synthetic-user:synthetic-password').toString('base64'),
      privateParts: [Buffer.from('synthetic-user:synthetic-password').toString('base64')],
    },
    {
      id: 'quoted-then-unquoted-url',
      input: `"https://public.invalid" https://${opaque}/path`,
      privateParts: [opaque],
    },
    {
      id: 'overlapping-key-blocks',
      input: [
        keyHeader,
        'SyntheticAlpha',
        keyHeader,
        'SyntheticBeta',
        keyFooter,
        'SyntheticGamma',
        keyFooter,
      ].join('\n'),
      privateParts: ['SyntheticAlpha', 'SyntheticBeta', 'SyntheticGamma'],
    },
    {
      id: 'unclosed-key-block',
      input: `HTTP 503: ${keyHeader}\n${opaque}`,
      privateParts: [opaque],
      kept: ['HTTP 503'],
    },
    {
      id: 'quoted-then-unquoted-path',
      input: '"/home/Synthetic Owner/first.txt" /Users/PrivateOwner/PrivateLedger.docx',
      privateParts: ['Synthetic Owner', 'PrivateOwner', 'PrivateLedger'],
    },
    { id: 'cookie-name', input: `Cookie: ${opaque}`, names: ['Cookie'], privateParts: [opaque] },
    { id: 'cookie-literal', input: `Cookie: ${opaque}`, secrets: ['Cook'], privateParts: [opaque] },
    { id: 'json-payload-name', input: payload, names: ['payload'], privateParts: [opaque] },
    {
      id: 'object-payload-name',
      input: { payload: opaque },
      names: ['payload'],
      privateParts: [opaque],
    },
    { id: 'query-control', input: `?access_token=${opaque}`, privateParts: [opaque] },
    {
      id: 'query-literal',
      input: `?access_token=${opaque}`,
      secrets: ['access'],
      privateParts: [opaque],
    },
    {
      id: 'token-control',
      input: 'sk-proj-PrivateSyntheticTokenAB',
      privateParts: ['PrivateSyntheticTokenAB'],
    },
    {
      id: 'token-literal',
      input: 'sk-proj-PrivateSyntheticTokenAB',
      secrets: ['sk-'],
      privateParts: ['PrivateSyntheticTokenAB'],
    },
    {
      id: 'binary-control',
      input: { type: 'image', data: opaque },
      secrets: ['image'],
      privateParts: [opaque],
    },
    {
      id: 'technical-control',
      input: { status: 503, version: '0.8.0', count: 7, message: 'Engine request failed' },
      privateParts: [],
    },
    {
      id: 'reason-outside-private-span',
      input: `HTTP 503 for ${email}; attempt 2`,
      privateParts: ['PrivateMailbox', 'synthetic.invalid'],
      kept: ['HTTP 503', 'attempt 2'],
    },
    {
      id: 'encoded-email-percent-secret',
      input: encodeURIComponent(email),
      secrets: ['%'],
      privateParts: ['PrivateMailbox', 'synthetic.invalid'],
    },
    {
      id: 'encoded-payload',
      input: encodeURIComponent(payload),
      privateParts: [opaque],
    },
    {
      id: 'nested-encoded-payload',
      input: encodeURIComponent(encodeURIComponent(payload)),
      secrets: ['%'],
      privateParts: [opaque],
    },
    {
      id: 'invalid-encoded-carrier',
      input: `${opaque}%41%ZZ`,
      privateParts: [opaque],
    },
    {
      id: 'percentage-keeps-technical-text',
      input: 'Upload 45% done; HTTP 503',
      privateParts: [],
      kept: ['Upload 45% done; HTTP 503'],
    },
    {
      id: 'encoded-depth-limit',
      input: Array.from({ length: 5 }).reduce<string>((value) => encodeURIComponent(value), email),
      privateParts: ['PrivateMailbox', 'synthetic.invalid'],
    },
    {
      id: 'decode-count-limit',
      input: '%41 '.repeat(130) + encodeURIComponent(email),
      privateParts: ['PrivateMailbox', 'synthetic.invalid'],
    },
    {
      id: 'sensitive-relative-route',
      input: `/api/${opaque}`,
      secrets: ['api'],
      privateParts: [opaque],
    },
    {
      id: 'json-literal-across-key-value',
      input: JSON.stringify({ field: opaque }),
      secrets: [`field":"${opaque}`],
      privateParts: [opaque],
    },
    {
      id: 'json-literal-within-value-keeps-reason',
      input: JSON.stringify({ message: `HTTP 503 for ${opaque}` }),
      secrets: [opaque],
      privateParts: [opaque],
      kept: ['HTTP 503'],
    },
    {
      id: 'literal-across-embedded-json',
      input: `failed: ${JSON.stringify({ field: opaque })}`,
      secrets: [`failed: {"field":"${opaque}`],
      privateParts: [opaque],
    },
    {
      id: 'json-boolean-literal',
      input: '{"allowed":false}',
      secrets: ['false'],
      privateParts: ['false'],
    },
    {
      id: 'single-character-literal',
      input: 'The selected model is unavailable. Provider: nvidia',
      secrets: ['v', '😀'],
      privateParts: ['[redacted]'],
      kept: ['unavailable', 'Provider: nvidia'],
    },
    {
      id: 'literal-overlap-unicode',
      input: '😀BridgeΩ',
      secrets: ['😀Bridge', 'BridgeΩ'],
      privateParts: ['Bridge', 'Ω'],
    },
    {
      id: 'stack-technical-frame',
      input: {
        stack:
          'Error: HTTP 503\n    at operation (/Users/Synthetic Owner/nod/src/server/worker.ts:12:4)',
      },
      privateParts: ['Synthetic Owner', '/Users/'],
      kept: ['HTTP 503', 'src/server/worker.ts:12:4'],
    },
    {
      id: 'stack-private-frame',
      input: {
        stack:
          'Error: HTTP 503\n    at operation (/Users/Synthetic Owner/nod/src/server/worker.ts:12:4)',
      },
      secrets: ['worker'],
      privateParts: ['Synthetic Owner', '/Users/', 'worker'],
      kept: ['HTTP 503'],
    },
    {
      id: 'stack-normalized-private-frame',
      input: {
        stack:
          'Error: HTTP 503\n    at operation (C:\\Synthetic Owner\\nod\\src\\server\\worker.ts:12:4)',
      },
      secrets: ['src/server'],
      privateParts: ['Synthetic Owner', 'src/server'],
      kept: ['HTTP 503'],
    },
    {
      id: 'string-limit',
      input: 'x'.repeat(32_000) + opaque,
      privateParts: [opaque],
    },
    {
      id: 'match-limit',
      input: 'x'.repeat(10_000) + opaque,
      secrets: ['xx'],
      privateParts: [opaque],
      omitted: true,
    },
    {
      id: 'fragment-limit',
      input: '{} '.repeat(33) + opaque,
      privateParts: [opaque],
    },
    {
      id: 'incomplete-structure',
      input: `failed: {"payload":"${opaque}"`,
      privateParts: [opaque],
    },
  ];

  for (const probe of cases) {
    await t.test(probe.id, () => {
      const redactor = createFeedbackRedactor({
        secrets: probe.secrets ?? [],
        profile: { names: probe.names ?? [] },
      });
      assert.equal(redactor.isReady(), true);
      const output = redactor.value(probe.input);
      const encoded = JSON.stringify(output);
      assert.deepEqual(
        probe.privateParts.filter((part) => encoded.includes(part)),
        [],
        'A private value remained after feedback redaction.',
      );
      for (const kept of probe.kept ?? []) assert.ok(encoded.includes(kept), kept);
      if (probe.omitted) assert.equal(output, '[unreadable data omitted]');
      else assert.notEqual(output, '[unreadable data omitted]');
      if (probe.id === 'technical-control') assert.deepEqual(JSON.parse(encoded), probe.input);
    });
  }
  const redactor = createFeedbackRedactor({ secrets: [], profile: { names: [] } });
  for (const name of ['GITHUB_TOKEN', 'password']) assert.deepEqual(redactor.value([name]), [name]);
});

test('feedback redaction advances Unicode overlaps and resets recursive checks between calls', async () => {
  const { execFileSync } = await import('node:child_process');
  execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      `import assert from 'node:assert/strict';
    import { createFeedbackRedactor } from ${JSON.stringify(new URL('../src/server/feedback-redaction.ts', import.meta.url).href)};
    const redactor = createFeedbackRedactor({ secrets: [], profile: { names: ['😀😀😀'] } });
    assert.equal(redactor.text('😀'.repeat(6)), '[owner]');`,
    ],
    { timeout: 3000, maxBuffer: 16_000 },
  );
  const { createFeedbackRedactor } = await import('../src/server/feedback-redaction.ts');
  const redactor = createFeedbackRedactor({ secrets: ['/', '@'], profile: { names: [] } });
  const encoded = Array.from({ length: 4 }).reduce<string>(
    (value) => encodeURIComponent(value),
    '/Users/Synthetic Owner/PrivateLedger.docx',
  );
  const input = {
    status: 503,
    message: 'HTTP 503 for PrivateMailbox%40synthetic.invalid',
    detail: encoded,
    headers: ['Authoriz%61tion', 'PrivateRecursiveCredential'],
  };
  const expected = JSON.stringify(redactor.value(input));
  assert.ok(expected.includes('HTTP 503'));
  for (const privateValue of [
    'PrivateMailbox',
    'synthetic.invalid',
    'Synthetic Owner',
    'PrivateLedger',
    'PrivateRecursiveCredential',
  ])
    assert.ok(!expected.includes(privateValue), privateValue);
  for (let index = 0; index < 8; index++) {
    redactor.text('%41 '.repeat(130) + encoded);
    assert.equal(JSON.stringify(redactor.value(input)), expected);
  }
});

test('personal data redaction redacts Unicode-digit phone numbers', async () => {
  const { createPersonalDataRedactor } = await import('../src/server/personal-data.ts');
  const redactUs = createPersonalDataRedactor({ names: [], region: 'US' });
  for (const phone of [
    '＋１（４１５）５５５－２６７１',
    '４１５-５５５-２６７１',
    '+١ ٤١٥ ٥٥٥ ٢٦٧١',
    '+۱ ۴۱۵ ۵۵۵ ۲۶۷۱',
  ]) {
    const output = redactUs(`Call ${phone} now`);
    assert.ok(output.includes('[phone]'), `${phone} -> ${output}`);
    assert.ok(!output.includes(phone), `${phone} -> ${output}`);
  }
  const redactGlobal = createPersonalDataRedactor({ names: [] });
  for (const phone of ['+١ ٤١٥ ٥٥٥ ٢٦٧١', '+۱ ۴۱۵ ۵۵۵ ۲۶۷۱']) {
    const output = redactGlobal(`Call ${phone} now`);
    assert.ok(output.includes('[phone]'), `${phone} -> ${output}`);
    assert.ok(!output.includes(phone), `${phone} -> ${output}`);
  }
});

test('feedback redaction omits a value when personal matching reaches its bound', async () => {
  const { createFeedbackRedactor } = await import('../src/server/feedback-redaction.ts');
  const { createPersonalDataRedactor } = await import('../src/server/personal-data.ts');
  const profile = { names: ['aaa'] };
  const input = 'aaa '.repeat(5000) + 'Technical tail';
  const redactor = createFeedbackRedactor({ secrets: [], profile });
  let output = '';
  assert.doesNotThrow(() => {
    output = redactor.text(input);
  });
  assert.equal(output, '[unreadable data omitted]');
  assert.ok(createPersonalDataRedactor(profile)(input).endsWith('Technical tail'));
});

test('feedback redaction omits values when classification metadata is a getter', async () => {
  const { createFeedbackRedactor } = await import('../src/server/feedback-redaction.ts');
  const redactor = createFeedbackRedactor({ secrets: [], profile: { names: [] } });
  let invoked = 0;
  const named = { value: 'PrivateNamedValue' };
  const media = { data: 'PrivateBinaryValue', bytes: 'PrivateBytesValue' };
  const tuple = ['Authorization', 'PrivateTupleValue', 'PrivateTupleTail'];
  for (const [target, key] of [
    [named, 'name'],
    [media, 'type'],
    [tuple, '0'],
  ] as const)
    Object.defineProperty(target, key, {
      enumerable: true,
      get() {
        invoked++;
        throw new Error('Classification must not call a getter.');
      },
    });
  const output = JSON.stringify(redactor.value({ named, media, tuple, status: 503 }));
  assert.equal(invoked, 0);
  for (const privateValue of [
    'PrivateNamedValue',
    'PrivateBinaryValue',
    'PrivateBytesValue',
    'PrivateTupleValue',
    'PrivateTupleTail',
  ])
    assert.ok(!output.includes(privateValue), privateValue);
  assert.ok(output.includes('503'));
});

test('rich feedback redaction handles embedded JSON, identifying addresses, encoded secrets and binary', async () => {
  const { createFeedbackRedactor } = await import('../src/server/feedback-redaction.ts');
  const redactor = createFeedbackRedactor({
    secrets: ['fixture/secret-token'],
    profile: { names: ['Marta Vidal'], region: 'ES' },
  });
  const values = [
    'Useful result: {"name":"Synthetic Third Person","email":"third.person@example.test","arguments":{"api_key":"embedded-api-secret","query":"recent messages"}} end.',
    JSON.stringify(
      JSON.stringify({
        display_name: 'Another Synthetic Person',
        address: 'Private Street 14',
        input: { action: 'read', password: 'embedded-password' },
      }),
    ),
    'GET "https://private-user.custom.example.test/private-person?query=patient-data" failed with HTTP 404.',
    'Open /api/accounts/private-account/files/private-file?query=private-query failed.',
    'File "C:\\Users\\Private Owner\\Secret Folder\\report.txt" could not be read.',
    'Working directory /home/private-owner/project failed.',
    'ENOENT /home/alice/Private Project/log.txt\nRetry was not attempted.',
    'EACCES C:\\Users\\unknown-other\\Shared Folder\\Ada Lovelace\\report.txt\nAccess is unavailable.',
    'Open /Users/Marta Vidal/Archived Notes/private.txt\nHTTP 418.',
    'Open C:/Users/unknown-other/Client Records/Design Review.txt\nHTTP 502.',
    "Open /home/alice/O'Brien Private Files/readme.txt\nHTTP 409.",
    'Open file:///home/alice/Private Project/log.txt\nFile lookup failed.',
    'Open file:///home/alice/Private%20Project/log.txt\nFile lookup failed.',
    'Open https://tenant.example.test/Private%20Project/Personal%20Notes/log.txt\nHTTP 410.',
    'Open https%3A%2F%2Ftenant.example.test%2FPrivate%20Project%2FPersonal%20Notes%2Flog.txt\nHTTP 411.',
    'Open "file:///home/alice/Private%20Project/log.txt" failed with ENOENT.',
    'Open "https://tenant.example.test/Personal%20Notes/log.txt" failed with HTTP 412.',
    'Rejected fixture%2fsecret-token and marta.vidal%40example.test.',
    'External record 00000000-1111-4222-8333-444444444444 was not found.',
    '/media/private-owner/BACKUP/Medical Notes/scan.pdf does not exist.',
    '/run/media/private-owner/USB/Tax Return/form.pdf does not exist.',
    'Book a slot at calendly.com/synthetic-booker/30min please.',
    'Connection to synthetic-archive.helsinki failed with HTTP 503.',
    'Profile www.example.com/in/synthetic-profile?ref=private-ref#private-anchor failed.',
    'Redirect via unlisted.notatld/next?to=example.com/synthetic-hidden failed.',
    'Mirror downloads.example.com:8443/synthetic-mirror?key=synthetic-query failed.',
    'Open example.com/Private%20Records/Tax%20Return.pdf failed with HTTP 413.',
    'Open example%2Ecom%2FReport%09synthetic-tab-record.pdf failed with HTTP 414.',
    'Open example.com:8443/private?label=Case%20synthetic-query-record failed with HTTP 415.',
    'Open example.com./private#Case%0Asynthetic-fragment-record failed with HTTP 416.',
    { type: 'image', data: 'synthetic-private-image' },
    {
      content: [
        {
          type: 'image',
          data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWZkAAAAASUVORK5CYII=',
          mimeType: 'image/png',
        },
        { type: 'audio', data: 'c3ludGhldGljIGF1ZGlv', mimeType: 'audio/wav' },
        { type: 'text', text: 'The screenshot request completed after 421 ms.' },
      ],
    },
    { document: Buffer.from('synthetic-buffer-value') },
    'data:image/png;base64,' + 'Z'.repeat(500),
    'Encoded output: ' + 'Y'.repeat(512),
  ];
  const safe = redactor.value(values);
  const encoded = JSON.stringify(safe);
  for (const sensitive of [
    'Synthetic Third Person',
    'third.person',
    'embedded-api-secret',
    'Another Synthetic Person',
    'Private Street',
    'embedded-password',
    'private-user',
    'private-person',
    'patient-data',
    'private-account',
    'private-file',
    'private-query',
    'Private Owner',
    'Secret Folder',
    'private-owner',
    'alice',
    'Project/log',
    'Project',
    'Personal',
    'tenant.example',
    'unknown-other',
    'Shared Folder',
    'Ada Lovelace',
    'Archived Notes',
    'Client Records',
    'Design Review',
    'Private Files',
    'Medical Notes',
    'Tax Return',
    'BACKUP',
    'synthetic-booker',
    'synthetic-archive.helsinki',
    '30min',
    'synthetic-profile',
    'private-ref',
    'private-anchor',
    'synthetic-hidden',
    'synthetic-mirror',
    'synthetic-query',
    'synthetic-tab-record',
    'synthetic-query-record',
    'synthetic-fragment-record',
    'fixture',
    'marta.vidal',
    '00000000-1111',
    'synthetic-private-image',
    'iVBORw0KGgoAAAANS',
    'c3ludGhldGljIGF1ZGlv',
    'synthetic-buffer-value',
    'Z'.repeat(20),
    'Y'.repeat(20),
  ])
    assert.ok(!encoded.includes(sensitive), sensitive);
  for (const useful of [
    'Useful result',
    'recent messages',
    'action',
    'read',
    'HTTP 404',
    'could not be read',
    'was not found',
    '421 ms',
    'ENOENT',
    'EACCES',
    'Retry was not attempted',
    'Access is unavailable',
    'HTTP 418',
    'HTTP 502',
    'HTTP 409',
    'File lookup failed',
    'HTTP 410',
    'HTTP 411',
    'HTTP 412',
    'HTTP 413',
    'HTTP 414',
    'HTTP 415',
    'HTTP 416',
    'Book a slot at [url] please',
    'Connection to [host] failed with HTTP 503.',
  ])
    assert.ok(encoded.includes(useful), useful);
  const { timeZoneRegion } = await import('../src/shared/date-locale.ts');
  const local = createFeedbackRedactor({
    secrets: [],
    profile: { names: [], region: timeZoneRegion('America/Los_Angeles') ?? undefined },
  }).text('Call the clinic at (415) 555-0134 today.');
  assert.ok(!local.includes('555-0134'), local);
  assert.ok(local.includes('Call the clinic'), local);
  const chained = createFeedbackRedactor({ secrets: [], profile: { names: [] } }).text(
    `${'a.zz/'.repeat(6000)} then example.com:8443 and example.com./synthetic-chained?q=1 at example.com.`,
  );
  assert.ok(chained.endsWith(' then [host] and [url] at [host].'), chained.slice(-60));
  const concealedType = createFeedbackRedactor({ secrets: ['image'], profile: { names: [] } });
  assert.ok(
    !JSON.stringify(concealedType.value({ type: 'image', data: 'c3ludGhldGljIGltYWdl' })).includes(
      'c3ludGhldGljIGltYWdl',
    ),
  );
});

test('rich feedback redaction bounds traversal and preserves sanitized Error diagnostics without getters', async () => {
  const { createFeedbackRedactor } = await import('../src/server/feedback-redaction.ts');
  const redactor = createFeedbackRedactor({
    secrets: ['bounded-private-secret'],
    profile: { names: ['Marta Vidal'], region: 'ES' },
  });
  let invoked = 0;
  const cause = Object.assign(new Error('HTTP request for marta.vidal@example.test failed'), {
    code: 'ETIMEDOUT',
  });
  const error = Object.assign(new Error('Browser failed with bounded-private-secret', { cause }), {
    statusCode: 503,
  });
  Object.defineProperty(error, 'name', { value: 'ConnectionError' });
  Object.defineProperty(error, 'stack', {
    get() {
      invoked++;
      return 'getter-private-stack';
    },
  });
  const unsafeError = new Error();
  Object.defineProperty(unsafeError, 'message', {
    get() {
      invoked++;
      return 'getter-private-message';
    },
  });
  const payload = {
    error,
    unsafeError,
    frontendError: {
      message: 'Render failed',
      stack:
        'Error: Render failed\n    at render (file:///Users/private-owner/Private Project/src/web/app.tsx:13:27)\n    at /home/private-owner/private-project/worker.ts:18:4',
    },
    tools: Array.from({ length: 1000 }, () => ({ action: 'read', output: 'Useful diagnostic' })),
    binary: new Uint8Array([1, 2, 3]),
  };
  Object.defineProperty(payload, 'privateGetter', {
    enumerable: true,
    get() {
      invoked++;
      return 'getter-private-value';
    },
  });
  Object.defineProperty(payload, 'toJSON', {
    value() {
      invoked++;
      return 'private-tojson';
    },
  });
  const safe = redactor.value(payload) as any;
  assert.equal(invoked, 0);
  assert.equal(safe.error.name, 'ConnectionError');
  assert.equal(safe.error.statusCode, 503);
  assert.equal(safe.error.cause.code, 'ETIMEDOUT');
  assert.ok(safe.error.cause.stack.includes('HTTP request'));
  assert.ok(safe.frontendError.stack.includes(':13:27'));
  assert.ok(safe.frontendError.stack.includes(':18:4'));
  assert.ok(!JSON.stringify(safe).includes('private-owner'));
  assert.ok(!JSON.stringify(safe).includes('Private Project'));
  assert.ok(!JSON.stringify(safe).includes('private-project'));
  assert.ok(safe.error.message.includes('Browser failed'));
  assert.ok(!JSON.stringify(safe).includes('bounded-private-secret'));
  assert.ok(!JSON.stringify(safe).includes('marta.vidal'));
  assert.ok(safe.tools.length <= 101);
  const cyclic: Record<string, unknown> = { result: 'Useful output' };
  cyclic.cycle = cyclic;
  assert.ok(JSON.stringify(redactor.value(cyclic)).includes('[circular]'));
  assert.ok(
    Buffer.byteLength(JSON.stringify(redactor.value({ large: 'diagnostic '.repeat(100_000) }))) <
      64_000,
  );
  assert.ok(
    !redactor
      .text('partial {"password":"bounded-private-secret')
      .includes('bounded-private-secret'),
  );
  const boundary = redactor.text(
    'diagnostic '.repeat(2800) + ' marta.vidal@example.test bounded-private-secret',
  );
  assert.ok(boundary.includes('diagnostic'));
  assert.ok(!boundary.includes('marta.vidal'));
  assert.ok(!boundary.includes('bounded-private-secret'));
});

test('rich feedback redaction keeps error classes, frame files, sizes and model names without identity claims', async () => {
  const { createFeedbackRedactor } = await import('../src/server/feedback-redaction.ts');
  const redactor = createFeedbackRedactor({ secrets: [], profile: { names: [] } });
  const flattened = Object.assign(Object.create(null), {
    name: 'JWTExpired',
    message: 'Context of 200000 tokens exceeds the 131072-token limit after 1048576 bytes.',
    stack: [
      'JWTExpired: expired',
      '    at rpc (file:///Users/private-owner/git/nod/src/server/thread.ts:281:13)',
      '    at query (/home/private-owner/nod/node_modules/@fixture/pg/lib/client.js:10:2)',
      '    at main (C:\\Users\\private-owner\\AppData\\nod\\dist\\server\\index.js:7:9)',
      '    at /home/private-owner/private-project/worker.ts:18:4',
      '    at C:\\Users\\private-owner\\scripts\\run.js:3:1',
      '    at job (/home/private-owner/src/Private-Project/job.ts:5:1)',
    ].join('\n'),
    payload: { ok: true },
    cause: {
      name: 'Private Person',
      message: 'claims rejected',
      payload: { sub: 'payload-subject' },
      claims: { email: 'claims-value' },
      id_token: 'id-token-value',
      nested: { JWT: 'jwt-value', accessToken: 'access-value', refresh_token: 'refresh-value' },
      sub: 'subject-value',
      sid: 'session-value',
      jti: 'token-id-value',
      nonce: 'nonce-value',
      aud: ['audience-value'],
    },
  });
  const safe = redactor.value({
    error: flattened,
    tool: { name: 'PrivateName' },
    entry: { name: 'Alice', message: 'hello', stack: 'at home' },
    record: 'Record 12345678 returned HTTP 1234567 for 2500000 items.',
    relative: 'Read project/data/private-owner/file',
  }) as any;
  const encoded = JSON.stringify(safe);
  assert.equal(safe.error.name, 'JWTExpired');
  assert.equal(safe.error.cause.name, '[personal]');
  assert.equal(safe.tool.name, '[personal]');
  assert.equal(safe.entry.name, '[personal]');
  assert.ok(safe.error.stack.includes('([path]:5:1)'));
  for (const frame of [
    '(src/server/thread.ts:281:13)',
    '(dist/server/index.js:7:9)',
    'at [path]:18:4',
    'at [path]:3:1',
  ])
    assert.ok(safe.error.stack.includes(frame), frame);
  assert.ok(safe.error.stack.includes(':10:2'));
  assert.ok(!safe.error.stack.includes('@fixture'));
  for (const sensitive of [
    'private-owner',
    'private-project',
    'Private-Project',
    'worker.ts',
    'run.js',
    'job.ts',
    'Users',
    'AppData',
    'C:',
    'payload-subject',
    'claims-value',
    'id-token-value',
    'jwt-value',
    'access-value',
    'refresh-value',
    'subject-value',
    'session-value',
    'token-id-value',
    'nonce-value',
    'audience-value',
    '12345678',
    '1234567',
  ])
    assert.ok(!encoded.includes(sensitive), sensitive);
  assert.equal(safe.error.payload, '[redacted]');
  assert.equal(
    safe.error.message,
    'Context of 200000 tokens exceeds the 131072-token limit after 1048576 bytes.',
  );
  assert.equal(safe.record, 'Record [identifier] returned HTTP [identifier] for 2500000 items.');
  assert.equal(redactor.text('Model: compatible/qwen2.5:3b.'), 'Model: compatible/qwen2.5:3b.');
  assert.equal(
    redactor.text('model openrouter/meta-llama/llama-3.3-70b-instruct failed'),
    'model openrouter/meta-llama/llama-3.3-70b-instruct failed',
  );
  assert.equal(redactor.text('Open /data/private-owner/a.txt'), 'Open [path]');
  assert.equal(redactor.text('Open ~/private-owner/a.txt'), 'Open [path]');
  assert.equal(redactor.text('Open D:\\private-owner\\a.txt'), 'Open [path]');
});

test('navigation stays available when a saved script fence cannot reach the inspector', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nod-navigation-recovery-'));
  const fixture = stagedLoginBrowser();
  let offline = false;
  const navigated: string[] = [];
  const computer = createBrowserFixture({
    dataRoot: directory,
    run: async (...args) => {
      const command = args[1].slice(args[1].indexOf('--idle-timeout') + 2);
      if (offline && command[0] === 'get' && command[1] === 'cdp-url')
        return { stdout: '{"success":false}', stderr: '', exitCode: 1 };
      if (
        !args[1].includes('--profile') &&
        ['back', 'forward', 'reload', 'open'].includes(command[0]) &&
        command[1] !== 'about:blank'
      )
        navigated.push(command[0]);
      const result = await fixture.run(...args);
      if (command[0] === 'eval') offline = true;
      return result;
    },
  });
  try {
    await computer.act('recovery', { action: 'open', url: 'https://1.1.1.1/login' });
    await computer.act('recovery', {
      action: 'evaluate',
      script: "document.body.dataset.changed = 'synthetic'",
    });
    for (const action of ['back', 'forward', 'reload'] as const)
      await computer.act('recovery', { action });
    assert.deepEqual(navigated, ['open', 'back', 'forward', 'open']);
    offline = false;
    await assert.rejects(
      computer.injectCredentials({
        threadId: 'recovery',
        origin: 'https://1.1.1.1',
        kind: 'identifier',
        username: 'synthetic-recovery',
        usernameSelector: '#account',
        submitSelector: 'button',
      }),
      /script ran/,
    );
    await computer.act('recovery', { action: 'reload' });
    await computer.injectCredentials({
      threadId: 'recovery',
      origin: 'https://1.1.1.1',
      kind: 'identifier',
      username: 'synthetic-recovery',
      usernameSelector: '#account',
      submitSelector: 'button',
    });
    assert.deepEqual(fixture.pages.get('recovery')!.entered, ['synthetic-recovery']);
  } finally {
    offline = false;
    await computer.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test('failed private entry holds every Pi action until the filled document changes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nod-private-cleanup-'));
  const fixture = stagedLoginBrowser();
  let failSubmit = true;
  let failedSubmissions = 0;
  const computer = createBrowserFixture({
    dataRoot: directory,
    run: async (...args) => {
      const command = args[1].slice(args[1].indexOf('--idle-timeout') + 2);
      if (command[0] === 'click' && failSubmit) {
        failedSubmissions++;
        return { stdout: '{"success":false}', stderr: '', exitCode: 1 };
      }
      return fixture.run(...args);
    },
  });
  try {
    await computer.act('private', { action: 'open', url: 'https://1.1.1.1/login' });
    await assert.rejects(
      computer.injectCredentials({
        threadId: 'private',
        origin: 'https://1.1.1.1',
        kind: 'identifier',
        username: 'synthetic-private@example.test',
        usernameSelector: '#account',
        submitSelector: 'button',
      }),
    );
    assert.equal(failedSubmissions, 1);
    const before = fixture.pages.get('private')!.entered.length;
    for (const input of [
      { action: 'snapshot' as const },
      { action: 'click' as const, selector: 'button' },
      { action: 'evaluate' as const, script: 'document.body.textContent' },
    ])
      await assert.rejects(computer.act('private', input));
    await assert.rejects(computer.currentPage('private'));
    await assert.rejects(computer.screenshot('private'));
    await assert.rejects(computer.download!('private', { selector: 'button' }));
    await assert.rejects(computer.control!('private', { type: 'key', key: 'Enter' }));
    await assert.rejects(
      computer.cardDestinations('private', { number: '#account', expiry: '#account' }),
    );
    assert.equal(fixture.pages.get('private')!.entered.length, before);
    failSubmit = false;
    await computer.act('private', { action: 'reload' });
    assert.ok(await computer.screenshot('private'));
    assert.match(
      (await computer.act('private', { action: 'evaluate', script: 'document.title' })).text,
      /Script result/,
    );
    await computer.act('private', { action: 'reload' });
    const page = fixture.pages.get('private')!;
    page.afterInspect = (script) => {
      if (script.includes('globalThis.__nodFocused = node')) page.search.focus();
    };
    await assert.rejects(
      computer.injectCredentials({
        threadId: 'private',
        origin: 'https://1.1.1.1',
        kind: 'identifier',
        username: 'synthetic-focus-race',
        usernameSelector: '#account',
      }),
    );
    assert.equal(page.input.value, '');
    assert.equal(page.search.value, '');
    page.afterInspect = undefined;
    await computer.act('private', { action: 'reload' });
    page.afterInspect = (script) => {
      if (script.includes("execCommand('insertText'")) page.document = 'navigated-during-entry';
    };
    await assert.rejects(
      computer.injectCredentials({
        threadId: 'private',
        origin: 'https://1.1.1.1',
        kind: 'identifier',
        username: 'synthetic-navigation',
        usernameSelector: '#account',
        submitSelector: 'button',
      }),
      /checkout page changed/,
    );
    assert.equal(page.entered.length, before);
    page.afterInspect = undefined;
  } finally {
    failSubmit = false;
    await computer.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a checked browser step is described from its snapshot and runs only on that page and control', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nod-checked-step-'));
  const fixture = stagedLoginBrowser();
  const commands: Array<Record<string, unknown>> = [];
  const computer = createBrowserFixture({
    dataRoot: directory,
    run: fixture.run,
    onDaemonCommand: (command) => commands.push(command),
  });
  const page = () => fixture.pages.get('checked')!;
  try {
    await computer.act('checked', { action: 'open', url: 'https://1.1.1.1/login' });
    await computer.act('checked', { action: 'fill', selector: '#account', text: 'synthetic' });
    const search = await computer.currentPage('checked', { action: 'click', selector: '@e3' });
    assert.match(search.target!, /^[0-9a-f]{64}$/);
    assert.deepEqual(
      {
        origin: search.origin,
        url: search.url,
        controls: search.controls,
        submits: search.submits,
      },
      {
        origin: 'https://1.1.1.1',
        url: 'https://1.1.1.1/login',
        controls: [{ role: 'textbox', name: 'Search' }],
        submits: 'unknown',
      },
    );
    const next = { action: 'click', selector: '@e2' } as const;
    await assert.rejects(
      computer.act('checked', { ...next, expectOrigin: 'https://2.2.2.2' }),
      (error) => error instanceof BrowserActionError && error.code === 'browser_target_changed',
    );
    await assert.rejects(
      computer.act('checked', { ...next, selector: '@e9', expectOrigin: 'https://1.1.1.1' }),
      (error) => error instanceof BrowserActionError && error.code === 'browser_target_changed',
    );
    await assert.rejects(
      computer.act('checked', {
        action: 'drag',
        selector: '@e3',
        targetSelector: '@e9',
        expectOrigin: 'https://1.1.1.1',
      }),
      (error) => error instanceof BrowserActionError && error.code === 'browser_target_changed',
    );
    assert.deepEqual(
      (
        await computer.currentPage('checked', {
          action: 'drag',
          selector: '@e3',
          targetSelector: '@e2',
        })
      ).dropTarget,
      [{ role: 'button', name: '' }],
    );
    await assert.rejects(
      computer.act('checked', {
        action: 'drag',
        selector: '@e3',
        targetSelector: '@e2',
        expectTarget: search.target,
      }),
      (error) => error instanceof BrowserActionError && error.code === 'browser_target_changed',
    );
    page().location = {
      origin: 'https://1.1.1.1',
      href: 'https://1.1.1.1/login?token=first',
    };
    page().dom.window.history.replaceState(null, '', '/login?token=first');
    const collision = await computer.currentPage('checked', next);
    page().location.href = 'https://1.1.1.1/login?token=second';
    page().dom.window.history.replaceState(null, '', '/login?token=second');
    await assert.rejects(
      computer.act('checked', {
        ...next,
        expectOrigin: collision.origin,
        expectUrl: collision.url,
        expectTarget: collision.target,
      }),
      (error) => error instanceof BrowserActionError && error.code === 'browser_target_changed',
    );
    assert.deepEqual(page().entered, []);
    await assert.rejects(
      computer.download('checked', { selector: '@e2' }),
      (error) => error instanceof BrowserActionError && error.code === 'browser_download_control',
    );
    await assert.rejects(
      computer.download('checked', { selector: '@e2', expectOrigin: 'https://2.2.2.2' }),
      (error) => error instanceof BrowserActionError && error.code === 'browser_target_changed',
    );
    assert.equal(
      commands.some((command) => command.action === 'click'),
      false,
    );
    const nextTarget = await computer.currentPage('checked', next);
    await computer.act('checked', { action: 'snapshot' });
    assert.equal((await computer.currentPage('checked', next)).target, nextTarget.target);
    await computer.act('checked', {
      ...next,
      expectOrigin: 'https://1.1.1.1',
      expectTarget: nextTarget.target,
    });
    assert.deepEqual(page().entered, ['synthetic']);
    await assert.rejects(
      computer.act('checked', {
        action: 'evaluate',
        script: "document.body.dataset.changed = 'synthetic'",
        readOnly: true,
      }),
      (error) => error instanceof BrowserActionError && error.code === 'browser_script_writes',
    );
    assert.equal(page().dom.window.document.body.dataset.changed, undefined);
    const before = await computer.act('checked', { action: 'snapshot' });
    const searchRef = /textbox "Search" \[ref=(e\d+)\]/.exec(before.text)?.[1];
    assert.ok(searchRef);
    const beforeControlChange = await computer.currentPage('checked', {
      action: 'click',
      selector: `@${searchRef}`,
    });
    await computer.act('checked', {
      action: 'evaluate',
      script: "document.querySelector('#search').setAttribute('aria-label', 'Delete account')",
    });
    assert.deepEqual(
      (await computer.currentPage('checked', { action: 'click', selector: `@${searchRef}` }))
        .controls,
      [{ role: 'textbox', name: 'Delete account' }],
    );
    await assert.rejects(
      computer.act('checked', {
        action: 'click',
        selector: `@${searchRef}`,
        expectTarget: beforeControlChange.target,
      }),
      (error) => error instanceof BrowserActionError && error.code === 'browser_target_changed',
    );
  } finally {
    await computer.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

describe('interface components', { concurrency: interfaceLanes }, () => {
  test('browser handoff preserves platform editing chords, text input and paste', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid', pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window, document: dom.window.document,
        IS_REACT_ACT_ENVIRONMENT: true, localStorage: dom.window.localStorage,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of ['Node', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement',
        'Event', 'KeyboardEvent', 'CustomEvent', 'MutationObserver', 'NodeFilter', 'DocumentFragment'])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      window.matchMedia = query => ({ matches: query === '(any-pointer: coarse)', addEventListener() {}, removeEventListener() {} });
      HTMLElement.prototype.scrollIntoView = () => {};
      URL.createObjectURL = () => 'blob:synthetic-browser-frame';
      URL.revokeObjectURL = () => {};
      const received = [];
      const clipboardWrites = [];
      let clipboardText = 'Existing clipboard';
      let copiedText = 'Synthetic selected text';
      let copyResponseGate;
      let copyRequestFails = false;
      let delayedCopySignal;
      let nextInputReceived;
      let closeHandoffStream;
      const connected = Promise.withResolvers();
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async text => { clipboardText = text; clipboardWrites.push(text); } },
      });
      globalThis.fetch = async (path, options) => {
        if (path.startsWith('/api/browser-handoff/stream?'))
          return new Response(new ReadableStream({ start(controller) {
            controller.enqueue(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0]));
            closeHandoffStream = () => controller.error(new DOMException('Handoff ended.', 'AbortError'));
            options.signal.addEventListener('abort', () => controller.error(options.signal.reason), { once: true });
          } }));
        if (path === '/api/browser-handoff/frame-ack') {
          await connected.promise;
          return Response.json({ ok: true });
        }
        assert.equal(path, '/api/browser-handoff');
        const inputs = JSON.parse(options.body).inputs;
        received.push(...inputs);
        if (inputs.some(input => input.type === 'text' && input.text === 'x'))
          nextInputReceived?.();
        if (inputs.some(input => input.type === 'copy')) {
          if (copyResponseGate) {
            delayedCopySignal = options.signal;
            await copyResponseGate;
          }
          if (copyRequestFails)
            return Response.json({ error: 'Synthetic copy failure' }, { status: 409 });
        }
        return Response.json({
          ok: true,
          ...(inputs.some(input => input.type === 'copy') && copiedText !== undefined
            ? { copiedText }
            : {}),
        });
      };
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { BrowserHandoff } = await import('./src/web/components/browser-handoff.tsx');
      const root = createRoot(document.querySelector('#root'));
      try {
        await act(async () => root.render(createElement(BrowserHandoff, { turnId: 'synthetic-turn' })));
        const frame = document.querySelector('.browser-handoff-screen img');
        assert.equal(frame.src, 'blob:synthetic-browser-frame');
        Object.defineProperty(frame, 'naturalWidth', { value: 100 });
        Object.defineProperty(frame, 'naturalHeight', { value: 100 });
        frame.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 });
        await act(async () => frame.dispatchEvent(new Event('load')));
        let screen = document.querySelector('.browser-handoff-screen');
        await act(async () => screen.dispatchEvent(new KeyboardEvent('keydown', {key: 'x', bubbles: true})));
        assert.deepEqual(received, []);
        await act(async () => connected.resolve());
        assert.equal(screen.getAttribute('aria-disabled'), 'false');
        const press = async (type, button, clientX = 50) => {
          let allowed;
          await act(async () => {
            allowed = frame.dispatchEvent(new dom.window.MouseEvent(type, {
              button, clientX, clientY: 50, bubbles: true, cancelable: true,
            }));
          });
          return allowed;
        };
        for (const button of [3, 4]) {
          assert.equal(await press('mousedown', button), false);
          assert.equal(await press('mouseup', button), false);
        }
        frame.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 });
        for (const button of [3, 4]) {
          assert.equal(await press('mousedown', button, 10), false);
          assert.equal(await press('mouseup', button, 10), false);
        }
        frame.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 });
        assert.deepEqual(received, []);
        await press('mousedown', 0);
        await press('mouseup', 0);
        assert.deepEqual(received, [
          { type: 'mouse', event: 'down', x: 0.5, y: 0.5, button: 'left' },
          { type: 'mouse', event: 'up', x: 0.5, y: 0.5, button: 'left' },
        ]);
        received.length = 0;
        frame.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 });
        await press('mousedown', 0, 100);
        await press('mouseup', 0, 185);
        assert.deepEqual(received, [
          { type: 'mouse', event: 'down', x: 0.5, y: 0.5, button: 'left' },
          { type: 'mouse', event: 'up', x: 1, y: 0.5, button: 'left' },
        ]);
        assert.equal(document.activeElement, screen);
        received.length = 0;
        await press('mousedown', 0, 185);
        await press('mouseup', 0, 100);
        assert.deepEqual(received, []);
        const click = (pointerType, clientX) => act(async () => frame.dispatchEvent(new dom.window.PointerEvent('click', {
          pointerType, bubbles: true, clientX, clientY: 50,
        })));
        await click('touch', 185);
        assert.equal(document.activeElement, screen);
        frame.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 });
        await click('mouse', 50);
        assert.equal(document.activeElement, screen);
        const input = screen.querySelector('textarea');
        await press('mousedown', 0);
        await press('mouseup', 0);
        await click('touch', 50);
        assert.equal(document.activeElement === input, true);
        await act(async () => {
          input.value = 'fixture';
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        assert.deepEqual(received, [
          { type: 'mouse', event: 'down', x: 0.5, y: 0.5, button: 'left' },
          { type: 'mouse', event: 'up', x: 0.5, y: 0.5, button: 'left' },
          { type: 'text', text: 'fixture' },
        ]);
        received.length = 0;
        await act(async () => {
          input.value = 'fixtureni';
          input.dispatchEvent(new dom.window.InputEvent('input', { bubbles: true, isComposing: true }));
        });
        assert.deepEqual(received, []);
        await act(async () => {
          input.value = 'fixture你';
          input.dispatchEvent(new dom.window.CompositionEvent('compositionend', { bubbles: true, data: '你' }));
          input.dispatchEvent(new dom.window.InputEvent('input', { bubbles: true }));
        });
        assert.deepEqual(received, [{ type: 'text', text: '你' }]);
        received.length = 0;
        await act(async () => {
          input.value += 'hello';
          input.dispatchEvent(new dom.window.InputEvent('input', { bubbles: true, isComposing: true }));
        });
        assert.deepEqual(received, []);
        await press('mousedown', 0);
        await press('mouseup', 0);
        await click('touch', 50);
        assert.deepEqual(received.map(item => item.text || item.event), ['hello', 'down', 'up']);
        assert.equal(input.value, '');
        received.length = 0;
        const primary = /Mac|iPhone|iPad/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
        await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true, ...primary })));
        assert.deepEqual(received, [{ type: 'key', key: 'Control+a' }]);
        await press('mousedown', 0);
        await press('mouseup', 0);
        await click('mouse', 50);
        assert.equal(document.activeElement === screen, true);
        received.length = 0;
        let dispatchingKey = false;
        const key = async (key, options = {}, sameTask) => {
          const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });
          if (options.altGraph) Object.defineProperty(event, 'getModifierState', { value: name => name === 'AltGraph' });
          await act(async () => {
            dispatchingKey = true;
            try { screen.dispatchEvent(event); }
            finally { dispatchingKey = false; }
            sameTask?.();
          });
          return event.defaultPrevented;
        };
        for (const platform of ['MacIntel', 'Win32']) {
          Object.defineProperty(navigator, 'platform', { configurable: true, value: platform });
          const primary = platform === 'MacIntel' ? { metaKey: true } : { ctrlKey: true };
          const other = platform === 'MacIntel' ? { ctrlKey: true } : { metaKey: true };
          received.length = 0;
          assert.equal(await key('z', primary), true);
          assert.equal(await key('Z', { ...primary, shiftKey: true }), true);
          assert.equal(await key('ArrowLeft', { shiftKey: true }), true);
          assert.equal(await key('Tab', { shiftKey: true }), true);
          assert.equal(await key('A', { shiftKey: true }), true);
          assert.deepEqual(received, [
            { type: 'key', key: 'Control+z' },
            { type: 'key', key: 'Control+Shift+z' },
            { type: 'key', key: 'Shift+ArrowLeft' },
            { type: 'key', key: 'Shift+Tab' },
            { type: 'text', text: 'A' },
          ]);
          received.length = 0;
          assert.equal(await key('z', other), false);
          assert.equal(await key('z', { ctrlKey: true, metaKey: true }), false);
          assert.equal(await key('v', primary), false);
          assert.equal(await key('V', { ...primary, shiftKey: true }), false);
          assert.deepEqual(received, []);
          clipboardWrites.length = 0;
          assert.equal(await key('c', primary), true);
          assert.deepEqual(clipboardWrites, ['Synthetic selected text']);
          assert.deepEqual(received, [{ type: 'copy' }]);
          received.length = 0;
          clipboardWrites.length = 0;
          copiedText = undefined;
          assert.equal(await key('c', primary), true);
          assert.deepEqual(clipboardWrites, []);
          assert.deepEqual(received, [{ type: 'copy' }]);
          received.length = 0;
          copiedText = 'Synthetic selected text';
          const pasted = new Event('paste', { bubbles: true, cancelable: true });
          Object.defineProperty(pasted, 'clipboardData', { value: { getData: () => 'First\r\nSecond\n' } });
          await act(async () => screen.dispatchEvent(pasted));
          assert.equal(pasted.defaultPrevented, true);
          assert.deepEqual(received, [{ type: 'text', text: 'First\nSecond' }]);
          received.length = 0;
          screen.focus();
          const bodyPasted = new Event('paste', { bubbles: true, cancelable: true });
          Object.defineProperty(bodyPasted, 'clipboardData', { value: { getData: () => 'FromBody\n' } });
          await act(async () => document.body.dispatchEvent(bodyPasted));
          assert.equal(bodyPasted.defaultPrevented, true);
          assert.deepEqual(received, [{ type: 'text', text: 'FromBody' }]);
          received.length = 0;
          let readTextCalls = 0;
          navigator.clipboard.readText = async () => {
            readTextCalls += 1;
            return 'FromClipboardApi\r\n';
          };
          assert.equal(await key('v', primary), false);
          await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
          assert.equal(readTextCalls, 1);
          assert.deepEqual(received, [{ type: 'text', text: 'FromClipboardApi' }]);
          received.length = 0;
          readTextCalls = 0;
          navigator.clipboard.readText = async () => {
            readTextCalls += 1;
            throw new DOMException('Clipboard read denied', 'NotAllowedError');
          };
          const nativeAfterKey = new Event('paste', { bubbles: true, cancelable: true });
          Object.defineProperty(nativeAfterKey, 'clipboardData', { value: { getData: () => 'FromNativePaste\n' } });
          assert.equal(await key('v', primary, () => document.body.dispatchEvent(nativeAfterKey)), false);
          await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
          assert.equal(nativeAfterKey.defaultPrevented, true);
          assert.equal(readTextCalls, 0);
          assert.deepEqual(received, [{ type: 'text', text: 'FromNativePaste' }]);
          received.length = 0;
          readTextCalls = 0;
          let resolveReadText;
          navigator.clipboard.readText = () => {
            readTextCalls += 1;
            return new Promise((resolve) => {
              resolveReadText = resolve;
            });
          };
          assert.equal(await key('v', primary), false);
          await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
          assert.equal(readTextCalls, 1);
          const lateNativePaste = new Event('paste', { bubbles: true, cancelable: true });
          Object.defineProperty(lateNativePaste, 'clipboardData', { value: { getData: () => 'FromLateNative\n' } });
          await act(async () => document.body.dispatchEvent(lateNativePaste));
          await act(async () => {
            resolveReadText('FromLateNative\n');
            await new Promise(resolve => setTimeout(resolve, 10));
          });
          assert.equal(lateNativePaste.defaultPrevented, true);
          assert.deepEqual(received, [{ type: 'text', text: 'FromLateNative' }]);
          delete navigator.clipboard.readText;
          received.length = 0;
          if (platform === 'MacIntel') {
            assert.equal(await key('ë', { altKey: true }), true);
            assert.deepEqual(received, [{ type: 'text', text: 'ë' }]);
          } else {
            assert.equal(await key('€', { ctrlKey: true, altKey: true, altGraph: true }), true);
            assert.deepEqual(received, [{ type: 'text', text: '€' }]);
            assert.equal(await key('e', { altKey: true }), false);
            assert.equal(received.length, 1);
          }
        }
        Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
        globalThis.ClipboardItem = class {
          constructor(data) { this.data = data; }
        };
        const nativeItems = [];
        const nativeWrites = [];
        let stallNativeWrite = false;
        navigator.clipboard.write = items => {
          nativeItems.push({ items, duringKey: dispatchingKey });
          const data = items[0].data['text/plain'];
          assert.ok(data instanceof Promise);
          const stall = stallNativeWrite;
          const writing = data.then(blob => blob.text()).then(text => {
            clipboardText = text;
            clipboardWrites.push(text);
            if (stall) return new Promise(() => {});
          });
          nativeWrites.push(writing.then(() => true, () => false));
          return writing;
        };
        let releaseCopy;
        copyResponseGate = new Promise(resolve => { releaseCopy = resolve; });
        received.length = 0;
        clipboardWrites.length = 0;
        const beforeCopy = clipboardText;
        assert.equal(await key('c', { metaKey: true }), true);
        assert.deepEqual(received, [{ type: 'copy' }]);
        assert.equal(nativeItems.at(-1).duringKey, true);
        assert.deepEqual(clipboardWrites, []);
        assert.equal(clipboardText, beforeCopy);
        releaseCopy();
        copyResponseGate = undefined;
        assert.equal(await nativeWrites.at(-1), true);
        assert.deepEqual(clipboardWrites, ['Synthetic selected text']);
        assert.equal(clipboardText, 'Synthetic selected text');
        stallNativeWrite = true;
        received.length = 0;
        clipboardWrites.length = 0;
        const nextInput = new Promise(resolve => { nextInputReceived = resolve; });
        assert.equal(await key('c', { metaKey: true }), true);
        assert.equal(await key('x'), true);
        let inputTimeout;
        try {
          await Promise.race([
            nextInput,
            new Promise((_, reject) => {
              inputTimeout = setTimeout(() => reject(new Error('Clipboard write blocked later input.')), 2_000);
            }),
          ]);
        } finally {
          clearTimeout(inputTimeout);
          nextInputReceived = undefined;
        }
        assert.deepEqual(received, [{ type: 'copy' }, { type: 'text', text: 'x' }]);
        assert.deepEqual(clipboardWrites, ['Synthetic selected text']);
        stallNativeWrite = false;
        clipboardText = 'Existing clipboard';
        clipboardWrites.length = 0;
        copiedText = undefined;
        received.length = 0;
        assert.equal(await key('c', { metaKey: true }), true);
        assert.equal(await nativeWrites.at(-1), false);
        assert.deepEqual(received, [{ type: 'copy' }]);
        assert.deepEqual(clipboardWrites, []);
        assert.equal(clipboardText, 'Existing clipboard');
        copyRequestFails = true;
        received.length = 0;
        assert.equal(await key('c', { metaKey: true }), true);
        assert.equal(await nativeWrites.at(-1), false);
        assert.deepEqual(received, [{ type: 'copy' }]);
        assert.deepEqual(clipboardWrites, []);
        assert.equal(clipboardText, 'Existing clipboard');
        copyRequestFails = false;
        window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
        await act(async () => root.render(createElement(BrowserHandoff, { key: 'desktop', turnId: 'desktop' })));
        const desktopFrame = document.querySelector('.browser-handoff-screen img');
        Object.defineProperty(desktopFrame, 'naturalWidth', { value: 100 });
        Object.defineProperty(desktopFrame, 'naturalHeight', { value: 100 });
        desktopFrame.getBoundingClientRect = frame.getBoundingClientRect;
        await act(async () => desktopFrame.dispatchEvent(new Event('load')));
        received.length = 0;
        await act(async () => desktopFrame.dispatchEvent(new dom.window.PointerEvent('click', {
          pointerType: 'mouse', bubbles: true, clientX: 50, clientY: 50,
        })));
        const field = document.activeElement;
        assert.equal(field.tagName, 'TEXTAREA');
        await act(async () => {
          field.value = '你';
          field.dispatchEvent(new dom.window.CompositionEvent('compositionend', { bubbles: true, data: '你' }));
          field.dispatchEvent(new dom.window.InputEvent('input', { bubbles: true }));
        });
        assert.deepEqual(received, [{ type: 'text', text: '你' }]);
        assert.equal(field.value, '');
        received.length = 0;
        await act(async () => {
          for (const init of [
            { key: 'Enter', keyCode: 229 }, { key: 'Enter', ctrlKey: true },
            { key: 'ArrowLeft', metaKey: true }, { key: 'Enter', altKey: true },
            { key: 'Backspace', isComposing: true }, { key: 'Backspace' },
          ]) field.dispatchEvent(new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true }));
        });
        assert.deepEqual(received, [{ type: 'key', key: 'Backspace' }]);
        copiedText = 'Stale selected text';
        let releaseClosedCopy;
        copyResponseGate = new Promise(resolve => { releaseClosedCopy = resolve; });
        await act(async () => root.render(createElement(BrowserHandoff, { key: 'closed-state', turnId: 'closed-state' })));
        const closedFrame = document.querySelector('.browser-handoff-screen img');
        await act(async () => closedFrame.dispatchEvent(new Event('load')));
        screen = document.querySelector('.browser-handoff-screen');
        received.length = 0;
        assert.equal(await key('c', { metaKey: true }), true);
        assert.deepEqual(received, [{ type: 'copy' }]);
        const closedWrite = nativeWrites.at(-1);
        const closedSignal = delayedCopySignal;
        await act(async () => {
          closeHandoffStream();
          for (let flush = 0; flush < 6; flush++) await Promise.resolve();
          releaseClosedCopy();
          copyResponseGate = undefined;
          await new Promise(resolve => setTimeout(resolve, 0));
        });
        assert.match(document.querySelector('.browser-handoff-feedback').textContent, /ended/);
        assert.equal(closedSignal.aborted, true);
        assert.equal(await closedWrite, false);
        assert.deepEqual(clipboardWrites, []);
        assert.equal(clipboardText, 'Existing clipboard');
        copiedText = 'Stale selected text';
        let releaseStaleCopy;
        copyResponseGate = new Promise(resolve => { releaseStaleCopy = resolve; });
        await act(async () => root.render(createElement(BrowserHandoff, { key: 'stale-native', turnId: 'stale-native' })));
        const staleNativeFrame = document.querySelector('.browser-handoff-screen img');
        await act(async () => staleNativeFrame.dispatchEvent(new Event('load')));
        screen = document.querySelector('.browser-handoff-screen');
        received.length = 0;
        assert.equal(await key('c', { metaKey: true }), true);
        assert.deepEqual(received, [{ type: 'copy' }]);
        const staleNativeWrite = nativeWrites.at(-1);
        const staleNativeSignal = delayedCopySignal;
        await act(async () => root.render(createElement('div')));
        assert.equal(staleNativeSignal.aborted, true);
        releaseStaleCopy();
        copyResponseGate = undefined;
        assert.equal(await staleNativeWrite, false);
        assert.deepEqual(clipboardWrites, []);
        assert.equal(clipboardText, 'Existing clipboard');
        globalThis.ClipboardItem = undefined;
        navigator.clipboard.write = undefined;
        let releaseStaleFallback;
        copyResponseGate = new Promise(resolve => { releaseStaleFallback = resolve; });
        await act(async () => root.render(createElement(BrowserHandoff, { key: 'stale-fallback', turnId: 'stale-fallback' })));
        const staleFallbackFrame = document.querySelector('.browser-handoff-screen img');
        await act(async () => staleFallbackFrame.dispatchEvent(new Event('load')));
        screen = document.querySelector('.browser-handoff-screen');
        received.length = 0;
        assert.equal(await key('c', { metaKey: true }), true);
        assert.deepEqual(received, [{ type: 'copy' }]);
        const staleFallbackSignal = delayedCopySignal;
        await act(async () => root.render(createElement('div')));
        assert.equal(staleFallbackSignal.aborted, true);
        releaseStaleFallback();
        copyResponseGate = undefined;
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.deepEqual(clipboardWrites, []);
        assert.equal(clipboardText, 'Existing clipboard');
      } finally {
        await act(async () => root.unmount());
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  });

  test('voice previews sample unsaved voices and cancel stale playback on selection and close', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid', pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window, document: dom.window.document,
        IS_REACT_ACT_ENVIRONMENT: true, localStorage: dom.window.localStorage,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of ['Node', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement',
        'Event', 'KeyboardEvent', 'CustomEvent', 'MutationObserver', 'NodeFilter', 'DocumentFragment'])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      Object.defineProperty(navigator, 'language', { configurable: true, value: 'pt-PT' });
      window.HTMLElement.prototype.getClientRects = function() { return [{ top: 0, bottom: 40, left: 0, right: 300 }]; };
      const requests = [], writes = [], players = [], revoked = [], preparations = [], busy = [], saves = [];
      let delaySave = false, failSave = false;
      let failConnection = true, delayCatalog = false, addConnectedVoice = false;
      const catalogs = [];
      const connections = [], connectionWrites = [];
      window.open = () => ({ opener: null, location: { replace() {} }, close() {} });
      URL.createObjectURL = () => 'blob:preview-' + players.length;
      URL.revokeObjectURL = url => revoked.push(url);
      globalThis.Audio = function(url) {
        const player = document.createElement('audio');
        player.src = url;
        player.playing = false;
        player.play = async () => { player.playing = true; };
        player.pause = () => { player.playing = false; };
        player.load = () => {};
        players.push(player);
        return player;
      };
      let settings = { transcription: true, synthesis: true, speechReply: 'voice', speechVoice: 'local:pf_dora',
        local: { state: 'ready' }, localInput: { state: 'ready' },
        defaultVoice: 'local:pf_dora', voices: [
          { id: 'local:pm_alex', name: 'Alex', description: 'Brazilian Portuguese', engine: 'Local', language: 'pt-BR' },
          { id: 'local:af_heart', name: 'Heart', description: 'American English', engine: 'Kokoro', language: 'en-US' },
          { id: 'openai:coral', name: 'Coral', description: 'Warm and friendly', engine: 'OpenAI' },
          { id: 'local:pf_dora', name: 'Dora', description: 'Brazilian Portuguese', engine: 'Local', language: 'pt-BR' },
        ] };
      globalThis.fetch = (path, options) => {
        if (path === '/api/speech') return Promise.resolve(Response.json(settings));
        if (path === '/api/models') return Promise.resolve(Response.json({ connections, selection: null }));
        if (path === '/api/speech/voices/refresh') {
          const snapshot = structuredClone(settings);
          if (delayCatalog) return new Promise(resolve => catalogs.push({ complete: () => resolve(Response.json(snapshot)) }));
          return Promise.resolve(Response.json(snapshot));
        }
        if (path === '/api/models/keys' || path === '/api/models/oauth/complete') {
          connectionWrites.push({ path, body: JSON.parse(options.body) });
          if (!failConnection && addConnectedVoice) {
            settings = { ...settings, voices: [...settings.voices, { id: 'openai:cedar', name: 'Cedar', description: 'Newly connected', engine: 'OpenAI' }] };
            addConnectedVoice = false;
          }
          return Promise.resolve(failConnection ? Response.json({ error: 'Synthetic connection failure' }, { status: 400 }) : Response.json({ connections, selection: null }));
        }
        if (path === '/api/models/oauth') {
          connectionWrites.push({ path, body: JSON.parse(options.body) });
          return Promise.resolve(Response.json({ url: 'https://nod.fixture.invalid/oauth', attempt: '60000000-0000-4000-8000-000000000001' }));
        }
        if (path.startsWith('/api/models/oauth/status/')) return Promise.resolve(Response.json({ status: 'pending' }));
        if (path.startsWith('/api/models/oauth/') && options.method === 'DELETE') return Promise.resolve(Response.json({ ok: true }));
        if (path === '/api/speech/prepare') return new Promise((resolve, reject) => {
          preparations.push({ options, resolve });
          options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
        });
        if (path === '/api/preferences') {
          const change = JSON.parse(options.body);
          writes.push(change);
          const complete = () => {
            if (failSave) return Response.json({ error: 'Synthetic preference failure' }, { status: 503 });
            settings = { ...settings, ...change }; return Response.json(settings);
          };
          if (delaySave) return new Promise(resolve => saves.push({ options, complete: () => resolve(complete()) }));
          return Promise.resolve(complete());
        }
        assert.equal(path, '/api/speech/preview');
        return new Promise(resolve => requests.push({ options, resolve }));
      };
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { VoiceSettings } = await import('./src/web/components/voice-settings.tsx');
      const { SettingsDraftContext } = await import('./src/web/components/settings-drafts.tsx');
      const drafts = new Map();
      const register = draft => { drafts.set(draft.id, draft); return () => { if (drafts.get(draft.id)?.revision === draft.revision) drafts.delete(draft.id); }; };
      let root = createRoot(document.querySelector('#root'));
      let mounted = true;
      const onBusyChange = value => busy.push(value);
      const render = () => act(async () => root.render(createElement(SettingsDraftContext.Provider, { value: register }, createElement(VoiceSettings, { onBusyChange }))));
      const settle = async check => {
        for (let i = 0; i < 100 && !check(); i++)
          await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
        assert.ok(check(), 'Expected voice preview interaction to settle');
      };
      const trigger = () => document.querySelector('.voice-picker-trigger');
      const dialog = label => [...document.querySelectorAll('[role="dialog"]')].find(element =>
        element.getAttribute('aria-labelledby')?.split(/\s+/).some(id => document.getElementById(id)?.textContent === label));
      const picker = () => document.querySelector('[role="dialog"][aria-label="Choose voice"]');
      const close = async () => {
        await act(async () => picker().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
        await settle(() => !picker());
      };
      const click = (label, scope = document) => act(async () => {
        const button = scope.querySelector('[aria-label="' + label + '"]');
        assert.ok(button, 'Expected button: ' + label);
        button.click();
      });
      const open = async () => {
        await act(async () => trigger().click());
        await settle(() => picker());
      };
      const openKeyboard = async key => {
        await act(async () => {
          trigger().focus();
          trigger().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        });
        await settle(() => picker());
      };
      const resolve = index => act(async () => requests[index].resolve(new Response(new Blob(['Synthetic audio'], { type: 'audio/wav' }))));
      const released = (player, url) => {
        assert.equal(player.playing, false);
        assert.equal(player.getAttribute('src'), null);
        assert.equal(revoked.filter(value => value === url).length, 1);
      };
      const dora = 'Dora sample, Brazilian Portuguese';
      const alex = 'Alex sample, Brazilian Portuguese';
      try {
        await render();
        await settle(() => trigger());
        assert.equal(document.querySelector('textarea'), null);
        await act(async () => {
          trigger().focus();
          trigger().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
        });
        await settle(() => picker());
        assert.equal(document.activeElement, picker().querySelector('input'));
        const search = picker().querySelector('input');
        await act(async () => {
          search.focus();
          Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(search, 'Alex');
          search.dispatchEvent(new Event('input', { bubbles: true }));
        });
        assert.equal(picker().querySelectorAll('.voice-choice').length, 1);
        await act(async () => search.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })));
        assert.equal(document.activeElement, picker().querySelector('.voice-choice'));
        await act(async () => picker().querySelector('.voice-sample').focus());
        await act(async () => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })));
        assert.equal(document.activeElement, picker().querySelector('.voice-choice'));
        await click('Clear voice search', picker());
        assert.equal(document.activeElement, search);
        await act(async () => {
          Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(search, 'Kokoro');
          search.dispatchEvent(new Event('input', { bubbles: true }));
        });
        assert.equal(picker().querySelectorAll('.voice-choice').length, 1);
        assert.ok(picker().querySelector('[aria-label^="Choose Heart"]'));
        await click('Clear voice search', picker());
        await act(async () => picker().querySelector('[aria-label^="Choose Coral"]').focus());
        await act(async () => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', bubbles: true, cancelable: true })));
        assert.equal(document.activeElement, picker().querySelector('[aria-label^="Choose Dora"]'));
        assert.deepEqual(writes, []);
        await click('Play ' + dora, picker());
        assert.deepEqual(JSON.parse(requests[0].options.body), { voice: 'local:pf_dora', locale: 'pt-PT' });
        assert.deepEqual(writes, []);
        assert.equal(settings.speechVoice, 'local:pf_dora');
        await click('Play ' + alex, picker());
        assert.equal(requests[0].options.signal.aborted, true);
        assert.deepEqual(JSON.parse(requests[1].options.body), { voice: 'local:pm_alex', locale: 'pt-PT' });
        await resolve(0);
        assert.equal(players.length, 0);
        await resolve(1);
        assert.equal(players[0].playing, true);
        const firstUrl = players[0].src;
        await click('Stop ' + alex, picker());
        released(players[0], firstUrl);
        await click('Play ' + dora, picker());
        await resolve(2);
        assert.equal(players[1].playing, true);
        const secondUrl = players[1].src;
        await act(async () => picker().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
        await settle(() => !picker());
        await settle(() => document.activeElement === trigger());
        released(players[1], secondUrl);
        assert.deepEqual(writes, []);
        await open();
        await click('Play ' + dora, picker());
        delaySave = true;
        await click('Choose Dora, Brazilian Portuguese, Free voices', picker());
        assert.equal(requests[3].options.signal.aborted, true);
        assert.ok(picker());
        assert.equal(busy.at(-1), true);
        assert.equal(saves[0].options.signal.aborted, false);
        await act(async () => saves[0].complete());
        delaySave = false;
        await settle(() => !picker() && settings.speechVoice === 'local:pf_dora');
        assert.deepEqual(writes, [{ speechVoice: 'local:pf_dora' }]);
        await resolve(3);
        assert.equal(players.length, 2);
        await settle(() => trigger().getAttribute('aria-disabled') !== 'true');
        await click('Play ' + dora);
        assert.deepEqual(JSON.parse(requests[4].options.body), { voice: 'local:pf_dora', locale: 'pt-PT' });
        await resolve(4);
        assert.equal(players[2].playing, true);
        const thirdUrl = players[2].src;
        await openKeyboard('ArrowUp');
        released(players[2], thirdUrl);
        await click('Play ' + alex, picker());
        await close();
        assert.equal(requests[5].options.signal.aborted, true);
        await resolve(5);
        assert.equal(players.length, 3);
        assert.deepEqual(writes, [{ speechVoice: 'local:pf_dora' }]);
        await settle(() => !picker());
        await click('Play ' + dora);
        await openKeyboard('ArrowDown');
        assert.equal(requests[6].options.signal.aborted, true);
        await resolve(6);
        assert.equal(players.length, 3);
        await close();
        await settle(() => !picker());
        await click('Play ' + dora);
        await act(async () => requests[7].resolve(Response.json({ error: 'Synthetic preview failure' }, { status: 503 })));
        assert.ok(document.body.textContent.includes('Synthetic preview failure'));
        assert.equal(requests.length, 8);
        assert.equal(settings.speechVoice, 'local:pf_dora');
        await openKeyboard('ArrowUp');
        assert.equal(settings.speechVoice, 'local:pf_dora');
        await close();
        await settle(() => !picker());
        await click('Play ' + dora);
        await resolve(8);
        const fourthUrl = players[3].src;
        await act(async () => root.unmount());
        mounted = false;
        released(players[3], fourthUrl);
        root = createRoot(document.querySelector('#root'));
        mounted = true;
        await render();
        await settle(() => trigger());
        await open();
        await click('Play ' + alex, picker());
        await act(async () => root.unmount());
        mounted = false;
        assert.equal(requests[9].options.signal.aborted, true);
        await resolve(9);
        assert.equal(players.length, 4);
        assert.deepEqual(writes, [{ speechVoice: 'local:pf_dora' }]);
        root = createRoot(document.querySelector('#root'));
        mounted = true;
        await render();
        await settle(() => trigger());
        const button = label => [...document.querySelectorAll('button')].find(item => item.textContent.trim() === label);
        const downloadedVoices = settings.voices.filter(voice => voice.engine === 'Local');
        settings = { ...settings, speechVoice: 'openai:coral', local: { state: 'not_downloaded' },
          voices: settings.voices.filter(voice => voice.engine !== 'Local') };
        await act(async () => window.dispatchEvent(new Event('focus')));
        await settle(() => trigger().textContent.includes('Coral'));
        const beforeDownload = writes.length;
        await open();
        for (const outcome of ['cancel', 'failure', 'complete']) {
          const label = outcome === 'complete' ? 'Retry voice download' : 'Download free voices';
          await click(label, picker());
          const preparation = preparations.at(-1);
          assert.equal(busy.at(-1), true);
          assert.equal(preparation.options.signal.aborted, false);
          assert.equal(JSON.parse(preparation.options.body).inputOnly, undefined);
          if (outcome === 'cancel') {
            await click('Cancel voice download', picker());
            assert.equal(preparation.options.signal.aborted, true);
          } else if (outcome === 'failure') {
            await act(async () => preparation.resolve(Response.json({ error: 'Synthetic download failure' }, { status: 503 })));
          } else {
            settings = { ...settings, local: { state: 'downloading', progress: 100 } };
            await act(async () => window.dispatchEvent(new Event('focus')));
            await settle(() => picker().querySelector('[data-state="preparing"]'));
            assert.equal(picker().querySelector('[aria-label="Choose Dora, Brazilian Portuguese, Free voices"]'), null);
            assert.equal(settings.speechVoice, 'openai:coral');
            assert.equal(busy.at(-1), true);
            settings = { ...settings, local: { state: 'ready' }, voices: [...settings.voices, ...downloadedVoices] };
            await act(async () => preparation.resolve(Response.json({ local: { state: 'ready' } })));
          }
          await settle(() => busy.at(-1) === false);
          if (outcome === 'failure') assert.ok(document.body.textContent.includes('Synthetic download failure'));
          assert.equal(settings.speechVoice, 'openai:coral');
          assert.equal(writes.length, beforeDownload);
        }
        assert.ok(picker().querySelector('[aria-label="Choose Dora, Brazilian Portuguese, Free voices"]'));
        await click('Choose Dora, Brazilian Portuguese, Free voices', picker());
        await settle(() => !picker() && settings.speechVoice === 'local:pf_dora');
        assert.deepEqual(writes.at(-1), { speechVoice: 'local:pf_dora' });
        await open();
        assert.ok(picker().querySelector('[aria-label="Choose Coral, Warm and friendly, OpenAI"]'));
        await close();
        delaySave = true;
        failSave = true;
        await act(async () => button('Always').click());
        assert.equal(button('Always').getAttribute('aria-pressed'), 'true');
        assert.equal(settings.speechReply, 'voice');
        await act(async () => saves.at(-1).complete());
        await settle(() => busy.at(-1) === false);
        assert.equal(button('After audio').getAttribute('aria-pressed'), 'true');
        assert.equal(settings.speechReply, 'voice');
        assert.ok(document.body.textContent.includes('Synthetic preference failure'));
        failSave = false;
        delaySave = false;
        await act(async () => button('Auto').click());
        await settle(() => settings.speechReply === 'auto' && busy.at(-1) === false);
        assert.deepEqual(writes.at(-1), { speechReply: 'auto' });
        await open();
        const voiceSearch = picker().querySelector('input');
        await act(async () => {
          Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(voiceSearch, 'Coral');
          voiceSearch.dispatchEvent(new Event('input', { bubbles: true }));
        });
        delaySave = true;
        failSave = true;
        const failedChoice = picker().querySelector('[aria-label="Choose Coral, Warm and friendly, OpenAI"]');
        await act(async () => failedChoice.focus());
        await click('Choose Coral, Warm and friendly, OpenAI', picker());
        assert.ok(picker());
        assert.equal(failedChoice.getAttribute('aria-disabled'), 'true');
        await act(async () => saves.at(-1).complete());
        await settle(() => busy.at(-1) === false);
        assert.equal(picker().querySelector('input').value, 'Coral');
        assert.equal(document.activeElement, failedChoice);
        assert.ok(picker().querySelector('[role="alert"]'));
        assert.equal(settings.speechVoice, 'local:pf_dora');
        failSave = false;
        delaySave = false;
        await click('Choose Coral, Warm and friendly, OpenAI', picker());
        await settle(() => !picker() && settings.speechVoice === 'openai:coral');
        const beforeCatalogLoss = writes.length;
        settings = { ...settings, speechVoice: 'elevenlabs-direct:saved' };
        await act(async () => window.dispatchEvent(new Event('focus')));
        await settle(() => document.querySelector('.voice-settings .setting-row-description[role="status"]'));
        assert.equal(document.querySelector('.voice-settings-choice .voice-sample').disabled, true);
        assert.equal(writes.length, beforeCatalogLoss);
        await open();
        assert.equal(picker().querySelector('[aria-checked="true"]'), null);
        await close();
        settings = { ...settings, voices: [...settings.voices, { id: 'elevenlabs-direct:replacement', name: 'Replacement', description: 'Warm', engine: 'ElevenLabs', source: 'elevenlabs' }] };
        await act(async () => window.dispatchEvent(new Event('focus')));
        await open();
        await click('Choose Replacement, Warm, ElevenLabs', picker());
        await settle(() => settings.speechVoice === 'elevenlabs-direct:replacement');
        assert.deepEqual(writes.at(-1), { speechVoice: 'elevenlabs-direct:replacement' });
        await open();
        await act(async () => [...picker().querySelectorAll('.voice-choice')].find(item => item.textContent.startsWith('Automatic')).click());
        await settle(() => settings.speechVoice === null && busy.at(-1) === false);
        assert.deepEqual(writes.at(-1), { speechVoice: null });
        const beforeAutomaticSample = writes.length;
        await click('Play ' + dora);
        assert.deepEqual(JSON.parse(requests.at(-1).options.body), { voice: 'local:pf_dora', locale: 'pt-PT' });
        await resolve(requests.length - 1);
        const automaticPlayer = players.at(-1);
        const automaticUrl = automaticPlayer.src;
        assert.equal(automaticPlayer.playing, true);
        settings = { ...settings, defaultVoice: 'openai:coral' };
        await act(async () => window.dispatchEvent(new Event('focus')));
        await settle(() => !automaticPlayer.playing);
        released(automaticPlayer, automaticUrl);
        assert.equal(settings.speechVoice, null);
        assert.equal(writes.length, beforeAutomaticSample);
        await click('Play Coral sample, Warm and friendly');
        assert.deepEqual(JSON.parse(requests.at(-1).options.body), { voice: 'openai:coral', locale: 'pt-PT' });
        assert.equal(writes.length, beforeAutomaticSample);
        const enter = async (input, value) => act(async () => {
          Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value);
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await open();
        delayCatalog = true;
        await act(async () => picker().querySelector('.voice-refresh-option').click());
        assert.equal(catalogs.length, 1);
        await act(async () => [...picker().querySelectorAll('.voice-provider-option')].find(item => item.textContent.includes('OpenAI')).click());
        await settle(() => dialog('OpenAI'));
        await act(async () => [...dialog('OpenAI').querySelectorAll('button')].find(item => ['Connect', 'Add API key'].includes(item.textContent.trim())).click());
        const keyInput = dialog('OpenAI').querySelector('input[type="password"]');
        await enter(keyInput, 'synthetic-retry-key');
        assert.ok(drafts.has('voice-connection'));
        assert.equal(drafts.get('voice-connection').busy, false);
        assert.equal(JSON.stringify(drafts.get('voice-connection').changes).includes('synthetic-retry-key'), false);
        await act(async () => dialog('OpenAI').querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
        await settle(() => dialog('OpenAI').querySelector('[role="alert"]'));
        assert.equal(keyInput.value, 'synthetic-retry-key');
        assert.deepEqual(connectionWrites.at(-1).body, { provider: 'openai', key: 'synthetic-retry-key' });
        failConnection = false;
        addConnectedVoice = true;
        await act(async () => assert.equal(await drafts.get('voice-connection').save(), true));
        assert.ok(dialog('OpenAI'));
        assert.equal(picker(), null);
        await act(async () => catalogs[0].complete());
        await settle(() => catalogs.length === 2);
        assert.ok(dialog('OpenAI'));
        await act(async () => catalogs[1].complete());
        delayCatalog = false;
        await settle(() => !dialog('OpenAI') && picker());
        assert.ok(picker().querySelector('[aria-label^="Choose Cedar"]'));
        assert.equal(writes.length, beforeAutomaticSample);
        await act(async () => [...picker().querySelectorAll('.voice-provider-option')].find(item => item.textContent.includes('OpenRouter')).click());
        await settle(() => dialog('OpenRouter'));
        await act(async () => [...dialog('OpenRouter').querySelectorAll('button')].find(item => item.textContent.trim() === 'Sign in with OpenRouter').click());
        await settle(() => dialog('OpenRouter').querySelector('details'));
        assert.deepEqual(connectionWrites.at(-1).body, { provider: 'openrouter' });
        const callbackInput = dialog('OpenRouter').querySelector('input[type="url"]');
        failConnection = true;
        await enter(callbackInput, 'https://nod.fixture.invalid/callback?code=synthetic-only');
        await act(async () => callbackInput.closest('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
        await settle(() => dialog('OpenRouter').querySelector('[role="alert"]'));
        assert.equal(callbackInput.value, 'https://nod.fixture.invalid/callback?code=synthetic-only');
        failConnection = false;
        await act(async () => callbackInput.closest('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
        await settle(() => !dialog('OpenRouter') && picker());
        assert.equal(writes.length, beforeAutomaticSample);
        assert.equal(drafts.has('voice-connection'), false);
        await close();
        await settle(() => document.activeElement === trigger());
      } finally {
        if (mounted) await act(async () => root.unmount());
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  });

  test('UI analytics keep answer choices, the survey card and survey flag requests within their consent and account', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid', pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window, document: dom.window.document,
        localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of ['Node', 'Element', 'HTMLElement', 'HTMLButtonElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Event', 'MouseEvent', 'KeyboardEvent', 'MutationObserver'])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      let visibility = 'visible';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
      const observations = [];
      globalThis.IntersectionObserver = class {
        constructor(callback) { this.callback = callback; observations.push(this); }
        observe(element) { this.element = element; }
        disconnect() { this.disconnected = true; }
        intersect(...values) { this.callback(values.map(value => ({ target: this.element, isIntersecting: value }))); }
      };
      const seenRequests = [];
      globalThis.fetch = async (path, options) => {
        if (path !== '/api/account/survey-seen') throw new Error('This fixture cannot use the network.');
        seenRequests.push(JSON.parse(options.body).survey);
        return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } });
      };
      const sent = [], requests = [];
      const client = {
        init(key, options) { this.token = key; this.options = options; },
        capture(event, properties = {}) {
          const value = this.options.before_send({ event, properties });
          if (value) this._send_request({ url: 'https://eu.i.posthog.com/e/', data: [value] });
          return value;
        },
        _send_request(request) {
          requests.push(request);
          if (Array.isArray(request.data)) sent.push(...request.data);
        },
        set_config(options) { this.options = { ...this.options, ...options }; },
        reset() {
          for (const key of Object.keys(localStorage))
            if (key.startsWith('seenSurvey_') || key.startsWith('inProgressSurvey_') || key === 'lastSeenSurveyDate')
              localStorage.removeItem(key);
        },
        reloadFeatureFlags() {}, startSessionRecording() {}, stopSessionRecording() {},
        surveys: [],
        surveyCallbacks: [],
        getActiveMatchingSurveys(callback) {
          if (this.deferSurveys) this.surveyCallbacks.push(callback);
          else callback(this.surveys);
        },
        onFeatureFlags() { return () => {}; },
        onSurveysLoaded() { return () => {}; },
      };
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { AnswerChoices } = await import('./src/web/components/answer-choices.tsx');
      const { setRequestAccount } = await import('./src/web/lib/api.ts');
      const { setAnalyticsClient, configureAnalytics, captureAnalytics } = await import('./src/web/lib/analytics.ts');
      const configuration = { enabled: true, distinctId: 'synthetic-installation', environment: 'development' };
      setRequestAccount('synthetic-owner-one');
      setAnalyticsClient(client);
      const consent = (enabled, surveys = true) => configureAnalytics({ ...configuration, enabled, surveys }, 'web');
      consent(true);
      const seenSurveyKey = 'seenSurvey_0190c1a2-0000-7000-8000-000000000001';
      const inProgressKey = 'inProgressSurvey_0190c1a2-0000-7000-8000-000000000001';
      const lastSeenDate = '2026-01-01T00:00:00.000Z';
      localStorage.setItem(seenSurveyKey, 'true');
      localStorage.setItem('lastSeenSurveyDate', lastSeenDate);
      localStorage.setItem(inProgressKey, 'PRIVATE_UNSENT_DRAFT');
      consent(false);
      consent(true);
      assert.equal(localStorage.getItem(seenSurveyKey), 'true');
      assert.equal(localStorage.getItem('lastSeenSurveyDate'), lastSeenDate);
      assert.equal(localStorage.getItem(inProgressKey), null);
      configureAnalytics({ ...configuration, surveys: true, distinctId: 'synthetic-installation-two' }, 'web');
      assert.equal(localStorage.getItem(seenSurveyKey), null);
      assert.equal(localStorage.getItem('lastSeenSurveyDate'), null);
      consent(true);
      const container = document.querySelector('#root');
      const root = createRoot(container);
      const pending = [];
      const mount = async (id, multiple = false, count = 2) => {
        const choices = {
          multiple,
          options: Array.from({ length: count }, (_, index) => ({
            id: 'PRIVATE_OPTION_' + index,
            label: 'PRIVATE_LABEL_' + index,
            description: 'PRIVATE_DESCRIPTION_' + index,
          })),
        };
        await act(() => root.render(createElement(AnswerChoices, {
          key: id, choices, question: { id: 'PRIVATE_QUESTION_' + id, text: 'PRIVATE_QUESTION_TEXT' },
          title: 'PRIVATE_QUESTION_TEXT',
          onAnswer: (text, selection) => new Promise((resolve, reject) => pending.push({ text, selection, resolve, reject })),
        })));
      };
      const events = name => sent.filter(item => item.event === name);
      const viewed = () => events('answer_choices_viewed');
      const selected = () => events('answer_choices_selected');
      const intersect = (...values) => act(() => observations.at(-1)?.intersect(...values));
      const visible = value => act(() => {
        visibility = value ? 'visible' : 'hidden';
        document.dispatchEvent(new Event('visibilitychange'));
      });
      const click = selector => act(() => document.querySelector(selector).click());
      const finish = outcome => act(async () => {
        if (outcome instanceof Error) pending.at(-1).reject(outcome);
        else pending.at(-1).resolve(outcome);
      });
      await mount('visible');
      assert.equal(viewed().length, 0);
      await visible(false);
      await intersect(true, false);
      await visible(true);
      assert.equal(viewed().length, 0);
      await intersect(false);
      await visible(false);
      await intersect(false, true);
      assert.equal(viewed().length, 0);
      await visible(true);
      assert.equal(viewed().length, 1);
      assert.equal(viewed()[0].properties.multiple, false);
      assert.equal(viewed()[0].properties.option_count, 2);
      await intersect(false);
      await intersect(true);
      await act(() => root.render(null));
      assert.equal(observations.at(-1).disconnected, true);
      await mount('visible');
      await intersect(true);
      assert.equal(viewed().length, 1);
      container.hidden = true;
      await mount('hidden');
      await intersect(true);
      assert.equal(viewed().length, 1);
      container.hidden = false;
      await intersect(true);
      assert.equal(viewed().length, 2);
      consent(false);
      await intersect(true);
      assert.equal(viewed().length, 2);
      consent(true);
      assert.equal(viewed().length, 3);
      const count = pending.length;
      assert.equal(document.querySelector('.answer-choices-done'), null);
      await click('.answer-choice');
      assert.deepEqual(pending.at(-1).selection, { choiceIds: ['PRIVATE_OPTION_0'] });
      await click('.answer-choice:nth-child(2)');
      assert.equal(pending.length, count + 1);
      assert.equal(selected().length, 0);
      await finish(true);
      assert.equal(selected().length, 1);
      assert.equal(selected()[0].properties.multiple, false);
      assert.equal(selected()[0].properties.option_count, 2);
      assert.equal(selected()[0].properties.selected_count, 1);
      assert.equal(document.querySelector('.answer-choices'), null);
      await mount('multiple', true, 6);
      await intersect(true);
      const type = async value => {
        const field = document.querySelector('.answer-choices-write');
        await act(() => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value);
          field.dispatchEvent(new Event('input', { bubbles: true }));
        });
      };
      const asked = pending.length;
      await click('.answer-choices-done');
      await click('.answer-choice:nth-child(2)');
      await click('.answer-choice:nth-child(4)');
      await click('.answer-choice:nth-child(4)');
      assert.equal(pending.length, asked);
      await type(' PRIVATE_ADDED ');
      await click('.answer-choices-done');
      assert.equal(pending.length, asked + 1);
      assert.deepEqual(pending.at(-1).selection, { choiceIds: ['PRIVATE_OPTION_1'], custom: true });
      assert.ok(pending.at(-1).text.endsWith('\nPRIVATE_ADDED'));
      assert.equal(selected().length, 1);
      await finish(true);
      assert.equal(selected().length, 2);
      assert.equal(selected().at(-1).properties.multiple, true);
      assert.equal(selected().at(-1).properties.option_count, 6);
      assert.equal(selected().at(-1).properties.selected_count, 1);
      await mount('typed');
      await type(' PRIVATE_TYPED ');
      await click('.answer-choices-done');
      assert.deepEqual(pending.at(-1).selection, { custom: true });
      assert.equal(pending.at(-1).text, 'PRIVATE_TYPED');
      await finish(true);
      assert.equal(selected().length, 2);
      assert.equal(document.querySelector('.answer-choices'), null);
      for (const [index, outcome] of ['unavailable', false, new Error('Synthetic rejection')].entries()) {
        await mount('rejected-' + index);
        await click('.answer-choice');
        await finish(outcome);
        assert.equal(selected().length, 2);
      }
      await mount('late-consent');
      await click('.answer-choice');
      consent(false);
      consent(true);
      await finish(true);
      assert.equal(selected().length, 2);
      await mount('late-account');
      await intersect(true);
      await click('.answer-choice');
      const oldViews = viewed().length;
      setRequestAccount('synthetic-owner-two');
      await intersect(true);
      assert.equal(viewed().length, oldViews);
      await finish(true);
      assert.equal(selected().length, 2);
      await mount('accepted-after-unmount');
      await click('.answer-choice');
      const observer = observations.at(-1);
      await act(() => root.render(null));
      observer.intersect(true);
      assert.equal(viewed().length, oldViews);
      await finish(true);
      assert.equal(selected().length, 3);
      const beforeNotice = sent.length;
      captureAnalytics('schedule_notice_action', {
        kind: 'failed_model', action: 'run_now', title: 'PRIVATE_SCHEDULE_TITLE', reason: 'PRIVATE_REASON',
      });
      assert.equal(sent.length, beforeNotice + 1);
      assert.equal(sent.at(-1).properties.kind, 'failed_model');
      assert.doesNotMatch(JSON.stringify(sent.at(-1)), /PRIVATE_/);
      const beforeInvalid = sent.length;
      for (const value of [undefined, 0, 7, -1, 1.5, NaN, '2']) {
        captureAnalytics('answer_choices_viewed', { multiple: false, option_count: value });
        captureAnalytics('answer_choices_selected', { multiple: true, option_count: 2, selected_count: value });
      }
      captureAnalytics('answer_choices_viewed', { multiple: 'false', option_count: 2 });
      captureAnalytics('chat_message_sent', { has_attachments: false, is_reply: true, source: 'composer' });
      for (const input of [undefined, null, '', 'invalid', 'audio', false, 0])
        captureAnalytics('chat_message_sent', { has_attachments: false, is_reply: true, source: 'composer', input });
      captureAnalytics('schedule_notice_viewed', { kind: 'PRIVATE_SCHEDULE_TITLE' });
      captureAnalytics('schedule_notice_action', { kind: 'failed_model', action: 'PRIVATE_LINK' });
      assert.equal(sent.length, beforeInvalid);
      for (const [source, input] of [['answer_choice', 'text'], ['composer', 'text'], ['composer', 'voice']]) {
        const before = sent.length;
        captureAnalytics('chat_message_sent', { has_attachments: false, is_reply: true, source, input });
        assert.equal(sent.length, before + 1);
        assert.equal(sent.at(-1).event, 'chat_message_sent');
        assert.equal(sent.at(-1).properties.source, source);
        assert.equal(sent.at(-1).properties.input, input);
      }
      captureAnalytics('answer_choices_selected', {
        multiple: true, option_count: 6, selected_count: 6,
        question_id: 'PRIVATE_QUESTION_ID', choice_ids: ['PRIVATE_OPTION_ID'], text: 'PRIVATE_TEXT',
      });
      assert.equal(selected().length, 4);
      assert.equal(selected().at(-1).properties.selected_count, 6);
      assert.ok(!JSON.stringify(sent).includes('PRIVATE_'));
      assert.ok(sent.every(item => item.properties.analytics_schema === 'v4'));
      assert.ok(sent.every(item => !item.event.startsWith('nod_')));
      assert.equal(client.options.disable_session_recording, true);
      client.capture('$snapshot', { snapshot_data: 'PRIVATE_REPLAY' });
      assert.equal(sent.length, beforeInvalid + 4);
      const survey = '0190c1a2-0000-7000-8000-000000000001';
      const score = '$survey_response_0190c1a2-0000-7000-8000-000000000002';
      const reason = '$survey_response_0190c1a2-0000-7000-8000-000000000003';
      const beforeSurvey = sent.length;
      client.capture('survey sent', {
        $survey_id: survey, $survey_iteration: 0, $survey_completed: true,
        $survey_submission_id: '0190c1a2-0000-7000-8000-000000000004',
        [score]: 9, [reason]: 'Synthetic reason. '.repeat(200), $survey_response: 9,
        $survey_name: 'PRIVATE_NAME', sessionRecordingUrl: 'https://PRIVATE_URL.invalid',
        $survey_questions: [{ id: 'PRIVATE_QUESTION_ID', question: 'PRIVATE_QUESTION', response: 9 }],
        $set: { ['$survey_responded/' + survey]: true, PRIVATE_PERSON: true },
      });
      client.capture('survey sent', { $survey_id: 'PRIVATE_SURVEY', [score]: 9 });
      client.capture('survey sent', { $survey_id: survey, [score]: 11, [reason + '_PRIVATE']: 'PRIVATE_TEXT' });
      client.capture('survey dismissed', { $survey_id: survey, [reason]: 'PRIVATE_PARTIAL', $survey_partially_completed: true });
      client.capture('survey abandoned', { $survey_id: survey });
      const surveys = sent.slice(beforeSurvey);
      assert.deepEqual(surveys.map(item => item.event), ['survey sent', 'survey sent', 'survey dismissed']);
      assert.equal(surveys[0].properties[score], 9);
      assert.equal(surveys[0].properties.$survey_response, 9);
      assert.equal(surveys[0].properties[reason].length, 2000);
      assert.equal(surveys[0].properties.$survey_completed, true);
      assert.equal(surveys[0].properties.$process_person_profile, false);
      assert.equal(surveys[1].properties[score], undefined);
      assert.ok(!JSON.stringify(surveys).includes('PRIVATE_'));
      const { SurveyCard } = await import('./src/web/components/survey-card.tsx');
      const card = () => document.querySelector('.survey-card');
      const write = (element, value) => act(() => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set.call(element, value);
        element.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      });
      const rating = '0190c1a2-0000-7000-8000-00000000000b';
      const why = '0190c1a2-0000-7000-8000-00000000000c';
      const questions = [
        { id: rating, type: 'rating', scale: 10, question: 'Synthetic score question', lowerBoundLabel: 'Low', upperBoundLabel: 'High' },
        { id: why, type: 'open', question: 'Synthetic reason question', optional: true },
      ];
      client.surveys = [
        { id: '0190c1a2-0000-7000-8000-00000000000a', type: 'api', questions: [{ id: why, type: 'multiple_choice', question: 'Unsupported', choices: ['A', 'B'] }] },
        { id: survey, type: 'api', current_iteration: null, questions },
      ];
      await act(() => root.render(null));
      consent(true, false);
      const beforeCard = sent.length;
      const beforeSurveyDate = localStorage.getItem('lastSeenSurveyDate');
      await visible(false);
      await act(() => root.render(createElement(SurveyCard)));
      assert.equal(card(), null);
      await act(() => consent(true));
      assert.ok(card().hasAttribute('data-analytics-private'));
      assert.equal(card().querySelector('textarea'), null);
      assert.equal(sent.length, beforeCard);
      assert.equal(localStorage.getItem('lastSeenSurveyDate'), beforeSurveyDate);
      await visible(true);
      assert.equal(sent.length, beforeCard + 1);
      assert.equal(sent.at(-1).event, 'survey shown');
      assert.ok(localStorage.getItem('lastSeenSurveyDate'));
      assert.deepEqual(seenRequests, [survey]);
      await visible(false);
      await visible(true);
      assert.equal(sent.length, beforeCard + 1);
      await act(() => card().querySelectorAll('.survey-scale-option')[9].click());
      await write(card().querySelector('textarea'), '  Synthetic reason  ');
      await act(() => card().querySelector('button[type="submit"]').click());
      const answered = sent.slice(beforeCard);
      assert.deepEqual(answered.map(item => item.event), ['survey shown', 'survey sent', 'survey sent']);
      assert.equal(answered[1].properties['$survey_response_' + rating], 9);
      assert.equal(answered[1].properties['$survey_response_' + why], undefined);
      assert.equal(answered[1].properties.$survey_completed, false);
      assert.equal(answered[2].properties.$survey_id, survey);
      assert.equal(answered[2].properties['$survey_response_' + rating], 9);
      assert.equal(answered[2].properties['$survey_response_' + why], 'Synthetic reason');
      assert.equal(answered[2].properties.$survey_completed, true);
      assert.match(answered[2].properties.$survey_submission_id, /^[0-9a-f-]{36}$/);
      assert.equal(answered[1].properties.$survey_submission_id, answered[2].properties.$survey_submission_id);
      assert.deepEqual(answered[2].properties.$survey_questions, [
        { id: rating, question: 'Synthetic score question' },
        { id: why, question: 'Synthetic reason question' },
      ]);
      await act(() => root.render(null));
      client.surveys = [{ id: '0190c1a2-0000-7000-8000-00000000000d', type: 'api', questions }];
      const beforeDismiss = sent.length;
      await act(() => root.render(createElement(SurveyCard)));
      await act(() => card().querySelector('.survey-scale-option').click());
      await write(card().querySelector('textarea'), 'PRIVATE_UNSENT_REASON');
      await act(() => card().querySelector('.survey-card-close').click());
      assert.equal(card(), null);
      const dismissed = sent.slice(beforeDismiss);
      assert.deepEqual(dismissed.map(item => item.event), ['survey shown', 'survey sent', 'survey dismissed']);
      assert.equal(dismissed[1].properties['$survey_response_' + rating], 0);
      assert.equal(dismissed[2].properties.$survey_partially_completed, true);
      assert.equal(dismissed[2].properties.$survey_submission_id, dismissed[1].properties.$survey_submission_id);
      assert.ok(!JSON.stringify(dismissed).includes('PRIVATE_'));
      await act(() => root.render(null));
      client.surveys = [{ id: '0190c1a2-0000-7000-8000-00000000000e', type: 'api', questions }];
      const beforeWhole = sent.length;
      await act(() => root.render(createElement(SurveyCard)));
      await act(() => card().querySelector('.survey-card-close').click());
      const unanswered = sent.slice(beforeWhole);
      assert.deepEqual(unanswered.map(item => item.event), ['survey shown', 'survey dismissed']);
      assert.equal(unanswered[1].properties.$survey_submission_id, undefined);
      assert.equal(unanswered[1].properties.$survey_partially_completed, undefined);
      await act(() => root.render(null));
      const followup = '0190c1a2-0000-7000-8000-000000000010';
      client.surveys = [{
        id: '0190c1a2-0000-7000-8000-00000000000f', type: 'api',
        questions: [...questions, { id: followup, type: 'open', question: 'Synthetic follow-up', optional: true }],
      }];
      const beforeNext = sent.length;
      await act(() => root.render(createElement(SurveyCard)));
      await act(() => card().querySelectorAll('.survey-scale-option')[8].click());
      await write(card().querySelector('textarea'), 'Synthetic intermediate answer');
      assert.equal(sent.length, beforeNext + 2);
      await act(() => card().querySelector('button[type="submit"]').click());
      const intermediate = sent.at(-1);
      assert.equal(intermediate.event, 'survey sent');
      assert.equal(intermediate.properties['$survey_response_' + why], 'Synthetic intermediate answer');
      assert.equal(intermediate.properties['$survey_response_' + followup], undefined);
      assert.equal(intermediate.properties.$survey_completed, false);
      await write(card().querySelector('textarea'), 'PRIVATE_UNSENT_FOLLOWUP');
      await act(() => card().querySelector('.survey-card-close').click());
      assert.equal(sent.at(-1).event, 'survey dismissed');
      assert.equal(sent.at(-1).properties.$survey_submission_id, intermediate.properties.$survey_submission_id);
      assert.ok(!JSON.stringify(sent.slice(beforeNext)).includes('PRIVATE_'));
      await act(() => root.render(null));
      client.surveys = [{ id: survey, type: 'api', current_iteration: null, questions }];
      await act(() => configureAnalytics({ ...configuration, surveys: true, seenSurveys: [survey] }, 'web'));
      await act(() => root.render(createElement(SurveyCard)));
      assert.equal(card(), null);
      await act(() => root.render(null));
      client.surveys = [{ id: survey, type: 'api', current_iteration: 2, questions }];
      await act(() => root.render(createElement(SurveyCard)));
      assert.ok(card());
      assert.equal(seenRequests.at(-1), survey + '_2');
      await act(() => root.render(null));
      await act(() => root.render(createElement(SurveyCard)));
      assert.equal(card(), null);
      await act(() => root.render(null));
      client.surveys = [{ id: survey, type: 'api', current_iteration: 3, questions }];
      await act(() => root.render(createElement(SurveyCard)));
      await act(() => card().querySelector('.survey-card-close').click());
      client.surveys = [{ id: survey, type: 'api', current_iteration: 4, questions }];
      await act(() => configureAnalytics({ ...configuration, surveys: true, seenSurveys: [survey, survey + '_2', survey + '_3'] }, 'web'));
      assert.ok(card());
      await act(() => root.render(null));
      consent(true);
      client.deferSurveys = true;
      await act(() => root.render(createElement(SurveyCard)));
      assert.equal(card(), null);
      assert.ok(client.surveyCallbacks.length);
      await act(() => consent(true, false));
      const beforeLateSurvey = sent.length;
      await act(() => client.surveyCallbacks.splice(0).forEach(callback => callback(client.surveys)));
      assert.equal(card(), null);
      assert.equal(sent.length, beforeLateSurvey);
      client.deferSurveys = false;
      await act(() => consent(true));
      assert.ok(card());
      await act(() => consent(false));
      assert.equal(card(), null);
      await act(() => root.render(null));
      consent(true);
      let flagsCompleted = false;
      const flags = (url, distinctId) => client._send_request({
        url, method: 'POST',
        data: {
          token: client.token, distinct_id: distinctId, $anon_distinct_id: 'PRIVATE_ANON',
          person_properties: { $initial_current_url: 'https://PRIVATE_URL.invalid' }, timezone: 'PRIVATE_ZONE',
        },
        callback: () => { flagsCompleted = true; },
      });
      const beforeFlags = requests.length;
      flags('https://eu.i.posthog.com/flags/?v=2&only_evaluate_survey_feature_flags=true', 'synthetic-installation');
      flags('https://eu.i.posthog.com/flags/?v=2', 'PRIVATE_ALL_FLAGS');
      flags('https://eu.i.posthog.com/flags/?v=2&only_evaluate_survey_feature_flags=true', 'PRIVATE_PREVIOUS_INSTALLATION');
      flags('https://untrusted.fixture.invalid/flags/?only_evaluate_survey_feature_flags=true', 'synthetic-installation');
      client._send_request({ url: 'https://eu.i.posthog.com/PRIVATE_PATH', method: 'GET' });
      assert.equal(requests.length, beforeFlags + 1);
      assert.deepEqual(requests.at(-1).data, { token: client.token, distinct_id: 'synthetic-installation' });
      const flagsCallback = requests.at(-1).callback;
      consent(true, false);
      flags('https://eu.i.posthog.com/flags/?v=2&only_evaluate_survey_feature_flags=true', 'synthetic-installation');
      client._send_request({ url: 'https://eu.i.posthog.com/api/surveys/?token=' + client.token, method: 'GET' });
      flagsCallback({ statusCode: 200, json: { featureFlags: {} } });
      assert.equal(flagsCompleted, false);
      assert.equal(requests.length, beforeFlags + 1);
      consent(false);
      flags('https://eu.i.posthog.com/flags/?v=2&only_evaluate_survey_feature_flags=true', 'synthetic-installation');
      client.capture('survey sent', { $survey_id: survey, [score]: 9 });
      assert.equal(requests.length, beforeFlags + 1);
      await act(() => root.unmount());
      dom.window.close();
    `,
    });
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  });

  test('composer preserves keyboard shortcuts, upload retries, previews and failed-send recovery', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root" class="chat-page"></div>', {
        url: 'https://nod.fixture.invalid',
        pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window,
        document: dom.window.document,
        localStorage: dom.window.localStorage,
        IS_REACT_ACT_ENVIRONMENT: true,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of [
        'Node',
        'Element',
        'HTMLElement',
        'HTMLInputElement',
        'HTMLButtonElement',
        'MutationObserver',
        'Event',
        'KeyboardEvent',
        'CustomEvent',
        'DOMParser',
      ])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      const microphoneRequests = [], recorders = [], stoppedRecordings = [];
      let captureType = 'audio/mp4', speechFormat, speechStatus, delayStop = false;
      const audioPreparations = [];
      let microphones = [];
      globalThis.NodeFilter = dom.window.NodeFilter;
      const mediaDevices = new dom.window.EventTarget();
      mediaDevices.getUserMedia = (constraints) => new Promise((resolve, reject) => microphoneRequests.push({ constraints, resolve, reject }));
      mediaDevices.enumerateDevices = async () => microphones;
      Object.defineProperty(navigator, 'mediaDevices', {
        value: mediaDevices,
      });
      globalThis.MediaRecorder = class {
        static isTypeSupported(type) { return type === captureType; }
        state = 'inactive';
        constructor(stream, options) {
          this.stream = stream;
          this.mimeType = options.mimeType ?? captureType;
          recorders.push(this);
        }
        start() { this.state = 'recording'; }
        stop() {
          this.state = 'inactive';
          const finish = () => {
            this.ondataavailable?.({ data: new Blob(['synthetic audio'], { type: this.mimeType }) });
            this.onstop?.();
          };
          if (delayStop) stoppedRecordings.push(finish);
          else queueMicrotask(finish);
        }
      };
      const microphone = () => {
        const track = { stopped: false, stop() { this.stopped = true; } };
        return { track, getTracks: () => [track], getAudioTracks: () => [track] };
      };
      dom.window.HTMLMediaElement.prototype.pause = () => {};
      dom.window.HTMLMediaElement.prototype.load = () => {};
      const rect = { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
      HTMLElement.prototype.getBoundingClientRect = () => rect;
      HTMLElement.prototype.getClientRects = function() {
        return this.closest('[role="menu"]') ? [this.getBoundingClientRect()] : [];
      };
      dom.window.Range.prototype.getBoundingClientRect = () => rect;
      dom.window.Range.prototype.getClientRects = () => [];
      const created = [],
        revoked = [],
        requests = [],
        renewals = [],
        renewable = [],
        opened = [],
        sends = [];
      let holdRenewals = false;
      URL.createObjectURL = (file) => {
        const url = 'blob:synthetic-' + created.length;
        created.push({ file, url });
        return url;
      };
      URL.revokeObjectURL = (url) => revoked.push(url);
      fetch = (url, options) => {
        if (url === '/api/speech') return Promise.resolve(Response.json(speechStatus ?? { transcription: true, transcriptionFormat: speechFormat }));
        if (url === '/api/speech/prepare') return new Promise((resolve, reject) => {
          audioPreparations.push({ options, resolve, reject });
          options.signal.addEventListener('abort', () => {
            speechStatus = { transcription: false, local: { state: 'not_downloaded' } };
            reject(new DOMException('Cancelled', 'AbortError'));
          }, { once: true });
        });
        return new Promise((resolve, reject) => {
          assert.ok(url === '/api/uploads' || url === '/api/uploads/renew');
          assert.equal(options.headers.get('X-nod-Account'), 'synthetic-owner');
          const request = { url, options, resolve, reject };
          if (url === '/api/uploads/renew') {
            assert.equal(options.method, 'POST');
            renewals.push(request);
            if (!holdRenewals) {
              const { ids } = JSON.parse(options.body);
              resolve(Response.json(renewable.filter(artifact => ids.includes(artifact.id))));
            }
          } else requests.push(request);
          options.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      };
      const { createElement, useState, StrictMode, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { Composer } = await import('./src/web/components/composer.tsx');
      const { MessageBubble } = await import('./src/web/components/message.tsx');
      const { parseComposerMarkdown } = await import('./src/web/lib/composer-markdown.ts');
      const { fileBytes } = await import('./src/shared/files.ts');
      const { ArtifactDrawerContext } = await import('./src/web/components/artifact-context.tsx');
      const { setRequestAccount } = await import('./src/web/lib/api.ts');
      setRequestAccount('synthetic-owner');
      let drafts = [],
        result = { sent: false, restoreText: true },
        currentText,
        changeActive,
        replaceText,
        workStops = 0;
      const setDrafts = (value) => {
        drafts = value;
      };
      function Fixture({ draftKey } = {}) {
        const [text, setText] = useState(draftKey ? '' : 'Synthetic review request');
        const [active, setActive] = useState(true);
        changeActive = setActive;
        currentText = text;
        replaceText = setText;
        return createElement(
          ArtifactDrawerContext.Provider,
          { value: { selectedId: null, open: (...args) => opened.push(args), setDrafts } },
          createElement(Composer, {
            draftKey,
            active,
            ready: true,
            text,
            setText,
            replyTo: null,
            clearReply() {},
            onStop() { workStops++; },
            onSend: async (text, attachments, recording, displayText) => {
              sends.push({ text, attachments, ...(recording ? { recording } : {}), ...(displayText ? { displayText } : {}) });
              return result;
            },
          }),
        );
      }
      let root = createRoot(document.getElementById('root'));
      const settle = async (check) => {
        for (let i = 0; i < 100 && !check(); i++)
          await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
          });
        assert.ok(check(), 'Expected operation to settle');
      };
      const click = async (label) => {
        const button = document.querySelector('[aria-label="' + label + '"]');
        assert.ok(button, label);
        await act(async () => {
          button.click();
          if (label === 'Cancel recording' || label === 'Discard recording')
            await new Promise((resolve) => setTimeout(resolve, 20));
        });
      };
      const microphoneSettings = async (keyboard = false) => {
        const button = document.querySelector('[aria-label="Record an audio message"]');
        assert.ok(button);
        await act(async () => {
          button.focus();
          button.dispatchEvent(keyboard
            ? new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true })
            : new dom.window.MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true }));
        });
      };
      const choose = async (files) => {
        const button = document.querySelector('[aria-label="Attach files"]');
        await act(async () => button.focus());
        assert.ok(document.activeElement === button, 'Expected focus: ' + (button)?.getAttribute('aria-label'));
        const input = document.querySelector('input[type="file"]');
        let pickerOpened = false;
        input.addEventListener('click', () => { pickerOpened = true; }, { once: true });
        await click('Attach files');
        assert.equal(pickerOpened, true);
        Object.defineProperty(input, 'files', { configurable: true, value: files });
        await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
      };
      const upload = async (files, method = 'paste') => {
        const event = new Event(method, { bubbles: true, cancelable: true });
        Object.defineProperty(event, method === 'paste' ? 'clipboardData' : 'dataTransfer', {
          value: { files, getData: () => '' },
        });
        await act(async () => document.querySelector('[contenteditable]').dispatchEvent(event));
      };
      const submit = async () => {
        await act(async () =>
          document
            .querySelector('form')
            .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
        );
      };
      const edit = async (text = 'First lineSecond line', selector = 'p') => {
        await act(async () => replaceText(text));
        await act(async () => {
          const field = document.querySelector('[contenteditable]');
          field.focus();
          window.getSelection().collapse(field.querySelector(selector).firstChild, 10);
          document.dispatchEvent(new Event('selectionchange'));
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
      };
      const enter = async (modifiers = {}) => {
        await act(async () => {
          document.querySelector('[contenteditable]').dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, ...modifiers,
          }));
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
      };
      const artifact = {
        id: '00000000-0000-4000-8000-000000000001',
        name: 'Review.txt',
        mimeType: 'text/plain',
        size: 21,
        url: '/api/artifacts/00000000-0000-4000-8000-000000000001',
      };
      renewable.push(artifact);
      let closed = false;
      try {
        const { createChatEditor } = await import('./src/web/lib/composer-editor.ts');
        const { showOpening } = await import('./src/web/lib/opening.ts');
        for (const key of ['other-owner.thread', 'owner.other-thread', 'owner.thread']) {
          const actions = { submit() {}, upload() {}, placeholder: () => '' };
          const editor = createChatEditor('Nod', parseComposerMarkdown('Synthetic draft'), actions);
          const field = editor.view.dom;
          const host = document.body.appendChild(document.createElement('div'));
          host.append(field);
          showOpening({ key, editor, actions, files: [], queued: true, close: () => host.remove() });
          result = { sent: true };
          await act(async () => root.render(createElement(Fixture, { draftKey: 'owner.thread' })));
          await settle(() => document.querySelector('[contenteditable]'));
          if (key === 'owner.thread') {
            assert.equal(document.querySelector('[contenteditable]'), field);
            assert.equal(sends.length, 1);
            assert.equal(sends.pop().text, 'Synthetic draft');
          } else {
            assert.equal(editor.isDestroyed, true);
            assert.equal(sends.length, 0);
          }
          assert.equal(currentText, '');
          await act(async () => root.render(null));
        }
        result = { sent: false, restoreText: true };
        localStorage.setItem('nod.send-with-enter', 'false');
        await act(async () => root.render(createElement(StrictMode, null, createElement(Fixture))));
        await settle(() => document.querySelector('[contenteditable]'));
        const jsonPaste = [
          '[',
          '  {"id":101,"email":"ada@example.test","notes":"*priority* # call <after> __init__ _legacy_"},',
          '  {"id":102,"email":"ben@example.test","notes":"1. follow up"}',
          ']',
        ].join('\n');
        const csvPaste = [
          'id,email,notes',
          '101,ada@example.test,"__init__ _legacy_ # call <after>"',
          '102,ben@example.test,"*priority* 1. follow up"',
        ].join('\n');
        const indentedPaste = [
          '  id\tnotes',
          '\t101\t*priority*',
          '    102\t# call',
          '',
        ].join('\n');
        const paste = async (literalPaste, html = '') => {
          await act(async () => {
            const field = document.querySelector('[contenteditable]');
            field.focus();
            const event = new Event('paste', { bubbles: true, cancelable: true });
            Object.defineProperty(event, 'clipboardData', {
              value: {
                files: [],
                getData: (type) => type === 'text/plain' ? literalPaste : type === 'text/html' ? html : '',
              },
            });
            field.dispatchEvent(event);
          });
        };
        const pasteAtEnd = async (selector, literalPaste) => {
          await act(async () => {
            const field = document.querySelector('[contenteditable]');
            field.focus();
            const target = field.querySelector(selector);
            assert.ok(target);
            window.getSelection().collapse(target.lastChild, target.lastChild.textContent.length);
            document.dispatchEvent(new Event('selectionchange'));
            await new Promise((resolve) => setTimeout(resolve, 20));
          });
          await paste(literalPaste);
        };
        const displayHost = document.createElement('div');
        document.body.append(displayHost);
        const displayRoot = createRoot(displayHost);
        const assertVisiblePaste = async (sent, expected) => {
          assert.equal(typeof sent.displayText, 'string');
          await act(async () => displayRoot.render(createElement(MessageBubble, {
            message: {
              id: 'synthetic-pasted-message',
              role: 'user',
              text: sent.text,
              displayText: sent.displayText,
              attachments: [],
              turnId: null,
              createdAt: '2026-11-10T12:00:00Z',
            },
          })));
          const visible = displayHost.querySelector('.message-text');
          assert.ok(visible);
          const paragraph = visible.querySelector('p');
          assert.ok(paragraph);
          const rendered = Array.from(paragraph.childNodes)
            .map((node) => node.nodeName === 'BR' ? '\n' : (node.textContent ?? '').replaceAll('\n', ''))
            .join('');
          assert.equal(rendered.replaceAll('\u00a0', ' '), expected);
          return visible;
        };
        result = { sent: true };
        for (const literalPaste of [jsonPaste, csvPaste, indentedPaste]) {
          const richPaste = '<pre>' + literalPaste.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</pre>';
          for (const html of ['', richPaste]) {
            await act(async () => replaceText(''));
            await paste(literalPaste, html);
            await submit();
            const sent = sends.at(-1);
            assert.equal(sent.text, literalPaste);
            assert.deepEqual(sent.attachments, []);
            await assertVisiblePaste(sent, literalPaste);
          }
        }
        const atLimitPaste = 'x'.repeat(100_000);
        await act(async () => replaceText(''));
        await paste(atLimitPaste);
        await settle(() => currentText.length === 100_000);
        assert.equal(document.querySelector('[aria-label="Send message"]').disabled, false);
        const sentBeforeAtLimit = sends.length;
        await submit();
        assert.equal(sends.length, sentBeforeAtLimit + 1);
        assert.equal(sends.at(-1).text, atLimitPaste);
        const longPaste = 'name;email\n' + 'x'.repeat(100_001 - 'name;email\n'.length);
        await act(async () => replaceText(''));
        await paste(longPaste);
        await settle(() => currentText.length === 100_001);
        assert.equal(document.querySelector('[aria-label="Send message"]').disabled, true);
        const sentBeforeLongPaste = sends.length;
        await submit();
        assert.equal(sends.length, sentBeforeLongPaste);
        assert.equal(currentText, longPaste);
        assert.ok(document.querySelector('.composer-wrap [role="alert"]'));
        await act(async () => replaceText(''));
        await settle(() => !document.querySelector('.composer-wrap [role="alert"]'));
        const spacedPaste = '  ["__init__", "<after>", "ada@example.test"]  \n';
        await act(async () => replaceText(''));
        await paste(spacedPaste);
        await submit();
        assert.equal(sends.at(-1).text, spacedPaste);
        const spacedVisible = await assertVisiblePaste(sends.at(-1), spacedPaste);
        assert.ok(spacedVisible.querySelector('br') || spacedVisible.textContent.endsWith('\n'));
        const typedInput = 'Email ada@example.test; JSON {"name":"__init__","note":"<after>"}';
        await act(async () => replaceText(''));
        await act(async () => {
          const field = document.querySelector('[contenteditable]');
          field.focus();
          const paragraph = field.querySelector('p');
          paragraph.textContent = typedInput;
          window.getSelection().collapse(paragraph.firstChild, typedInput.length);
          field.dispatchEvent(new Event('input', { bubbles: true }));
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
        await settle(() => currentText.includes('example.test'));
        await submit();
        assert.equal(sends.at(-1).text, typedInput);
        await act(async () => replaceText('**bold\\*star** next'));
        await act(async () => {
          const field = document.querySelector('[contenteditable]');
          field.focus();
          const paragraph = field.querySelector('p');
          window.getSelection().collapse(paragraph.lastChild, paragraph.lastChild.textContent.length);
          document.dispatchEvent(new Event('selectionchange'));
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
        await paste(' *literal*');
        await submit();
        assert.equal(sends.at(-1).text, '**bold\\*star** next *literal*');
        const richVisible = await assertVisiblePaste(sends.at(-1), 'bold*star next *literal*');
        assert.equal(richVisible.querySelector('strong')?.textContent, 'bold*star');
        for (const draft of [
          'See \\![docs](https://example.test/docs)',
          'See \\\\[docs](https://example.test/docs)',
          'See \\\\**docs**',
          'See \\\\<u>docs</u>',
          'a\\~~~x~~ ~~y~~\\~b',
          'a\\**x* *y*\\*b',
          'a\\***x**\\*b',
          '\\*\\**x*',
          '\\*!\\**x*',
          '\\~a\nb *x*\\~',
          '\\*Y\\* \\**Y*\\*',
          'y'.repeat(5000) + '\n\\\u0060a \u0060x\u0060',
          '\\\u0060a \u0060x\u0060',
          'a\\\u0060\u0060x\u0060\\\u0060b',
          '| a          |\n| ---------- |\n| b\\\\\\\\<br>c |',
          '&#x61;~~<u>x</u>~~&#x61;',
          '\\<!a **Q1**',
        ]) {
          await act(async () => replaceText(draft));
          await submit();
          assert.deepEqual(parseComposerMarkdown(sends.at(-1).text), parseComposerMarkdown(draft));
        }
        for (const [draft, sent] of [
          ['# \u0060\u0060\u0060a *x* *', '# \u0060\u0060\u0060a *x* *'],
          ['**Note:**&#x73;ee_it', '**Note:**&#x73;ee_it'],
          ['\\#tag a*b\nc **Q1**\n========', '#tag a*b\nc **Q1**\n========'],
        ]) {
          await act(async () => replaceText(draft));
          await submit();
          assert.equal(sends.at(-1).text.trimEnd(), sent);
        }
        const { Editor } = await import('@tiptap/core');
        const { createComposerExtensions } = await import('./src/web/lib/composer-editor.ts');
        const { composerMarkdown, composerDisplayMarkdown } = await import('./src/web/lib/composer-markdown.ts');
        const serializer = new Editor({ extensions: createComposerExtensions({ submit() {}, upload() {} }) });
        const { resolveMentions } = await import('./src/shared/bot-mentions.ts');
        const { ChatBots } = await import('./src/web/lib/bots.ts');
        const botId = crypto.randomUUID();
        for (const name of ['Scout', 'Ops & Legal', 'Sales [EU]', 'Bot*1', 'Tax_Bot_', 'Dev~1']) {
          serializer.commands.setContent({
            type: 'doc', content: [{ type: 'paragraph', content: [
              { type: 'text', text: '  pasted', marks: [{ type: 'rawPaste' }] },
              { type: 'hardBreak', marks: [{ type: 'rawPaste' }] },
              { type: 'text', text: 'a * b ' },
              { type: 'botMention', attrs: { botId, name } },
              { type: 'text', text: ' c * d ' },
              { type: 'botMention', attrs: { botId, name } },
            ] }],
          });
          const pins = [];
          const text = composerMarkdown(serializer.state.doc, pins);
          const displayText = composerDisplayMarkdown(serializer.state.doc, pins);
          assert.notEqual(text, displayText);
          assert.equal(pins.length, 2);
          assert.ok(pins[0].offset < pins[1].offset);
          for (const pin of pins) assert.ok(text.startsWith('@' + name, pin.offset));
          const mentions = resolveMentions(text, [{ id: botId, name: 'Renamed' }], pins);
          assert.deepEqual(mentions, pins);
          await act(async () => displayRoot.render(createElement(ChatBots.Provider, {
            value: [{ id: botId, name }],
          }, createElement(MessageBubble, {
            message: { id: 'mentioned', role: 'user', text, displayText, mentions, attachments: [], createdAt: '2026-11-10T12:00:00Z' },
          }))));
          assert.equal(displayHost.querySelectorAll('a[href="/bot/' + botId + '"]').length, 2);
        }
        const typed = 'Sales [EU]';
        serializer.commands.setContent({ type: 'doc', content: [{ type: 'paragraph', content: [
          { type: 'text', text: '  Ask @' + typed, marks: [{ type: 'rawPaste' }] },
        ] }] });
        const pastedText = composerMarkdown(serializer.state.doc);
        const pastedDisplay = composerDisplayMarkdown(serializer.state.doc);
        const bots = [{ id: botId, name: typed }];
        await act(async () => displayRoot.render(createElement(ChatBots.Provider, { value: bots },
          createElement(MessageBubble, { message: {
            id: 'pasted', role: 'user', text: pastedText, displayText: pastedDisplay,
            mentions: resolveMentions(pastedText, bots), attachments: [], createdAt: '2026-11-10T12:00:00Z',
          } }))));
        assert.equal(displayHost.querySelector('a[href="/bot/' + botId + '"]')?.textContent, '@' + typed, pastedDisplay);
        const tick = String.fromCharCode(96);
        const matches = resolveMentions('a@Tax.test ' + tick + '@Tax' + tick + ' @tax helper @Tax!', [
          { id: 'one', name: 'Tax' }, { id: 'two', name: 'Tax Helper' },
        ]);
        assert.deepEqual(matches.map(m => m.botId), ['two', 'one']);
        const pinnedAfterCjkAndSlash = resolveMentions(
          '请@Scout a/@Scout',
          [{ id: botId, name: 'Scout' }],
          [
            { botId, name: 'Scout', offset: 1 },
            { botId, name: 'Scout', offset: 10 },
          ],
        );
        assert.deepEqual(pinnedAfterCjkAndSlash, [
          { botId, name: 'Scout', offset: 1 },
          { botId, name: 'Scout', offset: 10 },
        ]);
        const bangText = 'Hi!@Scout';
        await act(async () => displayRoot.render(createElement(ChatBots.Provider, {
          value: [{ id: botId, name: 'Scout' }],
        }, createElement(MessageBubble, { message: {
          id: 'bang', role: 'user', text: bangText,
          mentions: resolveMentions(bangText, [{ id: botId, name: 'Scout' }]),
          attachments: [], createdAt: '2026-11-10T12:00:00Z',
        } }))));
        assert.equal(displayHost.querySelector('img'), null);
        assert.equal(displayHost.querySelector('a[href="/bot/' + botId + '"]')?.textContent, '@Scout');
        const emailAndMention = 'Email ada@example.test and ask @Scout';
        await act(async () => displayRoot.render(createElement(ChatBots.Provider, {
          value: [{ id: botId, name: 'Scout' }],
        }, createElement(MessageBubble, { message: {
          id: 'email-mention', role: 'user', text: emailAndMention,
          displayText: 'Email [ada@example.test](mailto:ada@example.test) and ask @Scout',
          mentions: resolveMentions(emailAndMention, [{ id: botId, name: 'Scout' }]),
          attachments: [], createdAt: '2026-11-10T12:00:00Z',
        } }))));
        assert.ok(displayHost.textContent?.includes('ada@example.test'));
        assert.equal(displayHost.querySelector('a[href="/bot/' + botId + '"]')?.textContent, '@Scout');
        assert.deepEqual(
          resolveMentions('[@Scout](https://example.test) ' + tick + '@Scout' + tick, [{ id: botId, name: 'Scout' }]),
          [],
        );
        for (const [address, href] of [
          ['https://example.test', 'https://example.test'],
          ['ada@example.test', 'mailto:ada@example.test'],
          ['www.example.test', 'http://www.example.test'],
        ]) {
          serializer.commands.setContent({
            type: 'doc',
            content: [{ type: 'paragraph', content: [
              { type: 'text', text: 'see ' + address },
              { type: 'text', text: '(x)', marks: [{ type: 'strike' }] },
            ] }],
          });
          const nodes = parseComposerMarkdown(composerMarkdown(serializer.state.doc)).content[0].content;
          assert.deepEqual(
            nodes.map((node) => [node.text, node.marks?.map((mark) => mark.attrs?.href ?? mark.type)]),
            [['see ', undefined], [address, [href]], ['(x)', ['strike']]],
          );
        }
        serializer.commands.setContent({
          type: 'doc',
          content: [{ type: 'paragraph', content: [
            { type: 'text', text: 'see \\https://example.test' },
            { type: 'text', text: '(x)', marks: [{ type: 'strike' }] },
          ] }],
        });
        assert.deepEqual(
          parseComposerMarkdown(composerMarkdown(serializer.state.doc)).content[0].content.map((node) => [
            node.text,
            node.marks?.map((mark) => mark.attrs?.href ?? mark.type),
          ]),
          [['see \\', undefined], ['https://example.test', ['https://example.test']], ['(x)', ['strike']]],
        );
        await act(async () => replaceText('| label | value |\n| --- | --- |\n| first | second |'));
        await pasteAtEnd('table tr:last-child td:first-child p', 'A|B\\|C\nD');
        await submit();
        const parsedTable = parseComposerMarkdown(sends.at(-1).text);
        assert.equal(parsedTable.content.length, 1);
        assert.equal(parsedTable.content[0].type, 'table');
        assert.equal(parsedTable.content[0].content.length, 2);
        const pastedCell = parsedTable.content[0].content[1].content[0].content[0].content;
        assert.equal(pastedCell.map((node) => node.type === 'hardBreak' ? '\n' : node.text ?? '').join(''), 'firstA|B\\|C\nD');
        assert.equal(parsedTable.content[0].content[1].content[1].content[0].content[0].text, 'second');
        for (const [source, selector, expected, block] of [
          ['- first', 'li p', '- firstA\n  B', 'bulletList'],
          ['> first', 'blockquote p', '> firstA\n> B', 'blockquote'],
        ]) {
          await act(async () => replaceText(source));
          await pasteAtEnd(selector, 'A\nB');
          await submit();
          assert.equal(sends.at(-1).text.trimEnd(), expected);
          assert.equal(parseComposerMarkdown(sends.at(-1).text).content[0].type, block);
        }
        await act(async () => replaceText('Review this synthetic data:'));
        await act(async () => {
          const field = document.querySelector('[contenteditable]');
          field.focus();
          const paragraph = field.querySelector('p');
          window.getSelection().collapse(paragraph.firstChild, paragraph.textContent.length);
          document.dispatchEvent(new Event('selectionchange'));
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
        await enter({ shiftKey: true });
        const intro = currentText;
        assert.equal(intro, 'Review this synthetic data:\n');
        await paste(jsonPaste);
        const introPaste = 'Review this synthetic data:\n' + jsonPaste;
        result = { sent: false, restoreText: true };
        await submit();
        assert.equal(sends.at(-1).text, introPaste);
        await assertVisiblePaste(sends.at(-1), introPaste);
        await settle(() => currentText === introPaste && document.querySelector('[contenteditable]').textContent.includes('__init__'));
        result = { sent: true };
        await submit();
        assert.equal(sends.at(-1).text, introPaste);
        await assertVisiblePaste(sends.at(-1), introPaste);
        await act(async () => root.unmount());
        closed = true;
        const literalDraftKey = 'synthetic-owner.literal-paste';
        root = createRoot(document.getElementById('root'));
        closed = false;
        await act(async () => root.render(createElement(StrictMode, null, createElement(Fixture, { draftKey: literalDraftKey }))));
        await settle(() => document.querySelector('[contenteditable]'));
        await paste(jsonPaste);
        await settle(() => JSON.parse(localStorage.getItem(literalDraftKey) ?? 'null')?.text === jsonPaste);
        await act(async () => root.unmount());
        closed = true;
        root = createRoot(document.getElementById('root'));
        closed = false;
        await act(async () => root.render(createElement(StrictMode, null, createElement(Fixture, { draftKey: literalDraftKey }))));
        await settle(() => document.querySelector('[contenteditable]').textContent.includes('__init__'));
        await submit();
        assert.equal(sends.at(-1).text, jsonPaste);
        await assertVisiblePaste(sends.at(-1), jsonPaste);
        await act(async () => root.unmount());
        closed = true;
        const typedDraftKey = 'synthetic-owner.typed-literal-draft';
        const typedDraft = '  __init__ _legacy_ <after> ada@example.test {"note":"*priority*"}';
        root = createRoot(document.getElementById('root'));
        closed = false;
        await act(async () => root.render(createElement(StrictMode, null, createElement(Fixture, { draftKey: typedDraftKey }))));
        await settle(() => document.querySelector('[contenteditable]'));
        await act(async () => {
          const field = document.querySelector('[contenteditable]');
          field.focus();
          const paragraph = field.querySelector('p');
          paragraph.textContent = typedDraft;
          window.getSelection().collapse(paragraph.firstChild, typedDraft.length);
          field.dispatchEvent(new Event('input', { bubbles: true }));
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
        await settle(() => currentText === typedDraft);
        await act(async () => root.unmount());
        assert.equal(JSON.parse(localStorage.getItem(typedDraftKey)).text, typedDraft);
        closed = true;
        root = createRoot(document.getElementById('root'));
        closed = false;
        await act(async () => root.render(createElement(StrictMode, null, createElement(Fixture, { draftKey: typedDraftKey }))));
        await settle(() => currentText === typedDraft && document.querySelector('[contenteditable]')?.textContent === typedDraft);
        await submit();
        assert.equal(sends.at(-1).text, typedDraft);
        assert.equal(localStorage.getItem(typedDraftKey), null);
        await assertVisiblePaste(sends.at(-1), typedDraft);
        await act(async () => displayRoot.unmount());
        displayHost.remove();
        await act(async () => root.unmount());
        closed = true;
        root = createRoot(document.getElementById('root'));
        closed = false;
        await act(async () => root.render(createElement(StrictMode, null, createElement(Fixture))));
        await settle(() => document.querySelector('[contenteditable]'));
        sends.length = 0;
        result = { sent: false, restoreText: true };
        await edit();
        const field = document.querySelector('[contenteditable]');
        const input = document.querySelector('input[type="file"]');
        let pickerCount = 0;
        input.addEventListener('click', () => pickerCount++);
        const attachKey = async (modifiers = {}) => {
          await act(async () => document.querySelector('[contenteditable]').dispatchEvent(new KeyboardEvent('keydown', {
            key: 'u', code: 'KeyU', bubbles: true, cancelable: true, metaKey: true, ...modifiers,
          })));
        };
        const originalDraft = currentText;
        await act(async () => {
          window.getSelection().selectAllChildren(field);
          document.dispatchEvent(new Event('selectionchange'));
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
        await attachKey();
        assert.equal(pickerCount, 1);
        assert.equal(currentText, originalDraft);
        assert.equal(field.querySelector('u'), null);
        assert.equal(requests.length, 0);
        assert.equal(sends.length, 0);
        await settle(() => document.querySelector('[aria-label="Underline"]'));
        await act(async () => new Promise((resolve) => requestAnimationFrame(() => resolve())));
        const underline = document.querySelector('[aria-label="Underline"]');
        assert.ok(underline);
        assert.equal(document.querySelector('form').contains(underline), false);
        await act(async () => {
          underline.focus();
          underline.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'u', code: 'KeyU', metaKey: true, bubbles: true, cancelable: true,
          }));
        });
        assert.equal(pickerCount, 2);
        assert.equal(currentText, originalDraft);
        assert.equal(field.querySelector('u'), null);
        await act(async () => field.focus());
        await attachKey({ repeat: true });
        assert.equal(pickerCount, 2);
        for (const modifiers of [{ metaKey: false }, { shiftKey: true }, { altKey: true }, { isComposing: true }, { keyCode: 229 }])
          await attachKey(modifiers);
        assert.equal(pickerCount, 2);
        await act(async () => changeActive(false));
        await attachKey();
        assert.equal(pickerCount, 2);
        await act(async () => changeActive(true));
        Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Win32' });
        await act(async () => replaceText('Windows attachment shortcut'));
        await attachKey({ metaKey: false, ctrlKey: true });
        assert.equal(pickerCount, 3);
        Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
        await act(async () => replaceText(originalDraft));
        await edit();
        for (const modifiers of [{ isComposing: true }, { keyCode: 229 }]) {
          await enter(modifiers);
          assert.equal(sends.length, 0);
        }
        result = { sent: true };
        for (const modifiers of [{}, { metaKey: true }, { ctrlKey: true }]) {
          const count = sends.length;
          await edit();
          await enter({ shiftKey: true });
          assert.equal(sends.length, count);
          assert.equal(currentText.replaceAll('\\\n', '\n'), 'First line\nSecond line');
          const expected = currentText;
          await enter(modifiers);
          assert.deepEqual(sends.at(-1), {
            text: expected,
            attachments: [],
            displayText: 'First line<br>Second line',
          });
          assert.equal(sends.length, count + 1);
        }
        await edit();
        await enter({ altKey: true });
        assert.equal(sends.length, 3);
        assert.equal(currentText.replaceAll('\\\n', '\n'), 'First line\nSecond line');
        const fence = String.fromCharCode(96).repeat(3);
        for (const [text, selector, blocks, expected] of [
          ['# First lineSecond line', 'h1', 'h1, h1 + p', [['H1', 'First line'], ['P', 'Second line']]],
          ['- First lineSecond line', 'li p', 'li', [['LI', 'First line'], ['LI', 'Second line']]],
          [fence + '\nFirst lineSecond line\n' + fence, 'code', 'pre, pre + p', [['PRE', 'First lineSecond line'], ['P', '']]],
        ]) {
          await edit(text, selector);
          await enter({ shiftKey: true });
          assert.equal(sends.length, 3);
          assert.deepEqual(
            Array.from(document.querySelector('[contenteditable]').querySelectorAll(blocks),
              (block) => [block.tagName, block.textContent]),
            expected,
          );
          if (selector === 'code')
            assert.ok(document.querySelector('[contenteditable] > pre + p').contains(window.getSelection().anchorNode));
        }
        await act(async () => replaceText('Synthetic review request'));
        sends.length = 0;
        result = { sent: false, restoreText: true };
        const oversized = new File(['Synthetic oversized file'], 'Too large.txt', { type: 'text/plain' });
        Object.defineProperty(oversized, 'size', { value: fileBytes + 1 });
        await choose([oversized]);
        await settle(() => document.activeElement === document.querySelector('[contenteditable]'));
        assert.equal(currentText, 'Synthetic review request');
        assert.equal(document.querySelector('[contenteditable]').textContent, 'Synthetic review request');
        assert.equal(requests.length, 0);
        assert.equal(sends.length, 0);
        assert.equal(drafts.length, 0);
        const first = new File(['Synthetic review file'], 'Review.txt', { type: 'text/plain' });
        const second = new File(['Queued file'], 'Queued.txt', { type: 'text/plain' });
        await choose([first, second]);
        await settle(() => requests.length === 1);
        assert.equal(drafts.length, 2);
        assert.equal(drafts[0].downloadUrl, undefined);
        assert.ok(document.querySelector('[aria-label="Send message"]').disabled);
        await click('Open Review.txt');
        assert.equal(opened[0][2], 'drafts');
        assert.equal(opened[0][0], drafts[0].id);
        await click('Remove Queued.txt');
        assert.equal(revoked.filter((url) => url === created[1].url).length, 1);
        await act(async () =>
          requests[0].resolve(Response.json({ error: 'Synthetic upload failure' }, { status: 503 })),
        );
        await settle(() => document.querySelector('[aria-label="Retry uploading Review.txt"]'));
        assert.equal(drafts.length, 1);
        assert.equal(drafts[0].url, created[0].url);
        assert.equal(requests.length, 1);
        await submit();
        assert.equal(sends.length, 0);
        await click('Retry uploading Review.txt');
        await settle(() => requests.length === 2);
        assert.equal(created.length, 2);
        for (const request of requests) {
          const file = request.options.body.get('file');
          assert.equal(file.name, first.name);
          assert.equal(file.type, first.type);
          assert.equal(await file.text(), await first.text());
        }
        await act(async () => requests[1].resolve(Response.json(artifact)));
        await settle(() => drafts[0]?.downloadUrl === artifact.url);
        const native = [];
        window.nodDesktop = { fileAction: async (...args) => { native.push(args); } };
        const { prepareFile } = await import('./src/web/components/file-actions.tsx');
        const { reuseFile } = await import('./src/web/components/attachment-files.ts');
        prepareFile(drafts[0]);
        assert.deepEqual(native, [[artifact.id, 'prepare']]);
        await act(async () => reuseFile(drafts[0]));
        assert.equal(drafts.length, 1);
        delete window.nodDesktop;
        assert.equal(document.querySelector('[aria-label="Send message"]').disabled, false);
        await submit();
        await settle(
          () =>
            drafts.length === 1 &&
            document.querySelector('[contenteditable]').textContent.includes('Synthetic review request'),
        );
        assert.deepEqual(sends[0].attachments, [artifact]);
        assert.equal(sends[0].displayText, undefined);
        assert.equal(revoked.includes(created[0].url), false);
        assert.deepEqual(JSON.parse(renewals.at(-1).options.body), { ids: [artifact.id] });
        await settle(() => !document.querySelector('[aria-label="Send message"]').disabled);
        result = { sent: true };
        await submit();
        await settle(() => drafts.length === 0);
        assert.deepEqual(sends[1], sends[0]);
        assert.equal(revoked.filter((url) => url === created[0].url).length, 1);
        const unsafe = [
          new File(['<h1>fixture</h1>'], 'Page.html', { type: 'text/html' }),
          new File(['<svg/>'], 'Icon.svg', { type: 'image/svg+xml' }),
          new File(['<fixture/>'], 'Data.xml', { type: 'application/xml' }),
        ];
        await upload(unsafe, 'drop');
        await settle(() => requests.length === 3);
        assert.equal(created.length, 2);
        assert.equal(drafts.length, 0);
        for (const file of [...unsafe].reverse()) await click('Remove ' + file.name);
        await settle(() => requests[2].options.signal.aborted);
        assert.equal(requests.length, 3);
        const finalFiles = [
          new File(['Active'], 'Active.txt', { type: 'text/plain' }),
          new File(['Waiting'], 'Waiting.txt', { type: 'text/plain' }),
        ];
        await upload(finalFiles);
        await settle(() => requests.length === 4);
        await act(async () => root.unmount());
        closed = true;
        assert.equal(requests[3].options.signal.aborted, true);
        assert.equal(requests.length, 4);
        assert.equal(drafts.length, 0);
        assert.deepEqual([...new Set(revoked)].sort(), created.map((item) => item.url).sort());
        for (const item of created) assert.equal(revoked.filter((url) => url === item.url).length, 1);
        const restoredFiles = Array.from({ length: 5 }, (_, index) => {
          const id = '00000000-0000-4000-8000-' + String(index + 1).padStart(12, '0');
          return { ...artifact, id, url: '/api/artifacts/' + id, name: index === 0 ? artifact.name : 'Restored-' + index + '.txt' };
        });
        renewable.splice(0, renewable.length, ...restoredFiles);
        holdRenewals = true;
        const beforeRenewal = renewals.length;
        localStorage.setItem('synthetic-owner.thread', JSON.stringify({ version: 1, text: 'Restored synthetic request', reply: null, attachments: restoredFiles, missing: [] }));
        root = createRoot(document.getElementById('root'));
        closed = false;
        await act(async () => root.render(createElement(StrictMode, null, createElement(Fixture, { draftKey: 'synthetic-owner.thread' }))));
        await settle(() => renewals.length > beforeRenewal);
        const restoredRenewal = renewals.at(-1);
        assert.equal(restoredRenewal.options.signal.aborted, false);
        assert.deepEqual(JSON.parse(restoredRenewal.options.body), { ids: restoredFiles.map(file => file.id) });
        assert.equal(document.querySelector('[aria-label="Send message"]').disabled, true);
        await submit();
        assert.equal(sends.length, 2);
        assert.equal(requests.length, 4);
        await act(async () => restoredRenewal.resolve(Response.json(restoredFiles.slice(1))));
        await settle(() => document.querySelector('[aria-label="Retry checking Review.txt"]'));
        assert.equal(JSON.parse(localStorage.getItem('synthetic-owner.thread')).attachments[0].id, artifact.id);
        await click('Retry checking Review.txt');
        const retryRenewal = renewals.at(-1);
        assert.notEqual(retryRenewal, restoredRenewal);
        assert.deepEqual(JSON.parse(retryRenewal.options.body), { ids: restoredFiles.map(file => file.id) });
        await act(async () => retryRenewal.resolve(Response.json({ error: 'Synthetic offline check' }, { status: 503 })));
        await settle(() => document.querySelector('[aria-label="Retry checking Review.txt"]'));
        assert.equal(document.querySelector('[aria-label="Send message"]').disabled, true);
        await click('Retry checking Review.txt');
        const recoveredRenewal = renewals.at(-1);
        assert.notEqual(recoveredRenewal, retryRenewal);
        await act(async () => recoveredRenewal.resolve(Response.json(restoredFiles)));
        await settle(() => !document.querySelector('[aria-label="Send message"]').disabled);
        holdRenewals = false;
        const sendControl = document.querySelector('[aria-label="Send message"]');
        await act(async () => sendControl.click());
        assert.deepEqual(sends[2], { text: 'Restored synthetic request', attachments: restoredFiles });
        assert.equal(microphoneRequests.length, 0);
        assert.ok(document.querySelector('[aria-label="Record an audio message"]'));
        await act(async () => new Promise((resolve) => setTimeout(resolve, 600)));
        await act(async () => document.querySelector('.send-button').click());
        assert.equal(workStops, 0);
        assert.equal(sends.length, 3);
        await click('Stop all work');
        assert.equal(workStops, 1);
        assert.equal(document.querySelector('[aria-label="Send message"]').disabled, true);
        await act(async () => replaceText('Keep this synthetic draft'));
        assert.equal(document.querySelector('[aria-label="Stop all work"]'), null);
        assert.equal(document.querySelector('[aria-label="Send message"]').disabled, false);
        await click('Record an audio message');
        assert.equal(microphoneRequests.length, 1);
        await click('Cancel recording');
        const cancelled = microphone();
        await act(async () => microphoneRequests[0].resolve(cancelled));
        assert.equal(cancelled.track.stopped, true);
        await settle(() => document.activeElement === document.querySelector('[contenteditable]'));
        assert.equal(recorders.length, 0);
        assert.equal(currentText, 'Keep this synthetic draft');
        await click('Record an audio message');
        await act(async () => microphoneRequests[1].reject(new DOMException('Blocked', 'NotAllowedError')));
        assert.equal(currentText, 'Keep this synthetic draft');
        await click('Audio needs attention');
        await settle(() => document.querySelector('.voice-setup'));
        assert.ok(document.querySelector('.voice-setup [role="alert"]'));
        await act(async () => document.querySelector('.voice-setup button').click());
        const recorded = microphone();
        await act(async () => microphoneRequests[2].resolve(recorded));
        assert.equal(recorders[0].mimeType, 'audio/mp4');
        assert.equal(recorded.track.stopped, false);
        assert.ok(document.activeElement === document.querySelector('[aria-label="Send audio message"]'), 'Recording must focus Send audio message');
        assert.equal(document.querySelector('[aria-label="Stop all work"]'), null);
        assert.equal(recorded.track.stopped, false);
        assert.equal(document.querySelector('[aria-label="Send audio message"]').disabled, false);
        let recordingPickers = 0;
        document.querySelector('input[type="file"]').addEventListener('click', () => recordingPickers++);
        await attachKey();
        assert.equal(recordingPickers, 0);
        assert.equal(recorded.track.stopped, false);
        assert.equal(currentText, 'Keep this synthetic draft');
        await act(async () =>
          window.dispatchEvent(new CustomEvent('nod:attach-artifact', { detail: artifact })),
        );
        result = { sent: false, restoreText: true };
        delayStop = true;
        await submit();
        await submit();
        assert.equal(sends.length, 3);
        assert.equal(requests.length, 4);
        assert.equal(recorded.track.stopped, true);
        assert.equal(stoppedRecordings.length, 1);
        await act(async () => stoppedRecordings.shift()());
        delayStop = false;
        await settle(() => currentText === 'Keep this synthetic draft' && drafts.length === 1);
        assert.equal(sends.length, 4);
        await settle(() => document.querySelector('audio'));
        const preview = document.querySelector('audio').src;
        assert.ok(document.querySelector('audio').getAttribute('src')?.startsWith('blob:'));
        assert.equal(revoked.includes(preview), false);
        assert.equal(requests.length, 4);
        assert.equal(sends[3].recording.type, 'audio/mp4');
        assert.equal(sends[3].recording.name, 'Voice message.m4a');
        assert.equal(document.querySelector('audio').src, preview);
        assert.equal(revoked.includes(preview), false);
        assert.equal(sends[3].attachments[0].id, artifact.id);
        result = { sent: true };
        await submit();
        await settle(() => !document.querySelector('audio'));
        assert.equal(sends[4].recording, sends[3].recording);
        assert.equal(revoked.filter((url) => url === preview).length, 1);
        await click('Record an audio message');
        const changedOwner = microphone();
        await act(async () => microphoneRequests[3].resolve(changedOwner));
        await act(async () => setRequestAccount('another-synthetic-owner'));
        await settle(() => changedOwner.track.stopped);
        assert.equal(document.querySelector('audio'), null);
        await click('Record an audio message');
        await act(async () => changeActive(false));
        const afterLeaving = microphone();
        await act(async () => microphoneRequests[4].resolve(afterLeaving));
        assert.equal(afterLeaving.track.stopped, true);
        await act(async () => changeActive(true));
        assert.equal(recorders.length, 2);
        assert.ok(document.querySelector('[aria-label="Record an audio message"]'));
        await act(async () => replaceText('Keep this draft while navigating'));
        await click('Record an audio message');
        const beforeLeaving = microphone();
        await act(async () => microphoneRequests[5].resolve(beforeLeaving));
        await act(async () => changeActive(false));
        assert.equal(beforeLeaving.track.stopped, true);
        assert.equal(document.querySelector('audio'), null);
        const retained = created.at(-1);
        assert.equal(revoked.includes(retained.url), false);
        await act(async () => changeActive(true));
        await settle(() => document.querySelector('audio'));
        assert.equal(document.querySelector('audio').src, retained.url);
        assert.equal(currentText, 'Keep this draft while navigating');
        assert.equal(recorders.length, 3);
        await click('Discard recording');
        assert.equal(revoked.filter((url) => url === retained.url).length, 1);
        delayStop = true;
        for (const outcome of ['discard', 'leave-and-return']) {
          const before = sends.length;
          await click('Record an audio message');
          const interrupted = microphone();
          await act(async () => microphoneRequests.at(-1).resolve(interrupted));
          await submit();
          assert.equal(interrupted.track.stopped, true);
          assert.equal(stoppedRecordings.length, 1);
          if (outcome === 'discard') await click('Discard recording');
          else {
            await act(async () => changeActive(false));
            await act(async () => changeActive(true));
          }
          await act(async () => stoppedRecordings.shift()());
          await settle(() => currentText === 'Keep this draft while navigating');
          assert.equal(sends.length, before);
          if (outcome === 'discard') assert.equal(document.querySelector('audio'), null);
          else {
            assert.ok(document.querySelector('audio'));
            await click('Discard recording');
          }
        }
        delayStop = false;
        speechFormat = 'wav';
        captureType = 'audio/wav';
        await act(async () => window.dispatchEvent(new Event('focus')));
        await click('Record an audio message');
        const nativeWave = microphone();
        await act(async () => microphoneRequests.at(-1).resolve(nativeWave));
        await click('Stop and preview recording');
        assert.equal(nativeWave.track.stopped, true);
        await settle(() => document.querySelector('audio') && !document.querySelector('[aria-label="Send audio message"]')?.disabled);
        await submit();
        assert.equal(sends.at(-1).recording.type, 'audio/wav');
        assert.equal(sends.at(-1).recording.name, 'Voice message.wav');
        await settle(() => !document.querySelector('audio'));
        captureType = 'audio/mp4';
        let conversionFails = true, contextsClosed = 0;
        globalThis.AudioContext = class {
          async decodeAudioData(bytes) {
            assert.equal(new TextDecoder().decode(bytes), 'synthetic audio');
            if (conversionFails) throw new Error('Synthetic decode failure');
            return { duration: 1 };
          }
          async close() { contextsClosed++; }
        };
        globalThis.OfflineAudioContext = class {
          constructor(channels, frames, rate) {
            assert.equal(channels, 1);
            assert.equal(frames, 16000);
            assert.equal(rate, 16000);
          }
          createBufferSource() { return { connect() {}, start() {} }; }
          async startRendering() {
            const samples = new Float32Array(16000);
            samples.set([-1, -0.5, 0, 0.5, 1]);
            return { getChannelData: () => samples };
          }
        };
        await click('Record an audio message');
        const needsConversion = microphone();
        await act(async () => microphoneRequests.at(-1).resolve(needsConversion));
        const beforeConversionSend = sends.length;
        await submit();
        assert.equal(needsConversion.track.stopped, true);
        await settle(() => document.querySelector('audio') && !document.querySelector('[aria-label="Send audio message"]').disabled);
        assert.equal(sends.length, beforeConversionSend);
        const unconverted = created.at(-1);
        assert.equal(unconverted.file.type, 'audio/mp4');
        assert.equal(revoked.includes(unconverted.url), false);
        conversionFails = false;
        await submit();
        await settle(() => sends.length === beforeConversionSend + 1);
        assert.equal(revoked.filter((url) => url === unconverted.url).length, 1);
        const converted = created.at(-1);
        assert.equal(converted.file.type, 'audio/wav');
        const wave = new DataView(await converted.file.arrayBuffer());
        assert.equal(new TextDecoder().decode(new Uint8Array(wave.buffer, 0, 4)), 'RIFF');
        assert.equal(wave.getUint16(22, true), 1);
        assert.equal(wave.getUint32(24, true), 16000);
        assert.equal(wave.getUint32(40, true), 32000);
        assert.deepEqual(Array.from({ length: 5 }, (_, index) => wave.getInt16(44 + index * 2, true)), [-32768, -16384, 0, 16383, 32767]);
        assert.ok(contextsClosed >= 3);
        assert.equal(sends.length, beforeConversionSend + 1);
        assert.equal(sends.at(-1).recording, converted.file);
        await settle(() => !document.querySelector('audio'));
        await click('Record an audio message');
        await act(async () => root.unmount());
        closed = true;
        const afterUnmount = microphone();
        await act(async () => microphoneRequests.at(-1).resolve(afterUnmount));
        assert.equal(afterUnmount.track.stopped, true);
        assert.equal(recorders.length, 7);
        speechFormat = undefined;
        root = createRoot(document.getElementById('root'));
        closed = false;
        await act(async () => root.render(createElement(StrictMode, null, createElement(Fixture))));
        await settle(() => document.querySelector('[aria-label="Record an audio message"]'));
        const beforeDiscovery = microphoneRequests.length;
        await microphoneSettings();
        assert.equal(microphoneRequests.length, beforeDiscovery);
        assert.equal(document.querySelectorAll('[role="menuitemradio"]').length, 0);
        assert.equal(document.activeElement, document.querySelector('[aria-label="Allow microphone access"]'));
        await click('Allow microphone access');
        assert.equal(microphoneRequests.length, beforeDiscovery + 1);
        await click('Allow microphone access');
        assert.equal(microphoneRequests.length, beforeDiscovery + 1);
        assert.equal(recorders.length, 7);
        await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
        const lateDiscovery = microphone();
        await act(async () => microphoneRequests.at(-1).resolve(lateDiscovery));
        assert.equal(lateDiscovery.track.stopped, true);
        await settle(() => !document.querySelector('[role="menu"]'));
        await settle(() => document.activeElement === document.querySelector('[aria-label="Record an audio message"]'));
        await microphoneSettings(true);
        await click('Allow microphone access');
        microphones = [
          { kind: 'audioinput', deviceId: 'default', label: 'Default microphone' },
          { kind: 'audioinput', deviceId: 'built-in', label: 'Built-in microphone' },
          { kind: 'audioinput', deviceId: 'usb', label: 'USB microphone' },
        ];
        const discovered = microphone();
        await act(async () => microphoneRequests.at(-1).resolve(discovered));
        assert.equal(discovered.track.stopped, true);
        assert.equal(recorders.length, 7);
        await settle(() => document.querySelector('[aria-label="USB microphone"]'));
        const namedMicrophones = microphones;
        microphones = [{ kind: 'audioinput', deviceId: 'default', label: 'Default microphone' }];
        await act(async () => mediaDevices.dispatchEvent(new Event('devicechange')));
        assert.equal(document.querySelectorAll('[role="menuitemradio"]').length, 1);
        assert.ok(document.querySelector('[aria-label="System default"]'));
        assert.equal(document.querySelector('[aria-label="Allow microphone access"]'), null);
        microphones = namedMicrophones;
        await act(async () => mediaDevices.dispatchEvent(new Event('devicechange')));
        await act(async () => document.querySelector('[role="menu"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })));
        assert.ok(document.activeElement === document.querySelector('[aria-label="USB microphone"]'), 'Expected focus: ' + (document.querySelector('[aria-label="USB microphone"]'))?.getAttribute('aria-label'));
        await click('USB microphone');
        assert.equal(localStorage.getItem('nod.microphone'), 'usb');
        const enumerations = [];
        mediaDevices.enumerateDevices = () => new Promise(resolve => enumerations.push(resolve));
        await act(async () => {
          mediaDevices.dispatchEvent(new Event('devicechange'));
          mediaDevices.dispatchEvent(new Event('devicechange'));
        });
        assert.equal(enumerations.length, 2);
        await act(async () => enumerations[1](microphones));
        await act(async () => enumerations[0](microphones.filter(device => device.deviceId !== 'usb')));
        assert.equal(localStorage.getItem('nod.microphone'), 'usb');
        mediaDevices.enumerateDevices = async () => microphones;
        await act(async () => {
          localStorage.setItem('nod.microphone', 'built-in');
          window.dispatchEvent(new CustomEvent('nod:microphone-change', { detail: 'built-in' }));
        });
        await click('Record an audio message');
        assert.deepEqual(microphoneRequests.at(-1).constraints.audio.deviceId, { exact: 'built-in' });
        const chosenMicrophone = microphone();
        await act(async () => microphoneRequests.at(-1).resolve(chosenMicrophone));
        await act(async () => {
          localStorage.setItem('nod.microphone', 'usb');
          window.dispatchEvent(new window.StorageEvent('storage', { key: 'nod.microphone', newValue: 'usb' }));
        });
        assert.equal(chosenMicrophone.track.stopped, false);
        await click('Stop and preview recording');
        await settle(() => document.querySelector('audio'));
        const priorClip = document.querySelector('audio').src;
        await click('Record again');
        assert.deepEqual(microphoneRequests.at(-1).constraints.audio.deviceId, { exact: 'usb' });
        await act(async () => microphoneRequests.at(-1).reject(new DOMException('Blocked', 'NotAllowedError')));
        await settle(() => document.querySelector('audio'));
        assert.equal(document.querySelector('audio').src, priorClip);
        assert.equal(revoked.includes(priorClip), false);
        assert.equal(currentText, 'Synthetic review request');
        await click('Audio needs attention');
        await settle(() => document.querySelector('.voice-setup'));
        await act(async () => document.querySelector('.voice-setup button').click());
        await act(async () => changeActive(false));
        assert.equal(document.querySelector('audio'), null);
        assert.equal(revoked.includes(priorClip), false);
        const replacementAfterLeaving = microphone();
        await act(async () => microphoneRequests.at(-1).resolve(replacementAfterLeaving));
        assert.equal(replacementAfterLeaving.track.stopped, true);
        await act(async () => changeActive(true));
        await settle(() => document.querySelector('audio'));
        assert.equal(document.querySelector('audio').src, priorClip);
        assert.equal(currentText, 'Synthetic review request');
        const priorSends = sends.length;
        speechFormat = 'wav';
        conversionFails = true;
        await act(async () => window.dispatchEvent(new Event('focus')));
        await submit();
        await settle(() => document.querySelector('audio') && !document.querySelector('[aria-label="Send audio message"]').disabled);
        assert.equal(sends.length, priorSends);
        assert.equal(document.querySelector('audio').src, priorClip);
        assert.equal(revoked.includes(priorClip), false);
        assert.equal(currentText, 'Synthetic review request');
        conversionFails = false;
        await submit();
        await settle(() => !document.querySelector('audio'));
        assert.equal(sends.at(-1).recording.type, 'audio/wav');
        assert.equal(revoked.filter((url) => url === priorClip).length, 1);
        await act(async () => root.unmount());
        root = createRoot(document.getElementById('root'));
        await act(async () => root.render(createElement(StrictMode, null, createElement(Fixture))));
        await settle(() => document.querySelector('[aria-label="Record an audio message"]'));
        await click('Record an audio message');
        assert.deepEqual(microphoneRequests.at(-1).constraints.audio.deviceId, { exact: 'usb' });
        await click('Cancel recording');
        const cancelledChoice = microphone();
        await act(async () => microphoneRequests.at(-1).resolve(cancelledChoice));
        assert.equal(cancelledChoice.track.stopped, true);
        microphones = microphones.filter(device => device.deviceId !== 'usb');
        await act(async () => mediaDevices.dispatchEvent(new Event('devicechange')));
        assert.equal(localStorage.getItem('nod.microphone'), null);
        await click('Record an audio message');
        assert.equal(microphoneRequests.at(-1).constraints.audio.deviceId, undefined);
        await click('Cancel recording');
        const fallback = microphone();
        await act(async () => microphoneRequests.at(-1).resolve(fallback));
        assert.equal(fallback.track.stopped, true);
        await settle(() => document.activeElement === document.querySelector('[contenteditable]'));
        microphones.push({ kind: 'audioinput', deviceId: 'usb', label: 'USB microphone' });
        await microphoneSettings();
        await settle(() => document.querySelector('[aria-label="USB microphone"]'));
        await click('USB microphone');
        await click('Record an audio message');
        const beforeFallback = microphoneRequests.length;
        await act(async () => microphoneRequests.at(-1).reject(new DOMException('Unplugged', 'OverconstrainedError')));
        assert.equal(microphoneRequests.length, beforeFallback + 1);
        assert.equal(microphoneRequests.at(-1).constraints.audio.deviceId, undefined);
        await click('Cancel recording');
        const racedFallback = microphone();
        await act(async () => microphoneRequests.at(-1).resolve(racedFallback));
        assert.equal(racedFallback.track.stopped, true);
        const beforeHoldSend = sends.length;
        const pressRecord = async (keyboard = false) => {
          await act(async () => document.querySelector('[aria-label="Record an audio message"]').dispatchEvent(keyboard
            ? new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
            : new dom.window.MouseEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })));
        };
        const releaseRecord = async (keyboard = false) => {
          await act(async () => window.dispatchEvent(keyboard
            ? new KeyboardEvent('keyup', { key: ' ', bubbles: true })
            : new dom.window.MouseEvent('pointerup', { button: 0, bubbles: true })));
        };
        await pressRecord();
        await releaseRecord();
        const releasedBeforePermission = microphone();
        await act(async () => microphoneRequests.at(-1).resolve(releasedBeforePermission));
        assert.equal(releasedBeforePermission.track.stopped, true);
        assert.equal(document.querySelector('audio'), null);
        for (const keyboard of [false, true]) {
          await pressRecord(keyboard);
          const held = microphone();
          await act(async () => microphoneRequests.at(-1).resolve(held));
          assert.equal(held.track.stopped, false);
          await releaseRecord(keyboard);
          await settle(() => document.querySelector('audio'));
          assert.equal(held.track.stopped, true);
          assert.equal(sends.length, beforeHoldSend);
          if (!keyboard) {
            const count = microphoneRequests.length;
            await act(async () => document.querySelector('.record-button').dispatchEvent(new dom.window.MouseEvent('click', { detail: 1, bubbles: true })));
            assert.equal(microphoneRequests.length, count);
            assert.ok(document.querySelector('audio'));
          }
          await click('Discard recording');
        }
        const recordKey = async (modifiers = {}, target = document.querySelector('[contenteditable]')) => {
          const event = new KeyboardEvent('keydown', { key: 'd', code: 'KeyD', metaKey: true, bubbles: true, cancelable: true, ...modifiers });
          await act(async () => target.dispatchEvent(event));
          return event.defaultPrevented;
        };
        for (const platform of ['MacIntel', 'Win32']) {
          Object.defineProperty(navigator, 'platform', { configurable: true, value: platform });
          await act(async () => replaceText('Synthetic ' + platform + ' shortcut draft'));
          const modifiers = platform === 'MacIntel' ? {} : { metaKey: false, ctrlKey: true };
          const field = document.querySelector('[contenteditable]');
          await act(async () => field.focus());
          const before = microphoneRequests.length;
          assert.equal(await recordKey(modifiers), true);
          assert.equal(await recordKey(modifiers), true);
          assert.equal(await recordKey({ ...modifiers, repeat: true }), true);
          assert.equal(microphoneRequests.length, before + 1);
          const shortcutCapture = microphone();
          await act(async () => microphoneRequests.at(-1).resolve(shortcutCapture));
          assert.equal(shortcutCapture.track.stopped, false);
          await recordKey({ ...modifiers, repeat: true });
          assert.equal(shortcutCapture.track.stopped, false);
          delayStop = true;
          await recordKey(modifiers);
          assert.equal(shortcutCapture.track.stopped, true);
          await recordKey(modifiers);
          assert.equal(microphoneRequests.length, before + 1);
          await act(async () => stoppedRecordings.at(-1)());
          delayStop = false;
          await settle(() => document.querySelector('audio'));
          const preview = document.querySelector('audio').src;
          await recordKey(modifiers);
          assert.equal(document.querySelector('audio').src, preview);
          assert.equal(microphoneRequests.length, before + 1);
          assert.equal(currentText, 'Synthetic ' + platform + ' shortcut draft');
          assert.equal(sends.length, beforeHoldSend);
          await click('Discard recording');
          const dialog = document.createElement('div');
          dialog.setAttribute('role', 'dialog');
          document.body.append(dialog);
          assert.equal(await recordKey(modifiers), false);
          dialog.remove();
          const otherInput = document.createElement('input');
          document.querySelector('.chat-page').append(otherInput);
          await act(async () => otherInput.focus());
          assert.equal(await recordKey(modifiers, otherInput), false);
          otherInput.remove();
          await act(async () => field.focus());
          for (const excluded of [{ repeat: true }, { shiftKey: true }, { altKey: true }, { isComposing: true }, { keyCode: 229 }])
            await recordKey({ ...modifiers, ...excluded });
          await act(async () => changeActive(false));
          assert.equal(await recordKey(modifiers), false);
          await act(async () => changeActive(true));
          assert.equal(microphoneRequests.length, before + 1);
        }
        Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
        await act(async () => replaceText('Synthetic review request'));
        const { pageDataCache } = await import('./src/web/lib/page-data-cache.ts');
        const refreshAudio = () => act(async () => pageDataCache.refresh('/api/speech', true));
        speechStatus = { transcription: false, localInput: { state: 'not_downloaded' }, local: { state: 'not_downloaded' } };
        await refreshAudio();
        const persistentMicrophone = document.querySelector('.record-button');
        const beforeSetupMicrophones = microphoneRequests.length;
        await click('Record an audio message');
        assert.equal(microphoneRequests.length, beforeSetupMicrophones + 1);
        assert.equal(audioPreparations.length, 0);
        const immediateCapture = microphone();
        await act(async () => microphoneRequests.at(-1).resolve(immediateCapture));
        await settle(() => audioPreparations.length === 1);
        assert.deepEqual(JSON.parse(audioPreparations[0].options.body), { inputOnly: true });
        assert.equal(document.querySelector('.voice-setup'), null);
        assert.ok(document.querySelector('.record-button') === persistentMicrophone);
        await click('Stop and preview recording');
        await settle(() => document.querySelector('audio'));
        const initialRecording = document.querySelector('audio').src;
        await submit();
        await settle(() => document.querySelector('[aria-label="Cancel sending"]'));
        const preparingCaptureCount = microphoneRequests.length;
        await recordKey();
        assert.equal(microphoneRequests.length, preparingCaptureCount);
        assert.equal(sends.length, beforeHoldSend);
        await click('Cancel sending');
        await settle(() => document.querySelector('audio'));
        assert.equal(audioPreparations[0].options.signal.aborted, true);
        assert.equal(document.querySelector('audio').src, initialRecording);
        assert.equal(currentText, 'Synthetic review request');
        await submit();
        await settle(() => audioPreparations.length === 2);
        await act(async () => audioPreparations[1].resolve(Response.json({ error: 'Synthetic download interruption' }, { status: 503 })));
        await settle(() => document.querySelector('audio'));
        assert.equal(sends.length, beforeHoldSend);
        assert.equal(document.querySelector('audio').src, initialRecording);
        assert.equal(currentText, 'Synthetic review request');
        await submit();
        await settle(() => audioPreparations.length === 3);
        speechStatus = { transcription: true, transcriptionFormat: 'wav', localInput: { state: 'ready' }, local: { state: 'not_downloaded' } };
        await act(async () => audioPreparations[2].resolve(Response.json({ transcription: true, transcriptionFormat: 'wav' })));
        await settle(() => sends.length === beforeHoldSend + 1);
        assert.equal(sends.at(-1).recording.type, 'audio/wav');
        assert.equal(immediateCapture.track.stopped, true);
        await settle(() => !document.querySelector('audio'));
        for (const localState of ['failed', 'downloading']) {
          speechStatus = { transcription: true, local: { state: localState, progress: 60 } };
          await refreshAudio();
          const beforeProviderRecording = microphoneRequests.length;
          await click('Record an audio message');
          assert.equal(microphoneRequests.length, beforeProviderRecording + 1);
          await click('Cancel recording');
          const cancelledProviderRecording = microphone();
          await act(async () => microphoneRequests.at(-1).resolve(cancelledProviderRecording));
          assert.equal(cancelledProviderRecording.track.stopped, true);
          assert.equal(audioPreparations.length, 3);
        }
        speechStatus = { transcription: false, localInput: { state: 'not_downloaded' }, local: { state: 'not_downloaded' } };
        await refreshAudio();
        await click('Record an audio message');
        await act(async () => microphoneRequests.at(-1).resolve(microphone()));
        await settle(() => audioPreparations.length === 4);
        await act(async () => changeActive(false));
        assert.equal(audioPreparations[3].options.signal.aborted, true);
        await act(async () => changeActive(true));
        await settle(() => document.querySelector('audio'));
        await click('Discard recording');
        speechStatus = undefined;
        await act(async () => root.unmount());
        const { Chat } = await import('./src/web/pages/chat.tsx');
        pageDataCache.clear();
        HTMLElement.prototype.scrollTo = () => {};
        HTMLElement.prototype.scrollIntoView = () => {};
        const audioRequests = [];
        const sentAudio = {
          id: '00000000-0000-4000-8000-000000000222',
          name: 'Synthetic recording.mp4', mimeType: 'audio/mp4', size: 15,
          url: '/api/artifacts/00000000-0000-4000-8000-000000000222',
        };
        let outcome = 'unknown';
        fetch = async (url, options = {}) => {
          if (url === '/api/speech') return Response.json({ transcription: true, transcriptionFormat: speechFormat });
          if (url === '/api/apps') return Response.json([]);
          if (url === '/api/trust') return Response.json({});
          assert.equal(url, '/api/messages/audio');
          const body = options.body.get('message');
          const file = options.body.get('file');
          audioRequests.push({ body, file, bytes: await file.arrayBuffer() });
          if (outcome === 'unknown') throw new TypeError('Synthetic lost response');
          if (outcome === 'retryable') return Response.json({ error: 'Synthetic unavailable transcription', retryable: true }, { status: 503 });
          if (outcome === 'question_unavailable') return Response.json({ error: 'Synthetic unavailable question', code: outcome }, { status: 409 });
          return Response.json({
            messageId: JSON.parse(body).clientMessageId, turnId: 'synthetic-turn',
            messageText: '', audioCaption: '',
            ...(outcome === 'private' ? { verificationStatus: 'submitted' } : { attachments: [sentAudio] }),
          });
        };
        let chatState = {
          threadId: 'synthetic-thread', turns: [], activity: [], tasks: [],
          verificationRequests: [], configuration: { llmReady: true },
          messages: [{ id: 'synthetic-assistant', role: 'assistant', text: 'Synthetic conversation', attachments: [], turnId: null, createdAt: '2026-10-26T12:00:00Z' }],
        };
        let chatRefreshes = 0;
        const renderChat = () => act(async () => root.render(createElement(Chat, {
          ownerId: 'synthetic-owner', state: chatState, streams: {}, refresh: async () => { chatRefreshes++; },
        })));
        root = createRoot(document.getElementById('root'));
        speechFormat = undefined;
        await renderChat();
        await settle(() => document.querySelector('[aria-label="Record an audio message"]:not(:disabled)'));
        await click('Record an audio message');
        await act(async () => microphoneRequests.at(-1).resolve(microphone()));
        await submit();
        await settle(() => audioRequests.length === 1 && document.querySelector('.composer audio'));
        const uncertain = audioRequests[0];
        assert.equal(uncertain.file.type, 'audio/mp4');
        speechFormat = 'wav';
        chatState = { ...chatState, messages: [...chatState.messages, { ...chatState.messages[0], id: 'synthetic-later-assistant' }] };
        await renderChat();
        await act(async () => window.dispatchEvent(new Event('focus')));
        outcome = 'success';
        const retryPreviewStart = created.length;
        await submit();
        await settle(() => audioRequests.length === 2 && !document.querySelector('.composer audio'));
        assert.ok(document.querySelector('.message-user audio'));
        assert.equal(document.querySelector('.message-user audio').getAttribute('src'), sentAudio.url);
        assert.ok(revoked.includes(created.at(-1).url));
        assert.ok(created.slice(retryPreviewStart).some(item => item.file.type === 'audio/wav'));
        assert.equal(audioRequests[1].body, uncertain.body);
        assert.equal(audioRequests[1].file.type, uncertain.file.type);
        assert.equal(audioRequests[1].file.name, uncertain.file.name);
        assert.deepEqual(audioRequests[1].bytes, uncertain.bytes);
        speechFormat = undefined;
        await act(async () => window.dispatchEvent(new Event('focus')));
        await click('Record an audio message');
        await act(async () => microphoneRequests.at(-1).resolve(microphone()));
        outcome = 'retryable';
        await submit();
        await settle(() => audioRequests.length === 3 && document.querySelector('.composer audio'));
        speechFormat = 'wav';
        await act(async () => window.dispatchEvent(new Event('focus')));
        outcome = 'success';
        await submit();
        await settle(() => audioRequests.length === 4 && !document.querySelector('.composer audio'));
        assert.notEqual(JSON.parse(audioRequests[3].body).clientMessageId, JSON.parse(audioRequests[2].body).clientMessageId);
        assert.equal(audioRequests[3].file.type, 'audio/wav');
        const publicPlayers = document.querySelectorAll('.message-user audio').length;
        await click('Record an audio message');
        await act(async () => microphoneRequests.at(-1).resolve(microphone()));
        outcome = 'private';
        await submit();
        await settle(() => audioRequests.length === 5 && !document.querySelector('.composer audio'));
        assert.equal(document.querySelectorAll('.message-user audio').length, publicPlayers);
        assert.ok(revoked.includes(created.at(-1).url));
        const audioFetch = fetch;
        const choiceRequests = [];
        let choiceOutcome = 'success';
        fetch = async (url, options = {}) => {
          if (url === '/api/uploads/renew') return Response.json([artifact]);
          if (url !== '/api/messages') return audioFetch(url, options);
          const input = JSON.parse(options.body);
          choiceRequests.push(input);
          if (choiceOutcome !== 'success') return Response.json({
            error: 'Synthetic ' + choiceOutcome,
            ...(choiceOutcome === 'question_unavailable' ? { code: choiceOutcome } : {}),
          }, { status: 409 });
          return Response.json({ messageId: input.clientMessageId, turnId: 'synthetic-choice-turn' });
        };
        const question = {
          id: '00000000-0000-4000-8000-000000000333',
          role: 'assistant', text: 'Which synthetic mailbox?', attachments: [],
          turnId: 'synthetic-question-turn', createdAt: '2026-10-26T12:00:00Z',
          answerChoices: { multiple: false, options: [
            { id: '00000000-0000-4000-8000-000000000334', label: 'Work', description: 'Synthetic shared mailbox' },
            { id: '00000000-0000-4000-8000-000000000335', label: 'Personal' },
          ] },
        };
        const chatDraftKey = 'nod.chat-draft.synthetic-owner.synthetic-thread';
        const mountQuestion = async (pending, draft) => {
          await act(async () => root.unmount());
          pageDataCache.clear();
          localStorage.setItem(chatDraftKey, JSON.stringify({ version: 1, missing: [], attachments: [], reply: null, ...draft }));
          chatState = { ...chatState, messages: [{ ...question, answerChoicesPending: pending }], pendingAnswerChoiceMessageIds: pending ? [question.id] : [] };
          root = createRoot(document.getElementById('root'));
          await renderChat();
          await settle(() => draft.text.split('\n').every(line => document.querySelector('[contenteditable]')?.textContent.includes(line)));
          await settle(() => !document.querySelector('[aria-label="Send message"]').disabled);
        };
        const quote = { id: question.id, role: question.role, text: question.text };
        await mountQuestion(false, { text: 'Synthetic historical follow-up' });
        await click('Reply to message');
        await submit();
        await settle(() => choiceRequests.length === 1);
        assert.equal(choiceRequests[0].replyToMessageId, question.id);
        assert.equal(choiceRequests[0].questionAnswer, undefined);
        const qualifiedAnswer = 'Work: Synthetic shared mailbox\nAlso include the archive, but only for drafts.';
        await mountQuestion(true, { text: qualifiedAnswer, reply: { ...quote, answerQuestion: true }, attachments: [artifact] });
        choiceOutcome = 'question_unavailable';
        const beforeChoiceRefresh = chatRefreshes;
        await submit();
        await settle(() => choiceRequests.length === 2 && qualifiedAnswer.split('\n').every(line => document.querySelector('[contenteditable]')?.textContent.includes(line)));
        await settle(() => !document.querySelector('.answer-choices'));
        assert.deepEqual(choiceRequests[1].questionAnswer, { custom: true });
        assert.ok(chatRefreshes > beforeChoiceRefresh);
        assert.equal(document.querySelector('[role="alert"]'), null);
        const retainedAnswer = JSON.parse(localStorage.getItem(chatDraftKey));
        assert.equal(retainedAnswer.text, choiceRequests[1].text);
        assert.equal(retainedAnswer.reply.id, question.id);
        assert.equal(retainedAnswer.reply.answerQuestion, undefined);
        assert.deepEqual(retainedAnswer.attachments.map(file => file.id), [artifact.id]);
        assert.equal(choiceRequests.length, 2);
        choiceOutcome = 'success';
        await submit();
        await settle(() => choiceRequests.length === 3);
        assert.equal(choiceRequests[2].questionAnswer, undefined);
        assert.equal(choiceRequests[2].replyToMessageId, question.id);
        assert.equal(choiceRequests[2].text, choiceRequests[1].text);
        assert.deepEqual(choiceRequests[2].attachmentIds, [artifact.id]);
        assert.notEqual(choiceRequests[2].clientMessageId, choiceRequests[1].clientMessageId);
        await mountQuestion(true, { text: 'Unrelated draft stays here', attachments: [artifact] });
        choiceOutcome = 'question_unavailable';
        await act(async () => document.querySelector('.answer-choice').click());
        await settle(() => choiceRequests.length === 4 && !document.querySelector('.answer-choices'));
        assert.equal(document.querySelector('[role="alert"]'), null);
        assert.equal(document.querySelector('[contenteditable]').textContent, 'Unrelated draft stays here');
        assert.deepEqual(JSON.parse(localStorage.getItem(chatDraftKey)).attachments.map(file => file.id), [artifact.id]);
        assert.equal(choiceRequests.length, 4);
        await mountQuestion(false, { text: 'Synthetic conflict remains visible', reply: quote });
        choiceOutcome = 'message-id-conflict';
        await submit();
        await settle(() => choiceRequests.length === 5 && document.querySelector('[role="alert"]'));
        assert.match(document.querySelector('[role="alert"]').textContent, /Synthetic message-id-conflict/);
        await mountQuestion(true, { text: 'Synthetic audio qualifier', reply: { ...quote, answerQuestion: true } });
        outcome = 'question_unavailable';
        const beforeQuestionAudio = audioRequests.length;
        await click('Record an audio message');
        await act(async () => microphoneRequests.at(-1).resolve(microphone()));
        await submit();
        await settle(() => audioRequests.length === beforeQuestionAudio + 1 && document.querySelector('.composer audio'));
        assert.equal(document.querySelector('[role="alert"]'), null);
        assert.equal(document.querySelector('[contenteditable]').textContent, 'Synthetic audio qualifier');
        assert.equal(JSON.parse(localStorage.getItem(chatDraftKey)).reply.id, question.id);
        assert.equal(JSON.parse(localStorage.getItem(chatDraftKey)).reply.answerQuestion, undefined);
        assert.equal(document.querySelector('.answer-choices'), null);
        assert.equal(audioRequests.length, beforeQuestionAudio + 1);
      } finally {
        if (!closed) await act(async () => root.unmount());
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  });

  test('chat retires reply targets without losing drafts or duplicating ambiguous sends', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid', pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window, document: dom.window.document,
        IS_REACT_ACT_ENVIRONMENT: true, localStorage: dom.window.localStorage,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of ['Node', 'NodeFilter', 'Element', 'HTMLElement', 'HTMLInputElement',
        'HTMLButtonElement', 'MutationObserver', 'Event', 'KeyboardEvent', 'CustomEvent', 'DOMParser'])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      HTMLElement.prototype.scrollTo = () => {};
      HTMLElement.prototype.scrollIntoView = () => {};
      const rect = { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
      HTMLElement.prototype.getBoundingClientRect = () => rect;
      HTMLElement.prototype.getClientRects = () => [rect];
      dom.window.Range.prototype.getBoundingClientRect = () => rect;
      dom.window.Range.prototype.getClientRects = () => [rect];
      const requests = [], releases = [];
      let committed = null;
      globalThis.fetch = async (path, options = {}) => {
        if (path === '/api/apps') return Response.json([]);
        if (path === '/api/trust') return Response.json({});
        if (path === '/api/speech') return Response.json({ transcription: true });
        assert.equal(path, '/api/messages');
        const message = JSON.parse(options.body);
        requests.push(message);
        if (committed)
          return message.clientMessageId === committed.clientMessageId
            ? Response.json({
                error: 'This message ID is already in use. Send this as a new message.',
              }, { status: 409 })
            : Response.json({ messageId: message.clientMessageId, turnId: 'synthetic-duplicate-turn' });
        return new Promise((resolve, reject) => releases.push({ resolve, reject }));
      };
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { Chat } = await import('./src/web/pages/chat.tsx');
      const ids = [
        '00000000-0000-4000-8000-000000000701',
        '00000000-0000-4000-8000-000000000702',
        '00000000-0000-4000-8000-000000000703',
      ];
      const messages = ids.map((id, index) => ({
        id, role: 'assistant', text: 'Synthetic confirmation ' + index,
        attachments: [], turnId: 'synthetic-turn-' + index, createdAt: '2026-10-26T12:00:00Z',
      }));
      const draft = 'Synthetic cancellation draft';
      const draftKey = 'nod.chat-draft.synthetic-owner.synthetic-thread';
      const saveDraft = reply => localStorage.setItem(draftKey, JSON.stringify({
        version: 1, text: draft, reply, attachments: [], missing: [],
      }));
      saveDraft(null);
      let state = {
        threadId: 'synthetic-thread', turns: [], activity: [], tasks: [],
        verificationRequests: [], configuration: { llmReady: true }, messages,
      };
      let root = createRoot(document.getElementById('root'));
      const render = () => act(async () => root.render(createElement(Chat, {
        ownerId: 'synthetic-owner', state, streams: {}, refresh: async () => {},
      })));
      const settle = async check => {
        for (let i = 0; i < 100 && !check(); i++)
          await act(async () => new Promise(resolve => setTimeout(resolve, 10)));
        assert.ok(check(), 'Expected reply transition to settle');
      };
      const reply = async id => {
        const button = document.querySelector('[data-message-id="' + id + '"] [aria-label="Reply to message"]');
        assert.ok(button, 'Expected visible reply target ' + id);
        await act(async () => button.click());
        assert.ok(document.querySelector('.composer-reply'));
      };
      const submit = () => act(async () =>
        document.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
      const hasDraft = () => document.querySelector('[contenteditable]')?.textContent === draft;
      try {
        await render();
        await settle(hasDraft);
        await reply(ids[0]);
        state = { ...state, hiddenMessageIds: [ids[0]] };
        await render();
        assert.equal(document.querySelector('.composer-reply'), null);
        assert.ok(hasDraft());
        assert.equal(JSON.parse(localStorage.getItem(draftKey)).reply, null);
        await act(async () => root.unmount());
        saveDraft({ id: ids[0], role: 'assistant', text: messages[0].text });
        root = createRoot(document.getElementById('root'));
        await render();
        await settle(hasDraft);
        assert.equal(document.querySelector('.composer-reply'), null);
        await reply(ids[1]);
        await submit();
        await settle(() => requests.length === 1);
        assert.equal(requests[0].replyToMessageId, ids[1]);
        await act(async () => releases[0].resolve(Response.json({
          error: 'The reply is unavailable in this conversation.',
        }, { status: 404 })));
        await settle(() => hasDraft() && !document.querySelector('.composer-reply'));
        await submit();
        await settle(() => requests.length === 2);
        assert.equal(requests[1].replyToMessageId, undefined);
        assert.notEqual(requests[1].clientMessageId, requests[0].clientMessageId);
        await act(async () => releases[1].reject(new TypeError('Synthetic plain response lost')));
        await settle(hasDraft);
        state = { ...state, hiddenMessageIds: [ids[0], ids[1]] };
        await render();
        await reply(ids[2]);
        await submit();
        await settle(() => requests.length === 3);
        assert.equal(requests[2].replyToMessageId, ids[2]);
        committed = requests[2];
        await act(async () => releases[2].reject(new TypeError('Synthetic response lost')));
        await settle(() => hasDraft() && document.querySelector('.composer-reply'));
        state = { ...state, hiddenMessageIds: ids, messages: [...messages, {
          id: committed.clientMessageId, role: 'user', text: draft, attachments: [],
          replyToMessageId: ids[2], turnId: 'synthetic-committed-turn', createdAt: '2026-10-26T12:01:00Z',
        }] };
        await render();
        await settle(() => hasDraft() && !document.querySelector('.composer-reply'));
        await submit();
        await settle(() => requests.length === 4);
        assert.equal(requests[3].replyToMessageId, undefined);
        assert.notEqual(requests[3].clientMessageId, committed.clientMessageId);
        assert.equal(requests[3].text, draft);
        assert.ok(document.querySelector('[data-message-id="' + committed.clientMessageId + '"]'));
        assert.equal(document.querySelector('[role="alert"]'), null);
        await act(async () => root.unmount());
        committed = null;
        saveDraft(null);
        state = { ...state, hiddenMessageIds: [], messages };
        root = createRoot(document.getElementById('root'));
        await render();
        await settle(hasDraft);
        await reply(ids[0]);
        await submit();
        await settle(() => requests.length === 5);
        await act(async () => releases.at(-1).reject(new TypeError('Synthetic ordinary reply response lost')));
        await settle(() => hasDraft() && document.querySelector('.composer-reply'));
        state = { ...state, messages: [], chatClearedAt: '2026-10-26T12:02:00.000000Z' };
        await render();
        await settle(() => hasDraft() && !document.querySelector('.composer-reply'));
        await submit();
        await settle(() => requests.length === 6);
        assert.equal(requests[5].replyToMessageId, undefined);
        assert.notEqual(requests[5].clientMessageId, requests[4].clientMessageId);
        assert.equal(requests[5].chatClearedAt, state.chatClearedAt);
        await act(async () => releases.at(-1).resolve(Response.json({
          messageId: requests[5].clientMessageId, turnId: 'synthetic-fresh-chat-turn',
        })));
      } finally {
        await act(async () => root.unmount());
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  });

  test('chat reloads older history after hidden confirmations exceed the ID window', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid', pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window, document: dom.window.document,
        IS_REACT_ACT_ENVIRONMENT: true, localStorage: dom.window.localStorage,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of ['Node', 'NodeFilter', 'Element', 'HTMLElement', 'HTMLInputElement',
        'HTMLButtonElement', 'MutationObserver', 'Event', 'KeyboardEvent', 'CustomEvent', 'DOMParser'])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      HTMLElement.prototype.scrollTo = () => {};
      HTMLElement.prototype.scrollIntoView = () => {};
      const rect = { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
      HTMLElement.prototype.getBoundingClientRect = () => rect;
      HTMLElement.prototype.getClientRects = () => [rect];
      dom.window.Range.prototype.getBoundingClientRect = () => rect;
      dom.window.Range.prototype.getClientRects = () => [rect];
      document.hasFocus = () => true;
      const older = {
        id: '00000000-0000-4000-8000-000000000801', role: 'assistant',
        text: 'Older synthetic confirmation', attachments: [], turnId: 'synthetic-old-turn',
        createdAt: '2026-10-25T12:00:00Z',
      };
      const stale = { ...older, id: '00000000-0000-4000-8000-000000000802',
        text: 'Another retired confirmation', createdAt: '2026-10-24T12:00:00Z' };
      const latest = Array.from({ length: 150 }, (_, index) => ({
        id: '00000000-0000-4000-8000-' + String(1000 + index).padStart(12, '0'),
        role: 'assistant', text: 'Recent synthetic message ' + index, attachments: [],
        turnId: 'synthetic-recent-turn',
        createdAt: new Date(Date.parse('2026-10-26T12:00:00Z') + index * 60_000).toISOString(),
      }));
      const recentHidden = Array.from({ length: 150 }, (_, index) =>
        '00000000-0000-4000-8000-' + String(5000 + index).padStart(12, '0'));
      const unreadTarget = latest[51];
      const readCursor = { createdAt: latest[50].createdAt, messageIds: [latest[50].id] };
      const threadId = '00000000-0000-4000-8000-000000000811';
      const draft = 'Synthetic older reply';
      const draftKey = 'nod.chat-draft.synthetic-owner.' + threadId;
      localStorage.setItem(draftKey,
        JSON.stringify({ version: 1, text: draft, reply: null, attachments: [], missing: [] }));
      let retired = false, oldHistory = null, validReload = null, freshPages = 0, aroundChecks = 0;
      const rejectSend = [];
      const sends = [];
      globalThis.fetch = async (path, options = {}) => {
        if (path === '/api/apps') return Response.json([]);
        if (path === '/api/trust') return Response.json({});
        if (path === '/api/speech') return Response.json({ transcription: true });
        if (path === '/api/messages/around/' + older.id) {
          aroundChecks++;
          if (!retired && state.hiddenMessageCount === 152 && aroundChecks === 2)
            throw new TypeError('Synthetic availability check offline');
          return retired
            ? Response.json({ error: 'Message not found.' }, { status: 404 })
            : Response.json([older]);
        }
        if (String(path).startsWith('/api/messages?')) {
          const beforeId = new URL(String(path), 'https://nod.fixture.invalid').searchParams.get('beforeId');
          if (!retired && state.hiddenMessageCount === 152 && beforeId === latest[0].id)
            return new Promise(resolve => { validReload = resolve; });
          if (!retired && beforeId === older.id)
            return new Promise(resolve => { oldHistory = resolve; });
          if (retired) {
            freshPages++;
            return Response.json({ messages: [], hasMore: false });
          }
          return Response.json({ messages: [older], hasMore: true });
        }
        assert.equal(path, '/api/messages');
        const body = JSON.parse(options.body);
        sends.push(body);
        if (sends.length <= 2)
          return new Promise((_resolve, reject) => { rejectSend.push(reject); });
        return Response.json({ messageId: body.clientMessageId, turnId: 'synthetic-sent-turn' });
      };
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { Chat } = await import('./src/web/pages/chat.tsx');
      let state = {
        threadId, turns: [], activity: [], tasks: [], verificationRequests: [],
        configuration: { llmReady: true }, messages: latest, hasEarlierMessages: true,
        hiddenMessageCount: 151, hiddenMessageIds: recentHidden,
      };
      const root = createRoot(document.getElementById('root'));
      const render = () => act(async () => root.render(createElement(Chat, {
        ownerId: 'synthetic-owner', state, streams: {}, refresh: async () => {},
        readCursor,
      })));
      const settle = async check => {
        for (let i = 0; i < 100 && !check(); i++)
          await act(async () => new Promise(resolve => setTimeout(resolve, 10)));
        assert.ok(check(), 'Expected hidden-history transition to settle');
      };
      const hasDraft = () => document.querySelector('[contenteditable]')?.textContent === draft;
      const visible = id => Boolean(document.querySelector('[data-message-id="' + id + '"]'));
      const firstUnread = () => document.querySelector('.unread-divider')?.nextElementSibling?.getAttribute('data-message-id');
      const submit = () => act(async () => document.querySelector('form').dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true })));
      try {
        await render();
        await settle(hasDraft);
        assert.equal(firstUnread(), unreadTarget.id);
        await act(async () => window.dispatchEvent(new CustomEvent('nod:focus-message', {
          detail: { messageId: older.id },
        })));
        await settle(() => visible(older.id));
        await act(async () => new Promise(resolve => setTimeout(resolve, 30)));
        const reply = document.querySelector('[data-message-id="' + older.id + '"] [aria-label="Reply to message"]');
        assert.ok(reply);
        await act(async () => reply.click());
        assert.ok(document.querySelector('.composer-reply'));
        await submit();
        await settle(() => sends.length === 1 && rejectSend.length === 1);
        await act(async () => rejectSend[0](new TypeError('Synthetic response lost')));
        await settle(() => hasDraft() && document.querySelector('.composer-reply'));
        state = { ...state, hiddenMessageCount: 152,
          hiddenMessageIds: [unreadTarget.id, ...recentHidden.slice(0, 149)],
          messages: latest.filter(message => message.id !== unreadTarget.id) };
        await render();
        assert.equal(firstUnread(), latest[52].id);
        const retryReply = () => document.querySelector(
          '.composer-reply button[aria-label="Retry reply availability"]');
        await settle(() => aroundChecks >= 2 && validReload && retryReply());
        assert.ok(!document.querySelector('.composer-reply')?.textContent.includes('Older synthetic confirmation'));
        assert.equal(JSON.parse(localStorage.getItem(draftKey)).reply.text, older.text);
        assert.ok(hasDraft());
        await act(async () => new Promise(resolve => setTimeout(resolve, 20)));
        assert.equal(aroundChecks, 2);
        await act(async () => retryReply().click());
        await settle(() => aroundChecks >= 3 &&
          document.querySelector('.composer-reply .message-reply-quote'));
        assert.ok(hasDraft());
        await submit();
        await settle(() => sends.length === 2 && rejectSend.length === 2 &&
          document.querySelector('.message-user .message-reply-quote'));
        assert.ok(aroundChecks >= 3);
        assert.equal(sends[1].clientMessageId, sends[0].clientMessageId);
        assert.equal(sends[1].replyToMessageId, older.id);
        await act(async () => validReload(Response.json({ messages: [older], hasMore: true })));
        await settle(() => visible(older.id));
        const scroll = document.querySelector('.conversation-scroll');
        Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 100 });
        Object.defineProperty(scroll, 'scrollHeight', { configurable: true, value: 200 });
        for (let attempt = 0; attempt < 30 && !oldHistory; attempt++)
          await act(async () => {
            scroll.scrollTop = 0;
            scroll.dispatchEvent(new Event('scroll', { bubbles: true }));
            await new Promise(resolve => setTimeout(resolve, 10));
          });
        assert.ok(oldHistory, 'Expected older pagination to be pending');
        const pendingReply = document.querySelector('[data-message-id="' + older.id + '"] [aria-label="Reply to message"]');
        assert.ok(pendingReply);
        await act(async () => pendingReply.click());
        assert.ok(document.querySelector('.composer-reply'));
        retired = true;
        state = { ...state, hiddenMessageCount: 303, hiddenMessageIds: recentHidden,
          hasEarlierMessages: false };
        await render();
        assert.equal(visible(older.id), false);
        assert.ok(!document.querySelector('.composer-reply')?.textContent.includes('Older synthetic confirmation'));
        assert.ok(document.querySelector('.message-user'));
        assert.equal(document.querySelector('.message-user .message-reply-quote'), null);
        await settle(() => !document.querySelector('.composer-reply'));
        await act(async () => oldHistory(Response.json({ messages: [stale], hasMore: false })));
        await settle(() => freshPages > 0 && !visible(stale.id));
        assert.equal(visible(older.id), false);
        await act(async () => rejectSend[1](new TypeError('Synthetic second response lost')));
        await settle(() => hasDraft() && !document.querySelector('.composer-reply'));
        assert.equal(JSON.parse(localStorage.getItem(draftKey)).reply, null);
        await submit();
        await settle(() => hasDraft() &&
          document.querySelector('[role="alert"]')?.textContent.includes('may have been sent'));
        assert.equal(sends.length, 2);
        assert.ok(hasDraft());
        await submit();
        await settle(() => sends.length === 3);
        assert.equal(sends[2].replyToMessageId, undefined);
        assert.notEqual(sends[2].clientMessageId, sends[0].clientMessageId);
        assert.equal(sends[2].text, draft);
      } finally {
        await act(async () => root.unmount());
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  });

  test('chat keeps each chat draft when switching between the main chat and a bot chat', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid', pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window, document: dom.window.document,
        IS_REACT_ACT_ENVIRONMENT: true, localStorage: dom.window.localStorage,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of ['Node', 'NodeFilter', 'Element', 'HTMLElement', 'HTMLInputElement',
        'HTMLButtonElement', 'MutationObserver', 'Event', 'KeyboardEvent', 'CustomEvent', 'DOMParser'])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      HTMLElement.prototype.scrollTo = () => {};
      HTMLElement.prototype.scrollIntoView = () => {};
      const rect = { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
      HTMLElement.prototype.getBoundingClientRect = () => rect;
      HTMLElement.prototype.getClientRects = () => [rect];
      dom.window.Range.prototype.getBoundingClientRect = () => rect;
      dom.window.Range.prototype.getClientRects = () => [rect];
      document.hasFocus = () => true;
      const threadId = '00000000-0000-4000-8000-000000000911';
      const bot = { id: '00000000-0000-4000-8000-000000000912', name: 'Synthetic helper', avatar: '' };
      const mainKey = 'nod.chat-draft.synthetic-owner.' + threadId;
      const botKey = mainKey + '.' + bot.id;
      const artifact = {
        id: '00000000-0000-4000-8000-000000000913', name: 'Synthetic helper notes.txt',
        mimeType: 'text/plain', size: 12, url: '/api/artifacts/00000000-0000-4000-8000-000000000913',
      };
      const mainDraft = 'Synthetic main draft';
      const botDraft = 'Synthetic helper draft';
      localStorage.setItem(mainKey,
        JSON.stringify({ version: 1, text: mainDraft, reply: null, attachments: [], missing: [] }));
      localStorage.setItem(botKey,
        JSON.stringify({ version: 1, text: botDraft, reply: null, attachments: [artifact], missing: [] }));
      const sends = [];
      globalThis.fetch = async (path, options = {}) => {
        if (path === '/api/apps') return Response.json([]);
        if (path === '/api/trust') return Response.json({});
        if (path === '/api/speech') return Response.json({ transcription: true });
        if (path === '/api/uploads/renew') {
          const { ids } = JSON.parse(options.body);
          return Response.json(ids.includes(artifact.id) ? [artifact] : []);
        }
        if (path === '/api/messages' && options.method === 'POST') {
          const body = JSON.parse(options.body);
          sends.push(body);
          return Response.json({ messageId: body.clientMessageId, turnId: 'synthetic-sent-turn' });
        }
        return Response.json({ messages: [], hasMore: false });
      };
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { Chat } = await import('./src/web/pages/chat.tsx');
      const state = {
        threadId, turns: [], activity: [], tasks: [], verificationRequests: [],
        configuration: { llmReady: true }, hasEarlierMessages: false,
        messages: [{ id: '00000000-0000-4000-8000-000000000914', role: 'assistant',
          text: 'Synthetic conversation', attachments: [], turnId: null, createdAt: '2026-10-26T12:00:00Z' }],
      };
      const root = createRoot(document.getElementById('root'));
      const open = (chat) => act(async () => root.render(createElement(Chat, {
        ownerId: 'synthetic-owner', state, streams: {}, refresh: async () => {}, chat,
      })));
      const settle = async check => {
        for (let i = 0; i < 100 && !check(); i++)
          await act(async () => new Promise(resolve => setTimeout(resolve, 10)));
        assert.ok(check(), 'Expected chat switch to settle');
      };
      const field = () => document.querySelector('[contenteditable]');
      const shown = () => field()?.textContent;
      const attached = () => document.querySelector('.composer')?.textContent.includes(artifact.name);
      const saved = key => JSON.parse(localStorage.getItem(key) ?? 'null')?.text;
      const type = text => act(async () => {
        field().editor.commands.focus('end');
        field().editor.commands.insertContent(text);
      });
      try {
        await open(undefined);
        await settle(() => shown() === mainDraft);
        assert.equal(attached(), false);
        await open(bot);
        await settle(() => shown() === botDraft && attached());
        await type(' with an edit');
        await open(undefined);
        assert.equal(saved(botKey), botDraft + ' with an edit');
        await settle(() => shown() === mainDraft);
        assert.equal(attached(), false);
        await type(' and a question');
        await open(bot);
        assert.equal(saved(mainKey), mainDraft + ' and a question');
        await settle(() => shown() === botDraft + ' with an edit' && attached());
        await act(async () => new Promise(resolve => setTimeout(resolve, 450)));
        assert.equal(saved(mainKey), mainDraft + ' and a question');
        assert.equal(saved(botKey), botDraft + ' with an edit');
        await open(undefined);
        await settle(() => shown() === mainDraft + ' and a question');
        await act(async () => document.querySelector('form').dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true })));
        await settle(() => sends.length === 1);
        assert.equal(sends[0].text, mainDraft + ' and a question');
        assert.deepEqual(sends[0].attachments ?? [], []);
        await settle(() => saved(mainKey) === undefined);
        assert.equal(saved(botKey), botDraft + ' with an edit');
        assert.equal(JSON.parse(localStorage.getItem(botKey)).attachments[0].id, artifact.id);
      } finally {
        await act(async () => root.unmount());
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  });

  test('chat removes a cached older reply quote when its target becomes hidden', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid', pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window, document: dom.window.document,
        IS_REACT_ACT_ENVIRONMENT: true, localStorage: dom.window.localStorage,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of ['Node', 'NodeFilter', 'Element', 'HTMLElement', 'HTMLInputElement',
        'HTMLButtonElement', 'MutationObserver', 'Event', 'KeyboardEvent', 'CustomEvent', 'DOMParser'])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      HTMLElement.prototype.scrollTo = () => {};
      HTMLElement.prototype.scrollIntoView = () => {};
      const rect = { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
      HTMLElement.prototype.getBoundingClientRect = () => rect;
      HTMLElement.prototype.getClientRects = () => [rect];
      dom.window.Range.prototype.getBoundingClientRect = () => rect;
      dom.window.Range.prototype.getClientRects = () => [rect];
      const target = {
        id: '00000000-0000-4000-8000-000000000851', role: 'assistant',
        text: 'Older synthetic confirmation', attachments: [],
        turnId: 'synthetic-old-turn', createdAt: '2026-10-25T12:00:00Z',
      };
      const olderReply = {
        id: '00000000-0000-4000-8000-000000000852', role: 'user',
        text: 'Synthetic response', attachments: [], replyToMessageId: target.id,
        replyTo: { id: target.id, role: target.role, text: target.text },
        turnId: 'synthetic-reply-turn', createdAt: '2026-10-25T12:01:00Z',
      };
      const recent = {
        id: '00000000-0000-4000-8000-000000000853', role: 'assistant',
        text: 'Recent synthetic message', attachments: [],
        turnId: 'synthetic-recent-turn', createdAt: '2026-10-26T12:00:00Z',
      };
      globalThis.fetch = async path => {
        if (path === '/api/apps') return Response.json([]);
        if (path === '/api/trust') return Response.json({});
        if (path === '/api/speech') return Response.json({ transcription: true });
        if (path === '/api/messages/around/' + olderReply.id)
          return Response.json([target, olderReply]);
        if (String(path).startsWith('/api/messages?'))
          return Response.json({ messages: [], hasMore: false });
        throw new Error('Unexpected request: ' + path);
      };
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { Chat } = await import('./src/web/pages/chat.tsx');
      let state = {
        threadId: '00000000-0000-4000-8000-000000000854',
        turns: [], activity: [], tasks: [], verificationRequests: [],
        configuration: { llmReady: true }, messages: [recent], hasEarlierMessages: true,
        hiddenMessageCount: 0, hiddenMessageIds: [],
      };
      const root = createRoot(document.getElementById('root'));
      const render = () => act(async () => root.render(createElement(Chat, {
        ownerId: 'synthetic-owner', state, streams: {}, refresh: async () => {},
      })));
      const quote = () => document.querySelector(
        '[data-message-id="' + olderReply.id + '"] .message-reply-quote');
      try {
        await render();
        await act(async () => window.dispatchEvent(new CustomEvent('nod:focus-message', {
          detail: { messageId: olderReply.id },
        })));
        for (let attempt = 0; attempt < 100 && !quote(); attempt++)
          await act(async () => new Promise(resolve => setTimeout(resolve, 10)));
        assert.ok(quote(), 'Expected the older persisted reply quote to load');
        state = { ...state, hiddenMessageCount: 1, hiddenMessageIds: [target.id] };
        await render();
        assert.ok(document.querySelector('[data-message-id="' + olderReply.id + '"]'));
        assert.equal(document.querySelector('[data-message-id="' + target.id + '"]'), null);
        assert.equal(quote(), null);
      } finally {
        await act(async () => root.unmount());
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  });

  test('chat resumes history after a failed focus check and cancels pending focus on Return', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid', pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window, document: dom.window.document,
        IS_REACT_ACT_ENVIRONMENT: true, localStorage: dom.window.localStorage,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of ['Node', 'NodeFilter', 'Element', 'HTMLElement', 'HTMLInputElement',
        'HTMLButtonElement', 'MutationObserver', 'Event', 'KeyboardEvent', 'CustomEvent', 'DOMParser'])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      HTMLElement.prototype.scrollTo = () => {};
      HTMLElement.prototype.scrollIntoView = () => {};
      const rect = { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
      HTMLElement.prototype.getBoundingClientRect = () => rect;
      HTMLElement.prototype.getClientRects = () => [rect];
      dom.window.Range.prototype.getBoundingClientRect = () => rect;
      dom.window.Range.prototype.getClientRects = () => [rect];
      document.hasFocus = () => true;
      const replyTarget = {
        id: '00000000-0000-4000-8000-000000000861', role: 'assistant',
        text: 'Recent synthetic message', attachments: [],
        turnId: 'synthetic-recent-turn', createdAt: '2026-10-26T12:00:00Z',
      };
      const focusTarget = {
        id: '00000000-0000-4000-8000-000000000862', role: 'assistant',
        text: 'Older synthetic message', attachments: [],
        turnId: 'synthetic-focus-turn', createdAt: '2026-10-25T12:00:00Z',
      };
      const earlier = {
        id: '00000000-0000-4000-8000-000000000863', role: 'assistant',
        text: 'Earlier synthetic page', attachments: [],
        turnId: 'synthetic-earlier-turn', createdAt: '2026-10-24T12:00:00Z',
      };
      const threadId = '00000000-0000-4000-8000-000000000864';
      const draft = 'Synthetic reply draft';
      const draftKey = 'nod.chat-draft.synthetic-owner.' + threadId;
      localStorage.setItem(draftKey, JSON.stringify({
        version: 1, text: draft, reply: null, attachments: [], missing: [],
      }));
      const hiddenIds = Array.from({ length: 150 }, (_, index) =>
        '00000000-0000-4000-8000-' + String(6000 + index).padStart(12, '0'));
      let state = {
        threadId, turns: [], activity: [], tasks: [], verificationRequests: [],
        configuration: { llmReady: true }, messages: [replyTarget], hasEarlierMessages: true,
        hiddenMessageCount: 151, hiddenMessageIds: hiddenIds,
      };
      let visible = true, focusChecks = 0, historyChecks = 0;
      globalThis.fetch = async path => {
        if (path === '/api/apps') return Response.json([]);
        if (path === '/api/trust') return Response.json({});
        if (path === '/api/speech') return Response.json({ transcription: true });
        if (path === '/api/messages/around/' + focusTarget.id) {
          focusChecks++;
          if (focusChecks === 1) return Response.json([focusTarget]);
          throw new TypeError('Synthetic focus validation offline');
        }
        if (String(path).startsWith('/api/messages?')) {
          historyChecks++;
          return Response.json(historyChecks === 1
            ? { messages: [], hasMore: true }
            : { messages: [earlier], hasMore: false });
        }
        throw new Error('Unexpected request: ' + path);
      };
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { Chat } = await import('./src/web/pages/chat.tsx');
      let root = createRoot(document.getElementById('root'));
      const render = () => act(async () => root.render(createElement(Chat, {
        ownerId: 'synthetic-owner', state, streams: {}, refresh: async () => {}, visible,
      })));
      const settle = async check => {
        for (let attempt = 0; attempt < 100 && !check(); attempt++)
          await act(async () => new Promise(resolve => setTimeout(resolve, 10)));
        assert.ok(check(), 'Expected focus navigation to settle');
      };
      const messageVisible = id => Boolean(document.querySelector('[data-message-id="' + id + '"]'));
      const hasDraft = () => document.querySelector('[contenteditable]')?.textContent === draft;
      const pageFromTop = async check => {
        const scroll = document.querySelector('.conversation-scroll');
        Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 100 });
        Object.defineProperty(scroll, 'scrollHeight', { configurable: true, value: 200 });
        for (let attempt = 0; attempt < 30 && !check(); attempt++)
          await act(async () => {
            scroll.scrollTop = 0;
            scroll.dispatchEvent(new Event('scroll', { bubbles: true }));
            await new Promise(resolve => setTimeout(resolve, 10));
          });
        assert.ok(check(), 'Expected ordinary history pagination');
      };
      try {
        await render();
        await settle(hasDraft);
        visible = false;
        await render();
        await act(async () => window.dispatchEvent(new CustomEvent('nod:focus-message', {
          detail: { messageId: focusTarget.id },
        })));
        await settle(() => focusChecks === 1 && messageVisible(focusTarget.id));
        const reply = document.querySelector(
          '[data-message-id="' + focusTarget.id + '"] [aria-label="Reply to message"]');
        assert.ok(reply);
        await act(async () => reply.click());
        await settle(() => JSON.parse(localStorage.getItem(draftKey)).reply?.id === focusTarget.id);
        state = { ...state, hiddenMessageCount: 152 };
        await render();
        await settle(() => focusChecks === 2 && historyChecks >= 1 &&
          document.querySelector('[role="alert"]')?.textContent.includes('offline'));
        visible = true;
        await render();
        await pageFromTop(() => historyChecks >= 2 && messageVisible(earlier.id));
        assert.ok(hasDraft());
        assert.ok(document.querySelector('.composer-reply button[aria-label="Retry reply availability"]'));
        assert.equal(JSON.parse(localStorage.getItem(draftKey)).reply.id, focusTarget.id);

        await act(async () => root.unmount());
        root = createRoot(document.getElementById('root'));
        const pendingTarget = { ...focusTarget,
          id: '00000000-0000-4000-8000-000000000865' };
        const returnedPage = { ...earlier,
          id: '00000000-0000-4000-8000-000000000866' };
        let releaseFocus = null, returnedHistory = 0;
        state = { ...state,
          threadId: '00000000-0000-4000-8000-000000000867',
          messages: [replyTarget], hiddenMessageCount: 0, hiddenMessageIds: [],
        };
        globalThis.fetch = async path => {
          if (path === '/api/apps') return Response.json([]);
          if (path === '/api/trust') return Response.json({});
          if (path === '/api/speech') return Response.json({ transcription: true });
          if (path === '/api/messages/around/' + pendingTarget.id)
            return new Promise(resolve => { releaseFocus = resolve; });
          if (String(path).startsWith('/api/messages?')) {
            returnedHistory++;
            return Response.json({ messages: [returnedPage], hasMore: false });
          }
          throw new Error('Unexpected request: ' + path);
        };
        await render();
        await act(async () => window.dispatchEvent(new CustomEvent('nod:focus-message', {
          detail: { messageId: pendingTarget.id },
        })));
        const returnButton = () => Array.from(document.querySelectorAll('.chat-jump-actions button'))
          .find(button => button.textContent.includes('Return to previous position'));
        await settle(() => releaseFocus && returnButton());
        await act(async () => returnButton().click());
        assert.equal(returnButton(), undefined);
        await act(async () => releaseFocus(Response.json([pendingTarget])));
        await act(async () => new Promise(resolve => setTimeout(resolve, 20)));
        assert.equal(messageVisible(pendingTarget.id), false);
        await pageFromTop(() => returnedHistory >= 1 && messageVisible(returnedPage.id));
      } finally {
        await act(async () => root.unmount());
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  });

  test('chat keeps its place across refocus and hidden-message changes and marks read when a dialog closes', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid', pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window, document: dom.window.document,
        IS_REACT_ACT_ENVIRONMENT: true, localStorage: dom.window.localStorage,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of ['Node', 'NodeFilter', 'Element', 'HTMLElement', 'HTMLInputElement',
        'HTMLButtonElement', 'MutationObserver', 'Event', 'KeyboardEvent', 'CustomEvent', 'DOMParser'])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      let dividerJumps = 0;
      HTMLElement.prototype.scrollTo = () => {};
      HTMLElement.prototype.scrollIntoView = function () {
        if (this.classList.contains('unread-divider')) dividerJumps++;
      };
      const rect = { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
      HTMLElement.prototype.getBoundingClientRect = () => rect;
      HTMLElement.prototype.getClientRects = () => [rect];
      dom.window.Range.prototype.getBoundingClientRect = () => rect;
      dom.window.Range.prototype.getClientRects = () => [rect];
      let focused = true, shown = 'visible';
      document.hasFocus = () => focused;
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => shown });
      const message = index => ({
        id: '00000000-0000-4000-8000-' + String(900 + index).padStart(12, '0'),
        role: 'assistant', text: 'Synthetic reply ' + index, attachments: [],
        turnId: 'synthetic-turn-' + index,
        createdAt: new Date(Date.parse('2026-10-26T12:00:00Z') + index * 60_000).toISOString(),
      });
      const opened = [message(0), message(1), message(2)];
      const cursorAt = item => ({ createdAt: item.createdAt, messageIds: [item.id] });
      let readCursor = cursorAt(opened[2]);
      globalThis.fetch = async path => {
        if (path === '/api/apps') return Response.json([]);
        if (path === '/api/trust') return Response.json({});
        if (path === '/api/speech') return Response.json({ transcription: true });
        throw new Error('Unexpected request: ' + path);
      };
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { Chat } = await import('./src/web/pages/chat.tsx');
      let state = {
        threadId: '00000000-0000-4000-8000-000000000990', turns: [], activity: [], tasks: [],
        verificationRequests: [], configuration: { llmReady: true }, messages: opened,
        hasEarlierMessages: false, hiddenMessageCount: 0, hiddenMessageIds: [],
      };
      let visible = true, reads = 0;
      const root = createRoot(document.getElementById('root'));
      const render = () => act(async () => root.render(createElement(Chat, {
        ownerId: 'synthetic-owner', state, streams: {}, refresh: async () => {}, visible,
        readCursor, onReadLatest: () => { reads++; readCursor = cursorAt(state.messages.at(-1)); },
      })));
      const wait = () => act(async () => new Promise(resolve => setTimeout(resolve, 30)));
      const firstUnread = () =>
        document.querySelector('.unread-divider')?.nextElementSibling?.getAttribute('data-message-id') ?? null;
      try {
        await render();
        await wait();
        const scroll = document.querySelector('.conversation-scroll');
        Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 100 });
        let height = 100, top = 0;
        Object.defineProperty(scroll, 'scrollHeight', { configurable: true, get: () => height });
        Object.defineProperty(scroll, 'scrollTop', {
          configurable: true, get: () => top, set: value => { top = Math.max(0, Math.min(value, height - 100)); },
        });
        const away = async (change, back) => {
          focused = false;
          await act(async () => window.dispatchEvent(new Event('blur')));
          state = { ...state, messages: [...state.messages, change] };
          await render();
          focused = true;
          await act(async () => window.dispatchEvent(new Event('focus')));
          await wait();
          assert.equal(firstUnread(), back);
        };
        assert.equal(firstUnread(), null);
        const seen = reads;

        focused = false;
        await act(async () => window.dispatchEvent(new Event('blur')));
        state = { ...state, messages: [...opened, message(3)] };
        await render();
        focused = true;
        await act(async () => window.dispatchEvent(new Event('focus')));
        await wait();
        assert.equal(firstUnread(), message(3).id);
        assert.equal(reads, seen, 'Expected replies from the background to stay unread on refocus');

        shown = 'hidden';
        await act(async () => document.dispatchEvent(new Event('visibilitychange')));
        state = { ...state, messages: [...state.messages, message(4)] };
        await render();
        shown = 'visible';
        await act(async () => document.dispatchEvent(new Event('visibilitychange')));
        await wait();
        assert.equal(firstUnread(), message(3).id);
        assert.equal(reads, seen);

        state = { ...state, hiddenMessageCount: 1, hiddenMessageIds: [message(9).id] };
        await render();
        await wait();
        assert.equal(firstUnread(), message(3).id);
        assert.equal(dividerJumps, 0);
        assert.equal(reads, seen);

        await act(async () => scroll.dispatchEvent(new Event('wheel', { bubbles: true })));
        await wait();
        assert.ok(reads > seen, 'Expected a wheel that moves nothing after refocus to mark the chat read');
        await render();

        let held = reads;
        await away(message(5), message(5).id);
        assert.equal(reads, held);
        height = 300;
        await act(async () => scroll.dispatchEvent(new Event('scroll')));
        top = 0;
        await act(async () => scroll.dispatchEvent(new Event('scroll')));
        await wait();
        await act(async () => document.querySelector('.jump-latest').click());
        top = 200;
        await act(async () => scroll.dispatchEvent(new Event('scroll')));
        await wait();
        assert.ok(reads > held, 'Expected Back to latest after refocus to mark the chat read');
        await render();

        visible = false;
        await render();
        state = { ...state, messages: [...state.messages, message(6)] };
        visible = true;
        await render();
        await wait();
        assert.equal(firstUnread(), message(6).id);
        assert.equal(dividerJumps, 1);
        await render();

        const dialog = document.createElement('div');
        dialog.setAttribute('role', 'dialog');
        document.body.append(dialog);
        state = { ...state, messages: [...state.messages, message(7)] };
        await render();
        await wait();
        const before = reads;
        dialog.remove();
        await wait();
        assert.ok(reads > before, 'Expected closing a dialog at the bottom to mark the chat read');
        await render();

        held = reads;
        await away(message(8), message(8).id);
        assert.equal(reads, held);
        for (const target of ['.composer-wrap', '.conversation-scroll'])
          await act(async () => document.querySelector(target)
            .dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Meta', metaKey: true })));
        await wait();
        assert.equal(reads, held, 'Expected a bare modifier key to keep background replies unread');
        await act(async () => document.querySelector('.composer-wrap')
          .dispatchEvent(new Event('input', { bubbles: true })));
        await wait();
        assert.ok(reads > held, 'Expected typing after refocus to mark the chat read');
        await render();

        for (const [index, target] of [[10, '.composer-wrap'], [11, '.conversation-scroll']]) {
          held = reads;
          await away(message(index), message(index).id);
          assert.equal(reads, held);
          await act(async () => document.querySelector(target)
            .dispatchEvent(new Event('pointerdown', { bubbles: true })));
          await wait();
          assert.ok(reads > held, 'Expected a click after refocus to mark the chat read');
          await render();
        }

        for (const [index, eventInit] of [
          [12, { key: 'ArrowDown', metaKey: true }],
          [13, { key: 'End', ctrlKey: true }],
          [14, { key: 'PageDown' }],
        ]) {
          held = reads;
          await away(message(index), message(index).id);
          assert.equal(reads, held);
          for (const ignored of [
            { key: 'c', ctrlKey: true },
            { key: 'Tab', metaKey: true },
          ]) {
            await act(async () => scroll.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...ignored })));
          }
          await wait();
          assert.equal(reads, held, 'Expected non-reading shortcuts to keep background replies unread');
          await act(async () => scroll.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...eventInit })));
          await wait();
          assert.ok(reads > held, 'Expected scroll key ' + eventInit.key + ' after refocus to mark the chat read');
          await render();
        }

        visible = false;
        await render();
        const firstVisitUnread = message(15);
        const secondVisitUnread = message(16);
        state = { ...state, messages: [...state.messages, firstVisitUnread, secondVisitUnread] };
        visible = true;
        await render();
        await wait();
        assert.equal(firstUnread(), firstVisitUnread.id);
        await act(async () => scroll.dispatchEvent(new Event('scroll')));
        await wait();
        await render();

        state = {
          ...state,
          hiddenMessageCount: state.hiddenMessageCount + 1,
          hiddenMessageIds: [...state.hiddenMessageIds, firstVisitUnread.id],
        };
        await render();
        await wait();
        assert.equal(
          firstUnread(),
          secondVisitUnread.id,
          'Expected hiding the boundary to move to the next unread message from the visit',
        );

        state = {
          ...state,
          hiddenMessageCount: state.hiddenMessageCount + 1,
          hiddenMessageIds: [...state.hiddenMessageIds, secondVisitUnread.id],
        };
        await render();
        await wait();
        assert.equal(firstUnread(), null);

        state = { ...state, messages: [...state.messages, message(17)] };
        await render();
        await wait();
        assert.equal(
          firstUnread(),
          null,
          'Expected hiding the unread boundary not to move the divider to new live replies',
        );

        const firstReturnReply = message(18);
        const secondReturnReply = message(19);
        held = reads;
        await away(firstReturnReply, firstReturnReply.id);
        assert.equal(reads, held);
        await away(secondReturnReply, firstReturnReply.id);
        assert.equal(reads, held);

        state = {
          ...state,
          hiddenMessageCount: state.hiddenMessageCount + 1,
          hiddenMessageIds: [...state.hiddenMessageIds, firstReturnReply.id],
        };
        await render();
        await wait();
        assert.equal(
          firstUnread(),
          secondReturnReply.id,
          'Expected hiding the first background reply after two returns to keep the divider on the second unread reply',
        );
      } finally {
        await act(async () => root.unmount());
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  });

  test('chat keeps the reading position when refocus moves the New messages line', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid', pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window, document: dom.window.document,
        IS_REACT_ACT_ENVIRONMENT: true, localStorage: dom.window.localStorage,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of ['Node', 'NodeFilter', 'Element', 'HTMLElement', 'HTMLInputElement',
        'HTMLButtonElement', 'MutationObserver', 'Event', 'KeyboardEvent', 'CustomEvent', 'DOMParser'])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      let focused = true;
      document.hasFocus = () => focused;
      HTMLElement.prototype.scrollTo = () => {};
      HTMLElement.prototype.scrollIntoView = () => {};
      let top = 0;
      const rows = () => Array.from(document.querySelectorAll(
        '.conversation-scroll [data-message-id], .conversation-scroll .unread-divider'));
      const size = row => row.classList.contains('unread-divider') ? 50 : 100;
      const box = y => ({ x: 0, y, left: 0, top: y, right: 100, bottom: y + 100, width: 100, height: 100 });
      HTMLElement.prototype.getBoundingClientRect = function () {
        const all = rows();
        const index = all.indexOf(this);
        if (index < 0) return box(0);
        const y = all.slice(0, index).reduce((sum, row) => sum + size(row), 0) - top;
        return { ...box(y), bottom: y + size(this), height: size(this) };
      };
      HTMLElement.prototype.getClientRects = function () { return [this.getBoundingClientRect()]; };
      dom.window.Range.prototype.getBoundingClientRect = () => box(0);
      dom.window.Range.prototype.getClientRects = () => [box(0)];
      const message = index => ({
        id: '00000000-0000-4000-8000-' + String(600 + index).padStart(12, '0'),
        role: 'assistant', text: 'Synthetic line ' + index, attachments: [],
        turnId: 'synthetic-line-turn-' + index,
        createdAt: new Date(Date.parse('2026-10-26T12:00:00Z') + index * 60_000).toISOString(),
      });
      const cursorAt = item => ({ createdAt: item.createdAt, messageIds: [item.id] });
      let readCursor = cursorAt(message(1));
      globalThis.fetch = async path => {
        if (path === '/api/apps') return Response.json([]);
        if (path === '/api/trust') return Response.json({});
        if (path === '/api/speech') return Response.json({ transcription: true });
        throw new Error('Unexpected request: ' + path);
      };
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { Chat } = await import('./src/web/pages/chat.tsx');
      let state = {
        threadId: '00000000-0000-4000-8000-000000000690', turns: [], activity: [], tasks: [],
        verificationRequests: [], configuration: { llmReady: true },
        messages: Array.from({ length: 6 }, (_, index) => message(index)),
        hasEarlierMessages: false, hiddenMessageCount: 0, hiddenMessageIds: [],
      };
      const root = createRoot(document.getElementById('root'));
      const render = () => act(async () => root.render(createElement(Chat, {
        ownerId: 'synthetic-owner', state, streams: {}, refresh: async () => {}, visible: true,
        readCursor, onReadLatest: () => { readCursor = cursorAt(state.messages.at(-1)); },
      })));
      const wait = () => act(async () => new Promise(resolve => setTimeout(resolve, 30)));
      const firstUnread = () =>
        document.querySelector('.unread-divider')?.nextElementSibling?.getAttribute('data-message-id') ?? null;
      const offsetOf = index =>
        document.querySelector('[data-message-id="' + message(index).id + '"]').getBoundingClientRect().top;
      try {
        await render();
        await wait();
        const scroll = document.querySelector('.conversation-scroll');
        const height = () => rows().reduce((sum, row) => sum + size(row), 0);
        Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 100 });
        Object.defineProperty(scroll, 'scrollHeight', { configurable: true, get: height });
        Object.defineProperty(scroll, 'scrollTop', {
          configurable: true, get: () => top, set: value => { top = Math.max(0, Math.min(value, height() - 100)); },
        });
        assert.equal(firstUnread(), message(2).id);
        await act(async () => scroll.dispatchEvent(new Event('wheel', { bubbles: true })));
        top = height() - 100;
        await act(async () => scroll.dispatchEvent(new Event('scroll')));
        await wait();
        assert.equal(readCursor.messageIds[0], message(5).id);
        await render();
        top = 400;
        await act(async () => scroll.dispatchEvent(new Event('scroll')));
        await wait();
        await render();
        const before = offsetOf(3);

        focused = false;
        await act(async () => window.dispatchEvent(new Event('blur')));
        state = { ...state, messages: [...state.messages, message(6)] };
        await render();
        focused = true;
        await act(async () => window.dispatchEvent(new Event('focus')));
        await wait();
        assert.equal(firstUnread(), message(6).id);
        assert.equal(offsetOf(3), before, 'Expected the reading position to stay when the line moves');
      } finally {
        await act(async () => root.unmount());
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  });

  test('chat does not restore cleared messages from a pending unread lookup after refocus', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid', pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window, document: dom.window.document,
        IS_REACT_ACT_ENVIRONMENT: true, localStorage: dom.window.localStorage,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of ['Node', 'NodeFilter', 'Element', 'HTMLElement', 'HTMLInputElement',
        'HTMLButtonElement', 'MutationObserver', 'Event', 'KeyboardEvent', 'CustomEvent', 'DOMParser'])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      let focused = true;
      document.hasFocus = () => focused;
      HTMLElement.prototype.scrollTo = () => {};
      HTMLElement.prototype.scrollIntoView = () => {};
      const box = { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 };
      HTMLElement.prototype.getBoundingClientRect = () => box;
      HTMLElement.prototype.getClientRects = () => [box];
      dom.window.Range.prototype.getBoundingClientRect = () => box;
      dom.window.Range.prototype.getClientRects = () => [box];
      const message = index => ({
        id: '00000000-0000-4000-8000-' + String(900 + index).padStart(12, '0'),
        role: 'assistant', text: 'Synthetic cleared ' + index, attachments: [],
        turnId: 'synthetic-cleared-turn-' + index,
        createdAt: new Date(Date.parse('2026-10-26T12:00:00Z') + index * 60_000).toISOString(),
      });
      const older = message(0);
      const initial = [message(2), message(3)];
      const readCursor = { createdAt: older.createdAt, messageIds: [older.id] };
      const pendingFetches = [];
      let historyFetches = 0;
      globalThis.fetch = async (path, options = {}) => {
        if (path === '/api/apps') return Response.json([]);
        if (path === '/api/trust') return Response.json({});
        if (path === '/api/speech') return Response.json({ transcription: true });
        if (String(path).startsWith('/api/messages?')) {
          historyFetches++;
          if (historyFetches === 1) {
            return new Promise((resolve, reject) => {
              options.signal?.addEventListener('abort', () => reject(options.signal.reason), { once: true });
              pendingFetches.push(resolve);
            });
          }
          return Response.json({ messages: [], hasMore: false });
        }
        throw new Error('Unexpected request: ' + path);
      };
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { Chat } = await import('./src/web/pages/chat.tsx');
      let state = {
        threadId: '00000000-0000-4000-8000-000000000990', turns: [], activity: [], tasks: [],
        verificationRequests: [], configuration: { llmReady: true },
        messages: initial, hasEarlierMessages: true, hiddenMessageCount: 0, hiddenMessageIds: [],
      };
      const root = createRoot(document.getElementById('root'));
      const render = () => act(async () => root.render(createElement(Chat, {
        ownerId: 'synthetic-owner', state, streams: {}, refresh: async () => {}, visible: true,
        readCursor,
      })));
      const wait = () => act(async () => new Promise(resolve => setTimeout(resolve, 30)));
      const renderedIds = () => Array.from(document.querySelectorAll('[data-message-id]'))
        .map(node => node.getAttribute('data-message-id'));
      try {
        await render();
        for (let attempt = 0; attempt < 50 && historyFetches < 1; attempt++) await wait();
        assert.equal(historyFetches, 1, 'Expected initial unread lookup to start');

        focused = false;
        await act(async () => window.dispatchEvent(new Event('blur')));
        await wait();

        state = {
          ...state,
          messages: [],
          hasEarlierMessages: false,
          chatClearedAt: '2026-10-26T12:10:00.000000Z',
        };
        await render();
        await wait();

        focused = true;
        await act(async () => window.dispatchEvent(new Event('focus')));
        await wait();

        pendingFetches[0]?.(Response.json({ messages: [older], hasMore: false }));
        await wait();

        assert.deepEqual(
          renderedIds(),
          [],
          'Expected cleared messages not to reappear after refocusing',
        );
        assert.equal(document.querySelector('.unread-divider'), null);
        assert.equal(historyFetches, 1, 'Expected no stale unread lookup after chatClearedAt changed');
      } finally {
        await act(async () => root.unmount());
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  });

  test('chat keeps a short reply unread on refocus after a remote clear while blurred', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid', pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window, document: dom.window.document,
        IS_REACT_ACT_ENVIRONMENT: true, localStorage: dom.window.localStorage,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of ['Node', 'NodeFilter', 'Element', 'HTMLElement', 'HTMLInputElement',
        'HTMLButtonElement', 'MutationObserver', 'Event', 'KeyboardEvent', 'CustomEvent', 'DOMParser'])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      let focused = true;
      document.hasFocus = () => focused;
      HTMLElement.prototype.scrollTo = () => {};
      HTMLElement.prototype.scrollIntoView = () => {};
      const box = { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 };
      HTMLElement.prototype.getBoundingClientRect = () => box;
      HTMLElement.prototype.getClientRects = () => [box];
      dom.window.Range.prototype.getBoundingClientRect = () => box;
      dom.window.Range.prototype.getClientRects = () => [box];
      const message = index => ({
        id: '00000000-0000-4000-8000-' + String(950 + index).padStart(12, '0'),
        role: 'assistant', text: 'Synthetic post-clear ' + index, attachments: [],
        turnId: 'synthetic-post-clear-turn-' + index,
        createdAt: new Date(Date.parse('2026-10-26T12:00:00Z') + index * 60_000).toISOString(),
      });
      const initial = message(0);
      const reply = message(1);
      let readCursor = { createdAt: initial.createdAt, messageIds: [initial.id] };
      let reads = 0;
      globalThis.fetch = async path => {
        if (path === '/api/apps') return Response.json([]);
        if (path === '/api/trust') return Response.json({});
        if (path === '/api/speech') return Response.json({ transcription: true });
        throw new Error('Unexpected request: ' + path);
      };
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { Chat } = await import('./src/web/pages/chat.tsx');
      let state = {
        threadId: '00000000-0000-4000-8000-000000000991', turns: [], activity: [], tasks: [],
        verificationRequests: [], configuration: { llmReady: true },
        messages: [initial], hasEarlierMessages: false, hiddenMessageCount: 0, hiddenMessageIds: [],
      };
      const root = createRoot(document.getElementById('root'));
      const render = () => act(async () => root.render(createElement(Chat, {
        ownerId: 'synthetic-owner', state, streams: {}, refresh: async () => {}, visible: true,
        readCursor,
        onReadLatest: () => {
          reads++;
          const last = state.messages.at(-1);
          if (last) readCursor = { createdAt: last.createdAt, messageIds: [last.id] };
        },
      })));
      const wait = () => act(async () => new Promise(resolve => setTimeout(resolve, 30)));
      try {
        await render();
        await wait();
        const scroll = document.querySelector('.conversation-scroll');
        Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 400 });
        Object.defineProperty(scroll, 'scrollHeight', { configurable: true, value: 200 });
        const baselineReads = reads;

        focused = false;
        await act(async () => window.dispatchEvent(new Event('blur')));
        await wait();

        state = {
          ...state,
          messages: [],
          hasEarlierMessages: false,
          chatClearedAt: '2026-10-26T12:10:00.000000Z',
        };
        await render();
        await wait();

        state = { ...state, messages: [reply] };
        await render();
        await wait();

        focused = true;
        await act(async () => window.dispatchEvent(new Event('focus')));
        await wait();

        assert.ok(document.querySelector('[data-message-id="' + reply.id + '"]'));
        assert.equal(
          reads,
          baselineReads,
          'Expected a short reply after a remote clear while blurred to stay unread on refocus',
        );

        await act(async () => scroll.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
        await wait();
        assert.ok(reads > baselineReads, 'Expected interaction after refocus to mark the post-clear reply read');
        assert.equal(readCursor.messageIds[0], reply.id);
      } finally {
        await act(async () => root.unmount());
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  });

  test('chat keeps the reading position when a hidden-history reload adds older messages', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid', pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window, document: dom.window.document,
        IS_REACT_ACT_ENVIRONMENT: true, localStorage: dom.window.localStorage,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of ['Node', 'NodeFilter', 'Element', 'HTMLElement', 'HTMLInputElement',
        'HTMLButtonElement', 'MutationObserver', 'Event', 'KeyboardEvent', 'CustomEvent', 'DOMParser'])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      document.hasFocus = () => true;
      HTMLElement.prototype.scrollTo = () => {};
      HTMLElement.prototype.scrollIntoView = () => {};
      const rows = () => Array.from(document.querySelectorAll('.conversation-scroll [data-message-id]'));
      const box = top => ({ x: 0, y: top, left: 0, top, right: 100, bottom: top + 100, width: 100, height: 100 });
      HTMLElement.prototype.getBoundingClientRect = function () {
        const index = rows().indexOf(this);
        if (index < 0) return box(0);
        return box(index * 100 - document.querySelector('.conversation-scroll').scrollTop);
      };
      HTMLElement.prototype.getClientRects = function () { return [this.getBoundingClientRect()]; };
      dom.window.Range.prototype.getBoundingClientRect = () => box(0);
      dom.window.Range.prototype.getClientRects = () => [box(0)];
      const message = index => ({
        id: '00000000-0000-4000-8000-' + String(700 + index).padStart(12, '0'),
        role: 'assistant', text: 'Synthetic history ' + index, attachments: [],
        turnId: 'synthetic-history-turn-' + index,
        createdAt: new Date(Date.parse('2026-10-26T12:00:00Z') + index * 60_000).toISOString(),
      });
      const latest = Array.from({ length: 10 }, (_, index) => message(index + 2));
      const older = [message(0), message(1)];
      const readCursor = { createdAt: latest[9].createdAt, messageIds: [latest[9].id] };
      let reloads = 0;
      globalThis.fetch = async path => {
        if (path === '/api/apps') return Response.json([]);
        if (path === '/api/trust') return Response.json({});
        if (path === '/api/speech') return Response.json({ transcription: true });
        if (String(path).startsWith('/api/messages?')) {
          reloads++;
          return Response.json({ messages: older, hasMore: false });
        }
        throw new Error('Unexpected request: ' + path);
      };
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { Chat } = await import('./src/web/pages/chat.tsx');
      let state = {
        threadId: '00000000-0000-4000-8000-000000000790', turns: [], activity: [], tasks: [],
        verificationRequests: [], configuration: { llmReady: true }, messages: latest,
        hasEarlierMessages: true, hiddenMessageCount: 0, hiddenMessageIds: [],
      };
      const root = createRoot(document.getElementById('root'));
      const render = () => act(async () => root.render(createElement(Chat, {
        ownerId: 'synthetic-owner', state, streams: {}, refresh: async () => {}, visible: true,
        readCursor,
      })));
      const wait = () => act(async () => new Promise(resolve => setTimeout(resolve, 30)));
      const topRow = () => rows().find(row => row.getBoundingClientRect().bottom > 0)?.getAttribute('data-message-id');
      try {
        await render();
        await wait();
        const scroll = document.querySelector('.conversation-scroll');
        Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 100 });
        Object.defineProperty(scroll, 'scrollHeight', { configurable: true, get: () => rows().length * 100 });
        await act(async () => scroll.dispatchEvent(new Event('scroll')));
        assert.equal(rows().length, 10);
        await act(async () => {
          scroll.scrollTop = 300;
          scroll.dispatchEvent(new Event('scroll'));
        });
        await wait();
        assert.equal(topRow(), latest[3].id);

        state = { ...state, messages: latest.filter(item => item !== latest[8]),
          hiddenMessageCount: 2, hiddenMessageIds: [latest[8].id] };
        await render();
        for (let attempt = 0; attempt < 50 && rows().length < 11; attempt++) await wait();
        assert.equal(reloads, 1);
        assert.equal(rows().length, 11);
        assert.equal(topRow(), latest[3].id);
      } finally {
        await act(async () => root.unmount());
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  });

  test('chat state reads make progress during refresh events and reject late replies after reset', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid', pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window, document: dom.window.document,
        IS_REACT_ACT_ENVIRONMENT: true, localStorage: dom.window.localStorage,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of ['Node', 'NodeFilter', 'Element', 'HTMLElement', 'HTMLInputElement',
        'HTMLButtonElement', 'MutationObserver', 'Event', 'KeyboardEvent', 'CustomEvent', 'DOMParser'])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      HTMLElement.prototype.scrollTo = () => {};
      HTMLElement.prototype.scrollIntoView = () => {};
      const sources = [];
      globalThis.EventSource = class {
        static CLOSED = 2;
        readyState = 1;
        constructor() { sources.push(this); }
        close() { this.readyState = 2; }
      };
      const reads = [];
      let ownerId = 'synthetic-owner';
      let expireRead = false;
      const deadlines = [];
      AbortSignal.timeout = () => {
        const controller = new AbortController();
        deadlines.push(controller);
        return controller.signal;
      };
      const threadId = '00000000-0000-4000-8000-000000000901';
      const nextThreadId = '00000000-0000-4000-8000-000000000902';
      const message = (id, text) => ({ id, role: 'assistant', text, attachments: [],
        turnId: null, createdAt: '2026-11-19T12:00:00Z' });
      const state = (messages, current = threadId) => ({
        threadId: current, turns: [], activity: [], tasks: [],
        verificationRequests: [], configuration: { llmReady: true }, messages,
      });
      globalThis.fetch = async (path, options = {}) => {
        if (path === '/api/session') return Response.json({
          ...(options.headers.get('X-Nod-Initial-State') === 'chat' && {
            initialState: { ...state([message('startup-' + ownerId, 'Synthetic initial reply')]), eventRevision: 'startup' },
          }),
          user: { id: ownerId, name: 'Synthetic', email: null, avatarUrl: null },
          settings: { theme: 'system', onboardingCompleted: true, usageData: false, traces: false },
          capabilities: { developer: false, turnTraces: false, traces: false },
        });
        if (path === '/api/state') return new Promise((resolve, reject) => {
          reads.push({ resolve, signal: options.signal });
          if (expireRead) options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
        });
        if (path === '/api/conversation/reset') return Response.json({ ok: true, threadId: nextThreadId });
        if (path === '/api/apps') return Response.json([]);
        if (path === '/api/trust') return Response.json({});
        if (path === '/api/speech') return Response.json({ transcription: true });
        throw new Error('Unexpected request: ' + path);
      };
      const { createElement, act, StrictMode } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { sessionStore } = await import('./src/web/lib/session.ts');
      const { useAppState } = await import('./src/web/hooks/use-app-state.ts');
      const { Chat } = await import('./src/web/pages/chat.tsx');
      await sessionStore.refresh();
      let app;
      function Screen() {
        app = useAppState(ownerId);
        return app.state ? createElement(Chat, {
          ownerId, state: app.state, streams: app.streams,
          refresh: app.refresh, resetConversation: app.resetConversation,
        }) : createElement('p', null, 'Loading');
      }
      let root = createRoot(document.getElementById('root'));
      const event = data => sources.at(-1).onmessage({ data: JSON.stringify(data) });
      const complete = (read, value) => act(async () => read.resolve(Response.json(value)));
      try {
        await act(async () => root.render(createElement(Screen)));
        await act(async () => sources[0].onopen());
        await act(async () => event({ type: 'refresh', eventRevision: 'same' }));
        await complete(reads[0], {
          ...state([message('initial', 'Synthetic initial reply')]), eventRevision: 'same',
        });
        assert.ok(document.querySelector('[data-message-id="initial"]'));
        assert.equal(reads.length, 1);
        await act(async () => sources[0].onopen());
        await act(async () => event({ type: 'refresh', eventRevision: 'same' }));
        assert.equal(reads.length, 2);
        await act(async () => root.unmount());
        root = createRoot(document.getElementById('root'));
        reads.length = 0;
        await act(async () => root.render(createElement(Screen)));
        const first = reads[0];
        await act(async () => sources.at(-1).onopen());
        await act(async () => event({ type: 'refresh', eventRevision: 'newer' }));
        await complete(first, { ...state([]), eventRevision: 'older' });
        assert.equal(reads.length, 2);
        const duringRefresh = reads.at(-1);
        for (let index = 0; index < 20; index++)
          await act(async () => event({ type: 'refresh' }));
        const saved = message('saved-reply', 'Synthetic saved reply');
        await complete(duringRefresh, state([saved]));
        assert.ok(document.querySelector('[data-message-id="saved-reply"]'),
          'The completed state read must show its saved reply during repeated updates.');
        assert.equal(duringRefresh.signal.aborted, false);
        assert.equal(reads.length, 3);
        let refreshed = false;
        const awaitedRefresh = app.refresh().then(() => { refreshed = true; });
        assert.equal(refreshed, false);
        const activity = [{ turnId: 'synthetic-work', taskId: null, title: null,
          step: null, site: null, since: '2026-11-19T12:00:00Z' }];
        await act(async () => event({ type: 'activity', items: activity }));
        const approval = { ...message('pending-approval', 'Synthetic pending change'),
          approval: { id: 'synthetic-approval', state: 'pending', title: 'Save change', app: 'Nod', slug: 'nod' } };
        await complete(reads.at(-1), state([saved, message('newer-reply', 'Synthetic newer reply'), approval]));
        assert.ok(document.querySelector('[data-message-id="newer-reply"]'));
        assert.ok(document.querySelector('[data-message-id="pending-approval"] button'));
        assert.deepEqual(app.state.activity, activity);
        assert.equal(refreshed, false);
        await complete(reads.at(-1), state([saved, message('awaited-reply', 'Synthetic awaited reply'), approval]));
        await awaitedRefresh;
        assert.equal(refreshed, true);
        assert.ok(document.querySelector('[data-message-id="awaited-reply"]'));
        await act(async () => event({ type: 'refresh' }));
        const failed = reads.at(-1);
        await act(async () => event({ type: 'refresh' }));
        await act(async () => failed.resolve(Response.json({ error: 'Synthetic state read failed' }, { status: 503 })));
        assert.match(app.error, /Synthetic state read failed/);
        assert.ok(document.querySelector('[data-message-id="pending-approval"] button'));
        await complete(reads.at(-1), state([saved, message('recovered-reply', 'Synthetic recovered reply')]));
        assert.equal(app.error, '');
        assert.ok(document.querySelector('[data-message-id="recovered-reply"]'));
        expireRead = true;
        await act(async () => event({ type: 'refresh' }));
        expireRead = false;
        const timedOut = reads.at(-1);
        const deadline = deadlines.at(-1);
        await act(async () => event({ type: 'refresh' }));
        const beforeTimeout = reads.length;
        await act(async () => deadline.abort(new DOMException('Synthetic deadline', 'TimeoutError')));
        assert.equal(timedOut.signal.aborted, true);
        assert.match(app.error, /did not finish within 15 seconds/);
        assert.equal(reads.length, beforeTimeout + 1);
        assert.equal(reads.at(-1).signal.aborted, false);
        await complete(reads.at(-1), state([message('after-timeout', 'Synthetic reply after timeout')]));
        assert.equal(app.error, '');
        assert.ok(document.querySelector('[data-message-id="after-timeout"]'));
        await complete(timedOut, state([message('timed-out-reply', 'Synthetic expired reply')]));
        assert.equal(document.querySelector('[data-message-id="timed-out-reply"]'), null);
        await act(async () => event({ type: 'refresh' }));
        const old = reads.at(-1);
        await act(async () => event({ type: 'refresh' }));
        await act(async () => app.resetConversation(threadId));
        assert.equal(app.state.threadId, nextThreadId);
        assert.equal(app.error, '');
        assert.equal(document.querySelector('[data-message-id="saved-reply"]'), null);
        await act(async () => event({ type: 'refresh' }));
        assert.equal(old.signal.aborted, true);
        assert.notEqual(reads.at(-1), old);
        await complete(reads.at(-1), state([message('new-thread-reply', 'Synthetic new conversation')], nextThreadId));
        assert.ok(document.querySelector('[data-message-id="new-thread-reply"]'));
        const resetReads = reads.length;
        await complete(old, state([message('late-reply', 'Synthetic late reply')]));
        assert.equal(app.state.threadId, nextThreadId);
        assert.equal(document.querySelector('[data-message-id="late-reply"]'), null);
        assert.equal(reads.length, resetReads);
        await act(async () => event({ type: 'refresh' }));
        const unmounted = reads.at(-1);
        await act(async () => event({ type: 'refresh' }));
        await act(async () => root.unmount());
        assert.equal(unmounted.signal.aborted, true);
        const count = reads.length;
        const retiredSource = sources.at(-1);
        await sessionStore.refresh({ chat: true });
        sessionStore.invalidate();
        ownerId = 'other-synthetic-owner';
        await sessionStore.refresh();
        root = createRoot(document.getElementById('root'));
        await act(async () => root.render(createElement(StrictMode, null, createElement(Screen, { key: ownerId }))));
        assert.equal(reads.length, count + 2);
        const abandoned = reads.at(-2);
        assert.equal(abandoned.signal.aborted, true);
        await act(async () => retiredSource.onmessage({ data: JSON.stringify({ type: 'refresh' }) }));
        await complete(unmounted, state([message('unmounted-reply', 'Synthetic unmounted reply')]));
        assert.equal(reads.length, count + 2);
        await complete(reads.at(-1), state([message('other-owner-reply', 'Synthetic other owner reply')]));
        assert.ok(document.querySelector('[data-message-id="other-owner-reply"]'));
        await complete(abandoned, state([message('abandoned-reply', 'Synthetic abandoned reply')]));
        assert.equal(reads.length, count + 2);
        assert.equal(document.querySelector('[data-message-id="abandoned-reply"]'), null);
        assert.equal(document.querySelector('[data-message-id="unmounted-reply"]'), null);
        assert.equal(document.querySelector('[data-message-id="saved-reply"]'), null);
        assert.equal(document.querySelector('[data-message-id="startup-synthetic-owner"]'), null);
        await act(async () => root.unmount());
        await sessionStore.refresh({ chat: true });
        assert.equal(sessionStore.getSnapshot().session.initialState, undefined);
        root = createRoot(document.getElementById('root'));
        await act(async () => root.render(createElement(Screen)));
        assert.ok(document.querySelector('[data-message-id="startup-other-synthetic-owner"]'));
        const beforeChange = reads.length;
        await act(async () => event({ type: 'refresh', eventRevision: 'changed-during-startup' }));
        assert.equal(reads.length, beforeChange + 1);
        await complete(reads.at(-1), state([message('current-reply', 'Current synthetic reply')], nextThreadId));
        assert.equal(app.state.threadId, nextThreadId);
        assert.ok(document.querySelector('[data-message-id="current-reply"]'));
        assert.ok(!document.querySelector('[data-message-id="startup-other-synthetic-owner"]'));
        await act(async () => root.unmount());
        root = createRoot(document.getElementById('root'));
        await act(async () => root.render(createElement(Screen)));
        assert.equal(reads.length, beforeChange + 2);
        assert.ok(!document.querySelector('[data-message-id="startup-other-synthetic-owner"]'));
      } finally {
        await act(async () => root.unmount());
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  });

  test('chat shows pending sends and active work before a model step', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid', pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window, document: dom.window.document,
        IS_REACT_ACT_ENVIRONMENT: true, localStorage: dom.window.localStorage,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of ['Node', 'NodeFilter', 'Element', 'HTMLElement', 'HTMLInputElement',
        'HTMLButtonElement', 'MutationObserver', 'Event', 'KeyboardEvent', 'CustomEvent', 'DOMParser'])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      HTMLElement.prototype.scrollTo = () => {};
      HTMLElement.prototype.scrollIntoView = () => {};
      let messageRequest, releaseMessage, releaseRefresh, stops = 0;
      globalThis.fetch = async (path, options = {}) => {
        if (path === '/api/apps') return Response.json([]);
        if (path === '/api/trust') return Response.json({});
        if (path === '/api/speech') return Response.json({ transcription: true });
        if (path === '/api/thread/stop') {
          stops++;
          return Response.json({});
        }
        assert.equal(path, '/api/messages');
        messageRequest = JSON.parse(options.body);
        return new Promise(resolve => { releaseMessage = resolve; });
      };
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { Chat } = await import('./src/web/pages/chat.tsx');
      const root = createRoot(document.getElementById('root'));
      let state = {
        threadId: 'synthetic-thread', turns: [], activity: [], tasks: [],
        verificationRequests: [], configuration: { llmReady: true },
        messages: [{ id: 'synthetic-message', role: 'assistant', text: 'Synthetic conversation',
          attachments: [], turnId: null, createdAt: '2026-10-26T12:00:00Z' }],
      };
      const render = (props = {}) => act(async () => root.render(createElement(Chat, {
        ownerId: 'synthetic-owner', state, streams: {}, refresh: async () => {}, ...props,
      })));
      const settle = async check => {
        for (let i = 0; i < 100 && !check(); i++)
          await act(async () => new Promise(resolve => setTimeout(resolve, 10)));
        assert.ok(check(), 'Expected activity transition to settle');
      };
      const activity = {
        turnId: 'synthetic-turn', taskId: null, title: null, step: null, site: null,
        since: '2026-10-26T12:00:00Z',
      };
      try {
        await render({ requestedMessage: { id: 'synthetic-send', text: 'Synthetic request' },
          refresh: () => new Promise(resolve => { releaseRefresh = resolve; }) });
        await settle(() => messageRequest && document.querySelector('.message-user'));
        assert.equal(document.querySelector('.thinking .sr-only')?.textContent, 'Working…');
        await act(async () => releaseMessage(Response.json({
          messageId: messageRequest.clientMessageId, turnId: activity.turnId,
        })));
        await settle(() => releaseRefresh);
        assert.equal(document.querySelector('.thinking .sr-only')?.textContent, 'Working…');
        state = { ...state, activity: [activity] };
        await act(async () => releaseRefresh());
        await render();
        assert.equal(document.querySelector('.thinking .sr-only')?.textContent, 'Working…');
        const stop = document.querySelector('[aria-label="Stop all work"]');
        assert.ok(stop && !stop.disabled);
        await act(async () => stop.click());
        assert.equal(stops, 1);
        const quiet = new Date(Date.now() - 150_000).toISOString();
        for (const [detail, line] of [[{ site: 'example.test', doing: 'tool' }, 'example.test'], [{ site: 'example.test', doing: 'model' }, null], [{ step: '   ' }, null], [{ doing: 'model' }, null],
          [{ doing: 'tool', tool: 'Synthetic tool label' }, 'Synthetic tool label'], [{ doing: 'model', model: 'Synthetic Model' }, null],
          [{ doing: 'model', model: 'Synthetic Model', quietSince: quiet }, 'Synthetic Model']]) {
          state = { ...state, activity: [{ ...activity, ...detail }] };
          await render();
          if (line) assert.ok(document.querySelector('.thinking')?.textContent?.includes(line));
          else {
            assert.equal(document.querySelector('.thinking .sr-only')?.textContent, 'Working…');
            assert.ok(document.querySelector('.thinking .working-text [aria-hidden="true"]')?.textContent.trim());
          }
          assert.ok(document.querySelector('[aria-label="Stop all work"]'));
        }
        const task = { ...activity, turnId: 'synthetic-task-turn', taskId: 'synthetic-task', title: 'Synthetic task',
          step: 'Checking hotel availability' };
        state = { ...state, activity: [task] };
        await render();
        assert.equal(Boolean(document.querySelector('.thinking')), false);
        assert.ok(document.querySelector('[aria-label="Stop all work"]'));
        state = { ...state, activity: [activity, task] };
        await render();
        assert.equal(document.querySelector('.thinking .sr-only')?.textContent, 'Working…');
        assert.ok(!document.querySelector('.thinking').textContent.includes('hotel'));
        state = { ...state, activity: [{ ...activity, doing: 'tool', site: 'example.test', step: 'Comparing prices',
          quietSince: new Date(Date.now() - 150_000).toISOString(), received: true }] };
        await render();
        assert.equal(document.querySelector('.thinking .working-text')?.textContent, 'Comparing prices · example.test · 2 min');
        assert.ok(document.querySelector('.thinking .working-receipt'));
        state = { ...state, activity: [{ ...activity, background: true }] };
        await render();
        assert.equal(Boolean(document.querySelector('.thinking')), false);
        assert.equal(Boolean(document.querySelector('[aria-label="Stop all work"]')), false);
        const recent = [{ id: 'synthetic-completed', summary: 'Read the synthetic report', site: null }];
        state = { ...state, activity: [{ ...activity, step: 'Comparing **flight prices**', recent }, task] };
        await render();
        assert.equal(document.querySelectorAll('.thinking .working-text').length, 1);
        assert.match(document.querySelector('.thinking').textContent, /Comparing flight prices/);
        assert.ok(!document.querySelector('.thinking').textContent.includes('**'));
        assert.ok(!document.querySelector('.thinking').textContent.includes('hotel'));
        const history = document.querySelector('.thinking details');
        assert.equal(history.open, false);
        assert.deepEqual(Array.from(history.querySelectorAll('ol > li'), entry => entry.textContent), ['Read the synthetic report']);
        assert.equal(document.querySelector('[role="status"] [role="status"]'), null);
        await act(async () => history.querySelector('summary').click());
        await settle(() => history.open);
        await render({ streams: { 'synthetic-stream': 'Synthetic partial result' } });
        assert.equal(document.querySelector('.thinking').hidden, true);
        assert.equal(document.querySelector('.thinking details'), history);
        state = { ...state, activity: [{ ...activity, step: 'Checking the return journey', recent }] };
        await render();
        assert.equal(document.querySelector('.thinking').hidden, false);
        assert.equal(document.querySelector('.thinking details'), history);
        assert.equal(history.open, true);
        assert.equal(document.querySelector('.thinking .live-line-current').textContent, 'Checking the return journey');
        state = { ...state, activity: [{ ...activity, turnId: 'synthetic-next-turn', recent }] };
        await render();
        assert.equal(document.querySelector('.thinking details').open, false);
        state = { ...state, activity: [] };
        await render();
        assert.equal(Boolean(document.querySelector('.thinking')), false);
        assert.equal(Boolean(document.querySelector('[aria-label="Stop all work"]')), false);
        const pastedDraft = '*priority* # call';
        await act(async () => {
          const field = document.querySelector('[contenteditable]');
          field.focus();
          const event = new Event('paste', { bubbles: true, cancelable: true });
          Object.defineProperty(event, 'clipboardData', {
            value: { files: [], getData: (type) => type === 'text/plain' ? pastedDraft : '' },
          });
          field.dispatchEvent(event);
        });
        assert.equal(document.querySelector('[contenteditable]').textContent, pastedDraft);
        messageRequest = undefined;
        releaseMessage = undefined;
        await render({ requestedMessage: { id: 'synthetic-failed-send', text: 'Synthetic failed request' } });
        await settle(() => messageRequest?.text === 'Synthetic failed request' && releaseMessage);
        await act(async () => releaseMessage(Response.json({ error: 'Synthetic unavailable request' }, { status: 503 })));
        await settle(() => document.querySelector('[contenteditable]').textContent.includes('Synthetic failed request'));
        assert.ok(document.querySelector('[contenteditable]').textContent.includes(pastedDraft));
        await act(async () => document.querySelector('form').dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true })));
        await settle(() => messageRequest?.text.includes(pastedDraft));
        assert.equal(messageRequest.text, 'Synthetic failed request\n\n' + pastedDraft);
        await act(async () => releaseMessage(Response.json({
          messageId: messageRequest.clientMessageId, turnId: 'synthetic-restored-turn',
        })));
        const { ChatBots } = await import('./src/web/lib/bots.ts');
        const bots = ['Scout', 'Penny'].map(name => ({ id: crypto.randomUUID(), name, avatar: '' }));
        const parent = { id: 'combined', messageId: 'synthetic-message', title: 'Compare', status: 'queued', waitingFor: [] };
        const assignments = bots.map(bot => ({
          ...parent, id: bot.id, botId: bot.id, status: 'needs_you', questionMessageId: 'question-' + bot.id,
          delegation: { parentId: parent.id, messageId: parent.messageId, name: bot.name },
        }));
        state = { ...state, bots, tasks: [...assignments, parent] };
        await act(async () => root.render(createElement(ChatBots.Provider, { value: bots }, createElement(Chat, {
          ownerId: 'synthetic-owner', state, streams: {}, refresh: async () => {},
        }))));
        const opened = [];
        window.addEventListener('nod:focus-message', event => opened.push(event.detail));
        const ack = document.querySelector('[data-message-id="synthetic-message"]');
        for (const link of ack.querySelectorAll('button[data-status="needs_you"]'))
          await act(async () => link.click());
        assert.deepEqual(opened, assignments.map(task => ({ messageId: task.questionMessageId, botId: task.botId })));
      } finally {
        await act(async () => root.unmount());
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  });

  test('analytics follow visible Settings sections, Apps tabs and the Scheduled page', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid/settings', pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window, document: dom.window.document,
        IS_REACT_ACT_ENVIRONMENT: true, localStorage: dom.window.localStorage,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of ['Node', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement',
        'HTMLButtonElement', 'Event', 'CustomEvent', 'MutationObserver', 'NodeFilter', 'DocumentFragment'])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      window.HTMLElement.prototype.getClientRects = function() { return [{ top: 0, bottom: 40, left: 0, right: 640 }]; };
      window.HTMLElement.prototype.scrollTo = function() {};
      const responses = {
        '/api/preferences': { quietHoursEnabled: false, quietStart: '22:00', quietEnd: '08:00',
          locale: 'en-GB', timeZone: 'Europe/Lisbon', hourCycle: 'h23', speechReply: 'auto', speechVoice: null },
        '/api/models': { connections: [], selection: null },
        '/api/speech': { transcription: false, synthesis: false, voices: [], speechVoice: null, speechReply: 'auto' },
        '/api/memory': { saving: true, sensitive: false, notes: [], skills: [], archive: [], skillArchive: [], addedSkills: [] },
        '/api/apps': [], '/api/apps/catalog': [], '/api/schedules': [],
      };
      globalThis.fetch = async (path, options = {}) => {
        assert.equal(options.method ?? 'GET', 'GET');
        assert.ok(Object.hasOwn(responses, path), 'Unexpected fixture request: ' + path);
        return Response.json(responses[path]);
      };
      const sent = [];
      const client = {
        init(_key, options) { this.options = options; },
        capture(event, properties = {}) {
          const value = this.options.before_send({ event, properties });
          if (value) this._send_request({ url: this.options.api_host + '/e/', data: [value] });
          return value;
        },
        _send_request(request) { sent.push(...request.data); },
        set_config(options) { this.options = { ...this.options, ...options }; }, reset() {},
      };
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { AccountSettings } = await import('./src/web/components/account-settings.tsx');
      const { Apps } = await import('./src/web/pages/apps.tsx');
      const { Scheduled } = await import('./src/web/pages/tasks.tsx');
      const { pageDataCache } = await import('./src/web/lib/page-data-cache.ts');
      const { setRequestAccount } = await import('./src/web/lib/api.ts');
      const { configureAnalytics, setAnalyticsClient, capturePageview } = await import('./src/web/lib/analytics.ts');
      setRequestAccount('synthetic-owner');
      setAnalyticsClient(client);
      const consent = enabled => configureAnalytics({ enabled, distinctId: 'synthetic-installation', environment: 'development' }, 'web');
      consent(true);
      const retentionUpdates = [];
      const account = { user: { id: 'synthetic-owner', email: null, name: 'PRIVATE_OWNER', avatarUrl: null },
        theme: 'system', usageData: true, toolOutputRetentionDays: 0, saving: false, onSettings() {}, async onTheme() {},
        async onUsageData() {}, async onTraces() {},
        async onToolOutputRetention(days) { retentionUpdates.push(days); account.toolOutputRetentionDays = days; } };
      const root = createRoot(document.querySelector('#root'));
      const settle = async check => {
        for (let i = 0; i < 100 && !check(); i++)
          await act(async () => new Promise(resolve => setTimeout(resolve, 10)));
        assert.ok(check(), 'Expected page transition to settle');
      };
      const events = event => sent.filter(item => item.event === event);
      const settings = () => events('settings_viewed').map(item => item.properties.tab);
      const tabs = () => events('tab_viewed').map(item => [item.properties.page, item.properties.tab]);
      const sections = [['general', 'general'], ['notifications', 'notifications'], ['models', 'models'],
        ['voice', 'voice'], ['memory', 'memory'], ['skills', 'skills'],
        ['computer', 'computer'], ['privacy', 'privacy']];
      let request = 0;
      const show = (initialTab, keep = false) => act(async () => root.render(createElement(AccountSettings, {
        account, open: true, initialTab, openRequest: keep ? request : ++request, onOpenChange() {},
      })));
      const frames = () => act(async () => new Promise(resolve => setTimeout(resolve, 60)));
      try {
        await show('general');
        await settle(() => document.querySelector('.memory-panel'));
        assert.deepEqual(settings(), ['general']);
        for (const [label, tab] of sections.slice(1)) {
          await show(label);
          await settle(() => settings().at(-1) === tab);
        }
        assert.deepEqual(settings(), sections.map(([, tab]) => tab));
        await show('privacy', true);
        await frames();
        assert.equal(settings().length, 8);
        assert.deepEqual([...document.querySelectorAll('.settings-category:not([hidden]) > h2')].map(heading => heading.textContent), ['Privacy & data']);
        const retentionTrigger = document.querySelector('.settings-privacy [aria-label="Saved tool outputs"]');
        assert.ok(retentionTrigger, 'Expected Saved tool outputs dropdown');
        assert.match(retentionTrigger.textContent ?? '', /Never/);
        await act(async () => retentionTrigger.click());
        await frames();
        const retentionOptions = [...document.querySelectorAll('.select-option')].map(el => el.textContent?.trim());
        assert.deepEqual(retentionOptions, ['Never', '7 days', '30 days', '90 days']);
        const thirtyDays = [...document.querySelectorAll('.select-option')].find(el => el.textContent?.trim() === '30 days');
        assert.ok(thirtyDays);
        await act(async () => thirtyDays.click());
        await show('Privacy & data', true);
        await frames();
        assert.deepEqual(retentionUpdates, [30]);
        assert.match(document.querySelector('.settings-privacy [aria-label="Saved tool outputs"]')?.textContent ?? '', /30 days/);
        const beforeDisabled = sent.length;
        consent(false);
        await show('models');
        await frames();
        assert.equal(sent.length, beforeDisabled);
        consent(true);
        await show('voice');
        await settle(() => settings().at(-1) === 'voice');
        for (const path of ['/settings', '/settings/notifications', '/settings/models', '/settings/voice', '/settings/memory', '/settings/skills', '/settings/computer-use', '/settings/privacy']) {
          window.history.replaceState(null, '', path);
          capturePageview(path);
          assert.equal(events('$pageview').at(-1).properties.route, '/settings');
          assert.equal(events('$pageview').at(-1).properties.$current_url, 'https://app.example/settings');
        }
        window.history.replaceState(null, '', '/apps');
        await act(async () => root.render(createElement(Apps, { onAsk() {} })));
        await settle(() => document.querySelectorAll('[role="tab"]').length === 2);
        assert.deepEqual(tabs(), [['apps', 'all']]);
        const connected = [...document.querySelectorAll('[role="tab"]')].find(item => item.textContent.startsWith('Connected'));
        await act(async () => connected.click());
        await act(async () => connected.click());
        assert.deepEqual(tabs(), [['apps', 'all'], ['apps', 'connected']]);
        const connectMcp = [...document.querySelectorAll('button')].find(item => item.textContent.trim() === 'Connect MCP');
        await act(async () => connectMcp.click());
        assert.equal(events('app_connect_clicked').length, 1);
        assert.equal(events('app_connect_clicked')[0].properties.entry, 'apps');
        assert.equal(events('app_connection_completed').length, 0);
        window.history.replaceState(null, '', '/tasks');
        await act(async () => root.render(createElement(Scheduled, { onAsk() {} })));
        await settle(() => document.querySelector('.schedule-empty'));
        assert.equal(document.querySelector('[role="tab"]'), null);
        assert.deepEqual(tabs(), [['apps', 'all'], ['apps', 'connected']]);
        capturePageview('/tasks');
        assert.equal(events('$pageview').at(-1).properties.route, '/tasks');
        assert.ok(sent.every(item => item.properties.analytics_schema === 'v4'));
        assert.ok(sent.every(item => !item.event.startsWith('nod_')));
        assert.ok(!JSON.stringify(sent).includes('PRIVATE_'));
      } finally {
        consent(false);
        await act(async () => root.unmount());
        pageDataCache.clear();
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  });

  test('a verified app connection opens chat only on request and keeps private details out of analytics', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://nod.fixture.invalid/apps', pretendToBeVisual: true });
      Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage,
        IS_REACT_ACT_ENVIRONMENT: true, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window) });
      for (const name of ['Node', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'Event', 'CustomEvent', 'MutationObserver', 'NodeFilter', 'DocumentFragment']) globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      window.HTMLElement.prototype.scrollTo = function() {};
      const channels = [];
      globalThis.BroadcastChannel = class { constructor() { channels.push(this); } close() {} };
      window.open = () => ({ closed: false, location: { href: '' }, document: { title: '', body: { textContent: '' } }, close() { this.closed = true; } });
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { Apps } = await import('./src/web/pages/apps.tsx');
      const { pageDataCache } = await import('./src/web/lib/page-data-cache.ts');
      const { setRequestAccount } = await import('./src/web/lib/api.ts');
      const { setupLinkHash } = await import('./src/web/lib/connection-url.ts');
      const { configureAnalytics, setAnalyticsClient } = await import('./src/web/lib/analytics.ts');
      const privateName = 'PRIVATE_CONNECTION_NAME';
      const url = 'https://example.test/sign-in';
      const hash = await setupLinkHash(url);
      const attempt = 'A'.repeat(43);
      let connected = false, statusReads = 0, failure;
      const requests = [], captured = [], restarts = [];
      const app = { slug: 'gmail', name: privateName, status: 'disconnected', triggersEnabled: false, direct: true };
      globalThis.fetch = async (path, options = {}) => {
        requests.push([path, options.method ?? 'GET']);
        if (path === '/api/apps') return Response.json(connected ? [{ ...app, status: 'connected', connectionId: 'private-connection' }] : []);
        if (path === '/api/apps/catalog') return Response.json([app]);
        if (path === '/api/apps/gmail/connect') {
          const { restartAttempt } = JSON.parse(options.body);
          if (!restartAttempt) return Response.json({ url, attempt });
          restarts.push(restartAttempt);
          return Response.json({ error: 'The first sign-in is still open.' }, { status: 409 });
        }
        if (path === '/api/apps/setup-status') { statusReads++; return Response.json({ completed: connected ? [hash] : [], apps: [{ hash, slug: 'gmail', name: privateName, available: !failure, ...(failure ? { error: failure } : {}) }] }); }
        throw new Error('Unexpected fixture request: ' + path);
      };
      setRequestAccount('synthetic-owner');
      setAnalyticsClient({ init(_key, options) { this.options = options; }, capture(event, properties = {}) {
        const value = this.options.before_send({ event, properties }); if (value) captured.push(value); return value;
      }, _send_request() {}, set_config(options) { this.options = { ...this.options, ...options }; }, reset() {} });
      configureAnalytics({ enabled: true, distinctId: 'synthetic-installation', environment: 'development' }, 'web');
      const root = createRoot(document.querySelector('#root'));
      const settle = async check => { for (let i = 0; i < 50; i++) { await act(async () => new Promise(resolve => setTimeout(resolve, 5))); if (check()) return; } assert.fail('The app state did not settle.'); };
      try {
        await act(async () => root.render(createElement(Apps, { onAsk() { assert.fail('Navigation must not send a request.'); } })));
        await settle(() => document.querySelector('[data-connect-service="gmail"]'));
        await act(async () => document.querySelector('[data-connect-service="gmail"]').click());
        await settle(() => statusReads > 0 && channels.length > 0);
        await act(async () => channels.at(-1).onmessage({ data: { service: 'gmail', attempt, connection: 'connected' } }));
        await settle(() => statusReads > 1);
        const handoff = () => document.querySelector('.notice-success .notice-actions button');
        assert.equal(handoff(), null);
        connected = true;
        await act(async () => window.dispatchEvent(new Event('focus')));
        await settle(() => captured.some(item => item.event === 'app_connection_completed'));
        await settle(() => handoff());
        assert.equal(window.location.pathname, '/apps');
        assert.equal(requests.filter(([path]) => path === '/api/messages').length, 0);
        await act(async () => handoff().click());
        assert.equal(window.location.pathname, '/');
        assert.equal(requests.filter(([path]) => path === '/api/messages').length, 0);
        const clicks = captured.filter(item => item.event === 'app_connection_chat_requested');
        assert.equal(clicks.length, 1);
        assert.equal(JSON.stringify(captured).includes(privateName), false);
        assert.equal(JSON.stringify(captured).includes(url), false);
        assert.equal(JSON.stringify(captured).includes(hash), false);
        configureAnalytics(undefined);
        await act(async () => root.render(null));
        pageDataCache.clear();
        setRequestAccount('synthetic-owner-two');
        connected = false;
        statusReads = 0;
        window.history.replaceState(null, '', '/apps');
        await act(async () => root.render(createElement(Apps, { key: 'synthetic-owner-two', onAsk() { assert.fail('Navigation must not send a request.'); } })));
        await settle(() => document.querySelector('[data-connect-service="gmail"]'));
        assert.equal(handoff(), null);
        await act(async () => document.querySelector('[data-connect-service="gmail"]').click());
        await settle(() => statusReads > 0);
        const restart = () => document.querySelector('.app-connect-actions button + button');
        await settle(restart);
        await act(async () => restart().click());
        await settle(() => restarts.length && restart());
        assert.deepEqual(restarts, [attempt]);
        connected = true;
        await act(async () => window.dispatchEvent(new Event('focus')));
        await settle(() => handoff());
        await act(async () => handoff().click());
        assert.equal(window.location.pathname, '/');
        assert.equal(captured.filter(item => item.event === 'app_connection_chat_requested').length, 1);
        assert.equal(requests.filter(([path]) => path === '/api/messages').length, 0);
        await act(async () => root.render(null));
        pageDataCache.clear();
        connected = false;
        statusReads = 0;
        window.history.replaceState(null, '', '/apps');
        await act(async () => root.render(createElement(Apps, { key: 'failed-sign-in', onAsk() {} })));
        await settle(() => document.querySelector('[data-connect-service="gmail"]'));
        await act(async () => document.querySelector('[data-connect-service="gmail"]').click());
        await settle(() => statusReads > 0);
        failure = 'Sign-in could not finish: invalid_request: Synthetic refusal';
        await act(async () => channels.at(-1).onmessage({ data: { service: 'gmail', attempt, connection: 'failed' } }));
        await settle(() => document.body.textContent.includes(failure));
        await act(async () => root.render(null));
        pageDataCache.clear();
        statusReads = 0;
        failure = 'Sign-in could not finish: Synthetic polled refusal';
        await act(async () => root.render(createElement(Apps, { key: 'polled-failure', onAsk() {} })));
        await settle(() => document.querySelector('[data-connect-service="gmail"]'));
        await act(async () => document.querySelector('[data-connect-service="gmail"]').click());
        await settle(() => document.body.textContent.includes(failure));
      } finally { await act(async () => root.unmount()); dom.window.close(); }
    `,
    });
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  });

  test('the first idea cards offer only unconnected catalog apps that email the owner and finish their sign-in', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://nod.fixture.invalid', pretendToBeVisual: true });
      Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage,
        IS_REACT_ACT_ENVIRONMENT: true, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window) });
      for (const name of ['Node', 'NodeFilter', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement', 'MutationObserver', 'Event', 'KeyboardEvent', 'CustomEvent', 'DOMParser', 'DocumentFragment']) globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      HTMLElement.prototype.scrollTo = () => {};
      HTMLElement.prototype.scrollIntoView = () => {};
      globalThis.BroadcastChannel = class { close() {} };
      window.open = () => ({ closed: false, location: { href: '' }, close() { this.closed = true; } });
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { Chat } = await import('./src/web/pages/chat.tsx');
      const { setRequestAccount } = await import('./src/web/lib/api.ts');
      const { setupLinkHash } = await import('./src/web/lib/connection-url.ts');
      const { configureAnalytics, setAnalyticsClient } = await import('./src/web/lib/analytics.ts');
      const url = 'https://example.test/sign-in';
      const hash = await setupLinkHash(url);
      const attempt = 'A'.repeat(43);
      const app = slug => ({ slug, name: slug, status: 'disconnected', triggersEnabled: false, direct: true });
      const linked = slug => ({ ...app(slug), status: 'connected', connectionId: 'synthetic-' + slug });
      let connected = false, releaseApps, releaseStatus, holdStatus = false, statusReads = 0;
      const expired = { ...linked('trello'), reconnectRequired: true };
      const requests = [], captured = [], sent = [];
      globalThis.fetch = async (path, options = {}) => {
        requests.push([path, options.method ?? 'GET']);
        if (path === '/api/apps') {
          const list = connected ? [linked('linear'), expired, linked('slack')] : [linked('linear'), expired];
          if (!releaseApps) return new Promise(resolve => { releaseApps = () => resolve(Response.json(list)); });
          return Response.json(list);
        }
        if (path === '/api/apps/catalog') return Response.json(['slack', 'linear', 'trello', 'notion', 'asana'].map(app));
        if (path === '/api/apps/slack/connect') return Response.json({ url, attempt });
        if (path === '/api/apps/setup-status') {
          statusReads++;
          const body = () => Response.json({ completed: connected ? [hash] : [], apps: [{ hash, slug: 'slack', name: 'slack', available: true }] });
          return holdStatus ? new Promise(resolve => { releaseStatus = () => resolve(body()); }) : body();
        }
        if (path === '/api/trust') return Response.json({});
        if (path === '/api/speech') return Response.json({ transcription: false });
        if (path === '/api/onboarding/introduction') return Response.json({ messageId: null });
        throw new Error('Unexpected fixture request: ' + path);
      };
      setRequestAccount('synthetic-owner');
      setAnalyticsClient({ init(_key, options) { this.options = options; }, capture(event, properties = {}) {
        sent.push({ event, properties });
        const value = this.options.before_send({ event, properties }); if (value) captured.push(value); return value;
      }, _send_request() {}, set_config(options) { this.options = { ...this.options, ...options }; }, reset() {} });
      configureAnalytics({ enabled: true, distinctId: 'synthetic-installation', environment: 'development' }, 'web');
      const state = {
        threadId: 'synthetic-thread', turns: [], activity: [], tasks: [], verificationRequests: [], configuration: { llmReady: true },
        messages: [{ id: 'synthetic-suggestions', role: 'assistant', text: 'Synthetic ideas', attachments: [], turnId: null, createdAt: '2026-10-26T12:00:00Z',
          suggestions: { intro: 'Synthetic ideas', tasks: [{ id: 'synthetic-task', title: 'Synthetic task', source: 'web', kind: 'now', origin: 'learned' }],
            apps: ['github', 'linear', 'slack', 'trello', 'notion', 'asana'] } }],
      };
      const root = createRoot(document.getElementById('root'));
      const settle = async check => {
        for (let i = 0; i < 100 && !check(); i++) await act(async () => new Promise(resolve => setTimeout(resolve, 10)));
        assert.ok(check(), 'Expected the offer to settle');
      };
      const offer = () => document.querySelector('.task-follow-up');
      const buttons = () => [...offer().querySelectorAll('button.sender-app')].map(button => button.getAttribute('aria-label'));
      const events = event => captured.filter(item => item.event === event).map(item => item.properties.entry);
      try {
        await act(async () => root.render(createElement(Chat, { ownerId: 'synthetic-owner', state, streams: {}, refresh: async () => {} })));
        await settle(() => releaseApps && requests.some(([path]) => path === '/api/apps/catalog'));
        await act(async () => new Promise(resolve => setTimeout(resolve, 50)));
        assert.deepEqual(buttons(), []);
        assert.doesNotMatch(offer().textContent, /Linear|Slack|GitHub/);
        await act(async () => releaseApps());
        await settle(() => buttons().length);
        assert.deepEqual(buttons(), ['Connect Slack', 'Connect Trello', 'Connect Notion']);
        assert.doesNotMatch(offer().textContent, /Linear|GitHub|Asana/);
        await act(async () => offer().querySelector('button').click());
        await settle(() => statusReads > 0);
        assert.ok(requests.some(([path, method]) => path === '/api/apps/slack/connect' && method === 'POST'));
        assert.deepEqual(events('app_connect_clicked'), ['suggestions']);
        connected = true;
        holdStatus = true;
        await act(async () => window.dispatchEvent(new Event('focus')));
        await settle(() => releaseStatus && !/Slack/.test(offer().textContent));
        assert.deepEqual(buttons(), ['Connect Trello', 'Connect Notion', 'Connect Asana']);
        assert.deepEqual(events('app_connection_completed'), []);
        await act(async () => releaseStatus());
        await settle(() => events('app_connection_completed').length);
        assert.deepEqual(events('app_connection_completed'), ['suggestions']);
        assert.doesNotMatch(JSON.stringify([sent, captured]), new RegExp('example[.]test|' + attempt));
      } finally { configureAnalytics(undefined); await act(async () => root.unmount()); dom.window.close(); }
    `,
    });
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  });

  test('Quiet hours follow the clock preference and preserve canonical values', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid/settings', pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window, document: dom.window.document,
        IS_REACT_ACT_ENVIRONMENT: true, localStorage: dom.window.localStorage,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of ['Node', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement',
        'Event', 'CustomEvent', 'KeyboardEvent', 'MutationObserver', 'NodeFilter', 'DocumentFragment'])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      window.HTMLElement.prototype.getClientRects = function() { return [{ top: 0, bottom: 40, left: 0, right: 640 }]; };
      let preferences = { quietHoursEnabled: true, quietStart: '22:00', quietEnd: '08:00',
        proactivePaused: true, locale: 'en-GB', timeZone: 'Europe/Lisbon', hourCycle: 'h23', speechReply: 'auto', speechVoice: null };
      globalThis.fetch = async (path, options = {}) => {
        if (path === '/api/preferences') {
          if (options.method === 'PATCH') preferences = { ...preferences, ...JSON.parse(options.body) };
          return Response.json(preferences);
        }
        if (path === '/api/models') return Response.json({ connections: [], selection: null });
        if (path === '/api/speech') return Response.json({ transcription: false, synthesis: false,
          voices: [], speechVoice: null, speechReply: 'auto' });
        if (path === '/api/memory') return Response.json({ saving: false, sensitive: false,
          notes: [], skills: [], archive: [], skillArchive: [], addedSkills: [] });
        throw new Error('Unexpected request: ' + path);
      };
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { AccountSettings } = await import('./src/web/components/account-settings.tsx');
      const { pageDataCache } = await import('./src/web/lib/page-data-cache.ts');
      const root = createRoot(document.getElementById('root'));
      const account = { user: { id: 'synthetic-owner', email: null, name: 'Synthetic owner', avatarUrl: null },
        theme: 'system', usageData: false, saving: false, onSettings() {}, async onTheme() {},
        async onUsageData() {}, async onTraces() {} };
      const settle = () => act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
      const button = (text, scope = document) => [...scope.querySelectorAll('button')]
        .find(item => item.textContent.trim() === text);
      const click = async element => {
        assert.ok(element);
        await act(async () => element.click());
        await settle();
      };
      const field = label => document.querySelector('[aria-label="' + label + '"]');
      const period = label => document.querySelector('[aria-label^="' + label + ' period:"]');
      const assertTime = (label, hour, meridiem) => {
        assert.equal(field(label + ' hours')?.value, hour);
        assert.equal(period(label)?.textContent.trim().toUpperCase(), meridiem);
      };
      const replacePreferences = async changes => {
        preferences = { ...preferences, ...changes };
        await act(async () => pageDataCache.update('/api/preferences', () => preferences));
        await settle();
      };
      const save = async () => {
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 700)); });
        await settle();
        assert.equal(document.querySelector('.settings-save-bar'), null);
      };
      const step = async (input, key) => {
        assert.ok(input);
        await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', {
          key, bubbles: true, cancelable: true,
        })));
        await settle();
      };
      try {
        await act(async () => root.render(createElement(AccountSettings, {
          account, open: true, initialTab: 'general', openRequest: 0, onOpenChange() {},
        })));
        await settle();
        const preparation = () => [...document.querySelectorAll('[role="switch"]')]
          .find(element => document.getElementById(element.getAttribute('aria-labelledby'))?.textContent === 'Proactive work');
        assert.equal(preparation().getAttribute('aria-checked'), 'false');
        await click(preparation());
        await save();
        assert.equal(preferences.proactivePaused, false);
        assert.equal(preparation().getAttribute('aria-checked'), 'true');
        assert.equal(field('From hours')?.value, '22');
        await click(button('12-hour'));
        assert.equal(preferences.hourCycle, 'h12');
        assertTime('From', '10', 'PM');
        assertTime('Until', '8', 'AM');
        await click(period('From'));
        await save();
        assert.equal(preferences.quietStart, '10:00');
        await replacePreferences({ quietStart: '00:00', quietEnd: '12:00' });
        assertTime('From', '12', 'AM');
        assertTime('Until', '12', 'PM');
        await click(period('From'));
        await click(period('Until'));
        await save();
        assert.equal(preferences.quietStart, '12:00');
        assert.equal(preferences.quietEnd, '00:00');
        await replacePreferences({ quietStart: '11:00', quietEnd: '23:00' });
        await step(field('From hours'), 'ArrowUp');
        await step(field('Until hours'), 'ArrowUp');
        assertTime('From', '12', 'PM');
        assertTime('Until', '12', 'AM');
        await save();
        assert.equal(preferences.quietStart, '12:00');
        assert.equal(preferences.quietEnd, '00:00');
        await step(field('From hours'), 'ArrowDown');
        await step(field('Until hours'), 'ArrowDown');
        assertTime('From', '11', 'AM');
        assertTime('Until', '11', 'PM');
        await save();
        assert.equal(preferences.quietStart, '11:00');
        assert.equal(preferences.quietEnd, '23:00');
        await click(button('24-hour'));
        assert.equal(field('From hours')?.value, '11');
        assert.equal(period('From'), null);
        await click(button('Automatic'));
        assert.equal(field('Until hours')?.value, '23');
        assert.equal(period('Until'), null);
        await replacePreferences({ locale: 'en-US' });
        assertTime('From', '11', 'AM');
        assertTime('Until', '11', 'PM');
      } finally {
        await act(async () => root.unmount());
        pageDataCache.clear();
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  });

  test('Settings keeps failed draft edits and restores the view after leaving', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid/settings', pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window, document: dom.window.document,
        IS_REACT_ACT_ENVIRONMENT: true, localStorage: dom.window.localStorage,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of ['Node', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement',
        'HTMLButtonElement', 'Event', 'CustomEvent', 'PopStateEvent', 'MutationObserver', 'NodeFilter', 'DocumentFragment'])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      window.HTMLElement.prototype.getClientRects = function() { return [{ top: 0, bottom: 40, left: 0, right: 640 }]; };
      window.HTMLElement.prototype.scrollTo = function() {};
      document.head.innerHTML = '<style>.settings-scroll { overflow-y: auto; }</style>';
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { AccountSettings } = await import('./src/web/components/account-settings.tsx');
      const { navigate } = await import('./src/web/lib/navigation.ts');
      const { pageDataCache } = await import('./src/web/lib/page-data-cache.ts');
      let preferences = { quietHoursEnabled: true, quietStart: '22:00', quietEnd: '08:00',
        locale: 'en-GB', timeZone: 'Europe/Lisbon', hourCycle: 'h23', speechReply: 'auto', speechVoice: null };
      let memory = { saving: true, sensitive: false, notes: [{ path: 'preferences/synthetic-note',
        area: 'preferences', text: 'Synthetic original note', status: 'stated', updated: '2026-10-30',
        edited: null, expires: null, learnedFrom: null, sources: [] }], skills: [], archive: [], skillArchive: [], addedSkills: [] };
      const writes = [];
      let failMemory = false, replays = 0;
      globalThis.fetch = async (path, options = {}) => {
        const method = options.method ?? 'GET';
        const body = options.body ? JSON.parse(options.body) : null;
        if (method !== 'GET') writes.push({ path, body });
        if (path === '/api/preferences') {
          if (method === 'PATCH') preferences = { ...preferences, ...body };
          return Response.json(preferences);
        }
        if (path === '/api/models') return Response.json({ connections: [], selection: null });
        if (path === '/api/speech') return Response.json({ transcription: false, synthesis: false,
          voices: [], speechVoice: null, speechReply: 'auto' });
        if (path === '/api/memory') return Response.json(memory);
        if (path.startsWith('/api/memory/notes/') && method === 'PATCH') {
          if (failMemory) {
            failMemory = false;
            return Response.json({ error: 'Synthetic note failure' }, { status: 500 });
          }
          memory = { ...memory, notes: memory.notes.map(note => ({ ...note, ...body })) };
          return Response.json(memory);
        }
        throw new Error('Unexpected request: ' + path);
      };
      const root = createRoot(document.querySelector('#root'));
      const account = { user: { id: 'synthetic-owner', email: null, name: 'Synthetic owner', avatarUrl: null },
        theme: 'system', usageData: false, saving: false, onSettings() {}, async onTheme() {},
        async onUsageData() {}, async onTraces() {} };
      const settle = () => act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
      const button = (text, scope = document) => [...scope.querySelectorAll('button')]
        .find(item => item.textContent.trim() === text);
      const click = async element => {
        assert.ok(element);
        await act(async () => element.click());
        await settle();
      };
      const input = async (element, value) => {
        assert.ok(element);
        await act(async () => {
          const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, value);
          element.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await settle();
      };
      const editNote = async text => {
        await click(button('Edit', document.querySelector('.memory-detail')));
        await input(document.querySelector('.memory-detail textarea'), text);
      };
      const save = () => click(button('Save changes', document.querySelector('.settings-save-bar')));
      const discard = () => click(button('Discard', document.querySelector('.settings-save-bar')));
      try {
        await act(async () => root.render(createElement(AccountSettings, {
          account, open: true, initialTab: 'general', openRequest: 0, onOpenChange() {},
          onReplayOnboarding() { replays += 1; },
        })));
        await settle();
        await click(button('Open', document.querySelector('.settings-memory')));
        await click(document.querySelector('.memory-row'));
        await editNote('Synthetic first edit');
        failMemory = true;
        await save();
        assert.equal(memory.notes[0].text, 'Synthetic original note');
        assert.equal(document.querySelector('.memory-detail textarea').value, 'Synthetic first edit');
        assert.ok(document.querySelector('.settings-save-bar button:not(:disabled)'));
        await click(button('Replay onboarding'));
        await click(button('Keep editing', document.querySelector('.settings-review-dialog')));
        assert.equal(replays, 0);
        assert.equal(document.querySelector('.memory-detail textarea').value, 'Synthetic first edit');
        await click(button('Replay onboarding'));
        failMemory = true;
        await click(button('Save and continue', document.querySelector('.settings-review-dialog')));
        assert.equal(replays, 0);
        assert.equal(document.querySelector('.memory-detail textarea').value, 'Synthetic first edit');
        await click(button('Discard', document.querySelector('.settings-review-dialog')));
        assert.equal(replays, 1);
        assert.equal(document.querySelector('.memory-detail textarea'), null);
        assert.equal(document.querySelector('.settings-save-bar'), null);
        assert.equal(memory.notes[0].text, 'Synthetic original note');
        assert.equal(writes.filter(write => write.path.startsWith('/api/memory/notes/')).length, 2);
        const source = { id: 'synthetic-source-message', text: 'Synthetic source text', at: '2026-10-30',
          channel: 'web', canOpenInCurrentChat: true };
        memory = { ...memory, notes: [...memory.notes,
          { ...memory.notes[0], path: 'preferences/first-source', status: 'observed', text: 'Source first note', sources: [source] },
          { ...memory.notes[0], path: 'preferences/second-source', status: 'observed', text: 'Source second note', sources: [source] },
        ] };
        await act(async () => pageDataCache.update('/api/memory', () => memory));
        let open = true, activeAccount = account;
        const opened = [];
        const renderSettings = () => root.render(createElement(AccountSettings, {
          account: activeAccount, open, initialTab: 'memory', openRequest: 0, onOpenChange() {},
          onOpenSource(messageId) { opened.push(messageId); open = false; renderSettings(); },
        }));
        await act(async () => renderSettings());
        await settle();
        await click(document.querySelector('.memory-detail .memory-back'));
        const scroll = document.querySelector('.settings-scroll');
        const lastRow = () => [...document.querySelectorAll('.memory-row')].at(-1);
        const traverse = async action => {
          await act(async () => {
            const popped = new Promise(resolve => window.addEventListener('popstate', resolve, { once: true }));
            action();
            await popped;
          });
          await settle();
        };
        const assertReturned = () => {
          assert.equal(document.querySelector('.memory-detail'), null);
          assert.equal(scroll.scrollTop, 400);
          assert.equal(document.activeElement, lastRow());
        };
        scroll.scrollTop = 400;
        await act(async () => scroll.dispatchEvent(new Event('scroll')));
        for (const leave of [() => document.querySelector('.memory-detail .memory-back').click(),
          () => window.history.back()]) {
          await click(lastRow());
          assert.equal(scroll.scrollTop, 0);
          await traverse(leave);
          assertReturned();
          await traverse(() => window.history.forward());
          assert.equal(document.querySelector('.memory-detail .memory-text').textContent, 'Source second note');
          await traverse(() => window.history.back());
          assertReturned();
        }
        const visit = async path => {
          await act(async () => navigate(path));
          await settle();
        };
        await click(lastRow());
        const path = window.location.pathname;
        await visit('/settings/general');
        await visit(path);
        await traverse(() => window.history.back());
        assertReturned();
        await traverse(() => window.history.back());
        assert.equal(window.location.pathname, '/settings/general');
        await traverse(() => window.history.back());
        assert.equal(document.querySelector('.memory-detail .memory-text').textContent, 'Source second note');
        await traverse(() => window.history.back());
        assertReturned();
        await click(lastRow());
        await editNote('Synthetic edit before Back');
        await traverse(() => window.history.back());
        assert.equal(document.querySelector('.memory-detail textarea').value, 'Synthetic edit before Back');
        await traverse(() => button('Discard', document.querySelector('.settings-review-dialog')).click());
        assertReturned();
        await input(document.querySelector('.memory-search input'), 'Source');
        await click([...document.querySelectorAll('.memory-row')].at(-1));
        await click(button('View message'));
        assert.deepEqual(opened, ['synthetic-source-message']);
        assert.equal(document.querySelector('.memory-panel'), null);
        open = true;
        const entered = window.history.length;
        await act(async () => renderSettings());
        await settle();
        assert.equal(window.history.length, entered);
        assert.equal(document.querySelector('.memory-detail .memory-text').textContent, 'Source second note');
        await click(document.querySelector('.memory-detail .memory-back'));
        assert.equal(document.querySelector('.memory-search input').value, 'Source');
        await click([...document.querySelectorAll('.memory-row')].at(-1));
        await click(button('View message'));
        assert.equal(open, false);
        activeAccount = { ...account, user: { ...account.user, id: 'another-owner' } };
        await act(async () => renderSettings());
        open = true;
        await act(async () => renderSettings());
        await settle();
        const notes = document.querySelector('.settings-memory');
        assert.ok(!notes.querySelector('.memory-search'));
        assert.ok(!notes.querySelector('.memory-detail'));
        assert.ok(button('Open', notes));
        assert.ok(!JSON.stringify(localStorage).includes('Source'));
      } finally {
        await act(async () => root.unmount());
        pageDataCache.clear();
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  });

  test('SearchPicker selects empty-string options with keyboard navigation and filtering', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid/settings',
        pretendToBeVisual: true,
      });
      for (const name of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement', 'Node', 'Element', 'Event', 'CustomEvent', 'KeyboardEvent', 'MutationObserver', 'NodeFilter', 'DocumentFragment']) {
        globalThis[name] = dom.window[name];
      }
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
      globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
      globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window);
      globalThis.IS_REACT_ACT_ENVIRONMENT = true;
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { SearchPicker } = await import('./src/web/ui/search-picker.tsx');
      const selected = [];
      const root = createRoot(document.getElementById('root'));
      const tick = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      const trigger = () => document.querySelector('button[aria-haspopup="dialog"]');
      const open = async (keyboard = false) => {
        await act(async () => {
          if (keyboard) {
            trigger().focus();
            trigger().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
          } else trigger().click();
        });
        await tick();
        const input = document.querySelector('[role="combobox"]');
        assert.equal(document.activeElement, input);
        return input;
      };
      const key = (input, value) => act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }));
      });
      const input = (element, value) => act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, value);
        element.dispatchEvent(new dom.window.InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
      });
      const activeOption = (input) => document.getElementById(input.getAttribute('aria-activedescendant'));
      try {
        await act(async () => root.render(createElement(SearchPicker, {
          value: 'mic-1',
          onChange: (value) => selected.push(value),
          options: [{ value: '', label: 'System default' }, { value: 'mic-1', label: 'Studio microphone' }],
          labels: { choose: 'Choose microphone', search: 'Search microphones', placeholder: 'Search', clear: 'Clear', list: 'Microphones', empty: 'No microphones' },
        })));
        let search = await open(true);
        await key(search, 'ArrowUp');
        assert.equal(activeOption(search)?.textContent, 'System default');
        await key(search, 'Enter');
        await tick();
        assert.deepEqual(selected, ['']);
        assert.equal(document.querySelector('[role="combobox"]'), null);
        assert.equal(document.activeElement, trigger());
        search = await open();
        await key(search, 'ArrowUp');
        assert.equal(activeOption(search)?.textContent, 'System default');
        await key(search, 'ArrowDown');
        assert.equal(activeOption(search)?.textContent, 'Studio microphone');
        await key(search, 'Enter');
        await tick();
        assert.deepEqual(selected, ['', 'mic-1']);
        search = await open();
        await input(search, 'System');
        assert.equal(activeOption(search)?.textContent, 'System default');
        await key(search, 'Enter');
        await tick();
        assert.deepEqual(selected, ['', 'mic-1', '']);
        search = await open();
        await input(search, 'unavailable device');
        assert.equal(search.getAttribute('aria-activedescendant'), null);
        await key(search, 'ArrowDown');
        await key(search, 'Enter');
        assert.deepEqual(selected, ['', 'mic-1', '']);
        assert.equal(document.activeElement, search);
        await key(search, 'Escape');
        await tick();
        assert.equal(document.querySelector('[role="combobox"]'), null);
        assert.equal(document.activeElement, trigger());
      } finally {
        await act(async () => root.unmount());
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  });

  test('shared controls retain disabled explanations', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid', pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window, document: dom.window.document,
        IS_REACT_ACT_ENVIRONMENT: true, localStorage: dom.window.localStorage,
        innerWidth: 1024, innerHeight: 768,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of ['Node', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement',
        'Event', 'KeyboardEvent', 'CustomEvent', 'MutationObserver', 'NodeFilter', 'DocumentFragment'])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      const matches = window.Element.prototype.matches;
      window.Element.prototype.matches = function(selector) {
        return selector === ':focus-visible' ? this === document.activeElement : matches.call(this, selector);
      };
      window.HTMLElement.prototype.getClientRects = function() { return [this.getBoundingClientRect()]; };
      window.HTMLElement.prototype.getBoundingClientRect = function() {
        return { x: 0, y: 100, top: 100, bottom: 124, left: 0, right: 80, width: 80, height: 24 };
      };
      globalThis.fetch = async path => { throw new Error('Unexpected request: ' + path); };
      const { createElement: h, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { Button } = await import('./src/web/ui/ui.tsx');
      const root = createRoot(document.querySelector('#root'));
      const render = content => act(async () => root.render(content));
      const key = (node, key) => act(async () => node.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
      const tick = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 45)); });
      try {
        let clicked = 0;
        await render(h(Button, { disabled: true, title: 'A spending limit pauses control', onClick() { clicked++; } }, 'Return to Nod'));
        const button = document.querySelector('button');
        assert.equal(button.disabled, true);
        const target = document.querySelector('.tooltip-disabled-trigger');
        assert.equal(target.tabIndex, 0);
        await act(async () => target.focus());
        await tick();
        const explanation = document.querySelector('[role="tooltip"]');
        assert.ok(explanation);
        assert.equal(target.getAttribute('aria-describedby'), explanation.id);
        await act(async () => button.click());
        assert.equal(clicked, 0);
        await key(target, 'Escape');
        assert.equal(document.querySelector('[role="tooltip"]'), null);
      } finally {
        await act(async () => root.unmount());
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  });

  test('navigation guards restore raw app history entries before leaving unsaved settings', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('', { url: 'https://nod.fixture.invalid/apps' });
      Object.assign(globalThis, { window: dom.window, PopStateEvent: dom.window.PopStateEvent });
      const { guardNavigation, navigate, subscribeNavigation } = await import('./src/web/lib/navigation.ts');
      const originalPush = window.history.pushState, originalReplace = window.history.replaceState;
      const unsubscribe = subscribeNavigation(() => {});
      let proceed;
      const until = async predicate => {
        const deadline = Date.now() + 1000;
        while (!predicate()) {
          assert.ok(Date.now() < deadline, 'History traversal did not reach the expected entry');
          await new Promise(resolve => setTimeout(resolve, 5));
        }
      };
      let clearGuard = () => {};
      try {
        window.history.pushState(null, '', '/apps?connect=synthetic');
        window.history.replaceState({ connection: 'synthetic' }, '', '/apps');
        navigate('/settings');
        clearGuard = guardNavigation((path, continueNavigation) => {
          proceed = continueNavigation;
          return false;
        });
        window.history.back();
        await until(() => proceed && window.location.pathname === '/settings');
        assert.equal(window.history.state.nodNavigationIndex, 2);
        proceed();
        await until(() => window.location.pathname === '/apps');
        assert.equal(window.history.state.connection, 'synthetic');
        clearGuard();
        window.history.forward();
        await until(() => window.location.pathname === '/settings');
        const second = subscribeNavigation(() => {});
        unsubscribe();
        second();
        assert.equal(window.history.pushState, originalPush);
        assert.equal(window.history.replaceState, originalReplace);
      } finally {
        clearGuard();
        unsubscribe();
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  });

  test('mention parser, serializer and renderer preserve invariants across fuzzed documents', async () => {
    const fuzzSeed = Number(process.env.MENTION_FUZZ_SEED ?? 0x5eed2365) >>> 0;
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 120_000,
      env: { ...process.env, MENTION_FUZZ_SEED: String(fuzzSeed) },
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid',
        pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window,
        document: dom.window.document,
        localStorage: dom.window.localStorage,
        IS_REACT_ACT_ENVIRONMENT: true,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of [
        'Node', 'NodeFilter', 'Element', 'HTMLElement', 'HTMLInputElement',
        'HTMLButtonElement', 'MutationObserver', 'Event', 'KeyboardEvent',
        'CustomEvent', 'DOMParser', 'DocumentFragment',
      ])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      const rect = { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
      HTMLElement.prototype.getBoundingClientRect = () => rect;
      HTMLElement.prototype.getClientRects = () => [];
      HTMLElement.prototype.scrollIntoView = () => {};
      dom.window.Range.prototype.getBoundingClientRect = () => rect;
      dom.window.Range.prototype.getClientRects = () => [];
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { Editor } = await import('@tiptap/core');
      const { createComposerExtensions } = await import('./src/web/lib/composer-editor.ts');
      const { composerMarkdown, composerDisplayMarkdown } = await import('./src/web/lib/composer-markdown.ts');
      const { resolveMentions } = await import('./src/shared/bot-mentions.ts');
      const { ChatBots } = await import('./src/web/lib/bots.ts');
      const { MessageBubble } = await import('./src/web/components/message.tsx');
      const seed = Number(process.env.MENTION_FUZZ_SEED ?? 0x5eed2365) >>> 0;
      function mulberry32(a) {
        return () => {
          a |= 0;
          a = (a + 0x6d2b79f5) | 0;
          let t = Math.imul(a ^ (a >>> 15), 1 | a);
          t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
          return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
      }
      const rand = mulberry32(seed);
      const pick = (items) => items[Math.floor(rand() * items.length)];
      const randInt = (min, max) => min + Math.floor(rand() * (max - min + 1));
      const pool = [
        'Tax', 'Tax Helper', 'Tax Helper [EU]',
        'Ops & Legal', 'Sales [EU]', 'Bot*1', 'Tax_Bot_', 'Dev~1', 'A|B', 'C<D>', 'Back\\Slash',
        'İzmir', 'Scout 🚀', '助手', 'Café',
      ];
      const tick = String.fromCharCode(96);
      const fence3 = tick + tick + tick;
      const serializer = new Editor({ extensions: createComposerExtensions({ submit() {}, upload() {} }) });
      const displayHost = document.getElementById('root');
      const displayRoot = createRoot(displayHost);
      const settle = async (check) => {
        for (let i = 0; i < 80 && !check(); i++)
          await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
        assert.ok(check(), 'Expected MessageBubble render to settle');
      };
      const buildInline = (bots) => {
        const count = randInt(2, 6);
        const nodes = [];
        for (let i = 0; i < count; i++) {
          const kind = randInt(0, 9);
          const bot = pick(bots);
          if (kind <= 2) {
            const fragments = [
              'hello ', 'note ', '请', '!', '\\!', '\\\\!', '/', '(', ')', '[', ']',
              tick, tick + 'code' + tick, tick + '@' + bot.name + tick,
              fence3 + ' ', '~~~ ', 'ada@example.test', 'https://user@example.test/a',
              '[see @' + bot.name + '](https://example.test)',
            ];
            nodes.push({ type: 'text', text: pick(fragments) });
          } else if (kind === 3) {
            nodes.push({ type: 'text', text: '  pasted ' + pick(['a * b', 'ada@example.test', '@' + bot.name]), marks: [{ type: 'rawPaste' }] });
            if (rand() < 0.6) nodes.push({ type: 'hardBreak', marks: [{ type: 'rawPaste' }] });
          } else if (kind <= 6) {
            const markRoll = rand();
            const mentionNode = { type: 'botMention', attrs: { botId: bot.id, name: bot.name } };
            if (markRoll < 0.12) mentionNode.marks = [{ type: 'bold' }];
            else if (markRoll < 0.24) mentionNode.marks = [{ type: 'italic' }];
            else if (markRoll < 0.36) mentionNode.marks = [{ type: 'strike' }];
            else if (markRoll < 0.48) mentionNode.marks = [{ type: 'code' }];
            else if (markRoll < 0.60) mentionNode.marks = [{ type: 'link', attrs: { href: 'https://example.test/ref' } }];
            if (rand() < 0.5) nodes.push({ type: 'text', text: pick([' ', '!', '\\!', '\\\\!', '请', '(']) });
            nodes.push(mentionNode);
            if (rand() < 0.5) nodes.push({ type: 'text', text: pick([' ', '!', '.', ')']) });
          } else {
            const prefix = pick([' ', '', '请', '!', '\\!', '(', '/']);
            const suffix = pick([' ', '!', '.', ')', '']);
            nodes.push({ type: 'text', text: prefix + '@' + bot.name + suffix });
          }
        }
        return nodes;
      };
      const buildDoc = (bots) => {
        const blocks = [];
        const paragraphs = randInt(1, 3);
        for (let p = 0; p < paragraphs; p++)
          blocks.push({ type: 'paragraph', content: buildInline(bots) });
        if (rand() < 0.25)
          blocks.push({ type: 'blockquote', content: [{ type: 'paragraph', content: buildInline(bots) }] });
        if (rand() < 0.25)
          blocks.push({ type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: buildInline(bots) }] }] });
        if (rand() < 0.25)
          blocks.push({ type: 'codeBlock', content: [{ type: 'text', text: 'const x = "@' + pick(bots).name + '";' }] });
        return { type: 'doc', content: blocks };
      };
      const excludedRanges = (source, pins) => {
        const ranges = [];
        const re = new RegExp(
          '(?:^|\\n)[ \\t>]*(' + tick + '{3,})[^\\n' + tick + ']*(?:\\n[\\s\\S]*?)?(?:\\n[ \\t>]*\\1' + tick + '*[ \\t\\r]*(?=\\n|$)|$)|' +
          '(?:^|\\n)[ \\t>]*(~{3,})[^\\n]*(?:\\n[\\s\\S]*?)?(?:\\n[ \\t>]*\\2~*[ \\t\\r]*(?=\\n|$)|$)|' +
          '\\\\\\\\|\\\\[' + tick + '\\[]|(?<!' + tick + ')(' + tick + '+)(?!' + tick + ')[^\\n]*?(?<!' + tick + ')\\3(?!' + tick + ')|\\[(?:\\\\.|[^\\]\\n])*\\]\\([^)\\s\\n]*\\)',
          'gu',
        );
        for (let m = re.exec(source); m; m = re.exec(source)) {
          if (m[0].startsWith('\\')) continue;
          const start = m.index;
          const end = start + m[0].length;
          if (m[0].startsWith('[') && pins.some((p) => p.offset < end && p.offset + 1 + p.name.length > start))
            continue;
          ranges.push([start, end]);
        }
        return ranges;
      };
      try {
        for (let caseIndex = 0; caseIndex < 250; caseIndex++) {
          const shuffled = [...pool].sort(() => rand() - 0.5);
          const botCount = randInt(2, 5);
          const bots = shuffled.slice(0, botCount).map((name) => ({ id: crypto.randomUUID(), name }));
          const doc = buildDoc(bots);
          let text = '', displayText = '', pins = [];
          try {
            serializer.commands.setContent(doc);
            pins = [];
            text = composerMarkdown(serializer.state.doc, pins);
            displayText = composerDisplayMarkdown(serializer.state.doc, pins);
            for (let i = 0; i < pins.length; i++) {
              assert.ok(text.startsWith('@' + pins[i].name, pins[i].offset), 'Pin offset mismatch at ' + i);
              if (i > 0) assert.ok(pins[i - 1].offset < pins[i].offset, 'Pins not strictly sorted');
            }
            if (displayText !== text) {
              for (const pin of pins) {
                if (pin.displayOffset !== undefined)
                  assert.equal(displayText[pin.displayOffset], '@', 'Display offset does not point to @');
              }
            }
            const resolved = resolveMentions(text, bots, pins);
            assert.ok(resolved.length <= 100, 'Too many resolved mentions');
            for (let i = 0; i < resolved.length; i++) {
              const m = resolved[i];
              assert.equal(text[m.offset], '@', 'Resolved offset does not point to @');
              assert.ok(text.startsWith('@' + m.name, m.offset), 'Resolved name mismatch');
              if (i > 0) {
                const prev = resolved[i - 1];
                assert.ok(prev.offset + 1 + prev.name.length <= m.offset, 'Overlapping mentions');
              }
            }
            const pinnedOffsets = new Set(pins.map((p) => p.offset));
            const excluded = excludedRanges(text, pins);
            for (const m of resolved) {
              if (pinnedOffsets.has(m.offset)) continue;
              for (const [start, end] of excluded)
                assert.ok(m.offset < start || m.offset >= end, 'Free-text mention resolved inside code/link range');
            }
            if (caseIndex % 5 === 0) {
              const botMap = new Map(bots.map((b) => [b.id, b]));
              const message = {
                id: 'fuzz-' + caseIndex,
                role: 'user',
                text,
                ...(displayText !== text ? { displayText } : {}),
                mentions: resolved,
                attachments: [],
                createdAt: '2026-11-10T12:00:00Z',
              };
              const renderWith = async (list) => {
                await act(async () => displayRoot.render(createElement(
                  ChatBots.Provider,
                  { value: list },
                  createElement(MessageBubble, { message }),
                )));
                await settle(() => !displayHost.querySelector('[aria-busy="true"]'));
              };
              await renderWith(bots);
              assert.equal(displayHost.querySelector('img'), null, 'Unexpected img element');
              assert.equal(displayHost.querySelector('a a'), null, 'Nested anchor element');
              assert.equal(displayHost.textContent.includes('](/bot/'), false, 'Raw mention markdown leaked');
              const anchors = [...displayHost.querySelectorAll('a.bot-mention')];
              for (const anchor of anchors) {
                const href = anchor.getAttribute('href');
                assert.ok(href?.startsWith('/bot/'), 'Invalid bot-mention href: ' + href);
                const id = href.slice('/bot/'.length);
                const bot = botMap.get(id);
                assert.ok(bot, 'Unknown bot id in href: ' + id);
                assert.equal(anchor.textContent, '@' + bot.name, 'Bot mention text mismatch');
              }
              if (text.includes('ada@example.test')) {
                assert.ok(displayHost.textContent.includes('ada@example.test'), 'Email missing from textContent');
                for (const mail of displayHost.querySelectorAll('a[href^="mailto:ada@example.test"]'))
                  assert.equal(mail.getAttribute('href'), 'mailto:ada@example.test', 'Corrupted mailto href');
              }
              if (anchors.length > 0) {
                const targetId = anchors[0].getAttribute('href').slice('/bot/'.length);
                const renamed = bots.map((b) => b.id === targetId ? { ...b, name: 'Renamed Nod' } : b);
                await renderWith(renamed);
                const renamedAnchors = [...displayHost.querySelectorAll('a.bot-mention[href="/bot/' + targetId + '"]')];
                assert.ok(renamedAnchors.length > 0, 'Renamed bot mention anchor missing');
                for (const a of renamedAnchors)
                  assert.equal(a.textContent, '@Renamed Nod', 'Renamed bot mention text did not update');
                const removed = bots.filter((b) => b.id !== targetId);
                await renderWith(removed);
                assert.equal(displayHost.querySelector('a[href="/bot/' + targetId + '"]'), null, 'Removed bot still rendered as link');
                assert.ok(displayHost.querySelectorAll('span.bot-mention').length > 0, 'Removed bot did not render span.bot-mention');
              }
            }
          } catch (cause) {
            const context = JSON.stringify({ seed, caseIndex, bots, text, displayText, pins });
            throw new Error((cause instanceof Error ? cause.message : String(cause)) + '\nFuzz case: ' + context, { cause });
          }
        }
        const fenceBot = [{ id: '11111111-1111-1111-1111-111111111111', name: 'Bot' }];
        assert.equal(resolveMentions(fence3 + '\n' + fence3 + '\n@Bot hi', fenceBot).length, 1);
        assert.equal(resolveMentions(fence3 + tick + '\ncode\n' + fence3 + tick + '\n@Bot', fenceBot).length, 1);
        assert.equal(resolveMentions('~~~\n~~~\n@Bot hi', fenceBot).length, 1);
        assert.equal(resolveMentions('~~~~\ncode\n~~~~\n@Bot', fenceBot).length, 1);
        assert.equal(resolveMentions('> ' + fence3 + '\n> @Bot\n> ' + fence3 + '\n@Bot', fenceBot).length, 1);
        assert.equal(resolveMentions('    ' + fence3 + '\n    @Bot\n    ' + fence3 + '\n@Bot', fenceBot).length, 1);
        const startMs = Date.now();
        assert.equal(resolveMentions('['.repeat(20_000) + '\\'.repeat(20_000) + tick.repeat(20_000) + ' @Bot', fenceBot).length, 1);
        assert.ok(Date.now() - startMs < 1000, 'resolveMentions took too long on adversarial input');
      } finally {
        serializer.destroy();
        await act(async () => displayRoot.unmount());
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  });

  test('composer and MentionPicker handle lazy mount, Unicode queries, IME, URL paste and draft recovery', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root" class="chat-page"></div><div id="bubble"></div>', {
        url: 'https://nod.fixture.invalid',
        pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window,
        document: dom.window.document,
        localStorage: dom.window.localStorage,
        IS_REACT_ACT_ENVIRONMENT: true,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of [
        'Node', 'NodeFilter', 'Element', 'HTMLElement', 'HTMLInputElement',
        'HTMLButtonElement', 'MutationObserver', 'Event', 'KeyboardEvent',
        'CustomEvent', 'DOMParser', 'DocumentFragment',
      ])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      window.scrollBy = () => {};
      const rect = { x: 0, y: 0, left: 20, top: 40, right: 200, bottom: 60, width: 180, height: 20 };
      HTMLElement.prototype.getBoundingClientRect = () => rect;
      HTMLElement.prototype.getClientRects = () => [rect];
      HTMLElement.prototype.scrollIntoView = () => {};
      dom.window.Range.prototype.getBoundingClientRect = () => rect;
      dom.window.Range.prototype.getClientRects = () => [rect];
      globalThis.fetch = async (path) => {
        if (path === '/api/speech') return Response.json({ transcription: false });
        if (path === '/api/apps') return Response.json([]);
        throw new Error('Unexpected fetch: ' + path);
      };
      const { createElement, act, lazy, Suspense } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { Editor } = await import('@tiptap/core');
      const { EditorContent } = await import('@tiptap/react');
      const { createComposerExtensions } = await import('./src/web/lib/composer-editor.ts');
      const { composerMarkdown, composerDisplayMarkdown } = await import('./src/web/lib/composer-markdown.ts');
      const { resolveMentions } = await import('./src/shared/bot-mentions.ts');
      const { ChatBots } = await import('./src/web/lib/bots.ts');
      const { MessageBubble } = await import('./src/web/components/message.tsx');
      const { Composer } = await import('./src/web/components/composer.tsx');
      const scout = { id: crypto.randomUUID(), name: 'Scout', job: 'Research', avatar: '' };
      const penny = { id: crypto.randomUUID(), name: 'Penny', job: 'Finance', avatar: '' };
      const izmir = { id: crypto.randomUUID(), name: 'İzmir', job: 'Travel', avatar: '' };
      const bots = [scout, penny, izmir];
      const rootEl = document.getElementById('root');
      const bubbleEl = document.getElementById('bubble');
      const root = createRoot(rootEl);
      const bubbleRoot = createRoot(bubbleEl);
      const settle = async (check) => {
        for (let i = 0; i < 80 && !check(); i++)
          await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
        assert.ok(check(), 'Expected condition to settle');
      };
      const editor = new Editor({
        extensions: createComposerExtensions({ submit() {}, upload() {} }),
      });
      const LazyMentionPicker = lazy(() =>
        import('./src/web/components/bot-mentions.tsx').then((m) => ({ default: m.MentionPicker })),
      );
      try {
        await act(async () => root.render(createElement(EditorContent, { editor })));
        await act(async () => {
          editor.commands.setContent({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '@Sc' }] }] });
          editor.commands.focus('end');
        });
        await act(async () => root.render(createElement(
          ChatBots.Provider,
          { value: bots },
          createElement(EditorContent, { editor }),
          createElement(Suspense, { fallback: null }, createElement(LazyMentionPicker, { editor })),
        )));
        await settle(() => document.querySelector('[role="listbox"]'));
        const c1Options = [...document.querySelectorAll('[role="listbox"] [role="option"]')];
        assert.equal(c1Options.length, 1);
        assert.equal(c1Options[0].getAttribute('aria-selected'), 'true');
        assert.ok(c1Options[0].textContent.includes('Scout'));

        await act(async () => {
          editor.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true }));
          editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Enter', keyCode: 229, bubbles: true, cancelable: true, isComposing: true,
          }));
          editor.view.dom.dispatchEvent(new Event('compositionend', { bubbles: true }));
        });
        assert.ok(document.querySelector('[role="listbox"]'));
        assert.equal(composerMarkdown(editor.state.doc), '@Sc');

        await act(async () => {
          editor.commands.setContent({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hi @İz' }] }] });
          editor.commands.focus('end');
        });
        await settle(() => document.querySelector('[role="listbox"]')?.textContent?.includes('İzmir'));
        await act(async () => {
          editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Enter', bubbles: true, cancelable: true,
          }));
        });
        assert.equal(document.querySelector('[role="listbox"]'), null);
        const izPins = [];
        const izText = composerMarkdown(editor.state.doc, izPins);
        assert.equal(izText, 'Hi @İzmir ');
        assert.deepEqual(izPins, [{ botId: izmir.id, name: 'İzmir', offset: 3 }]);

        await act(async () => {
          editor.commands.setContent({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'foo@bar' }] }] });
          editor.commands.focus('end');
        });
        assert.equal(document.querySelector('[role="listbox"]'), null);

        await act(async () => {
          editor.commands.setContent({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '@Sc', marks: [{ type: 'code' }] }] }] });
          editor.commands.focus('end');
        });
        assert.equal(document.querySelector('[role="listbox"]'), null);

        await act(async () => {
          editor.commands.setContent({ type: 'doc', content: [{ type: 'codeBlock', content: [{ type: 'text', text: '@Sc' }] }] });
          editor.commands.focus('end');
        });
        assert.equal(document.querySelector('[role="listbox"]'), null);

        await act(async () => {
          editor.commands.setContent({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '@' }] }] });
          editor.commands.focus('end');
        });
        await settle(() => document.querySelectorAll('[role="listbox"] [role="option"]').length === 3);
        const selectedName = () => document.querySelector('[role="listbox"] [aria-selected="true"] strong')?.textContent;
        assert.equal(selectedName(), 'Scout');
        await act(async () => editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })));
        assert.equal(selectedName(), 'İzmir');
        await act(async () => editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })));
        assert.equal(selectedName(), 'Scout');
        await act(async () => editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })));
        assert.equal(selectedName(), 'Penny');
        await act(async () => editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })));
        assert.equal(document.querySelector('[role="listbox"]'), null);
        const tabPins = [];
        assert.equal(composerMarkdown(editor.state.doc, tabPins), '@Penny ');
        assert.deepEqual(tabPins, [{ botId: penny.id, name: 'Penny', offset: 0 }]);

        for (const dismiss of [
          () => editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })),
          () => window.dispatchEvent(new Event('resize')),
          () => editor.emit('blur', { editor, event: new Event('blur'), transaction: editor.state.tr }),
        ]) {
          await act(async () => {
            editor.commands.clearContent();
            editor.commands.setContent({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '@Sc' }] }] });
            editor.commands.focus('end');
          });
          await settle(() => document.querySelector('[role="listbox"]'));
          await act(async () => dismiss());
          assert.equal(document.querySelector('[role="listbox"]'), null);
        }

        await act(async () => {
          editor.commands.setContent({
            type: 'doc',
            content: [{ type: 'paragraph', content: [
              { type: 'text', text: 'Check ' },
              { type: 'botMention', attrs: { botId: scout.id, name: scout.name } },
              { type: 'text', text: ' now' },
            ] }],
          });
          editor.commands.setTextSelection({ from: 7, to: 8 });
          const pasteEvent = new Event('paste', { bubbles: true, cancelable: true });
          Object.defineProperty(pasteEvent, 'clipboardData', {
            value: { files: [], items: [], getData: (type) => type === 'text/plain' ? 'https://example.test/docs' : '' },
          });
          editor.view.dom.dispatchEvent(pasteEvent);
        });
        const urlPins = [];
        const urlText = composerMarkdown(editor.state.doc, urlPins);
        const urlDisplay = composerDisplayMarkdown(editor.state.doc, urlPins);
        const urlMentions = resolveMentions(urlText, bots, urlPins);
        await act(async () => bubbleRoot.render(createElement(
          ChatBots.Provider,
          { value: bots },
          createElement(MessageBubble, {
            message: {
              id: 'url-over-mention',
              role: 'user',
              text: urlText,
              ...(urlDisplay !== urlText ? { displayText: urlDisplay } : {}),
              mentions: urlMentions,
              attachments: [],
              createdAt: '2026-11-10T12:00:00Z',
            },
          }),
        )));
        await settle(() => !bubbleEl.querySelector('[aria-busy="true"]'));
        assert.equal(bubbleEl.querySelector('a a'), null);
        assert.equal(bubbleEl.textContent.includes('](/bot/'), false);

        await act(async () => {
          editor.commands.clearContent();
          editor.commands.focus('end');
          const pasteEvent = new Event('paste', { bubbles: true, cancelable: true });
          Object.defineProperty(pasteEvent, 'clipboardData', {
            value: { files: [], items: [], getData: (type) => type === 'text/plain' ? '  Ask @Scout\nand @Penny' : '' },
          });
          editor.view.dom.dispatchEvent(pasteEvent);
        });
        const pastedText = composerMarkdown(editor.state.doc);
        const pastedDisplay = composerDisplayMarkdown(editor.state.doc);
        assert.ok(pastedDisplay.includes('<span>  </span>'));
        const pastedMentions = resolveMentions(pastedText, bots);
        assert.deepEqual(pastedMentions.map((m) => m.botId), [scout.id, penny.id]);

        editor.destroy();
        await act(async () => root.render(null));

        const draftKey = 'synthetic-owner.mention-draft-chaos';
        const sentPayloads = [];
        let sendResult = { sent: false, restoreText: true };
        const renderComposer = async () => {
          await act(async () => root.render(createElement(
            ChatBots.Provider,
            { value: bots },
            createElement(Composer, {
              ready: true,
              enableMentions: true,
              draftKey,
              replyTo: null,
              clearReply() {},
              onSend: async (text, attachments, _recording, displayText, mentions) => {
                sentPayloads.push({ text, attachments, displayText, mentions });
                return sendResult;
              },
            }),
          )));
          await settle(() => document.querySelector('[contenteditable]'));
        };
        await renderComposer();
        await act(async () => {
          const field = document.querySelector('[contenteditable]');
          field.focus();
          const paragraph = field.querySelector('p');
          paragraph.textContent = '@Sc';
          window.getSelection().collapse(paragraph.firstChild, 3);
          field.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await settle(() => document.querySelector('[role="listbox"]'));
        await act(async () => {
          document.querySelector('[contenteditable]').dispatchEvent(new KeyboardEvent('keydown', {
            key: 'Enter', bubbles: true, cancelable: true,
          }));
        });
        await settle(() => document.querySelector('[contenteditable] .bot-mention'));
        await act(async () => root.render(null));
        const storedDraft = JSON.parse(localStorage.getItem(draftKey));
        assert.ok(storedDraft?.content);
        await renderComposer();
        await settle(() => document.querySelector('[contenteditable] .bot-mention'));
        await act(async () => {
          document.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        });
        await settle(() => sentPayloads.length === 1);
        assert.deepEqual(sentPayloads[0].mentions, [{ botId: scout.id, name: 'Scout', offset: 0 }]);
        await settle(() => document.querySelector('[contenteditable] .bot-mention'));
        sendResult = { sent: true };
        await act(async () => {
          document.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        });
        await settle(() => sentPayloads.length === 2);
        assert.deepEqual(sentPayloads[1].mentions, [{ botId: scout.id, name: 'Scout', offset: 0 }]);

        const bsEditor = new Editor({
          extensions: createComposerExtensions({ submit() {}, upload() {} }),
          content: {
            type: 'doc',
            content: [{ type: 'paragraph', content: [
              { type: 'text', text: 'Hi ' },
              { type: 'botMention', attrs: { botId: scout.id, name: scout.name } },
            ] }],
          },
        });
        bsEditor.commands.setTextSelection(bsEditor.state.doc.content.size - 1);
        const { $from } = bsEditor.state.selection;
        assert.equal($from.nodeBefore?.type.name, 'botMention');
        assert.equal($from.nodeBefore?.isAtom, true);
        assert.equal($from.nodeBefore?.nodeSize, 1);
        bsEditor.commands.deleteRange({ from: $from.pos - 1, to: $from.pos });
        assert.equal(composerMarkdown(bsEditor.state.doc), 'Hi ');
        bsEditor.destroy();
      } finally {
        await act(async () => {
          root.unmount();
          bubbleRoot.unmount();
        });
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  });

  test('Chat delegated TaskChip lifecycle, optimistic mention sends and lazy Suspense boundaries stay consistent', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="toolbar"></div><div id="root"></div>', {
        url: 'https://nod.fixture.invalid',
        pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window,
        document: dom.window.document,
        localStorage: dom.window.localStorage,
        IS_REACT_ACT_ENVIRONMENT: true,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
      });
      for (const name of [
        'Node', 'NodeFilter', 'Element', 'HTMLElement', 'HTMLInputElement',
        'HTMLButtonElement', 'MutationObserver', 'Event', 'KeyboardEvent',
        'CustomEvent', 'DOMParser', 'DocumentFragment',
      ])
        globalThis[name] = dom.window[name];
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
      Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      window.scrollBy = () => {};
      const rect = { x: 0, y: 0, left: 20, top: 40, right: 200, bottom: 60, width: 180, height: 20 };
      HTMLElement.prototype.getBoundingClientRect = () => rect;
      HTMLElement.prototype.getClientRects = () => [rect];
      HTMLElement.prototype.scrollTo = () => {};
      HTMLElement.prototype.scrollIntoView = () => {};
      dom.window.Range.prototype.getBoundingClientRect = () => rect;
      dom.window.Range.prototype.getClientRects = () => [rect];
      const uncaught = [];
      const onError = (err) => uncaught.push(err);
      process.on('uncaughtException', onError);
      process.on('unhandledRejection', onError);
      let messageRequest, releaseMessage;
      globalThis.fetch = async (path, options = {}) => {
        if (path === '/api/apps') return Response.json([]);
        if (path === '/api/apps/catalog') return Response.json([]);
        if (path === '/api/trust') return Response.json({});
        if (path === '/api/speech') return Response.json({ transcription: false });
        if (path === '/api/messages') {
          messageRequest = JSON.parse(options.body);
          return new Promise((resolve) => { releaseMessage = resolve; });
        }
        throw new Error('Unexpected fetch: ' + path);
      };
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { ChatBots } = await import('./src/web/lib/bots.ts');
      const { Chat } = await import('./src/web/pages/chat.tsx');
      const root = createRoot(document.getElementById('root'));
      const toolbar = document.getElementById('toolbar');
      const scout = { id: crypto.randomUUID(), name: 'Scout', job: 'Research', avatar: '' };
      let activeBots = [scout];
      let state = {
        threadId: 'synthetic-thread',
        turns: [],
        activity: [],
        tasks: [],
        bots: [scout],
        verificationRequests: [],
        configuration: { llmReady: true },
        messages: [{
          id: 'synthetic-message',
          role: 'assistant',
          text: 'Delegating now',
          attachments: [],
          turnId: 'turn-0',
          createdAt: '2026-10-26T12:00:00Z',
        }],
      };
      const renderChat = (props = {}) => act(async () => root.render(createElement(
        ChatBots.Provider,
        { value: activeBots },
        createElement(Chat, {
          ownerId: 'synthetic-owner',
          state,
          streams: {},
          refresh: async () => {},
          toolbarActions: toolbar,
          onReset: async () => {},
          ...props,
        }),
      )));
      const settle = async (check) => {
        for (let i = 0; i < 100 && !check(); i++)
          await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
        assert.ok(check(), 'Expected Chat state to settle');
      };
      const focused = [];
      const openedTasks = [];
      window.addEventListener('nod:focus-message', (event) => focused.push(event.detail));
      window.addEventListener('nod:open-task', (event) => {
        event.preventDefault();
        openedTasks.push(event.detail);
      });
      const parentTask = {
        id: 'parent-task',
        messageId: 'synthetic-message',
        title: 'Compare options',
        status: 'queued',
        waitingFor: [],
      };
      const delegatedTask = (overrides) => ({
        id: 'delegated-task',
        botId: scout.id,
        messageId: 'synthetic-message',
        title: 'Research flights',
        status: 'queued',
        waitingFor: [],
        delegation: { parentId: parentTask.id, messageId: parentTask.messageId, name: scout.name },
        ...overrides,
      });
      const delegatedChip = () =>
        [...document.querySelectorAll('[data-message-id="synthetic-message"] .task-chip')]
          .find((el) => el.querySelector('.task-chip-assignee'));
      try {
        state = { ...state, tasks: [delegatedTask({ status: 'queued' }), parentTask] };
        await renderChat();
        await settle(() => delegatedChip());
        let chip = delegatedChip();
        assert.equal(chip.getAttribute('data-status'), 'working');
        await act(async () => chip.click());
        assert.deepEqual(openedTasks, [{ taskId: 'delegated-task' }]);
        assert.deepEqual(focused, []);

        openedTasks.length = 0;
        state = { ...state, tasks: [delegatedTask({ status: 'working', now: 'Scanning fares' }), parentTask] };
        await renderChat();
        chip = delegatedChip();
        assert.equal(chip.getAttribute('data-status'), 'working');
        assert.ok(chip.textContent.includes('Research flights · Scanning fares'));
        await act(async () => chip.click());
        assert.deepEqual(openedTasks, [{ taskId: 'delegated-task' }]);
        assert.deepEqual(focused, []);

        openedTasks.length = 0;
        state = { ...state, tasks: [delegatedTask({ status: 'needs_you', questionMessageId: 'q-1' }), parentTask] };
        await renderChat();
        chip = delegatedChip();
        assert.equal(chip.getAttribute('data-status'), 'needs_you');
        await act(async () => chip.click());
        assert.deepEqual(openedTasks, [{ taskId: 'delegated-task' }]);
        assert.deepEqual(focused, []);

        openedTasks.length = 0;
        state = {
          ...state,
          tasks: [delegatedTask({ status: 'needs_you', questionMessageId: 'q-1', browserHandoff: true }), parentTask],
        };
        await renderChat();
        chip = delegatedChip();
        await act(async () => chip.click());
        assert.deepEqual(focused, [{ messageId: 'q-1', botId: scout.id }]);
        assert.deepEqual(openedTasks, []);

        focused.length = 0;
        state = {
          ...state,
          tasks: [delegatedTask({
            status: 'done',
            finishMessageId: 'bot-finish-1',
            delegation: { parentId: parentTask.id, messageId: parentTask.messageId, name: scout.name, resultId: 'main-result-1' },
          }), parentTask],
        };
        await renderChat();
        chip = delegatedChip();
        assert.equal(chip.getAttribute('data-status'), 'done');
        await act(async () => chip.click());
        assert.deepEqual(focused, [{ messageId: 'main-result-1' }]);
        assert.deepEqual(openedTasks, []);

        focused.length = 0;
        state = {
          ...state,
          tasks: [delegatedTask({ status: 'done', finishMessageId: 'bot-finish-1' }), parentTask],
        };
        await renderChat();
        chip = delegatedChip();
        assert.equal(chip.getAttribute('data-status'), 'done');
        await act(async () => chip.click());
        assert.deepEqual(focused, [{ messageId: 'bot-finish-1', botId: scout.id }]);
        assert.deepEqual(openedTasks, []);

        focused.length = 0;
        state = { ...state, tasks: [delegatedTask({ status: 'cancelled' }), parentTask] };
        await renderChat();
        chip = delegatedChip();
        assert.equal(chip.getAttribute('data-status'), 'idle');
        await act(async () => chip.click());
        assert.deepEqual(openedTasks, [{ taskId: 'delegated-task' }]);
        assert.deepEqual(focused, []);

        openedTasks.length = 0;
        activeBots = [];
        state = { ...state, bots: [], tasks: [delegatedTask({ status: 'needs_you', questionMessageId: 'q-1' }), parentTask] };
        await renderChat();
        chip = delegatedChip();
        await act(async () => chip.click());
        assert.deepEqual(openedTasks, [{ taskId: 'delegated-task' }]);
        assert.deepEqual(focused, []);

        openedTasks.length = 0;
        state = { ...state, tasks: [delegatedTask({ status: 'done', finishMessageId: 'bot-finish-1' }), parentTask] };
        await renderChat();
        chip = delegatedChip();
        await act(async () => chip.click());
        assert.deepEqual(focused, [{ messageId: 'bot-finish-1' }]);

        activeBots = [scout];
        state = { ...state, bots: [scout], tasks: [] };
        await renderChat();
        await settle(() => document.querySelector('[contenteditable]'));
        const pickScoutMention = async () => {
          await act(async () => {
            const field = document.querySelector('[contenteditable]');
            field.focus();
            const p = field.querySelector('p');
            p.textContent = 'Ask @Sc';
            window.getSelection().collapse(p.firstChild, 7);
            field.dispatchEvent(new Event('input', { bubbles: true }));
          });
          await settle(() => document.querySelector('[role="listbox"]'));
          await act(async () => {
            document.querySelector('[contenteditable]').dispatchEvent(new KeyboardEvent('keydown', {
              key: 'Enter', bubbles: true, cancelable: true,
            }));
          });
          await settle(() => document.querySelector('[contenteditable] .bot-mention'));
        };
        await pickScoutMention();
        messageRequest = undefined;
        releaseMessage = undefined;
        await act(async () => {
          document.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        });
        await settle(() => messageRequest && document.querySelector('.message-user a.bot-mention[href="/bot/' + scout.id + '"]'));
        const optimisticId = messageRequest.clientMessageId;
        assert.equal(
          document.querySelector('[data-message-id="' + optimisticId + '"] a.bot-mention[href="/bot/' + scout.id + '"]')?.textContent,
          '@Scout',
        );
        await act(async () => releaseMessage(Response.json({ messageId: optimisticId, turnId: 'turn-1' })));
        state = {
          ...state,
          messages: [
            ...state.messages,
            {
              id: optimisticId,
              role: 'user',
              text: messageRequest.text,
              mentions: messageRequest.mentions,
              attachments: [],
              turnId: 'turn-1',
              createdAt: '2026-10-26T12:01:00Z',
            },
          ],
        };
        await renderChat();
        assert.equal(document.querySelectorAll('[data-message-id="' + optimisticId + '"]').length, 1);

        await pickScoutMention();
        messageRequest = undefined;
        releaseMessage = undefined;
        await act(async () => {
          document.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        });
        await settle(() => messageRequest && releaseMessage);
        const failedId = messageRequest.clientMessageId;
        assert.ok(document.querySelector('[data-message-id="' + failedId + '"]'));
        await act(async () => releaseMessage(Response.json({ error: 'Conflict: synthetic 409' }, { status: 409 })));
        await settle(() => !document.querySelector('[data-message-id="' + failedId + '"]') &&
          document.querySelector('[contenteditable] .bot-mention'));
        assert.ok(document.body.textContent.includes('Conflict: synthetic 409'));
        messageRequest = undefined;
        releaseMessage = undefined;
        await act(async () => {
          document.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        });
        await settle(() => messageRequest && releaseMessage);
        assert.deepEqual(messageRequest.mentions, [{ botId: scout.id, name: 'Scout', offset: 4 }]);
        await act(async () => releaseMessage(Response.json({ messageId: messageRequest.clientMessageId, turnId: 'turn-2' })));

        state = {
          ...state,
          phoneOffer: { messageId: 'synthetic-message', trigger: 'first_answer', channels: ['telegram'] },
          tasks: [delegatedTask({ status: 'working', now: 'Step 1' }), parentTask],
          activity: [{ turnId: 'turn-live', taskId: 'delegated-task', title: 'Research flights', step: 'Step 1', site: null, since: '2026-10-26T12:02:00Z' }],
        };
        await renderChat();
        for (let tick = 2; tick <= 5; tick++) {
          state = {
            ...state,
            tasks: [delegatedTask({ status: tick % 2 === 0 ? 'working' : 'queued', now: 'Step ' + tick }), parentTask],
            activity: [{ turnId: 'turn-live', taskId: 'delegated-task', title: 'Research flights', step: 'Step ' + tick, site: null, since: '2026-10-26T12:02:00Z' }],
          };
          await renderChat();
        }
        await settle(() =>
          document.querySelector('[data-message-id="synthetic-message"] .task-chip') &&
          document.querySelector('.phone-offer, [aria-label*="phone" i], [aria-label*="Telegram" i], button[aria-label*="Reset" i]') &&
          toolbar.querySelector('button'),
        );
        assert.equal(uncaught.length, 0, 'Uncaught errors during concurrent Suspense updates: ' + uncaught.map(String).join('; '));
      } finally {
        process.off('uncaughtException', onError);
        process.off('unhandledRejection', onError);
        await act(async () => root.unmount());
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  });

  test('TaskNeedsYou answers delegated questions, approvals and choices inline with explicit botId', async () => {
    const result = await runProcess(process.execPath, componentProcess, {
      timeoutMs: 60_000,
      input: String.raw`
      import assert from 'node:assert/strict';
      import { JSDOM } from 'jsdom';
      const dom = new JSDOM('<!doctype html><div id="root"></div>', {
        url: 'https://nod.fixture.invalid/', pretendToBeVisual: true,
      });
      Object.assign(globalThis, {
        window: dom.window, document: dom.window.document,
        IS_REACT_ACT_ENVIRONMENT: true, localStorage: dom.window.localStorage,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
        cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
        HTMLElement: dom.window.HTMLElement, SVGElement: dom.window.SVGElement,
        Element: dom.window.Element, Node: dom.window.Node,
        Event: dom.window.Event, CustomEvent: dom.window.CustomEvent,
        KeyboardEvent: dom.window.KeyboardEvent, MouseEvent: dom.window.MouseEvent,
      });
      Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
      const { createElement, act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { TaskNeedsYou } = await import('./src/web/components/task-reply.tsx');
      const { TaskCard } = await import('./src/web/pages/tasks.tsx');

      const scoutId = '11111111-1111-4111-8111-111111111111';
      let currentMessage = null;
      let nextPostError = null;
      const requests = [];
      globalThis.fetch = async (url, init = {}) => {
        const href = String(url);
        const method = init.method ?? 'GET';
        const body = init.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ method, href, body });
        if (href.startsWith('/api/messages/around/')) return Response.json(currentMessage ? [currentMessage] : []);
        if (href === '/api/tasks') return Response.json([]);
        if (href === '/api/messages' && method === 'POST') {
          if (nextPostError) {
            const failure = nextPostError;
            nextPostError = null;
            return Response.json(failure.body, { status: failure.status });
          }
          return Response.json({ messageId: body.clientMessageId, turnId: 'turn-1' });
        }
        if (href.startsWith('/api/interactions/') && href.endsWith('/select')) return Response.json({ ok: true });
        if (href.startsWith('/api/interactions/') && href.endsWith('/dismiss')) return Response.json({ ok: true });
        if (href.startsWith('/api/messages/') && href.endsWith('/dismiss')) return Response.json({ ok: true });
        return Response.json({});
      };

      const root = createRoot(document.getElementById('root'));
      const settle = async (check) => {
        for (let i = 0; i < 80 && !check(); i++)
          await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
        assert.ok(check(), 'Expected TaskNeedsYou state to settle');
      };

      try {
        let answered = 0;
        const baseTask = (overrides = {}) => ({
          id: 'task-1',
          botId: scoutId,
          messageId: 'm-start',
          title: 'Book flights',
          status: 'needs_you',
          question: 'Which dates work best?',
          questionMessageId: 'q-text',
          waitingFor: [],
          createdAt: '2026-10-26T12:00:00Z',
          delegation: { parentId: 'parent-1', messageId: 'm-main', name: 'Scout' },
          ...overrides,
        });

        currentMessage = {
          id: 'q-text', role: 'assistant', text: 'Which dates work best?', attachments: [], createdAt: '2026-10-26T12:00:00Z',
        };
        await act(async () => root.render(createElement(TaskNeedsYou, {
          task: baseTask(),
          onAnswered: () => { answered += 1; },
        })));
        await settle(() => document.querySelector('textarea.task-reply-input'));
        assert.ok(requests.some((r) => r.href === '/api/messages/around/q-text?limit=1&botId=' + scoutId));
        const textarea = document.querySelector('textarea.task-reply-input');
        const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set;
        await act(async () => {
          setter.call(textarea, 'June 10 to June 14');
          textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
        });
        nextPostError = { status: 503, body: { error: 'Temporary network failure' } };
        await act(async () => {
          document.querySelector('form.task-reply-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        });
        await settle(() => document.body.textContent.includes('Temporary network failure'));
        assert.equal(answered, 0);
        assert.equal(textarea.value, 'June 10 to June 14', 'Failed plain reply must retain draft for retry');
        await act(async () => {
          document.querySelector('form.task-reply-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        });
        await settle(() => answered === 1);
        const textPosts = requests.filter((r) => r.method === 'POST' && r.href === '/api/messages');
        assert.equal(textPosts.length, 2);
        assert.equal(
          textPosts[1].body.clientMessageId,
          textPosts[0].body.clientMessageId,
          'Retrying an unchanged plain reply must reuse clientMessageId',
        );
        assert.equal(textPosts[1].body.text, 'June 10 to June 14');
        assert.equal(textPosts[1].body.botId, scoutId);
        assert.equal(textPosts[1].body.replyToMessageId, 'q-text');
        assert.equal(textPosts[1].body.approvalAnswer, undefined);

        requests.length = 0;
        currentMessage = {
          id: 'q-approval',
          role: 'assistant',
          text: 'Send email to airline?',
          attachments: [],
          createdAt: '2026-10-26T12:01:00Z',
          approval: {
            id: '22222222-2222-4222-8222-222222222222',
            title: 'Send email',
            state: 'pending',
            app: 'Gmail',
            fields: [{ label: 'To', value: 'support@airline.test' }],
          },
        };
        await act(async () => root.render(createElement(TaskNeedsYou, {
          task: baseTask({ questionMessageId: 'q-approval', question: 'Send email to airline?' }),
          onAnswered: () => { answered += 1; },
        })));
        await settle(() => [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Send'));
        assert.equal(document.querySelector('textarea.task-reply-input'), null, 'Approvals must not render a free-text reply box');
        const confirmBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Send');
        await act(async () => confirmBtn.click());
        await settle(() => answered === 2);
        const approvalPost = requests.find((r) => r.method === 'POST' && r.href === '/api/messages');
        assert.equal(approvalPost.body.botId, scoutId);
        assert.equal(approvalPost.body.replyToMessageId, 'q-approval');
        assert.deepEqual(approvalPost.body.approvalAnswer, {
          approvalId: '22222222-2222-4222-8222-222222222222',
          approved: true,
        });

        requests.length = 0;
        currentMessage = {
          id: 'q-approval-gone',
          role: 'assistant',
          text: 'Send another email?',
          attachments: [],
          createdAt: '2026-10-26T12:01:30Z',
          approval: {
            id: '33333333-3333-4333-8333-333333333333',
            title: 'Send email',
            state: 'pending',
            app: 'Gmail',
            fields: [{ label: 'To', value: 'ops@airline.test' }],
          },
        };
        await act(async () => root.render(createElement(TaskNeedsYou, {
          task: baseTask({ questionMessageId: 'q-approval-gone', question: 'Send another email?' }),
          onAnswered: () => { answered += 1; },
        })));
        await settle(() => [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Send'));
        nextPostError = { status: 409, body: { code: 'question_unavailable', error: 'Already answered' } };
        const staleConfirm = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Send');
        await act(async () => staleConfirm.click());
        await settle(() => requests.some((r) => r.method === 'POST' && r.href === '/api/messages'));
        assert.equal(answered, 2, 'Unavailable approval must not call onAnswered');

        requests.length = 0;
        currentMessage = {
          id: 'q-choice',
          role: 'assistant',
          text: 'Pick a cabin class',
          attachments: [],
          createdAt: '2026-10-26T12:02:00Z',
          answerChoicesPending: true,
          answerChoices: {
            multiple: false,
            options: [
              { id: 'opt-eco', label: 'Economy' },
              { id: 'opt-biz', label: 'Business' },
            ],
          },
          interaction: { id: 'int-1', status: 'open', selectedOptionIds: null, validUntil: null },
        };
        await act(async () => root.render(createElement(TaskNeedsYou, {
          task: baseTask({ questionMessageId: 'q-choice', question: 'Pick a cabin class' }),
          onAnswered: () => { answered += 1; },
        })));
        await settle(() => [...document.querySelectorAll('button')].some((b) => b.textContent.includes('Business')));
        const bizBtn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Business'));
        await act(async () => bizBtn.click());
        await settle(() => answered === 3);
        const selectPost = requests.find((r) => r.method === 'POST' && r.href === '/api/interactions/int-1/select');
        assert.deepEqual(selectPost.body, { optionIds: ['opt-biz'] });

        requests.length = 0;
        currentMessage = {
          id: 'q-choice-custom',
          role: 'assistant',
          text: 'Pick a seat preference',
          attachments: [],
          createdAt: '2026-10-26T12:02:30Z',
          answerChoicesPending: true,
          answerChoices: {
            multiple: false,
            options: [{ id: 'opt-win', label: 'Window' }],
          },
        };
        await act(async () => root.render(createElement(TaskNeedsYou, {
          task: baseTask({ questionMessageId: 'q-choice-custom', question: 'Pick a seat preference' }),
          onAnswered: () => { answered += 1; },
        })));
        await settle(() => document.querySelector('input.answer-choices-write'));
        const inputSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set;
        const customInput = document.querySelector('input.answer-choices-write');
        await act(async () => {
          inputSetter.call(customInput, 'Exit row aisle');
          customInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
        });
        await settle(() => document.querySelector('button.answer-choices-done'));
        await act(async () => document.querySelector('button.answer-choices-done').click());
        await settle(() => answered === 4);
        const customPost = requests.find((r) => r.method === 'POST' && r.href === '/api/messages');
        assert.equal(customPost.body.text, 'Exit row aisle');
        assert.equal(customPost.body.botId, scoutId);
        assert.equal(customPost.body.replyToMessageId, 'q-choice-custom');
        assert.deepEqual(customPost.body.questionAnswer, { custom: true });

        requests.length = 0;
        currentMessage = {
          id: 'q-choice-dismiss',
          role: 'assistant',
          text: 'Pick a meal',
          attachments: [],
          createdAt: '2026-10-26T12:02:45Z',
          answerChoicesPending: true,
          answerChoices: {
            multiple: false,
            options: [{ id: 'opt-veg', label: 'Vegetarian' }],
          },
          interaction: { id: 'int-2', status: 'open', selectedOptionIds: null, validUntil: null },
        };
        await act(async () => root.render(createElement(TaskNeedsYou, {
          task: baseTask({ questionMessageId: 'q-choice-dismiss', question: 'Pick a meal' }),
          onAnswered: () => { answered += 1; },
        })));
        await settle(() => document.querySelector('button.choice-card-skip'));
        await act(async () => document.querySelector('button.choice-card-skip').click());
        await settle(() => answered === 5);
        assert.ok(requests.some((r) => r.method === 'POST' && r.href === '/api/interactions/int-2/dismiss'));

        requests.length = 0;
        await act(async () => root.render(createElement(TaskNeedsYou, {
          task: baseTask({ questionMessageId: 'q-handoff', browserHandoff: true, question: 'Sign in on the browser' }),
          onAnswered: () => { answered += 1; },
        })));
        assert.equal(document.querySelector('textarea.task-reply-input'), null);
        assert.equal(requests.length, 0);

        requests.length = 0;
        currentMessage = {
          id: 'q-collapsed', role: 'assistant', text: 'Need confirmation?', attachments: [], createdAt: '2026-10-26T12:03:00Z',
        };
        await act(async () => root.render(createElement(TaskCard, {
          task: baseTask({ id: 'task-collapsed', questionMessageId: 'q-collapsed', question: 'Need confirmation?' }),
        })));
        await act(async () => new Promise((resolve) => setTimeout(resolve, 40)));
        assert.equal(
          requests.filter((r) => r.href.startsWith('/api/messages/around/')).length,
          0,
          'Collapsed TaskCard must not fetch message history',
        );
        const toggleBtn = document.querySelector('button.task-preview-head');
        await act(async () => toggleBtn.click());
        await settle(() => requests.some((r) => r.href === '/api/messages/around/q-collapsed?limit=1&botId=' + scoutId));
        await act(async () => toggleBtn.click());
        await act(async () => toggleBtn.click());
        await act(async () => new Promise((resolve) => setTimeout(resolve, 40)));
        assert.equal(
          requests.filter((r) => r.href.startsWith('/api/messages/around/')).length,
          1,
          'Re-expanding TaskCard must not refetch the same question',
        );
      } finally {
        await act(async () => root.unmount());
        dom.window.close();
      }
    `,
    });
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  });
});

test('a child process that writes more than its output limit rejects with an output-limit error', async () => {
  const { runProcess, RuntimeOutputLimitError } = await import('../src/providers/process.ts');
  await assert.rejects(
    runProcess(process.execPath, ['-e', 'process.stdout.write("x".repeat(131072))'], {
      maxBytes: 8192,
    }),
    RuntimeOutputLimitError,
  );
});

test('disposing the browser service removes its namespaced disk cache', async () => {
  const { createAgentBrowserComputer } = await import('../src/providers/agent-browser/index.ts');
  const dataRoot = await mkdtemp(join(tmpdir(), 'nod-browser-dispose-'));
  const runtimeRoot = join(dataRoot, 'runtime');
  const namespace = `sk-${createHash('sha256').update(runtimeRoot).digest('hex').slice(0, 12)}`;
  const cacheRoot = join('/tmp/nod-browser-cache', namespace);
  await mkdir(cacheRoot, { recursive: true });
  await writeFile(join(cacheRoot, 'entry'), 'synthetic');
  const computer = createAgentBrowserComputer({ dataRoot });
  await computer.dispose();
  assert.equal(existsSync(cacheRoot), false);
  await rm(dataRoot, { recursive: true, force: true });
});
