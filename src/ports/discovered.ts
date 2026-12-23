import type { IntegrationFile } from './integrations.ts';
import type { AppOAuthMetadata } from '../shared/app-definitions.ts';
export class DiscoveredSignInRequired extends Error {
  constructor(reason?: string) {
    super(
      reason
        ? `The service refused the saved sign-in (${reason}). Connect this account again.`
        : 'Connect this account again.',
    );
  }
}

export interface DiscoveredTool {
  name: string;
  description?: string;
  inputSchema: unknown;
  annotations?: Record<string, unknown>;
}

export interface DiscoveredCatalog {
  tools: DiscoveredTool[];
  instructions?: string;
}

export interface DiscoveredTransport {
  validateEndpoint(endpoint: string): Promise<string>;
  http(
    endpoint: string,
    headers: Record<string, string>,
    method: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<{ status: number; body: unknown } | { status: number; file: IntegrationFile }>;
  listTools(
    endpoint: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<DiscoveredCatalog>;
  callTool(
    endpoint: string,
    headers: Record<string, string>,
    name: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown>;
}
export interface DiscoveredOAuthTokens {
  access_token: string;
  token_type: string;
  expires_in?: number;
  scope?: string;
  refresh_token?: string;
  [key: string]: unknown;
}

export interface DiscoveredOAuthServerMetadata {
  issuer: string;
  authorization_response_iss_parameter_supported?: boolean;
  revocation_endpoint?: string;
  revocation_endpoint_auth_methods_supported?: string[];
}

export type DiscoveredRevocationStatus = 'revoked' | 'unsupported' | 'failed';

export type DiscoveredRevocationResult =
  { status: 'revoked' } | { status: 'unsupported' } | { status: 'failed'; reason: string };

export interface DiscoveredOAuthDiscovery {
  authorizationServerUrl: string;
  resourceMetadataUrl?: string;
  resourceMetadata?: Record<string, unknown>;
  authorizationServerMetadata?: DiscoveredOAuthServerMetadata;
}

export type DiscoveredOAuthState = {
  redirectUri: string;
  scope?: string;
  clientInformation?: { client_id: string; [key: string]: unknown };
  tokens?: DiscoveredOAuthTokens;
  expiresAt?: number;
  verifier?: string;
  discovery?: DiscoveredOAuthDiscovery;
};

export function publicClientMetadata(redirectUri: string) {
  return {
    client_name: 'Nod',
    redirect_uris: [redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}

export interface DiscoveredOAuth {
  begin(
    endpoint: string,
    redirectUri: string,
    state: string,
    scope?: string,
    clientId?: string,
    source?:
      { kind: 'http'; metadata?: AppOAuthMetadata } | { kind: 'mcp'; clientMetadataUrl?: string },
  ): Promise<{ url: string; saved: DiscoveredOAuthState }>;
  finish(
    endpoint: string,
    saved: DiscoveredOAuthState,
    code: string,
  ): Promise<DiscoveredOAuthState>;
  refresh(
    endpoint: string,
    saved: DiscoveredOAuthState,
    signal?: AbortSignal,
  ): Promise<DiscoveredOAuthState>;
  revoke?(
    endpoint: string,
    saved: DiscoveredOAuthState,
    signal?: AbortSignal,
  ): Promise<DiscoveredRevocationResult>;
}
