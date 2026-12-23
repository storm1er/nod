import type {
  OAuthClientProvider,
  OAuthDiscoveryState,
} from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  OAuthClientInformationMixed,
  OAuthMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  DiscoveredSignInRequired,
  publicClientMetadata,
  type DiscoveredOAuth,
  type DiscoveredOAuthState,
} from '../../ports/discovered.ts';
import { publicHttps, safeRemoteFetch } from './remote.ts';

async function importMcpAuth() {
  const [client, errors, types] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/auth.js'),
    import('@modelcontextprotocol/sdk/server/auth/errors.js'),
    import('@modelcontextprotocol/sdk/types.js'),
  ]);
  return { ...client, ...errors, protocolVersion: types.LATEST_PROTOCOL_VERSION };
}

let mcpAuthPromise: ReturnType<typeof importMcpAuth> | undefined;

function loadMcpAuth() {
  mcpAuthPromise ??= importMcpAuth().catch((error) => {
    mcpAuthPromise = undefined;
    throw error;
  });
  return mcpAuthPromise;
}

const publicSignIn = async (link: string) => (await publicHttps(link)).url.href;

export function createDiscoveredOAuth(
  fetchFn: FetchLike = safeRemoteFetch,
  signInLink: (link: string) => Promise<string> = publicSignIn,
): DiscoveredOAuth {
  const bound =
    (signal?: AbortSignal): FetchLike =>
    (input, init) => {
      signal?.throwIfAborted();
      return fetchFn(input, {
        ...init,
        ...(signal
          ? { signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal }
          : {}),
      });
    };
  async function challenge(endpoint: string, signal: AbortSignal) {
    const { protocolVersion, extractWWWAuthenticateParams } = await loadMcpAuth();
    const response = await bound(signal)(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: { protocolVersion, capabilities: {}, clientInfo: { name: 'Nod', version: '1' } },
      }),
    }).catch(() => undefined);
    signal.throwIfAborted();
    if (!response) return;
    await response.body?.cancel().catch(() => {});
    if (response.status === 401) return extractWWWAuthenticateParams(response).resourceMetadataUrl;
  }

  async function run(
    endpoint: string,
    saved: DiscoveredOAuthState,
    options: {
      state?: string;
      code?: string;
      resourceMetadataUrl?: URL;
      clientMetadataUrl?: string;
    },
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    let url: string | undefined;
    const provider: OAuthClientProvider = {
      redirectUrl: saved.redirectUri,
      clientMetadataUrl: options.clientMetadataUrl,
      clientMetadata: {
        ...publicClientMetadata(saved.redirectUri),
        ...(saved.scope ? { scope: saved.scope } : {}),
      },
      state: () => options.state ?? '',
      clientInformation: () => saved.clientInformation as OAuthClientInformationMixed | undefined,
      saveClientInformation: (value) => {
        saved.clientInformation = value as DiscoveredOAuthState['clientInformation'];
      },
      tokens: () => saved.tokens as OAuthTokens | undefined,
      saveTokens: (value) => {
        saved.tokens = value as DiscoveredOAuthState['tokens'];
        saved.expiresAt =
          value.expires_in === undefined ? undefined : Date.now() + value.expires_in * 1000;
      },
      redirectToAuthorization: (value) => {
        url = value.href;
      },
      saveCodeVerifier: (value) => {
        saved.verifier = value;
      },
      codeVerifier: () => {
        if (!saved.verifier) throw new Error('The sign-in request is unavailable.');
        return saved.verifier;
      },
      saveDiscoveryState: (value) => {
        saved.discovery = value as unknown as DiscoveredOAuthState['discovery'];
      },
      discoveryState: () => saved.discovery as unknown as OAuthDiscoveryState | undefined,
    };
    const { auth } = await loadMcpAuth();
    const result = await auth(provider, {
      serverUrl: endpoint,
      resourceMetadataUrl: options.resourceMetadataUrl,
      ...(options.code ? { authorizationCode: options.code } : {}),
      ...(saved.scope ? { scope: saved.scope } : {}),
      fetchFn: bound(signal),
    });
    return { result, url };
  }

  return {
    async begin(endpoint, redirectUri, state, scope, clientId, source = { kind: 'mcp' }) {
      const metadata = source.kind === 'http' ? source.metadata : undefined;
      const saved: DiscoveredOAuthState = {
        redirectUri,
        ...(scope ? { scope } : {}),
        ...(clientId
          ? {
              clientInformation: {
                client_id: clientId,
                ...(metadata ? { issuer: metadata.issuer } : {}),
              },
            }
          : {}),
        ...(metadata
          ? {
              discovery: {
                authorizationServerUrl: metadata.issuer,
                authorizationServerMetadata: metadata,
              },
            }
          : {}),
      };
      const signal = AbortSignal.timeout(30_000);
      const discovery =
        source.kind === 'mcp'
          ? {
              resourceMetadataUrl: await challenge(endpoint, signal),
              clientMetadataUrl: source.clientMetadataUrl,
            }
          : undefined;
      const result = await run(endpoint, saved, { state, ...discovery }, signal);
      if (result.result !== 'REDIRECT' || !result.url)
        throw new Error('The service did not provide a sign-in link.');
      return { url: await signInLink(result.url), saved };
    },
    async finish(endpoint, saved, code) {
      const result = await run(endpoint, saved, { code }, AbortSignal.timeout(30_000));
      if (result.result !== 'AUTHORIZED' || !saved.tokens?.access_token)
        throw new Error('The service did not complete sign-in.');
      return saved;
    },
    async refresh(_endpoint, saved, signal) {
      const refreshToken = saved.tokens?.refresh_token;
      const { clientInformation, discovery } = saved;
      if (!refreshToken || !clientInformation || !discovery) throw new DiscoveredSignInRequired();
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(30_000);
      const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const {
        refreshAuthorization,
        OAuthError,
        ServerError,
        TemporarilyUnavailableError,
        TooManyRequestsError,
      } = await loadMcpAuth();
      const tokens = await refreshAuthorization(discovery.authorizationServerUrl, {
        metadata: discovery.authorizationServerMetadata as OAuthMetadata | undefined,
        clientInformation: clientInformation as OAuthClientInformationMixed,
        refreshToken,
        resource: discovery.resourceMetadata?.resource as URL | undefined,
        fetchFn: bound(deadline),
      }).catch((cause: unknown) => {
        if (!(cause instanceof OAuthError)) throw cause;
        const reason = [cause.errorCode, cause.message].filter(Boolean).join(': ').slice(0, 500);
        if (cause instanceof TooManyRequestsError)
          throw Object.assign(new Error(reason), { reason: 'rate_limited' });
        if (cause instanceof ServerError || cause instanceof TemporarilyUnavailableError)
          throw Object.assign(new Error(reason), { reason: 'unavailable' });
        throw new DiscoveredSignInRequired(reason);
      });
      return {
        ...saved,
        tokens: { ...saved.tokens, ...tokens },
        expiresAt:
          tokens.expires_in === undefined ? undefined : Date.now() + tokens.expires_in * 1000,
      };
    },
    async revoke(_endpoint, saved, signal) {
      const metadata = saved.discovery?.authorizationServerMetadata;
      const revocationEndpoint =
        typeof metadata?.revocation_endpoint === 'string' && metadata.revocation_endpoint.trim()
          ? metadata.revocation_endpoint.trim()
          : undefined;
      if (!revocationEndpoint) return { status: 'unsupported' };
      const tokens = [
        ...(saved.tokens?.refresh_token
          ? [{ token: saved.tokens.refresh_token, hint: 'refresh_token' as const }]
          : []),
        ...(saved.tokens?.access_token
          ? [{ token: saved.tokens.access_token, hint: 'access_token' as const }]
          : []),
      ];
      if (!tokens.length) return { status: 'unsupported' };
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(8_000);
      const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const clientId =
        typeof saved.clientInformation?.client_id === 'string'
          ? saved.clientInformation.client_id
          : undefined;
      const clientSecret =
        typeof saved.clientInformation?.client_secret === 'string'
          ? saved.clientInformation.client_secret
          : undefined;
      const secrets = [
        ...tokens.map((entry) => entry.token),
        ...(clientSecret ? [clientSecret] : []),
      ];
      const scrub = (text: string) =>
        secrets.reduce(
          (value, secret) => (secret ? value.replaceAll(secret, '[redacted]') : value),
          text,
        );
      const methods = Array.isArray(metadata?.revocation_endpoint_auth_methods_supported)
        ? metadata.revocation_endpoint_auth_methods_supported
        : undefined;
      const useBasic =
        Boolean(clientId && clientSecret) &&
        (!methods ||
          methods.includes('client_secret_basic') ||
          !methods.includes('client_secret_post'));
      try {
        for (const entry of tokens) {
          const body = new URLSearchParams({
            token: entry.token,
            token_type_hint: entry.hint,
          });
          const headers: Record<string, string> = {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          };
          if (useBasic && clientId && clientSecret) {
            headers.authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
          } else {
            if (clientId) body.set('client_id', clientId);
            if (clientSecret) body.set('client_secret', clientSecret);
          }
          const response = await bound(deadline)(revocationEndpoint, {
            method: 'POST',
            redirect: 'error',
            headers,
            body: body.toString(),
          });
          if (!response.ok) {
            const raw = await response
              .text()
              .then((text) => text.slice(0, 512))
              .catch(() => '');
            let detail = '';
            try {
              const parsed = JSON.parse(raw) as { error?: unknown; error_description?: unknown };
              if (typeof parsed.error === 'string' && parsed.error.trim()) {
                detail = parsed.error.trim();
                if (
                  typeof parsed.error_description === 'string' &&
                  parsed.error_description.trim()
                ) {
                  detail = `${detail}: ${parsed.error_description.trim()}`;
                }
              }
            } catch {}
            const reason = detail
              ? `HTTP ${response.status} (${scrub(detail).slice(0, 200)})`
              : `HTTP ${response.status}`;
            return { status: 'failed', reason };
          }
          await response.body?.cancel().catch(() => {});
        }
        return { status: 'revoked' };
      } catch (cause) {
        const name = cause instanceof Error && cause.name ? cause.name : 'Error';
        const message = cause instanceof Error ? cause.message : String(cause);
        const cleaned = scrub(message).trim().slice(0, 200);
        return {
          status: 'failed',
          reason: cleaned ? `${name}: ${cleaned}` : name,
        };
      }
    },
  };
}
