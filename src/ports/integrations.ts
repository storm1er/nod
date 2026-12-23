import type { IntegrationService, IntegrationServiceInfo } from '../shared/integrations.ts';
import type { Connection } from '../shared/contracts.ts';
import type { ObservationBatch, ObservationQuery } from './proactivity.ts';
export type { IntegrationService, IntegrationServiceInfo } from '../shared/integrations.ts';
export interface IntegrationConnectionBrowser {
  open(
    id: string,
    brokerOrigin: string,
    start: (
      browserKey: unknown,
      origin: string,
      native?: { returnPath: string },
    ) => Promise<string>,
    app?: string,
  ): Promise<string>;
  owns(url: string): boolean;
  remote(url: string): string | undefined;
  finish(id: string): void;
  close(): Promise<void>;
}
export type ConnectedApp = Pick<
  Connection,
  | 'slug'
  | 'name'
  | 'status'
  | 'connectionId'
  | 'accountName'
  | 'accountEmail'
  | 'supportsTriggers'
  | 'triggersEnabled'
  | 'triggerStatus'
  | 'checkedAt'
> & { access: Array<'api' | 'http' | 'mcp' | 'browser' | 'cli'> };
export interface IntegrationFile {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
}
export class IntegrationDownload {
  constructor(readonly start: () => Promise<unknown>) {}
}
export interface IntegrationSearch {
  tools: unknown;
  suggestions: Array<{ useCase: string; primaryToolSlugs: string[] }>;
}
export interface IntegrationAuthorization {
  accountId: string;
  url: string;
  verificationSecret?: string;
}
export interface IntegrationSession {
  id: string;
  authorize(service: IntegrationService, callbackUrl: string): Promise<IntegrationAuthorization>;
  search(query: string, signal?: AbortSignal, schemaLimit?: number): Promise<IntegrationSearch>;
  offers?(action: string, signal?: AbortSignal): Promise<boolean>;
  execute(
    action: string,
    args: Record<string, unknown>,
    accountId?: string,
    signal?: AbortSignal,
  ): Promise<unknown>;
  upload?(
    action: string,
    file: IntegrationFile,
    signal?: AbortSignal,
    accountId?: string,
  ): Promise<Record<string, unknown>>;
}
export interface IntegrationEvent {
  id: string;
  ownerId: string;
  service: string;
  accountId: string;
  subscriptionId: string;
  trigger: string;
  data: Record<string, unknown>;
}
export interface IntegrationInboxPoll {
  cursor: string;
  hasMore: boolean;
  retryAfterMs?: number;
  messages: Array<{
    id: string;
    threadId: string;
    subject: string;
    sender: string;
    receivedAt: string;
  }>;
}
export class IntegrationInboxCursorExpired extends Error {}
export class IntegrationInboxTransientError extends Error {
  readonly retryAfterMs: number;

  constructor(
    readonly status?: number,
    readonly code?:
      | 'installation_busy'
      | 'public_budget_exceeded'
      | 'rate_limited'
      | 'service_unavailable'
      | 'security_service_unavailable',
  ) {
    super(
      `The inbox check temporarily failed${status ? ` (HTTP ${status})` : ''}${code ? `: ${code}` : ''}.`,
    );
    this.retryAfterMs = code === 'public_budget_exceeded' ? 300_000 : 60_000;
  }
}
export class IntegrationPermissionError extends Error {}
export type IntegrationCatalogAccessCode =
  'installation_enrollment_required' | 'installation_revoked' | 'browser_pairing_required';
export class IntegrationCatalogAccessDenied extends Error {
  constructor(readonly code?: IntegrationCatalogAccessCode) {
    super(
      code === 'installation_enrollment_required'
        ? 'This Nod installation needs enrollment for app access. Contact support if it remains blocked.'
        : code === 'installation_revoked'
          ? 'App access for this Nod installation was revoked. Contact support to restore it.'
          : code === 'browser_pairing_required'
            ? 'App access needs browser pairing. Complete the app connection in your browser, then try again.'
            : 'The app catalog could not authorize this request. Contact support if it persists.',
    );
    if (code) this.message += ` Proxy code: ${code}. HTTP 403.`;
  }
}
export const integrationCatalogProxyErrorCodes = [
  'rate_limited',
  'installation_busy',
  'public_budget_exceeded',
  'provider_rate_limited',
  'service_unavailable',
  'security_service_unavailable',
  'public_access_unavailable',
  'provider_unavailable',
  'provider_request_failed',
  'catalog_unavailable',
  'operation_timeout',
  'invalid_limit_configuration',
  'invalid_provider_response',
  'unsafe_provider_response',
] as const;
export type IntegrationCatalogProxyErrorCode = (typeof integrationCatalogProxyErrorCodes)[number];
export class IntegrationCatalogFailure extends Error {
  readonly statusCode: number;
  constructor(
    readonly reason: IntegrationConnectionError['reason'],
    readonly status?: number,
    readonly code?: IntegrationCatalogProxyErrorCode,
  ) {
    super(
      code === 'public_budget_exceeded'
        ? 'The app request limit has been reached. Wait for it to reset before trying again.'
        : code === 'provider_rate_limited'
          ? 'The app provider is limiting requests. Wait for its limit to reset before trying again.'
          : reason === 'rate_limit'
            ? 'The app catalog is receiving too many requests. Wait a moment, then try again.'
            : reason === 'timeout'
              ? 'The app catalog took too long to respond. Try again shortly.'
              : reason === 'authorization' || reason === 'permission'
                ? 'The app catalog could not authorize this request. Try again later.'
                : reason === 'invalid_request'
                  ? 'The app catalog request was rejected. Try again later.'
                  : 'The app catalog is unavailable. Try again later.',
    );
    if (code) this.message += ` Proxy code: ${code}.`;
    if (status !== undefined) this.message += ` HTTP ${status}.`;
    this.statusCode =
      status === 502
        ? 502
        : reason === 'rate_limit'
          ? 429
          : reason === 'timeout'
            ? 504
            : reason === 'invalid_request'
              ? 502
              : 503;
  }
}
const integrationConnectionCodes = [
  ...integrationCatalogProxyErrorCodes,
  'connections_unavailable',
  'not_found',
  'installation_enrollment_required',
  'installation_revoked',
  'browser_pairing_required',
  'account_unavailable',
  'account_revoking',
  'toolkit_unavailable',
  'invalid_callback',
  'invalid_ui_origin',
  'invalid_authentication',
  'expired_authentication',
  'request_already_used',
  'json_required',
  'invalid_json',
  'invalid_request',
  'request_too_large',
  'request_timeout',
  'upload_busy',
  'file_too_large',
  'invalid_file_data',
  'tool_account_mismatch',
  'invalid_upload_session',
  'invalid_storage_destination',
  'file_upload_failed',
  'file_verification_failed',
] as const;
export type IntegrationConnectionCode = (typeof integrationConnectionCodes)[number];
export type IntegrationConnectionReason =
  'authorization' | 'permission' | 'rate_limit' | 'timeout' | 'unavailable' | 'invalid_request';
export function connectionCode(value: unknown): IntegrationConnectionCode | undefined {
  return integrationConnectionCodes.find((code) => code === value);
}
export function connectionReason(
  status: unknown,
  timedOut: boolean,
  unreachable: boolean,
): IntegrationConnectionReason | undefined {
  if (status === 401) return 'authorization';
  if (status === 403) return 'permission';
  if (status === 429) return 'rate_limit';
  if (status === 408 || status === 504 || timedOut) return 'timeout';
  if ((typeof status === 'number' && status >= 500 && status <= 599) || unreachable)
    return 'unavailable';
  if (typeof status === 'number' && status >= 400 && status <= 499) return 'invalid_request';
}
export class IntegrationConnectionError extends Error {
  readonly statusCode: number;
  constructor(
    readonly reason: IntegrationConnectionReason,
    readonly phase: 'session' | 'link',
    readonly status?: number,
    readonly code?: IntegrationConnectionCode,
  ) {
    super(
      code
        ? `The connection service refused this request: ${code}.`
        : reason === 'authorization' || reason === 'permission'
          ? 'The connection service could not authorize this request. Try connecting again, and contact support if it keeps failing.'
          : reason === 'rate_limit'
            ? 'The connection service is receiving too many requests. Wait a moment, then try connecting again.'
            : reason === 'timeout'
              ? 'The connection service took too long to respond. Try connecting again.'
              : reason === 'invalid_request'
                ? 'The connection service rejected this request. Try connecting again, and contact support if it keeps failing.'
                : 'The connection service could not complete the connection. Try connecting again shortly.',
    );
    if (status !== undefined) this.message += ` HTTP ${status}.`;
    this.statusCode =
      reason === 'authorization' || reason === 'permission'
        ? 503
        : reason === 'rate_limit'
          ? 429
          : reason === 'timeout'
            ? 504
            : status === 503
              ? 503
              : 502;
  }
}
export interface IntegrationBackoff {
  until: number;
  status: number;
  code?: IntegrationConnectionError['code'];
}
export class ScheduledAppReadError extends Error {
  readonly refused: boolean;
  readonly outage: boolean;
  constructor(message: string, refused = true, outage = false) {
    super(message);
    this.refused = refused;
    this.outage = outage;
  }
}
export function integrationResultSucceeded(action: string, value: unknown): boolean {
  if (!value || typeof value !== 'object') return true;
  if (action === 'CONNECTED_HTTP' && 'status' in value)
    return typeof value.status === 'number' && value.status >= 200 && value.status < 300;
  if (action === 'CONNECTED_CLI' && 'exitCode' in value) return value.exitCode === 0;
  if (action === 'SEARCH_TOOLS' && 'status' in value && value.status === 'rejected') return false;
  return !('isError' in value && value.isError === true);
}
export const scheduledReadRetryDelayMinMs = 15_000;
export const scheduledReadRetryDelayMaxMs = 45_000;
export function randomScheduledReadRetryDelayMs(random: () => number = Math.random): number {
  return (
    scheduledReadRetryDelayMinMs +
    random() * (scheduledReadRetryDelayMaxMs - scheduledReadRetryDelayMinMs)
  );
}
export async function awaitScheduledReadRetry(delayMs: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, delayMs);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}
export interface SentEmail {
  from: string;
  to: string[];
  automated: boolean;
  text: string;
}
export interface InboxSnippet {
  subject: string;
  snippet: string;
}
export interface InboxThread {
  subject: string;
  from: string;
  received: string;
  messages: number;
  waitingOnYou: boolean;
  flagged: boolean;
  automated: boolean;
  text: string;
}
export interface ActivityReader {
  read(
    accountId: string,
    input: Omit<ObservationQuery, 'revision'>,
    signal: AbortSignal,
  ): Promise<ObservationBatch>;
  changeToken?(accountId: string, signal: AbortSignal): Promise<string>;
  identity?(accountId: string, email: string | null): string;
}
export interface IntegrationProvider {
  id: string;
  configured: boolean;
  configurationId?: string;
  ownsConnectionUrl?(url: string): boolean;
  connectionBackoff?(): IntegrationBackoff | undefined;
  supportedServices?: readonly IntegrationService[];
  listServices?(): Promise<IntegrationServiceInfo[]>;
  webhooksConfigured: boolean;
  supportsSubscriptions: readonly IntegrationService[];
  authorize?(
    ownerId: string,
    service: IntegrationService,
    callbackUrl: string,
  ): Promise<IntegrationAuthorization>;
  connectionStatus?(
    ownerId: string,
    url: string,
    signal?: AbortSignal,
  ): Promise<{ pairingConfirmed: boolean; failed?: true }>;
  createSession(
    ownerId: string,
    accounts: Partial<Record<IntegrationService, string | string[]>>,
    signal?: AbortSignal,
  ): Promise<IntegrationSession>;
  deleteSession(id: string): Promise<void>;
  supportsReconnect?(service: IntegrationService): boolean;
  reconnectAccount?(
    ownerId: string,
    service: IntegrationService,
    accountId: string,
    callbackUrl: string,
  ): Promise<IntegrationAuthorization & { authConfigId: string }>;
  inspectAccount(
    id: string,
    ownerId: string,
    options?: { verifyOwner?: boolean },
  ): Promise<{
    active: boolean;
    service: string;
    accountName?: string;
    accountEmail?: string;
    authConfigId?: string;
  }>;
  deleteAccount(id: string, ownerId?: string): Promise<void>;
  sentEmails?(accountId: string, signal: AbortSignal): Promise<SentEmail[]>;
  inboxSnippets?(accountId: string, signal: AbortSignal): Promise<InboxSnippet[]>;
  inboxThreads?(accountId: string, signal: AbortSignal): Promise<InboxThread[]>;
  activity?: Readonly<Record<string, ActivityReader>>;
  pollInbox?(
    accountId: string,
    cursor: string | null,
    signal: AbortSignal,
  ): Promise<IntegrationInboxPoll>;
  parseCallback(
    query: unknown,
    pending?: { accountId: string; verificationSecret?: string | null; service: string },
  ):
    | Promise<{ state: string; accountId: string; pendingAccountId?: string; success: boolean }>
    | {
        state: string;
        accountId: string;
        pendingAccountId?: string;
        success: boolean;
      };
  subscribe(
    ownerId: string,
    service: IntegrationService,
    accountId: string,
  ): Promise<{ id: string }>;
  unsubscribe(id: string): Promise<void>;
  verifyWebhook(
    body: unknown,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<IntegrationEvent>;
  matchesSubscription(service: IntegrationService, trigger: string): boolean;
}
