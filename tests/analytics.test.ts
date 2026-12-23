import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { sourceAnalyticsVersion } from '../scripts/source-version.ts';
import { runProcess } from '../src/providers/process.ts';
import { createN8nOnboardingEmail } from '../src/providers/n8n/onboarding-email.ts';
import { createPostHogAnalytics } from '../src/providers/posthog/analytics.ts';
import { withFailureLog } from '../src/ports/failure-log.ts';
import {
  analyticsModel,
  createAnalytics,
  registerAnalyticsRoutes,
  toolEvents,
  turnAnalyticsSession,
  turnEvents,
  type AnalyticsDelivery,
} from '../src/server/analytics.ts';
import { analyticsEvent } from '../src/server/analytics-events.ts';
import { classifyToolFailure } from '../src/runtime/index.ts';
import { BrowserActionError } from '../src/ports/computer.ts';
import { captureConnectionInventory } from '../src/server/analytics-connections.ts';
import { createLedger } from '../src/server/ledger.ts';
import type { AgentEvent } from '../src/ports/agent.ts';
import { componentProcess, fakeExecution, fakeWorkspace } from './runtime-fixtures.ts';
import type { ProductAnalytics } from '../src/ports/analytics.ts';
import {
  profileJobs,
  profileRoles,
  updatesEmailConsent,
  type OnboardingProfile,
} from '../src/shared/onboarding.ts';
import {
  legacyOnboardingChoiceProperties,
  onboardingPersonProperties,
  onboardingProfileAnswers,
} from '../src/shared/onboarding-analytics.ts';

test('desktop renderer observations separate elapsed time from input and exclude private data', async (t) => {
  const { observeMainRenderer } = await import('../desktop/main/analytics.mjs' as string);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const events: unknown[] = [];
  const open = () => {
    const webContents = Object.assign(new EventEmitter(), {
      mainFrame: {},
      isDestroyed: () => false,
      send: () => events.push('probe'),
    });
    const window = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false });
    observeMainRenderer(window, (...args: unknown[]) => events.push(args));
    return window;
  };
  const window = open();
  open().emit('closed');
  const reply = (value: string, senderFrame = window.webContents.mainFrame) =>
    window.webContents.emit('ipc-message', { senderFrame }, 'nod:renderer-responsive', value);
  reply('input');
  t.mock.timers.tick(120_000);
  reply('input', {});
  reply('private');
  assert.deepEqual(events, [['renderer_ready', {}], ['renderer_ready', {}], 'probe']);
  reply('frame');
  window.emit('unresponsive');
  t.mock.timers.tick(11_111);
  window.emit('unresponsive');
  window.emit('responsive');
  reply('input');
  reply('input');
  assert.deepEqual(events.slice(3), [
    ['renderer_responsive_after_120s', { evidence: 'frame', stalled: false }],
    ['renderer_unresponsive', {}],
    ['renderer_recovered', { duration_bucket: '10s_to_1m' }],
    ['renderer_responsive_after_120s', { evidence: 'input', stalled: true }],
  ]);
});

test('channel reconnect analytics count only accepted requests with bounded properties', async () => {
  const app = Fastify();
  const events: unknown[] = [];
  let fail = false;
  registerAnalyticsRoutes(app, (event) => {
    events.push(event);
  });
  app.post('/api/channel-settings/:provider/reconnect', async (_request, reply) =>
    reply.code(fail ? 503 : 200).send({ ok: !fail }),
  );
  try {
    for (const provider of ['telegram', 'whatsapp']) {
      assert.equal(
        (
          await app.inject({
            method: 'POST',
            url: `/api/channel-settings/${provider}/reconnect`,
            payload: { token: 'synthetic-private-token', text: 'synthetic-private-content' },
          })
        ).statusCode,
        200,
      );
      fail = true;
      assert.equal(
        (await app.inject({ method: 'POST', url: `/api/channel-settings/${provider}/reconnect` }))
          .statusCode,
        503,
      );
      fail = false;
    }
    await app.inject({ method: 'POST', url: '/api/channel-settings/private-provider/reconnect' });
    assert.deepEqual(
      events,
      ['telegram', 'whatsapp'].map((channel) => ({
        event: 'settings_updated',
        properties: { section: 'channels', operation: 'connect_started', channel },
      })),
    );
  } finally {
    await app.close();
  }
});

test('source analytics version uses explicit values or a clean checkout revision', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'nod-analytics-version-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runGit = (args: string[]) =>
    promisify(execFile)('git', ['-C', root, ...args], { timeout: 5000 });
  await runGit(['init', '--quiet']);
  await runGit(['config', 'user.name', 'Nod test']);
  await runGit(['config', 'user.email', 'nod@example.test']);
  const file = join(root, 'sample.txt');
  await writeFile(file, 'original');
  await runGit(['add', 'sample.txt']);
  await runGit(['commit', '--quiet', '-m', 'Initial']);
  const revision = (await runGit(['rev-parse', 'HEAD'])).stdout.trim();

  assert.equal(await sourceAnalyticsVersion(root, true), revision);
  assert.equal(await sourceAnalyticsVersion(root, false), undefined);
  assert.equal(await sourceAnalyticsVersion(root, true, '1.2.3', '4.5.6'), '1.2.3');
  assert.equal(await sourceAnalyticsVersion(root, true, undefined, '4.5.6'), '4.5.6');
  assert.equal(await sourceAnalyticsVersion(root, true, '', ''), revision);
  assert.equal(await sourceAnalyticsVersion(root, true, '   ', '4.5.6'), '4.5.6');
  const copied = join(root, 'copied-nod');
  await mkdir(copied);
  await writeFile(join(copied, 'sample.txt'), 'copied');
  await runGit(['add', 'copied-nod/sample.txt']);
  await runGit(['commit', '--quiet', '-m', 'Add copied source']);
  assert.equal(await sourceAnalyticsVersion(copied, true), undefined);
  await writeFile(file, 'modified');
  assert.equal(await sourceAnalyticsVersion(root, true), undefined);
  assert.equal(await sourceAnalyticsVersion(join(root, 'missing'), true), undefined);
});

test('onboarding email delivery sends consent and fixed answers without typed answers', async () => {
  const requests: { url: string; headers: Headers; body: string }[] = [];
  let accepted = true;
  const delivery = createN8nOnboardingEmail({
    url: 'https://internal.example.test/webhook/nod/onboarding-updates',
    request: async (url, init) => {
      requests.push({
        url: String(url),
        headers: new Headers(init?.headers),
        body: String(init?.body),
      });
      return Response.json({ ok: accepted }, { status: accepted ? 200 : 503 });
    },
  });
  assert.equal(delivery.configured, true);
  const signal = new AbortController().signal;
  const saved = await delivery.submit(
    {
      email: 'owner@example.test',
      profile: Object.assign(
        onboardingPersonProperties({
          scope: 'work',
          roles: ['agency', 'engineering'],
          roleText: 'Private synthetic role',
          whoFor: 'clients',
          companySize: '2_10',
          jobs: ['email', 'meetings'],
          jobsText: 'Private synthetic task',
        }),
        { roleText: 'Private synthetic role', jobsText: 'Private synthetic task' },
      ),
    },
    signal,
  );
  assert.equal(saved, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, 'https://internal.example.test/webhook/nod/onboarding-updates');
  assert.equal(requests[0]?.headers.get('content-type'), 'application/json');
  assert.deepEqual(JSON.parse(requests[0]!.body), {
    version: 1,
    email: 'owner@example.test',
    consent: true,
    consent_version: updatesEmailConsent.version,
    consent_text: updatesEmailConsent.text,
    consent_privacy_url: updatesEmailConsent.privacyUrl,
    profile: {
      onboarding_profile_completed: true,
      onboarding_scope: 'work',
      onboarding_roles: ['agency', 'engineering', 'other'],
      onboarding_who_for: 'clients',
      onboarding_company_size: '2_10',
      onboarding_jobs: ['email', 'meetings', 'other'],
    },
  });
  assert.equal(requests[0]!.body.includes('Private synthetic'), false);
  accepted = false;
  assert.equal(await delivery.submit({ email: 'owner@example.test' }, signal), false);
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(await delivery.submit({ email: 'owner@example.test' }, aborted.signal), false);
  assert.equal(requests.length, 2);
  assert.equal(createN8nOnboardingEmail({}).configured, false);
  assert.throws(() =>
    createN8nOnboardingEmail({
      url: 'http://internal.example.test/webhook/nod/onboarding-updates',
    }),
  );

  const logged: Array<{ event: string; error: unknown; context?: Record<string, unknown> }> = [];
  const privateCanary = 'private-canary@example.test';
  const privateDistinctId = 'local:PRIVATE_DISTINCT_CANARY';
  await withFailureLog(
    (event, error, context) => {
      logged.push({ event, error, context });
    },
    async () => {
      const notFound = createN8nOnboardingEmail({
        url: 'https://internal.example.test/webhook/nod/onboarding-updates',
        request: async () =>
          Response.json({ code: 404, message: `secret ${privateCanary}` }, { status: 404 }),
      });
      assert.equal(await notFound.submit({ email: privateCanary }, signal), false);
      const networkError = createN8nOnboardingEmail({
        url: 'https://internal.example.test/webhook/nod/onboarding-updates',
        request: async () => {
          throw Object.assign(new TypeError(`fetch failed for ${privateCanary}`), {
            cause: { code: 'ENOTFOUND' },
          });
        },
      });
      assert.equal(await networkError.submit({ email: privateCanary }, signal), false);

      const originalFetch = globalThis.fetch;
      const posthog = createPostHogAnalytics();
      try {
        globalThis.fetch = async () => new Response(privateCanary, { status: 503 });
        assert.equal(
          await posthog.setPersonProperties!(
            { distinctId: privateDistinctId, properties: { email: privateCanary } },
            signal,
          ),
          false,
        );
        globalThis.fetch = async () => {
          throw Object.assign(new TypeError(`blocked ${privateDistinctId}`), {
            cause: { code: 'ECONNREFUSED' },
          });
        };
        assert.equal(
          await posthog.setPersonProperties!(
            { distinctId: privateDistinctId, properties: { email: privateCanary } },
            signal,
          ),
          false,
        );
      } finally {
        globalThis.fetch = originalFetch;
        await posthog.shutdown();
      }
    },
  );
  assert.deepEqual(logged, [
    {
      event: 'onboarding_email_failed',
      error: { name: 'HttpStatusError', status: 404 },
      context: { reason: 'http_status', status: 404 },
    },
    {
      event: 'onboarding_email_failed',
      error: { name: 'TypeError', code: 'ENOTFOUND' },
      context: { reason: 'network', code: 'ENOTFOUND' },
    },
    {
      event: 'analytics_person_properties_failed',
      error: { name: 'HttpStatusError', status: 503 },
      context: { reason: 'http_status', status: 503 },
    },
    {
      event: 'analytics_person_properties_failed',
      error: { name: 'TypeError', code: 'ECONNREFUSED' },
      context: { reason: 'network', code: 'ECONNREFUSED' },
    },
  ]);
  const serialized = JSON.stringify(logged);
  assert.equal(serialized.includes(privateCanary), false);
  assert.equal(serialized.includes(privateDistinctId), false);
});

test('usage sharing captures bounded events without recording screens or reviving old consent', async () => {
  const result = await runProcess(process.execPath, componentProcess, {
    timeoutMs: 30_000,
    input: String.raw`
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
const dom=new JSDOM('<!doctype html><div>PRIVATE_SCREEN_CANARY</div>',{url:'https://private-host.example.test/settings?secret=PRIVATE_URL_CANARY#PRIVATE_FRAGMENT_CANARY'});
Object.assign(globalThis,{window:dom.window,document:dom.window.document});
const frames=new Map();let nextFrame=0;
globalThis.requestAnimationFrame=callback=>{frames.set(++nextFrame,callback);return nextFrame};
globalThis.cancelAnimationFrame=id=>frames.delete(id);
const flushFrames=()=>{for(const [id,callback] of frames){frames.delete(id);callback(0)}};
const sent=[];const captured=[];const configurations=[];let recordingStarts=0;let remoteLoads=0;
const client={
 init(key,options){this.token=key;this.options=options;configurations.push(options);options.loaded?.()},
 capture(event,properties={}){const value=this.options.before_send({event,properties});if(value){captured.push(value);this._send_request({url:this.options.api_host+'/e/',data:[value]})}return value},
 _send_request(request){sent.push(request)},
 _retryQueue:{retriableRequest(request){sent.push(request)},unload(){},resume(){}},
 _requestQueue:{unload(){}},
 reset(){},
 set_config(options){this.options={...this.options,...options};configurations.push(this.options)},
 stopSessionRecording(){},
 startSessionRecording(){recordingStarts++},
 _remoteConfigLoader:{load(){remoteLoads++}},
};
const analytics=await import('./src/web/lib/analytics.ts');
const {setRequestAccount}=await import('./src/web/lib/api.ts');
const {setAnalyticsClient,configureAnalytics,capturePageview,captureAnalytics,analyticsForCurrentSession}=analytics;
const checks=[];const check=(id,pass)=>checks.push({id,pass});
const appOpens=()=>captured.filter(event=>event.event==='app_opened');
const configuration={enabled:true,distinctId:'local:synthetic-owner-one',environment:'production',appVersion:'1.2.3'};
setRequestAccount('synthetic-owner-one');setAnalyticsClient(client);configureAnalytics({...configuration,enabled:false,distinctId:null},'web');flushFrames();
check('AO-no-consent',appOpens().length===0);
configureAnalytics({...configuration,distinctId:null},'web');flushFrames();
check('AO-no-id',appOpens().length===0);
configureAnalytics(configuration,'web');flushFrames();
check('AO-first',appOpens().length===1&&appOpens()[0].properties.route==='/settings'&&appOpens()[0].properties.surface==='web'&&appOpens()[0].properties.environment==='production'&&appOpens()[0].properties.app_version==='1.2.3');
configureAnalytics(configuration,'web');flushFrames();
check('AO-no-refresh-duplicate',appOpens().length===1);
check('NR1-config',client.options.disable_session_recording===true&&client.options.disable_external_dependency_loading===true);
client._send_request({url:client.options.api_host+'/flags/?v=2',method:'POST',data:{token:client.token,distinct_id:configuration.distinctId}});
client._send_request({url:client.options.api_host+'/array/'+client.token+'/config',method:'GET'});
check('NR1-flags',sent.length===1);
capturePageview(window.location.href);
check('NR4-pageview',sent.length===2&&sent[1].data[0].event==='$pageview'&&sent[1].data[0].properties.$current_url==='https://app.example/settings');
check('NE1-schema',sent[1].data[0].properties.analytics_schema==='v4');
const snapshot={event:'$snapshot',properties:{$snapshot_data:[{data:{textContent:'PRIVATE_SCREEN_CANARY'}}],$snapshot_bytes:20,$snapshot_source:'web'}};
check('NR2-snapshot',client.options.before_send(snapshot)===null);
check('NR2-unknown',client.options.before_send({event:'$autocapture',properties:{text:'PRIVATE_SCREEN_CANARY'}})===null);
const event=client.capture('settings_viewed',{
 tab:'general',
 $session_id:'synthetic-session',$window_id:'synthetic-window',
 $snapshot_data:[{data:{textContent:'PRIVATE_SCREEN_CANARY'}}],$snapshot_bytes:20,$snapshot_source:'web',
 $recording_status:'active',$sdk_debug_rrweb_attached:true,$session_recording_start_reason:'recording_initialized',
 $sdk_debug_replay_internal_buffer_length:1,$sdk_debug_replay_flushed_size:20,
 label:'PRIVATE_SCREEN_CANARY',url:window.location.href,
});
assert.ok(event,'The product-neutral settings_viewed event must be captured');
check('NR3-bounded',event.properties.tab==='general'&&!Object.keys(event.properties).some(key=>/snapshot|recording|rrweb|sdk_debug_replay/.test(key)));
check('NR3-session',event.properties.$session_id==='synthetic-session'&&event.properties.$window_id==='synthetic-window');
const phoneOffer=client.capture('phone_offer_answered',{choice:'telegram',path:'form',trigger:'schedule',schedule:'PRIVATE_SCHEDULE_CANARY',turnId:'PRIVATE_TURN_CANARY'});
check('PO-bounded',phoneOffer?.properties.choice==='telegram'&&phoneOffer.properties.path==='form'&&phoneOffer.properties.trigger==='schedule'&&!JSON.stringify(phoneOffer).includes('PRIVATE_'));
check('PO-viewed',client.capture('phone_offer_viewed',{path:'chat',trigger:'first_answer',turnId:'PRIVATE_TURN_CANARY'})?.properties.trigger==='first_answer'&&client.capture('phone_offer_viewed',{path:'chat',turnId:'PRIVATE_TURN_CANARY'})?.properties.path==='chat'&&client.capture('phone_offer_viewed',{path:'PRIVATE_PATH_CANARY'})===null&&client.capture('phone_offer_viewed',{path:'chat',trigger:'PRIVATE_TRIGGER_CANARY'})===null);
check('PO-unknown',client.capture('phone_offer_answered',{choice:'PRIVATE_CHOICE_CANARY',path:'chat'})===null&&client.capture('phone_offer_answered',{choice:'not_now',path:'PRIVATE_PATH_CANARY'})===null&&client.capture('phone_offer_answered',{choice:'not_now',path:'chat',trigger:'PRIVATE_TRIGGER_CANARY'})===null);
const sleepNotice=client.capture('sleep_notice_answered',{choice:'turn_on',settings:'off',schedule:'PRIVATE_SCHEDULE_CANARY',nextRunAt:'PRIVATE_TIME_CANARY'});
check('SL-bounded',sleepNotice?.properties.choice==='turn_on'&&sleepNotice.properties.settings==='off'&&!JSON.stringify(sleepNotice).includes('PRIVATE_'));
check('SL-viewed',client.capture('sleep_notice_viewed',{settings:'unknown',schedule:'PRIVATE_SCHEDULE_CANARY'})?.properties.settings==='unknown'&&client.capture('sleep_notice_viewed',{settings:'PRIVATE_SETTINGS_CANARY'})===null);
check('SL-unknown',client.capture('sleep_notice_answered',{choice:'PRIVATE_CHOICE_CANARY',settings:'on'})===null&&client.capture('sleep_notice_answered',{choice:'ok',settings:'PRIVATE_SETTINGS_CANARY'})===null);
const teamBotsClick=client.capture('team_bots_notify_clicked',{location:'sidebar',email:'PRIVATE_EMAIL_CANARY',owner:'PRIVATE_OWNER_CANARY'});
check('TB-clicked',teamBotsClick?.properties.location==='sidebar'&&!JSON.stringify(teamBotsClick).includes('PRIVATE_'));
check('TB-viewed',client.capture('team_bots_card_viewed',{location:'sidebar_popover',email:'PRIVATE_EMAIL_CANARY'})?.properties.location==='sidebar_popover'&&client.capture('team_bots_card_viewed',{location:'PRIVATE_LOCATION_CANARY'})===null);
check('TB-dismissed',client.capture('team_bots_card_dismissed',{location:'mobile_menu',email:'PRIVATE_EMAIL_CANARY'})?.properties.location==='mobile_menu'&&client.capture('team_bots_card_dismissed',{location:'PRIVATE_LOCATION_CANARY'})===null);
check('TB-unknown',client.capture('team_bots_notify_clicked',{location:'PRIVATE_LOCATION_CANARY'})===null);
const modelSelected=client.capture('model_selected',{provider:'anthropic',entry:'onboarding',recommended:false,source:'alternative',reason:'PRIVATE_REASON_CANARY'});
const modelSelectedInvalidSource=client.capture('model_selected',{provider:'anthropic',entry:'onboarding',recommended:false,source:'PRIVATE_SOURCE_CANARY'});
check('MS-source',modelSelected?.properties.source==='alternative'&&modelSelectedInvalidSource?.properties.source===undefined&&!JSON.stringify(modelSelected).includes('PRIVATE_'));
for(const [path,route] of [
 ['https://private-host.example.test/payments/private-id?code=PRIVATE_URL_CANARY#PRIVATE_FRAGMENT_CANARY','/payments'],
 ['/prepared/00000000-0000-4000-8000-000000000705?token=PRIVATE_URL_CANARY','/prepared'],
]){
 capturePageview(path);
 check('NR4-'+route,sent.at(-1).data[0].properties.$current_url==='https://app.example'+route);
}
const staleCapture=analyticsForCurrentSession();
const queued=client.options.before_send({event:'settings_viewed',properties:{tab:'memory'}});
configureAnalytics(undefined);
const before=sent.length;
captureAnalytics('settings_viewed',{tab:'general'});
client._send_request({url:client.options.api_host+'/e/',data:[queued]});
check('NR5-disabled',sent.length===before&&client.options.before_send(snapshot)===null);
configureAnalytics(configuration,'web');flushFrames();
check('AO-no-consent-duplicate',appOpens().length===1);
staleCapture('settings_viewed',{tab:'memory'});
client._send_request({url:client.options.api_host+'/e/',data:[queued]});
client._retryQueue.retriableRequest({url:client.options.api_host+'/e/',data:[queued]});
check('NR5-stale',sent.length===before);
captureAnalytics('settings_viewed',{tab:'models'});
check('NR5-current',sent.length===before+1&&sent.at(-1).data[0].properties.tab==='models');
window.history.replaceState(null,'','/browser');
setRequestAccount('synthetic-owner-two');configureAnalytics({...configuration,distinctId:'local:synthetic-owner-two'},'desktop');flushFrames();
check('AO-no-secondary-route',appOpens().length===1);
window.history.replaceState(null,'','/apps');
capturePageview('/apps');
check('AO-primary-after-secondary',appOpens().length===2&&appOpens()[1].properties.route==='/apps'&&appOpens()[1].properties.surface==='desktop');
check('NR1-owner-change',sent.at(-1).data[0].properties.surface==='desktop'&&configurations.every(options=>options.disable_session_recording===true));
window.opener={};
setRequestAccount('synthetic-owner-three');configureAnalytics({...configuration,distinctId:'local:synthetic-owner-three'},'desktop');flushFrames();
check('AO-no-secondary-window',appOpens().length===2);
window.opener=null;
check('NR1-never-started',recordingStarts===0&&remoteLoads===0);
check('NR3-no-replay-api',!Object.hasOwn(analytics,'analyticsReplaySession'));
check('NR4-no-private-content',!JSON.stringify(sent).includes('PRIVATE_')&&!JSON.stringify(sent).includes('private-host'));
configureAnalytics(undefined);dom.window.close();
console.log(JSON.stringify({checks,eventCount:captured.length}));
assert.ok(checks.every(check=>check.pass),checks.filter(check=>!check.pass).map(check=>check.id).join(', '));
`,
  });
  assert.equal(result.exitCode, 0, result.stdout + result.stderr);
});

test('desktop first-open capture follows consent changes while its bridge is pending', async () => {
  const result = await runProcess(process.execPath, componentProcess, {
    timeoutMs: 30_000,
    input: String.raw`
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
const dom=new JSDOM('<!doctype html>',{url:'https://app.example/onboarding'});
Object.assign(globalThis,{window:dom.window,document:dom.window.document});
const calls=[];const captured=[];let resolveFirst;let accepted=0;let nativeFallback=false;let nativeMarker=false;
const first=new Promise(resolve=>{resolveFirst=resolve});
window.nodDesktop={
 getSettings:async()=>({}),
 takeAppOpening(consented,distinctId){
  calls.push({consented,distinctId});
  if(!consented)return Promise.resolve(null);
  if(++accepted===1)return first;
  if(nativeFallback)return Promise.resolve({openedAt:1700000002000,uuid:accepted===3?'00000000-0000-4000-8000-000000000004':'00000000-0000-4000-8000-000000000006',entry:'native_setup',loginItem:'registered',sinceBoot:'under_5m',...(nativeMarker?{serverConnectionTelemetryAvailable:true}:{})});
  return Promise.resolve({openedAt:1700000001000,uuid:'00000000-0000-4000-8000-000000000002',entry:'app_ui',loginItem:'registered',sinceBoot:'under_5m'});
 },
};
const client={
 init(_key,options){this.options=options;options.loaded?.()},
 capture(event,properties,options){
  const value=this.options.before_send({event,properties,uuid:options?.uuid,timestamp:options?.timestamp});
  if(value)captured.push(value);
  return value;
 },
 _send_request(){},reset(){},set_config(options){this.options={...this.options,...options}},
};
const {setAnalyticsClient,configureAnalytics,captureAnalytics}=await import('./src/web/lib/analytics.ts');
const {setRequestAccount}=await import('./src/web/lib/api.ts');
const settle=async()=>{for(let i=0;i<12;i++)await new Promise(setImmediate)};
const distinctId='local:00000000-0000-4000-8000-000000000001';
const configuration={enabled:true,distinctId,environment:'production',appVersion:'1.2.3'};
setRequestAccount('owner-one');setAnalyticsClient(client);
configureAnalytics(configuration,'desktop');
configureAnalytics(configuration,'desktop');
await settle();
assert.deepEqual(calls.map(call=>call.consented),[true]);
configureAnalytics({...configuration,enabled:false,distinctId:null},'desktop');
configureAnalytics(configuration,'desktop');
resolveFirst({openedAt:1700000000000,uuid:'00000000-0000-4000-8000-000000000003',entry:'native_setup'});
await settle();
assert.deepEqual(calls.map(call=>call.consented),[true,false,true]);
assert.equal(captured.length,1);
assert.equal(captured[0].properties.entry,'app_ui');
assert.equal(captured[0].properties.route,'/onboarding');
assert.equal(captured[0].properties.login_item,'registered');
assert.equal(captured[0].properties.since_boot,'under_5m');
assert.equal(captured[0].uuid,'00000000-0000-4000-8000-000000000002');
assert.equal(new Date(captured[0].timestamp).getTime(),1700000001000);
nativeFallback=true;
window.history.replaceState(null,'','/apps');
setRequestAccount('owner-two');
configureAnalytics({...configuration,distinctId:'local:00000000-0000-4000-8000-000000000005'},'desktop');
await settle();
assert.equal(captured.length,2);
assert.equal(captured[1].properties.entry,'native_setup');
assert.equal(captured[1].properties.route,'/onboarding');
assert.equal(captured[1].properties.server_connection_telemetry_available,undefined);
assert.equal(captured[1].properties.login_item,undefined);
assert.equal(captured[1].properties.since_boot,undefined);
assert.equal(captured[1].uuid,'00000000-0000-4000-8000-000000000004');
nativeMarker=true;
setRequestAccount('owner-three');
configureAnalytics({...configuration,distinctId:'local:00000000-0000-4000-8000-000000000007'},'desktop');
await settle();
assert.equal(captured.length,3);
assert.equal(captured[2].properties.entry,'native_setup');
assert.equal(captured[2].properties.server_connection_telemetry_available,true);
assert.equal(captured[2].uuid,'00000000-0000-4000-8000-000000000006');
const beforeLoginItem=captured.length;
captureAnalytics('login_item_observed',{login_item:'registered'});
captureAnalytics('login_item_observed',{login_item:'/Users/private-name'});
const loginItems=captured.slice(beforeLoginItem).filter(event=>event.event==='login_item_observed');
assert.equal(loginItems.length,1);
assert.equal(loginItems[0].properties.login_item,'registered');
assert.equal(JSON.stringify(captured.slice(beforeLoginItem)).includes('private-name'),false);
configureAnalytics(undefined,'desktop');dom.window.close();
`,
  });
  assert.equal(result.exitCode, 0, result.stdout + result.stderr);
});

test('the browser analytics bundle contains no session recorder implementation', async () => {
  const bundled = await build({
    entryPoints: ['src/web/lib/analytics-client.ts'],
    bundle: true,
    write: false,
    metafile: true,
    platform: 'browser',
    format: 'esm',
  });
  assert.ok(Object.keys(bundled.metafile.inputs).some((path) => path.includes('posthog-js')));
  assert.deepEqual(
    Object.keys(bundled.metafile.inputs).filter((path) => /posthog-recorder|rrweb/.test(path)),
    [],
  );
});

test('server analytics ignore obsolete replay links while preserving permitted events', async () => {
  const captured: Parameters<ProductAnalytics['capture']>[0][] = [];
  const analytics = await createAnalytics({
    provider: { capture: (event) => captured.push(event), shutdown: async () => {} },
    environment: 'production',
    dataRoot: '.',
    installationId: randomUUID(),
  });
  try {
    analytics.setUsageData('synthetic-owner', true);
    analytics.capture('synthetic-owner', { event: 'chat_stopped' }, {
      replaySessionId: randomUUID(),
    } as AnalyticsDelivery);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].event, 'chat_stopped');
    assert.equal(captured[0].properties.analytics_schema, 'v4');
    assert.equal(captured[0].properties.$session_id, undefined);
    assert.equal(Object.hasOwn(analytics, 'linkReplay'), false);
    assert.equal(Object.hasOwn(analytics, 'replaySession'), false);
  } finally {
    await analytics.shutdown();
  }
});

test('About you keeps event choices independent and groups person answers by question', () => {
  const all: OnboardingProfile = {
    scope: 'personal',
    roles: profileRoles.map(({ id }) => id).reverse(),
    roleText: 'SYNTHETIC_PRIVATE_ROLE',
    whoFor: 'both',
    jobs: profileJobs.map(({ id }) => id).reverse(),
    jobsText: 'SYNTHETIC_PRIVATE_JOB',
  };
  const event = onboardingProfileAnswers(all);
  const person: Record<string, unknown> = onboardingPersonProperties(all);
  const roleKeys = profileRoles.map(({ id }) => `role_${id}`);
  const jobKeys = profileJobs.map(({ id }) => `job_${id}`);

  assert.equal(
    Object.keys(event).filter((key) => key.startsWith('role_')).length,
    roleKeys.length + 1,
  );
  assert.equal(
    Object.keys(event).filter((key) => key.startsWith('job_')).length,
    jobKeys.length + 1,
  );
  assert.deepEqual(
    Object.keys(person).sort(),
    [
      'onboarding_profile_completed',
      'onboarding_scope',
      'onboarding_roles',
      'onboarding_who_for',
      'onboarding_company_size',
      'onboarding_jobs',
    ].sort(),
  );
  for (const key of [...roleKeys, ...jobKeys, 'role_other', 'job_other']) {
    assert.equal(event[key as keyof typeof event], true, key);
  }
  assert.equal(person.onboarding_profile_completed, true);
  assert.equal(person.onboarding_scope, 'personal');
  assert.deepEqual(person.onboarding_roles, [...profileRoles.map(({ id }) => id), 'other']);
  assert.equal(event.who_for, 'not_asked');
  assert.equal(person.onboarding_who_for, 'not_asked');
  assert.equal(person.onboarding_company_size, 'not_asked');
  assert.deepEqual(person.onboarding_jobs, [...profileJobs.map(({ id }) => id), 'other']);
  assert.ok(!JSON.stringify({ event, person }).includes('SYNTHETIC_PRIVATE'));

  for (const selected of profileRoles) {
    const profile: OnboardingProfile = { scope: 'personal', roles: [selected.id], jobs: [] };
    const answer = onboardingProfileAnswers(profile);
    assert.deepEqual(onboardingPersonProperties(profile).onboarding_roles, [selected.id]);
    for (const option of profileRoles)
      assert.equal(
        answer[`role_${option.id}` as keyof typeof answer],
        option.id === selected.id,
        `${selected.id} → ${option.id}`,
      );
  }
  for (const selected of profileJobs) {
    const profile: OnboardingProfile = { roles: [], jobs: [selected.id] };
    const answer = onboardingProfileAnswers(profile);
    assert.deepEqual(onboardingPersonProperties(profile).onboarding_jobs, [selected.id]);
    for (const option of profileJobs)
      assert.equal(
        answer[`job_${option.id}` as keyof typeof answer],
        option.id === selected.id,
        `${selected.id} → ${option.id}`,
      );
  }
});

test('onboarding answers and updates email update one profile only while usage sharing is enabled', async () => {
  const profiles: Array<{
    distinctId: string;
    properties: Record<string, string | number | boolean | string[]>;
    unset?: readonly string[];
  }> = [];
  let waitForOptOut = false;
  const installationId = randomUUID();
  const analytics = await createAnalytics({
    provider: {
      capture: () => {},
      setPersonProperties: async (input, signal) => {
        profiles.push(input);
        if (waitForOptOut)
          return new Promise<boolean>((resolve) => {
            signal.addEventListener('abort', () => resolve(false), { once: true });
          });
        return !signal.aborted;
      },
      shutdown: async () => {},
    },
    environment: 'development',
    dataRoot: '.',
    installationId,
  });
  try {
    const owner = 'synthetic-owner';
    const full: OnboardingProfile = {
      scope: 'work',
      roles: ['agency', 'engineering'],
      roleText: 'SYNTHETIC_PRIVATE_ROLE',
      whoFor: 'clients',
      companySize: '2_10',
      jobs: ['email', 'meetings'],
      jobsText: 'SYNTHETIC_PRIVATE_JOB',
    };
    assert.equal(analytics.personProfileAvailable, true);
    assert.equal(await analytics.setOnboardingProfileAnswers(owner, full), false);
    assert.equal(await analytics.setUpdatesEmail(owner, 'owner@example.test'), false);
    assert.equal(profiles.length, 0);
    analytics.setUsageData(owner, true);
    assert.equal(await analytics.setOnboardingProfileAnswers(owner, full), true);
    assert.equal(profiles.length, 1);
    assert.equal(profiles[0]?.distinctId, 'local:' + installationId);
    assert.deepEqual(profiles[0]?.unset, legacyOnboardingChoiceProperties);
    assert.equal(profiles[0]?.properties.onboarding_profile_completed, true);
    assert.equal(profiles[0]?.properties.onboarding_scope, 'work');
    assert.deepEqual(profiles[0]?.properties.onboarding_roles, ['agency', 'engineering', 'other']);
    assert.equal(profiles[0]?.properties.onboarding_who_for, 'clients');
    assert.equal(profiles[0]?.properties.onboarding_company_size, '2_10');
    assert.deepEqual(profiles[0]?.properties.onboarding_jobs, ['email', 'meetings', 'other']);
    assert.equal(profiles[0]?.properties.email, undefined);
    assert.equal(profiles[0]?.properties.nod_updates_email_consent, undefined);
    assert.ok(!JSON.stringify(profiles[0]).includes('SYNTHETIC_PRIVATE'));
    assert.equal(await analytics.setUpdatesEmail(owner, 'owner@example.test'), true);
    assert.equal(profiles.length, 2);
    assert.equal(profiles[1]?.distinctId, 'local:' + installationId);
    assert.equal(profiles[1]?.unset, undefined);
    assert.equal(profiles[1]?.properties.email, 'owner@example.test');
    assert.equal(profiles[1]?.properties.nod_updates_email_consent, true);
    assert.equal(profiles[1]?.properties.nod_updates_email_consent_version, 2);
    assert.equal(profiles[1]?.properties.nod_updates_email_consent_text, updatesEmailConsent.text);
    assert.equal(
      profiles[1]?.properties.nod_updates_email_consent_privacy_url,
      updatesEmailConsent.privacyUrl,
    );
    assert.ok(
      !Number.isNaN(Date.parse(String(profiles[1]?.properties.nod_updates_email_consent_at))),
    );
    assert.equal(
      await analytics.setOnboardingProfileAnswers(owner, {
        scope: 'personal',
        roles: [],
        jobs: [],
      }),
      true,
    );
    assert.equal(profiles[2]?.properties.onboarding_scope, 'personal');
    assert.deepEqual(profiles[2]?.properties.onboarding_roles, ['skipped']);
    assert.equal(profiles[2]?.properties.onboarding_who_for, 'not_asked');
    assert.equal(profiles[2]?.properties.onboarding_company_size, 'not_asked');
    assert.deepEqual(profiles[2]?.properties.onboarding_jobs, ['skipped']);
    assert.deepEqual(profiles[2]?.unset, legacyOnboardingChoiceProperties);
    assert.equal(await analytics.setOnboardingProfileAnswers(owner, { roles: [], jobs: [] }), true);
    assert.equal(profiles[3]?.properties.onboarding_scope, 'skipped');
    assert.deepEqual(profiles[3]?.properties.onboarding_roles, ['skipped']);
    assert.equal(profiles[3]?.properties.onboarding_who_for, 'not_asked');
    assert.equal(profiles[3]?.properties.onboarding_company_size, 'skipped');
    assert.deepEqual(profiles[3]?.properties.onboarding_jobs, ['skipped']);
    assert.equal(await analytics.setUpdatesEmail('another-owner', 'other@example.test'), false);
    assert.equal(await analytics.setOnboardingProfileAnswers('another-owner', full), false);
    assert.equal(profiles.length, 4);
    waitForOptOut = true;
    const pending = analytics.setOnboardingProfileAnswers(owner, full);
    analytics.setUsageData(owner, false);
    assert.equal(await pending, false);
    assert.equal(await analytics.setOnboardingProfileAnswers(owner, full), false);
    assert.equal(await analytics.setUpdatesEmail(owner, 'owner@example.test'), false);
    assert.equal(profiles.length, 5);

    waitForOptOut = false;
    analytics.setUsageData(owner, true);
    const consent = analytics.consent(owner);
    const fixed = onboardingPersonProperties(full);
    assert.equal(await analytics.setOnboardingProfileProperties(owner, fixed, consent), true);
    assert.deepEqual(profiles[5]?.properties, fixed);
    assert.equal(
      await analytics.setUpdatesEmail(
        owner,
        'owner@example.test',
        '2026-11-10T10:00:00.000Z',
        consent,
      ),
      true,
    );
    assert.equal(profiles.length, 7);
    analytics.setUsageData(owner, false);
    analytics.setUsageData(owner, true);
    assert.equal(await analytics.setOnboardingProfileProperties(owner, fixed, consent), false);
    assert.equal(
      await analytics.setUpdatesEmail(
        owner,
        'owner@example.test',
        '2026-11-10T10:01:00.000Z',
        consent,
      ),
      false,
    );
    assert.equal(profiles.length, 7);
  } finally {
    await analytics.shutdown();
  }
});

test('onboarding answers and consented contact stay queryable by separate installation identities', async () => {
  const result = await runProcess(process.execPath, componentProcess, {
    timeoutMs: 30_000,
    input: String.raw`
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {JSDOM} from 'jsdom';
import {createAnalytics} from './src/server/analytics.ts';
import {createPostHogAnalytics} from './src/providers/posthog/analytics.ts';
import {posthogConfig} from './src/shared/analytics.ts';
import {legacyOnboardingChoiceProperties} from './src/shared/onboarding-analytics.ts';

const dom=new JSDOM('<!doctype html>',{url:'https://app.example/onboarding'});
Object.assign(globalThis,{window:dom.window,document:dom.window.document});
const {setAnalyticsClient,configureAnalytics,captureAnalytics}=await import('./src/web/lib/analytics.ts');
const captured=[];
const personRequests=[];
globalThis.fetch=async (url,options)=>{
  assert.equal(String(url),posthogConfig.host+'/i/v0/e/');
  personRequests.push(JSON.parse(String(options.body)));
  return Response.json({status:'Ok'});
};
const client={
  init(_key,options){this.options=options;this.distinctId=options.bootstrap.distinctID;options.loaded?.()},
  capture(event,properties={}){
    const value=this.options.before_send({event,properties:{...properties,distinct_id:this.distinctId}});
    if(value)this._send_request({url:this.options.api_host+'/e/',data:[value]});
  },
  _send_request(request){captured.push(...request.data)},
  _retryQueue:{retriableRequest(){},unload(){},resume(){}},
  _requestQueue:{unload(){}},
  reset(options){this.distinctId=options.bootstrap.distinctID},
  set_config(options){this.options={...this.options,...options}},
};
setAnalyticsClient(client);
const ids=[randomUUID(),randomUUID(),randomUUID()];
const owners=['synthetic-with-email','synthetic-without-email','synthetic-opted-out'];
const analytics=await Promise.all(ids.map(installationId=>createAnalytics({
  provider:createPostHogAnalytics(),environment:'development',dataRoot:'.',installationId,
})));
const [withEmail,withoutEmail,optedOut]=analytics;
withEmail.setUsageData(owners[0],true);
withoutEmail.setUsageData(owners[1],true);
const fullAnswers={
  scope:'work',role_owner:true,role_freelance:false,role_agency:false,
  role_engineering:true,role_product:false,role_gtm:false,role_manager:false,
  role_student:false,role_not_working:false,role_other:true,who_for:'clients',
  company_size:'2_10',job_email:true,job_calendar:true,job_meetings:true,
  job_errands:false,job_research:true,job_routines:false,job_other:true,
};
const fullProfile={
  scope:'work',roles:['owner','engineering'],roleText:'SYNTHETIC_PRIVATE_ROLE',
  whoFor:'clients',companySize:'2_10',jobs:['email','calendar','meetings','research'],
  jobsText:'SYNTHETIC_PRIVATE_JOB',
};
const noEmailProfile={
  scope:'work',roles:['agency','engineering'],whoFor:'me',companySize:'11_100',
  jobs:['email','meetings','research','routines'],
};
try{
  configureAnalytics(withEmail.configuration(owners[0]),'web');
  assert.equal(await withEmail.setOnboardingProfileAnswers(owners[0],fullProfile),true);
  captureAnalytics('onboarding_profile_answered',{
    ...fullAnswers,email:'private@example.test',roleText:'SYNTHETIC_PRIVATE_ROLE',
    jobsText:'SYNTHETIC_PRIVATE_JOB',
  });
  assert.equal(await withEmail.setUpdatesEmail(owners[0],'researcher-a@example.test'),true);
  captureAnalytics('onboarding_updates_email_submitted');

  configureAnalytics(withoutEmail.configuration(owners[1]),'web');
  assert.equal(await withoutEmail.setOnboardingProfileAnswers(owners[1],noEmailProfile),true);
  captureAnalytics('onboarding_profile_answered',{
    ...fullAnswers,role_owner:false,role_agency:true,role_other:false,
    who_for:'me',company_size:'11_100',job_calendar:false,job_routines:true,job_other:false,
  });

  configureAnalytics(optedOut.configuration(owners[2]),'web');
  captureAnalytics('onboarding_profile_answered',fullAnswers);
  assert.equal(await optedOut.setOnboardingProfileAnswers(owners[2],fullProfile),false);
  assert.equal(await optedOut.setUpdatesEmail(owners[2],'researcher-c@example.test'),false);

  const eventsById=Map.groupBy(captured,event=>event.properties.distinct_id);
  const [firstId,secondId,thirdId]=ids.map(id=>'local:'+id);
  assert.deepEqual([...eventsById.keys()],[firstId,secondId]);
  const first=eventsById.get(firstId);
  const second=eventsById.get(secondId);
  assert.deepEqual(first.map(event=>event.event),[
    'app_opened','onboarding_profile_answered','onboarding_updates_email_submitted',
  ]);
  assert.deepEqual(second.map(event=>event.event),['app_opened','onboarding_profile_answered']);
  for(const [key,value] of Object.entries(fullAnswers))
    assert.equal(first[1].properties[key],value,key);
  assert.equal(second[1].properties.role_agency,true);
  assert.equal(second[1].properties.who_for,'me');
  assert.equal(second[1].properties.company_size,'11_100');
  assert.equal(eventsById.has(thirdId),false);
  assert.equal(personRequests.length,3);
  assert.ok(personRequests.every(request=>request.event==='$set'));
  assert.deepEqual(personRequests.map(request=>request.distinct_id),[firstId,firstId,secondId]);
  const personKeys=[
    'onboarding_profile_completed','onboarding_scope','onboarding_roles',
    'onboarding_who_for','onboarding_company_size','onboarding_jobs',
  ];
  assert.deepEqual(Object.keys(personRequests[0].properties.$set).sort(),personKeys.sort());
  assert.equal(personRequests[0].properties.$set.onboarding_profile_completed,true);
  assert.equal(personRequests[0].properties.$set.onboarding_scope,'work');
  assert.deepEqual(personRequests[0].properties.$set.onboarding_roles,['owner','engineering','other']);
  assert.equal(personRequests[0].properties.$set.onboarding_who_for,'clients');
  assert.equal(personRequests[0].properties.$set.onboarding_company_size,'2_10');
  assert.deepEqual(personRequests[0].properties.$set.onboarding_jobs,['email','calendar','meetings','research','other']);
  assert.deepEqual(personRequests[0].properties.$unset,legacyOnboardingChoiceProperties);
  assert.equal(personRequests[0].properties.$set.email,undefined);
  assert.equal(personRequests[0].properties.$set.nod_updates_email_consent,undefined);
  assert.equal(personRequests[1].properties.$set.email,'researcher-a@example.test');
  assert.equal(personRequests[1].properties.$set.nod_updates_email_consent,true);
  assert.equal(personRequests[1].properties.$unset,undefined);
  assert.equal(personRequests[2].properties.$set.onboarding_scope,'work');
  assert.deepEqual(personRequests[2].properties.$set.onboarding_roles,['agency','engineering']);
  assert.equal(personRequests[2].properties.$set.onboarding_who_for,'me');
  assert.equal(personRequests[2].properties.$set.onboarding_company_size,'11_100');
  assert.deepEqual(personRequests[2].properties.$set.onboarding_jobs,['email','meetings','research','routines']);
  assert.deepEqual(personRequests[2].properties.$unset,legacyOnboardingChoiceProperties);
  assert.equal(personRequests[2].properties.$set.email,undefined);
  assert.equal(personRequests[2].properties.$set.nod_updates_email_consent,undefined);
  assert.equal(JSON.stringify(captured).includes('example.test'),false);
  assert.equal(JSON.stringify(captured).includes('SYNTHETIC_PRIVATE'),false);
  assert.equal(JSON.stringify(personRequests).includes('SYNTHETIC_PRIVATE'),false);
  assert.equal(JSON.stringify(personRequests).includes(thirdId),false);
}finally{
  configureAnalytics(undefined);
  await Promise.all(analytics.map(entry=>entry.shutdown()));
  dom.window.close();
}
`,
  });
  assert.equal(result.exitCode, 0, result.stdout + result.stderr);
});

test('memory request analytics keep fixed operations and honor usage sharing', async (t) => {
  const captured: Parameters<ProductAnalytics['capture']>[0][] = [];
  const analytics = await createAnalytics({
    provider: { capture: (event) => captured.push(event), shutdown: async () => {} },
    environment: 'development',
    dataRoot: '.',
    installationId: randomUUID(),
  });
  t.after(() => analytics.shutdown());
  const owner = 'synthetic-owner';
  analytics.setUsageData(owner, true);
  const ledger = createLedger({
    ownerId: owner,
    pool: { query: async () => ({ rows: [] }) } as never,
    analytics: analytics.forOwner(owner),
  });
  const curator = ledger.curator({
    id: 'fixture',
    configured: true,
    async curate({ task }, _signal, report) {
      report?.({
        id: randomUUID(),
        provider: 'openai',
        model: 'gpt-6-luna',
        status: task === 'recall' ? 'cancelled' : 'succeeded',
        durationMs: 950,
        costUsd: null,
      });
      return {};
    },
  });
  const operations = ['reflect', 'remember', 'recall', 'style', 'skill', 'brief'] as const;
  for (const task of [...operations, 'review', 'private-operation-canary'] as const)
    await curator.curate({
      task: task as Parameters<typeof curator.curate>[0]['task'],
      instructions: 'Synthetic private instructions.',
      input: { text: 'private-input-canary' },
    });
  assert.equal(captured.length, 16);
  for (const name of ['model_used', '$ai_generation']) {
    const events = captured.filter(({ event }) => event === name);
    assert.deepEqual(
      events.map(({ properties }) => properties.memory_operation),
      [...operations, undefined, undefined],
    );
    assert.equal(events[2].properties.outcome, 'cancelled');
  }
  assert.equal(captured[4].properties.duration_ms, 950);
  assert.equal(captured[5].properties.$ai_latency, 0.95);
  assert.equal(captured[5].properties.$ai_is_error, false);
  assert.equal(JSON.stringify(captured).includes('private-operation-canary'), false);
  assert.equal(JSON.stringify(captured).includes('private-input-canary'), false);
  for (const purpose of ['agent', 'review', 'tasks', 'task_classification'] as const)
    analytics.forOwner(owner)({
      event: 'model_used',
      properties: {
        provider: 'openai',
        purpose,
        memory_operation: 'recall',
        outcome: 'succeeded',
        input_tokens: 0,
        output_tokens: 0,
        pricing: 'unavailable',
      },
    });
  assert.equal(captured.length, 16);
  assert.equal(
    analyticsEvent.safeParse({
      event: 'model_used',
      properties: {
        provider: 'openai',
        purpose: 'memory',
        memory_operation: 'private-operation-canary',
        outcome: 'succeeded',
        input_tokens: 0,
        output_tokens: 0,
        pricing: 'unavailable',
      },
    }).success,
    false,
  );
  analytics.setUsageData(owner, false);
  await curator.curate({ task: 'recall', instructions: '', input: {} });
  assert.equal(captured.length, 16);
});

test('turn analytics keep the actual agent provider and remove stale model details', async (t) => {
  for (const [provider, model, expected] of [
    ['openai', 'gpt-6-luna', { provider: 'openai', model: 'gpt-6-luna' }],
    ['compatible', 'private-model-canary', { provider: 'compatible', model: 'custom' }],
    ['private-provider-canary', 'private-model-canary', { provider: 'other', model: 'custom' }],
    ['openai', undefined, { provider: 'openai', model: undefined }],
  ] as const) {
    await t.test(`${expected.provider}/${expected.model ?? 'unknown'}`, async (t) => {
      const captured: Parameters<ProductAnalytics['capture']>[0][] = [];
      const analytics = await createAnalytics({
        provider: { capture: (event) => captured.push(event), shutdown: async () => {} },
        environment: 'development',
        dataRoot: '.',
        installationId: randomUUID(),
      });
      t.after(() => analytics.shutdown());
      const owner = 'synthetic-owner';
      analytics.setUsageData(owner, true);
      const initial = {
        source: 'user' as const,
        channel: 'web' as const,
        background: false,
        work_type: 'immediate' as const,
        owner_requested: true,
        ...analyticsModel('anthropic', 'claude-sonnet-4-5'),
      };
      await analytics.withRun(owner, async () => {
        analytics.capture(owner, { event: 'turn_started', properties: initial });
        analytics.capture(owner, {
          event: 'model_used',
          properties: {
            ...analyticsModel(provider, model),
            purpose: 'agent',
            outcome: 'succeeded',
            input_tokens: 20,
            output_tokens: 5,
            pricing: 'api',
          },
        });
        analytics.capture(owner, {
          event: 'model_used',
          properties: {
            provider: 'google',
            model: 'gemini-2.5-flash',
            purpose: 'memory',
            outcome: 'succeeded',
            input_tokens: 10,
            output_tokens: 2,
            pricing: 'api',
          },
        });
        analytics.capture(owner, {
          event: 'turn_completed',
          properties: { ...initial, outcome: 'succeeded', duration_ms: 10 },
        });
      });
      assert.deepEqual(
        captured.map(({ event }) => event),
        ['turn_started', 'model_used', 'model_used', 'turn_completed'],
      );
      const [started, used, memory, completed] = captured.map(({ properties }) => properties);
      assert.equal(started.provider, 'anthropic');
      assert.equal(started.model, 'claude-sonnet-4-5');
      assert.equal(memory.provider, 'google');
      for (const properties of [used, completed]) {
        assert.equal(properties.provider, expected.provider);
        assert.equal(properties.model, expected.model);
      }
      for (const properties of [started, used, memory, completed]) {
        assert.equal(properties.run_id, started.run_id);
        assert.equal(Object.hasOwn(properties, 'model_provider'), false);
      }
      assert.doesNotMatch(JSON.stringify(captured), /private-(?:provider|model)-canary/);
    });
  }
});

test('model analytics separate retries, helpers and maintenance from the main request', async (t) => {
  const captured: Parameters<ProductAnalytics['capture']>[0][] = [];
  const analytics = await createAnalytics({
    provider: { capture: (event) => captured.push(event), shutdown: async () => {} },
    environment: 'development',
    dataRoot: '.',
    installationId: randomUUID(),
  });
  t.after(() => analytics.shutdown());
  const owner = 'synthetic-owner';
  analytics.setUsageData(owner, true);
  const ledger = createLedger({
    ownerId: owner,
    pool: { query: async () => ({ rows: [] }) } as never,
    analytics: analytics.forOwner(owner),
  });
  const usage = (status: 'succeeded' | 'failed', helper = false): AgentEvent => ({
    type: 'model_usage',
    id: randomUUID(),
    provider: helper ? 'anthropic' : 'openai',
    model: helper ? 'claude-haiku-4-5' : 'gpt-6-luna',
    status,
    inputTokens: 3,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 4,
    costUsd: 0.01,
    costSource: 'sdk_estimate',
    createdAt: new Date().toISOString(),
  });
  const agent = ledger.agent({
    async open(options) {
      return {
        resumed: false,
        async prompt() {
          options.onEvent(usage('failed', Boolean(options.parentRunId)));
          options.onEvent({ type: 'retry', attempt: 1, attempts: 2, model: 'private-canary' });
          options.onEvent(usage('succeeded', Boolean(options.parentRunId)));
          options.onEvent(usage('succeeded', Boolean(options.parentRunId)));
          for (const operation of [
            'compaction',
            'cache_warm',
            'auxiliary',
            'vision',
            'attention',
            'models',
          ])
            options.onEvent({
              type: 'provider_usage',
              usage: {
                id: randomUUID(),
                provider: 'google',
                model: 'gemini-2.5-flash',
                category: 'agent',
                operation,
                status: 'failed',
                durationMs: 1,
              },
            });
        },
        abort() {},
        dispose() {},
      };
    },
    dispose() {},
  });
  const scope = fakeExecution(randomUUID());
  const workspace = fakeWorkspace().open({
    threadId: scope.threadId,
    workspacePath: '/fixture/workspace',
    signal: new AbortController().signal,
  });
  const initial = {
    source: 'user' as const,
    channel: 'web' as const,
    background: false,
    work_type: 'immediate' as const,
    owner_requested: true,
  };
  await analytics.withRun(owner, async () => {
    analytics.capture(owner, { event: 'turn_started', properties: initial });
    for (const extra of [
      {},
      { sessionId: randomUUID() },
      { restricted: true },
      { parentRunId: scope.runId },
    ]) {
      const session = await agent.open({
        ...scope,
        ...extra,
        systemPrompt: 'private-canary',
        tools: [],
        workspace,
        runTool: (_name, _params, run) => run(),
        shouldStop: () => false,
        onEvent() {},
      });
      await session.prompt('private-canary', []);
    }
    analytics.capture(owner, {
      event: 'turn_completed',
      properties: { ...initial, outcome: 'succeeded', result: 'reply', duration_ms: 10 },
    });
  });
  const calls = captured.filter((event) => event.event === 'model_used');
  assert.equal(calls.length, 36);
  assert.equal(
    calls.every(({ properties }) => properties.mirrored_as === '$ai_generation'),
    true,
  );
  for (const [index, kind] of ['chat', 'task', 'observer', 'helper'].entries()) {
    assert.deepEqual(
      calls
        .slice(index * 9, index * 9 + 9)
        .map(({ properties: p }) => [p.request_kind, p.attempt, p.outcome]),
      [
        [kind, 1, 'failed'],
        [kind, 2, 'succeeded'],
        [kind, 1, 'succeeded'],
        ['compaction', undefined, 'failed'],
        ['cache_warm', undefined, 'failed'],
        ['auxiliary', undefined, 'failed'],
        ['auxiliary', undefined, 'failed'],
        ['auxiliary', undefined, 'failed'],
        ['auxiliary', undefined, 'failed'],
      ],
    );
  }
  const completed = captured.at(-1)!;
  assert.equal(completed.properties.result, 'reply');
  assert.equal(completed.properties.provider, 'openai');
  assert.equal(completed.properties.model, 'gpt-6-luna');
  assert.ok(captured.every((event) => event.properties.run_id === completed.properties.run_id));
  for (const privateValue of ['private-canary', scope.turnId, scope.sessionId, scope.runId])
    assert.equal(JSON.stringify(captured).includes(privateValue), false);
  const generations = captured.filter((event) => event.event === '$ai_generation');
  const run = completed.properties.run_id;
  assert.deepEqual(
    generations.map(({ properties: p }) => [
      p.$ai_span_name,
      p.attempt,
      p.$ai_is_error,
      p.$ai_trace_id,
      p.$ai_parent_id,
      p.$ai_provider,
      p.$ai_model,
    ]),
    calls.map(({ properties: p }) => [
      p.request_kind,
      p.attempt,
      p.outcome === 'failed',
      run,
      run,
      p.provider,
      p.model,
    ]),
  );
  assert.equal(new Set(generations.map(({ properties }) => properties.$ai_span_id)).size, 36);
  const generation = {
    event: '$ai_generation',
    properties: {
      $ai_provider: 'openai',
      $ai_span_name: 'chat',
      purpose: 'agent',
      request_kind: 'chat',
      outcome: 'succeeded',
      pricing: 'unavailable',
      $ai_input_tokens: 3,
      $ai_output_tokens: 1,
      $ai_cache_reporting_exclusive: true,
      $ai_is_error: false,
      $ai_total_cost_usd: 0,
      $ai_cost_passthrough: true,
    },
  };
  assert.equal(analyticsEvent.safeParse(generation).success, true);
  for (const extra of [
    { $ai_input: [{ role: 'user', content: 'private-canary' }] },
    { $ai_output_choices: [{ role: 'assistant', content: 'private-canary' }] },
    { $ai_tools: [{ name: 'private-canary' }] },
    { $ai_error: 'private-canary' },
    { $ai_trace_id: scope.turnId },
    { $ai_session_id: scope.sessionId },
  ]) {
    const event = { ...generation, properties: { ...generation.properties, ...extra } };
    assert.equal(analyticsEvent.safeParse(event).success, false);
    analytics.forOwner(owner)(event as never);
  }
  assert.equal(captured.length, 74);
  analytics.setUsageData(owner, false);
  await analytics.withRun(owner, async () => {
    const session = await agent.open({
      ...scope,
      systemPrompt: 'private-canary',
      tools: [],
      workspace,
      runTool: (_name, _params, run) => run(),
      shouldStop: () => false,
      onEvent() {},
    });
    await session.prompt('private-canary', []);
  });
  assert.equal(captured.length, 74);
});

test('tool spans and the turn trace follow the analytics run without private tool data', async (t) => {
  const captured: Parameters<ProductAnalytics['capture']>[0][] = [];
  const analytics = await createAnalytics({
    provider: { capture: (event) => captured.push(event), shutdown: async () => {} },
    environment: 'development',
    dataRoot: '.',
    installationId: randomUUID(),
  });
  t.after(() => analytics.shutdown());
  const owner = 'synthetic-owner';
  analytics.setUsageData(owner, true);
  const scope = fakeExecution(randomUUID());
  const tool = (name: string, status: 'succeeded' | 'failed', parentRunId?: string) =>
    toolEvents({
      type: 'tool_end',
      id: 'private-call-canary',
      name,
      status,
      output: 'private-output-canary',
      error: 'private-error-canary',
      finishedAt: new Date().toISOString(),
      durationMs: 1840,
      execution: { ...scope, parentRunId },
    });
  const turn = {
    source: 'user' as const,
    channel: 'web' as const,
    background: false,
    work_type: 'immediate' as const,
    owner_requested: true,
  };
  const segment = () => [
    ...tool('private-tool-canary', 'failed'),
    ...tool('bash', 'succeeded', scope.runId),
    ...turnEvents({ ...turn, outcome: 'cancelled', result: 'cancelled', duration_ms: 9800 }),
  ];
  await analytics.withRun(owner, async () => {
    analytics.capture(owner, { event: 'turn_started', properties: turn });
    for (const event of segment()) analytics.capture(owner, event);
  });
  const run = captured[0].properties.run_id;
  assert.deepEqual(
    captured.map(({ event }) => event),
    [
      'turn_started',
      'tool_used',
      '$ai_span',
      'tool_used',
      '$ai_span',
      'turn_completed',
      '$ai_trace',
    ],
  );
  assert.deepEqual(
    captured.map(({ properties }) => properties.mirrored_as),
    [undefined, '$ai_span', undefined, '$ai_span', undefined, undefined, undefined],
  );
  const spans = captured.filter(({ event }) => event === '$ai_span');
  assert.deepEqual(
    spans.map(({ properties: p }) => [
      p.$ai_span_name,
      p.$ai_is_error,
      p.$ai_latency,
      p.subagent,
      p.$ai_trace_id,
      p.$ai_parent_id,
    ]),
    [
      ['other', true, 1.84, false, run, run],
      ['workspace', false, 1.84, true, run, run],
    ],
  );
  assert.notEqual(spans[0].properties.$ai_span_id, spans[1].properties.$ai_span_id);
  const sent = captured.at(-1)!.properties;
  assert.deepEqual(
    [sent.$ai_span_name, sent.$ai_latency, sent.$ai_is_error, sent.$ai_trace_id, sent.result],
    ['user', 9.8, false, run, 'cancelled'],
  );
  assert.equal(Object.hasOwn(sent, '$ai_span_id'), false);
  const reasons = (properties: Parameters<typeof turnEvents>[0]) =>
    turnEvents(properties).map((event) =>
      'properties' in event
        ? [
            (event.properties as Record<string, unknown>).failure_reason,
            (event.properties as Record<string, unknown>).waiting_reason,
          ]
        : [],
    );
  assert.deepEqual(
    reasons({ ...turn, outcome: 'failed', failure_reason: 'model', duration_ms: 1 }),
    [
      ['model', undefined],
      ['model', undefined],
    ],
  );
  assert.deepEqual(
    reasons({ ...turn, outcome: 'waiting_user', waiting_reason: 'approval', duration_ms: 1 }),
    [
      [undefined, 'approval'],
      [undefined, 'approval'],
    ],
  );
  for (const event of turnEvents({
    ...turn,
    outcome: 'failed',
    failure_reason: 'model',
    duration_ms: 1,
  }))
    assert.equal(analyticsEvent.safeParse(event).success, true);
  for (const privateValue of ['private-', scope.turnId, scope.sessionId, scope.runId])
    assert.equal(JSON.stringify(captured).includes(privateValue), false);
  const [, span, , , , trace] = segment() as { event: string; properties: object }[];
  for (const [valid, extra] of [
    [span!, { $ai_input_state: 'private-canary' }],
    [span!, { $ai_output_state: 'private-canary' }],
    [span!, { $ai_span_name: 'private-tool-canary' }],
    [span!, { $ai_parent_id: scope.runId }],
    [trace!, { $ai_input_state: 'private-canary' }],
    [trace!, { $ai_trace_id: scope.turnId }],
    [trace!, { $ai_session_id: scope.sessionId }],
  ] as const) {
    assert.equal(analyticsEvent.safeParse(valid).success, true);
    assert.equal(
      analyticsEvent.safeParse({ ...valid, properties: { ...valid.properties, ...extra } }).success,
      false,
    );
  }
  for (const event of segment()) analytics.capture(owner, event);
  assert.deepEqual(
    captured.slice(7).map(({ event }) => event),
    ['tool_used', 'tool_used', 'turn_completed'],
  );
  assert.equal(
    captured.slice(7).some(({ properties }) => 'mirrored_as' in properties),
    false,
  );
  analytics.setUsageData(owner, false);
  await analytics.withRun(owner, async () => {
    for (const event of segment()) analytics.capture(owner, event);
  });
  assert.equal(captured.length, 10);
});

test('AI session IDs group the runs of a session with a random ID that rotates on idle and consent', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-18T09:00:00Z') });
  const captured: Parameters<ProductAnalytics['capture']>[0][] = [];
  const analytics = await createAnalytics({
    provider: { capture: (event) => captured.push(event), shutdown: async () => {} },
    environment: 'development',
    dataRoot: '.',
    installationId: randomUUID(),
  });
  t.after(() => analytics.shutdown());
  const owner = 'synthetic-owner';
  analytics.setUsageData(owner, true);
  const chat = `private-session-${randomUUID()}`;
  const task = `private-session-${randomUUID()}`;
  const turn = {
    source: 'user' as const,
    channel: 'web' as const,
    background: false,
    work_type: 'immediate' as const,
    owner_requested: true,
  };
  const generation = {
    event: '$ai_generation' as const,
    properties: {
      $ai_provider: 'openai' as const,
      $ai_span_name: 'chat' as const,
      purpose: 'agent' as const,
      request_kind: 'chat' as const,
      outcome: 'succeeded' as const,
      pricing: 'unavailable' as const,
      $ai_input_tokens: 3,
      $ai_output_tokens: 1,
      $ai_cache_reporting_exclusive: true as const,
      $ai_is_error: false,
      $ai_total_cost_usd: 0,
      $ai_cost_passthrough: true as const,
    },
  };
  const run = (session?: string) =>
    analytics.withRun(
      owner,
      () => {
        const start = captured.length;
        analytics.capture(owner, generation);
        for (const event of turnEvents({ ...turn, outcome: 'succeeded', duration_ms: 1 }))
          analytics.capture(owner, event);
        return captured
          .slice(start)
          .filter(({ event }) => event.startsWith('$ai_'))
          .map(({ properties }) => properties);
      },
      { session },
    );
  const first = run(chat);
  assert.deepEqual(
    first.map((properties) => Object.hasOwn(properties, '$ai_session_id')),
    [true, true],
  );
  const id = first[0].$ai_session_id;
  assert.match(String(id), /^[0-9a-f-]{36}$/);
  assert.equal(first[1].$ai_session_id, id);
  t.mock.timers.tick(29 * 60_000);
  const second = run(chat);
  assert.equal(second[0].$ai_session_id, id);
  assert.notEqual(second[0].$ai_trace_id, first[0].$ai_trace_id);
  const taskId = run(task)[0].$ai_session_id;
  assert.match(String(taskId), /^[0-9a-f-]{36}$/);
  assert.notEqual(taskId, id);
  t.mock.timers.tick(31 * 60_000);
  const idle = run(chat)[0].$ai_session_id;
  assert.notEqual(idle, id);
  analytics.setUsageData(owner, false);
  analytics.setUsageData(owner, true);
  assert.notEqual(run(chat)[0].$ai_session_id, idle);
  assert.equal(Object.hasOwn(run()[0], '$ai_session_id'), false);
  assert.equal(turnAnalyticsSession({ session_id: chat, proactive: false }), chat);
  const proactive = run(turnAnalyticsSession({ session_id: chat, proactive: true }));
  assert.equal(Object.hasOwn(proactive[0], '$ai_session_id'), false);
  analytics.capture(owner, generation);
  assert.equal(captured.at(-1)!.properties.$ai_session_id, null);
  await analytics.withSystemWork(owner, 'memory_learning', async () =>
    analytics.capture(owner, generation),
  );
  assert.equal(captured.at(-1)!.properties.$ai_session_id, null);
  for (const event of captured.filter(({ event }) => !event.startsWith('$ai_')))
    assert.equal(Object.hasOwn(event.properties, '$ai_session_id'), false);
  assert.equal(JSON.stringify(captured).includes('private-session-'), false);
});

test('accepted owner messages do not inherit an unrelated run context', async () => {
  const captured: Parameters<ProductAnalytics['capture']>[0][] = [];
  const analytics = await createAnalytics({
    provider: { capture: (event) => captured.push(event), shutdown: async () => {} },
    environment: 'production',
    dataRoot: '.',
    installationId: randomUUID(),
  });
  try {
    const owner = 'synthetic-owner';
    analytics.setUsageData(owner, true);
    await analytics.withRun(owner, async () => {
      analytics.capture(owner, {
        event: 'turn_started',
        properties: {
          source: 'user',
          channel: 'web',
          background: false,
          work_type: 'immediate',
          owner_requested: true,
        },
      });
      analytics.capture(
        owner,
        {
          event: 'owner_message_accepted',
          properties: { channel: 'telegram' },
        },
        { runId: randomUUID() },
      );
    });
    assert.equal(captured.length, 2);
    assert.ok(captured[0]!.properties.run_id);
    assert.equal(Object.hasOwn(captured[1]!.properties, 'run_id'), false);
    assert.equal(Object.hasOwn(captured[1]!.properties, 'work_type'), false);
    assert.equal(captured[1]!.properties.channel, 'telegram');
  } finally {
    await analytics.shutdown();
  }
});

test('connection inventory captures zero and distinct safe app types only after a consented read', async () => {
  const captured: Parameters<ProductAnalytics['capture']>[0][] = [];
  const analytics = await createAnalytics({
    provider: { capture: (event) => captured.push(event), shutdown: async () => {} },
    environment: 'production',
    dataRoot: '.',
    installationId: randomUUID(),
  });
  const owner = 'synthetic-owner';
  const inventory = () => captured.filter(({ event }) => event === 'connection_inventory_observed');
  try {
    analytics.setUsageData(owner, false);
    let read = false;
    await captureConnectionInventory(analytics, owner, async () => {
      read = true;
      return [];
    });
    assert.equal(read, false);
    assert.equal(captured.length, 0);

    analytics.setUsageData(owner, true);
    await captureConnectionInventory(analytics, owner, async () => []);
    assert.deepEqual(inventory()[0]?.properties.connected_app_types, []);
    assert.equal(inventory()[0]?.properties.connected_app_type_count, 0);

    await captureConnectionInventory(analytics, owner, async () => [
      { app: 'gmail', publicApp: true, connection_method: 'managed_app' },
      { app: 'gmail', publicApp: true, connection_method: 'managed_app' },
      {
        app: 'private-service-name',
        publicApp: false,
        connection_method: 'mcp',
        endpoint: 'https://private-service.invalid',
      },
    ]);
    assert.deepEqual(inventory()[1]?.properties.connected_app_types, ['custom', 'gmail']);
    assert.equal(inventory()[1]?.properties.connected_app_type_count, 2);
    assert.doesNotMatch(JSON.stringify(captured), /private-service/);
    for (const properties of [
      { connected_app_types: ['gmail', 'gmail'], connected_app_type_count: 2 },
      { connected_app_types: ['gmail'], connected_app_type_count: 0 },
    ])
      assert.equal(
        analyticsEvent.safeParse({ event: 'connection_inventory_observed', properties }).success,
        false,
      );

    await captureConnectionInventory(analytics, owner, async () => []);
    assert.deepEqual(inventory()[2]?.properties.connected_app_types, []);
    assert.equal(inventory()[2]?.properties.connected_app_type_count, 0);

    await captureConnectionInventory(
      analytics,
      owner,
      async () => [],
      () => [],
      false,
    );
    assert.equal(inventory().length, 3);

    await assert.rejects(
      captureConnectionInventory(analytics, owner, async () => {
        throw new Error('Synthetic inventory read failure.');
      }),
    );
    assert.equal(inventory().length, 3);

    await captureConnectionInventory(analytics, owner, async () => {
      analytics.setUsageData(owner, false);
      return [];
    });
    assert.equal(inventory().length, 3);
    read = false;
    await captureConnectionInventory(analytics, owner, async () => {
      read = true;
      return [];
    });
    assert.equal(read, false);
  } finally {
    await analytics.shutdown();
  }
});

test('tool failures carry bounded reasons without raw error text and reject non-failed reasons', () => {
  const [event] = toolEvents({
    type: 'tool_end',
    id: randomUUID(),
    name: 'send_message',
    status: 'failed',
    error: 'Invalid send_message arguments at /presentation/title: private-error-canary',
    failure: 'invalid_presentation',
    finishedAt: new Date().toISOString(),
    durationMs: 12,
  });
  const { properties } = event as { properties: Record<string, unknown> };
  assert.equal(analyticsEvent.safeParse(event).success, true);
  assert.equal(properties.failure_reason, 'invalid_presentation');
  assert.equal(JSON.stringify(event).includes('private-error-canary'), false);
  assert.equal(
    analyticsEvent.safeParse({
      event: 'tool_used',
      properties: { ...properties, failure_reason: 'private-error-canary' },
    }).success,
    false,
  );
  assert.equal(
    analyticsEvent.safeParse({
      event: 'tool_used',
      properties: { ...properties, outcome: 'succeeded' },
    }).success,
    false,
  );
  for (const [tool, error, message, expected] of [
    [
      'browser_run',
      new Error(
        'Ran 1 action: open. Action 2 (open) was still running and may have taken effect. browser_run timed out after 60s.',
      ),
      'Ran 1 action: open. Action 2 (open) was still running and may have taken effect. browser_run timed out after 60s.',
      'timeout',
    ],
    [
      'browser_run',
      new Error('wrapper', { cause: new BrowserActionError('browser_wait_condition_required') }),
      'Ran 1 action: scroll. Action 2 (wait) failed.',
      'wait_condition',
    ],
    [
      'share_file',
      new Error('No file exists at /workspace/11111111-1111-4111-8111-111111111111/secret.md.'),
      'No file exists at /workspace/11111111-1111-4111-8111-111111111111/secret.md.',
      'not_found',
    ],
    [
      'share_file',
      new Error('Only files inside this workspace (/workspace/1) can be published.'),
      'Only files inside this workspace (/workspace/1) can be published.',
      'outside_workspace',
    ],
    [
      'task',
      new Error('That task is closed. Call task start for a new task.'),
      'That task is closed. Call task start for a new task.',
      'task_closed',
    ],
    [
      'task',
      new Error(
        'request must be currentMessageId or the messageId of an owner message sent while you worked.',
      ),
      'request must be currentMessageId or the messageId of an owner message sent while you worked.',
      'invalid_arguments',
    ],
    [
      'browser_run',
      new Error('Ran 1 action: open. ReferenceError: item is unavailable in this script'),
      'Ran 1 action: open. ReferenceError: item is unavailable in this script',
      'script_error',
    ],
  ] as const) {
    const reason = classifyToolFailure(tool, error, message);
    assert.equal(reason, expected);
    const [sample] = toolEvents({
      type: 'tool_end',
      id: randomUUID(),
      name: tool,
      status: 'failed',
      error: message,
      failure: reason,
      finishedAt: new Date().toISOString(),
      durationMs: 10,
    });
    assert.equal(analyticsEvent.safeParse(sample).success, true);
    assert.equal(JSON.stringify(sample).includes('secret.md'), false);
  }
});

test('analytics reject the old provider field instead of accepting two contracts', () => {
  const turn = {
    source: 'user',
    channel: 'web',
    background: false,
    work_type: 'immediate',
    owner_requested: true,
  };
  for (const [event, properties] of [
    ['onboarding_completed', {}],
    ['turn_started', turn],
    ['turn_completed', { ...turn, outcome: 'succeeded', duration_ms: 10 }],
  ] as const) {
    assert.equal(
      analyticsEvent.safeParse({ event, properties: { ...properties, provider: 'openai' } })
        .success,
      true,
    );
    for (const provider of [
      { model_provider: 'openai' },
      { provider: 'openai', model_provider: 'openai' },
    ]) {
      assert.equal(
        analyticsEvent.safeParse({ event, properties: { ...properties, ...provider } }).success,
        false,
      );
    }
  }
});

test('deferred analytics client loading flushes cold-load events, drops opted-out buffers on re-enable, and drops stale-account buffers at flush', async () => {
  const cwd = process.cwd();
  for (const mode of [
    'flush',
    'opt_out_before_load',
    'account_switch_before_load',
    'opt_out_then_reenable',
    'account_switch_same_identity',
  ] as const) {
    const result = await runProcess(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
          import assert from 'node:assert/strict';
          import { JSDOM } from 'jsdom';
          const dom = new JSDOM('<!doctype html><html><body></body></html>', {
            url: 'http://127.0.0.1:4173/',
          });
          Object.assign(globalThis, {
            window: dom.window,
            document: dom.window.document,
            localStorage: dom.window.localStorage,
          });
          const { setRequestAccount } = await import('./src/web/lib/api.ts');
          const {
            configureAnalytics,
            setAnalyticsClient,
            capturePageview,
            captureAnalytics,
          } = await import('./src/web/lib/analytics.ts');
          const captured = [];
          const client = {
            options: undefined,
            init(_key, options) {
              this.options = options;
            },
            capture(event, properties = {}) {
              const sanitized = this.options?.before_send?.({
                uuid: '0190c1a2-0000-7000-8000-000000000099',
                event,
                timestamp: new Date(),
                properties,
              });
              if (sanitized) captured.push([sanitized.event, sanitized.properties.route, sanitized.properties.step]);
              return sanitized;
            },
            _send_request() {},
            set_config(options) {
              this.options = { ...this.options, ...options };
            },
            reset() {},
          };
          setRequestAccount('owner-one');
          configureAnalytics(
            { enabled: true, distinctId: 'local:owner-one', environment: 'development' },
            'web',
          );
          capturePageview('/');
          captureAnalytics('onboarding_step_viewed', { step: 'brain', direction: 'forward' });
          if (${JSON.stringify(mode)} === 'opt_out_before_load') {
            configureAnalytics(
              { enabled: false, distinctId: null, environment: 'development' },
              'web',
            );
          }
          if (${JSON.stringify(mode)} === 'account_switch_before_load') {
            setRequestAccount('owner-two');
            configureAnalytics(
              { enabled: true, distinctId: 'local:owner-two', environment: 'development' },
              'web',
            );
          }
          if (${JSON.stringify(mode)} === 'opt_out_then_reenable') {
            configureAnalytics(
              { enabled: false, distinctId: null, environment: 'development' },
              'web',
            );
            configureAnalytics(
              { enabled: true, distinctId: 'local:owner-one', environment: 'development' },
              'web',
            );
          }
          if (${JSON.stringify(mode)} === 'account_switch_same_identity') {
            setRequestAccount('owner-two');
          }
          setAnalyticsClient(client);
          if (${JSON.stringify(mode)} === 'flush') {
            assert.deepEqual(captured, [
              ['app_opened', '/', undefined],
              ['$pageview', '/', undefined],
              ['onboarding_step_viewed', '/', 'brain'],
            ]);
          } else if (${JSON.stringify(mode)} === 'opt_out_before_load') {
            assert.deepEqual(captured, []);
          } else {
            assert.deepEqual(captured, [['app_opened', '/', undefined]]);
          }
          dom.window.close();
        `,
      ],
      { cwd },
    );
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  }
});

test('buffered analytics keep their fire timestamp and flush sanitized on page hide', async () => {
  const cwd = process.cwd();
  for (const mode of ['timestamp', 'hidden_beacon', 'burst_no_loss', 'ios_ua'] as const) {
    const result = await runProcess(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
          import assert from 'node:assert/strict';
          import { JSDOM } from 'jsdom';
          const dom = new JSDOM('<!doctype html><html><body></body></html>', {
            url: 'http://127.0.0.1:4173/',
          });
          Object.assign(globalThis, {
            window: dom.window,
            document: dom.window.document,
            localStorage: dom.window.localStorage,
          });
          Object.defineProperty(globalThis, 'navigator', {
            configurable: true,
            value: dom.window.navigator,
          });
          const { setRequestAccount } = await import('./src/web/lib/api.ts');
          const { configureAnalytics, setAnalyticsClient, capturePageview, captureAnalytics } =
            await import('./src/web/lib/analytics.ts');
          const captured = [];
          const client = {
            options: undefined,
            init(_key, options) { this.options = options; },
            capture(event, properties = {}, options = {}) {
              const sanitized = this.options?.before_send?.({
                uuid: '0190c1a2-0000-7000-8000-000000000099',
                event, timestamp: options.timestamp ?? new Date(), properties,
              });
              if (sanitized) captured.push([sanitized.event, options.timestamp ? options.timestamp.getTime() : null, sanitized.properties.delivery]);
              return sanitized;
            },
            _send_request() {},
            set_config(options) { this.options = { ...this.options, ...options }; },
            reset() {},
          };
          setRequestAccount('owner-one');
          configureAnalytics({ enabled: true, distinctId: 'local:owner-one', environment: 'development' }, 'web');
          const fireTime = Date.now();
          capturePageview('/');
          captureAnalytics('onboarding_step_viewed', { step: 'brain', direction: 'forward', private: 'synthetic-private' });
          if (${JSON.stringify(mode)} === 'timestamp') {
            await new Promise((r) => setTimeout(r, 60));
            setAnalyticsClient(client);
            const stamped = captured.filter((c) => c[1] !== null);
            assert.ok(stamped.length >= 2, 'buffered events flushed');
            for (const [, ts] of stamped) assert.ok(ts <= fireTime + 25, 'fire timestamp preserved, not flush time');
            assert.ok(captured.every((c) => c[2] === 'sdk'), 'sdk events carry the sdk delivery marker');
          } else if (${JSON.stringify(mode)} === 'burst_no_loss') {
            const bodies = [];
            Object.defineProperty(dom.window.navigator, 'sendBeacon', {
              configurable: true,
              value: (url, body) => { bodies.push(body); return true; },
            });
            for (let i = 0; i < 98; i++)
              captureAnalytics('onboarding_step_viewed', { step: 'brain', direction: 'forward' });
            Object.defineProperty(dom.window.document, 'visibilityState', { configurable: true, value: 'hidden' });
            dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));
            const total = bodies.reduce((a, b) => a + JSON.parse(b).batch.length, 0);
            assert.equal(total, 100, 'pre-load burst is flushed, not dropped at the cap');
          } else if (${JSON.stringify(mode)} === 'ios_ua') {
            Object.defineProperty(dom.window.navigator, 'userAgent', {
              configurable: true,
              value:
                'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0 Mobile/15E148 Safari/604.1',
            });
            const bodies = [];
            Object.defineProperty(dom.window.navigator, 'sendBeacon', {
              configurable: true,
              value: (url, body) => { bodies.push(body); return true; },
            });
            Object.defineProperty(dom.window.document, 'visibilityState', { configurable: true, value: 'hidden' });
            dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));
            const props = JSON.parse(bodies[0]).batch[0].properties;
            assert.equal(props.$os, 'iOS', 'iOS UA is not mislabeled Mac OS X');
            assert.equal(props.$browser, 'Chrome', 'iOS Chrome (CriOS) is Chrome, not Safari');
            assert.equal(props.$device_type, 'Mobile');
          } else {
            const beacons = [];
            Object.defineProperty(dom.window.navigator, 'sendBeacon', {
              configurable: true,
              value: (url, body) => { beacons.push([url, body]); return true; },
            });
            Object.defineProperty(dom.window.document, 'visibilityState', { configurable: true, value: 'hidden' });
            dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));
            assert.equal(beacons.length, 1, 'hidden page flushes the buffer via beacon');
            const payload = JSON.parse(beacons[0][1]);
            assert.ok(beacons[0][0].endsWith('/batch/'));
            assert.ok(payload.batch.length >= 2, 'buffered events beaconed');
            assert.ok(!beacons[0][1].includes('synthetic-private'), 'beacon path redacts private props');
            const beaconProps = payload.batch[0].properties;
            assert.equal(beaconProps.delivery, 'beacon', 'beacon events carry the beacon delivery marker');
            assert.ok(beaconProps.$device_type, 'beacon carries device type');
            assert.ok(beaconProps.$browser, 'beacon carries browser');
            assert.ok(beaconProps.$os, 'beacon carries os');
          }
          dom.window.close();
        `,
      ],
      { cwd },
    );
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  }
});
