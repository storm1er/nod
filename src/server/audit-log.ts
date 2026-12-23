import type { FastifyInstance } from 'fastify';

export interface AuditEntry {
  ts: string;
  event: 'audit';
  method: string;
  route: string;
  status: number;
  outcome: 'ok' | 'denied' | 'error';
  ip?: string;
  forwardedFor?: string;
}

export type AuditLogSink = (entry: AuditEntry) => void;

const auditedPrefixes = [
  '/api/access',
  '/api/vault',
  '/api/apps',
  '/api/models',
  '/api/channel-settings',
  '/api/account',
  '/api/preferences',
  '/api/trust',
  '/api/schedules',
  '/api/chrome-browser',
  '/api/computer-use',
  '/api/local-files',
  '/api/memory',
  '/api/bots',
  '/api/browser-handoff/save-login',
  '/api/conversation/reset',
];

const auditedMutatingRoutes = new Set(['/api/tasks/:id/model']);

const alwaysAuditedRoutes = new Set(['/api/apps/callback', '/api/models/oauth/callback']);

const mutatingMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function matchesAuditedMutation(route: string) {
  return (
    auditedMutatingRoutes.has(route) ||
    auditedPrefixes.some((prefix) => route === prefix || route.startsWith(`${prefix}/`))
  );
}

function shouldAudit(method: string, route: string, status: number) {
  if (status === 401 || status === 403) return true;
  if (alwaysAuditedRoutes.has(route)) return true;
  return mutatingMethods.has(method) && matchesAuditedMutation(route);
}

function defaultAuditSink(entry: AuditEntry) {
  if (process.env.NOD_AUDIT_LOG === 'false') return;
  if (process.env.NODE_ENV === 'test' && process.env.NOD_AUDIT_LOG !== 'true') return;
  process.stdout.write(`${JSON.stringify(entry)}\n`);
}

export function registerAuditLog(app: FastifyInstance, sink: AuditLogSink = defaultAuditSink) {
  app.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions.url ?? 'unmatched';
    const status = reply.statusCode;
    if (!shouldAudit(request.method, route, status)) return;
    const forwardedHeader = request.headers['x-forwarded-for'];
    const forwardedFor =
      typeof forwardedHeader === 'string'
        ? forwardedHeader.split(',')[0]?.trim().slice(0, 100) || undefined
        : undefined;
    sink({
      ts: new Date().toISOString(),
      event: 'audit',
      method: request.method,
      route,
      status,
      outcome: status === 401 || status === 403 ? 'denied' : status >= 400 ? 'error' : 'ok',
      ...(request.ip ? { ip: request.ip } : {}),
      ...(forwardedFor ? { forwardedFor } : {}),
    });
  });
}
