import type { PostHog } from 'posthog-node';
import type { ProductAnalytics } from '../../ports/analytics.ts';
import { boundedNetworkFailure, logFailure } from '../../ports/failure-log.ts';
import { posthogConfig } from '../../shared/analytics.ts';

let posthogModule: Promise<typeof import('posthog-node')> | undefined;

function loadPostHog() {
  return (posthogModule ??= import('posthog-node').catch((error) => {
    posthogModule = undefined;
    throw error;
  }));
}

export function createPostHogAnalytics(): ProductAnalytics {
  const clients = new Map<
    AbortSignal,
    { distinctId: string; revision?: string; client: Promise<PostHog>; resolved?: PostHog }
  >();
  const captures = new Set<Promise<unknown>>();
  const pending = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;
  function shutdown(clientPromise: Promise<PostHog>) {
    const operation = clientPromise.then((client) => client.shutdown(3_000)).catch(() => {});
    pending.add(operation);
    void operation.finally(() => pending.delete(operation));
    return operation;
  }
  return {
    capture(input, signal) {
      if (closing || signal.aborted) return;
      let binding = clients.get(signal);
      if (
        binding &&
        (binding.distinctId !== input.distinctId || binding.revision !== input.consentRevision)
      )
        return;
      if (!binding) {
        const entry: {
          distinctId: string;
          revision?: string;
          client: Promise<PostHog>;
          resolved?: PostHog;
        } = {
          distinctId: input.distinctId,
          revision: input.consentRevision,
          client: Promise.resolve(undefined as unknown as PostHog),
        };
        const clientPromise = loadPostHog()
          .then(({ PostHog }) => {
            const client = new PostHog(posthogConfig.key, {
              host: posthogConfig.host,
              disableGeoip: true,
              enableExceptionAutocapture: false,
              enableLocalEvaluation: false,
              fetchRetryCount: 0,
              requestTimeout: 3_000,
              flushInterval: 10_000,
              before_send: (event) => (signal.aborted ? null : event),
              fetch: async (url, request) => {
                if (signal.aborted) return Response.json({ status: 1 });
                return fetch(url, {
                  ...request,
                  signal: request.signal ? AbortSignal.any([signal, request.signal]) : signal,
                });
              },
            });
            client.on('error', () => {});
            entry.resolved = client;
            return client;
          })
          .catch((error) => {
            if (clients.get(signal) === entry) clients.delete(signal);
            throw error;
          });
        entry.client = clientPromise;
        binding = entry;
        clients.set(signal, binding);
        signal.addEventListener(
          'abort',
          () => {
            if (clients.get(signal) === entry) clients.delete(signal);
            void shutdown(clientPromise);
          },
          { once: true },
        );
      }
      const { consentRevision: _revision, ...event } = input;
      const payload = {
        ...event,
        properties: { ...input.properties, $process_person_profile: false },
        sendFeatureFlags: false,
      };
      if (binding.resolved) {
        binding.resolved.capture(payload);
        return;
      }
      const send = binding.client
        .then((client) => {
          if (signal.aborted) return;
          client.capture(payload);
        })
        .catch(() => {});
      captures.add(send);
      void send.finally(() => captures.delete(send));
    },
    setPersonProperties(input, signal) {
      if (closing || signal.aborted || !input.distinctId || !Object.keys(input.properties).length)
        return Promise.resolve(false);
      const operation = (async () => {
        const timeout = AbortSignal.timeout(3_000);
        try {
          const response = await fetch(`${posthogConfig.host}/i/v0/e/`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            redirect: 'error',
            signal: AbortSignal.any([signal, timeout]),
            body: JSON.stringify({
              api_key: posthogConfig.key,
              event: '$set',
              distinct_id: input.distinctId,
              properties: {
                $set: input.properties,
                ...(input.unset?.length ? { $unset: input.unset } : {}),
                $geoip_disable: true,
              },
            }),
          });
          if (response.status !== 200) {
            void response.body?.cancel().catch(() => {});
            if (!signal.aborted)
              logFailure(
                'analytics_person_properties_failed',
                { name: 'HttpStatusError', status: response.status },
                { reason: 'http_status', status: response.status },
              );
            return false;
          }
          const body: unknown = await response.json();
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            if (!signal.aborted)
              logFailure(
                'analytics_person_properties_failed',
                { name: 'InvalidResponseError' },
                { reason: 'invalid_response' },
              );
            return false;
          }
          const result = body as Record<string, unknown>;
          const limited = result.quota_limited;
          const quotaAvailable =
            limited == null ||
            limited === '' ||
            (Array.isArray(limited) && limited.length === 0) ||
            (typeof limited === 'object' && Object.keys(limited).length === 0);
          const accepted = result.status === 'Ok' && quotaAvailable;
          if (!accepted && !signal.aborted)
            logFailure(
              'analytics_person_properties_failed',
              { name: 'InvalidResponseError' },
              { reason: quotaAvailable ? 'invalid_response' : 'quota_limited' },
            );
          return accepted && !signal.aborted;
        } catch (error) {
          if (!signal.aborted) {
            const failure = boundedNetworkFailure(error, timeout.aborted);
            logFailure('analytics_person_properties_failed', failure.error, failure.context);
          }
          return false;
        }
      })();
      pending.add(operation);
      void operation.finally(() => pending.delete(operation));
      return operation;
    },
    shutdown: () =>
      (closing ??= Promise.all([...captures])
        .then(() => Promise.all([...clients.values()].map(({ client }) => shutdown(client))))
        .then(() => Promise.all([...pending]))
        .then(() => {
          clients.clear();
        })),
  };
}
