/**
 * Pure helpers for the Lark / Feishu user-identity OAuth 2.0 flow. No DB,
 * no Redis, no env reads — call sites inject the App credentials, domain,
 * and redirect URI. Mirrors `slackOAuth.ts` so the two providers are easy
 * to compare.
 *
 * Reference:
 *   https://open.larksuite.com/document/uAjLw4CM/ukTMukTMukTM/authentication-management/access-token/get-user-access-token
 */

/**
 * Per-domain endpoint set. The two domains are otherwise wire-compatible —
 * same request bodies, same response envelopes, same error codes.
 */
type LarkDomain = 'lark' | 'feishu';

interface DomainEndpoints {
  /** Consent screen the user lands on. */
  authorize: string;
  /** Token exchange + refresh (same URL, `grant_type` discriminates). */
  token: string;
  /** `Authorization: Bearer <user_access_token>` → user profile. */
  userInfo: string;
}

const ENDPOINTS: Record<LarkDomain, DomainEndpoints> = {
  feishu: {
    authorize: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize',
    token: 'https://open.feishu.cn/open-apis/authen/v2/oauth/token',
    userInfo: 'https://open.feishu.cn/open-apis/authen/v1/user_info',
  },
  lark: {
    authorize: 'https://accounts.larksuite.com/open-apis/authen/v1/authorize',
    token: 'https://open.larksuite.com/open-apis/authen/v2/oauth/token',
    userInfo: 'https://open.larksuite.com/open-apis/authen/v1/user_info',
  },
};

export const getLarkEndpoints = (domain: LarkDomain): DomainEndpoints => ENDPOINTS[domain];

// ---------------------------------------------------------------------------
// Authorize URL
// ---------------------------------------------------------------------------

export interface BuildAuthorizeUrlParams {
  appId: string;
  domain: LarkDomain;
  redirectUri: string;
  /** Lark scope strings (space-separated in the URL, e.g. `im:message docx:document`). */
  scopes: string[];
  /** Opaque CSRF token; the caller persists it server-side and validates on callback. */
  state: string;
}

/**
 * Build the Lark consent URL. The `state` parameter is forwarded verbatim —
 * the caller binds it to a server-side record (LobeHub user id, intended
 * return path, nonce, ttl) so the callback can validate the request didn't
 * come from elsewhere and recover the originating user.
 */
export const buildAuthorizeUrl = (params: BuildAuthorizeUrlParams): string => {
  const url = new URL(ENDPOINTS[params.domain].authorize);
  url.searchParams.set('app_id', params.appId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state', params.state);
  // Lark's authorize URL uses a SPACE-separated scope param. Note `feishu.ts`
  // SSO provider in this repo follows the same convention.
  url.searchParams.set('scope', params.scopes.join(' '));
  return url.toString();
};

// ---------------------------------------------------------------------------
// Token exchange + refresh
// ---------------------------------------------------------------------------

/**
 * Lark's token endpoint envelope. The `code: 0` field is the API-level
 * success marker — HTTP 200 alone is NOT enough, an error can still arrive
 * with HTTP 200 and `code: 99991663`. Always check `code === 0` before
 * trusting the payload.
 */
interface LarkTokenEnvelope {
  access_token?: string;
  code?: number;
  error?: string;
  error_description?: string;
  expires_in?: number;
  msg?: string;
  refresh_expires_in?: number;
  refresh_token?: string;
  scope?: string;
  token_type?: string;
}

export interface ExchangeCodeParams {
  appId: string;
  appSecret: string;
  code: string;
  domain: LarkDomain;
  redirectUri: string;
}

export interface LarkTokenResult {
  accessToken: string;
  /** Wall-clock expiry for the access token. */
  expiresAt: Date;
  refreshExpiresAt: Date;
  refreshToken: string;
  /** Scopes echoed back by Lark — parse from the space-separated `scope` string. */
  scopes: string[];
}

const parseScopes = (scope: string | undefined): string[] =>
  scope ? scope.split(/[\s,]+/).filter(Boolean) : [];

const toResult = (payload: LarkTokenEnvelope): LarkTokenResult => {
  if (!payload.access_token || !payload.refresh_token) {
    throw new Error('Lark OAuth response missing access_token or refresh_token');
  }
  const now = Date.now();
  return {
    accessToken: payload.access_token,
    expiresAt: new Date(now + (payload.expires_in ?? 7200) * 1000),
    // Lark documents 30 days for refresh tokens; the response sometimes
    // omits the field — fall back to 30 days so we never persist a row
    // with a missing expiry.
    refreshExpiresAt: new Date(now + (payload.refresh_expires_in ?? 30 * 24 * 3600) * 1000),
    refreshToken: payload.refresh_token,
    scopes: parseScopes(payload.scope),
  };
};

const postTokenRequest = async (
  domain: LarkDomain,
  body: Record<string, string>,
): Promise<LarkTokenEnvelope> => {
  const response = await fetch(ENDPOINTS[domain].token, {
    body: JSON.stringify(body),
    cache: 'no-store',
    headers: {
      'content-type': 'application/json; charset=utf-8',
    },
    method: 'POST',
  });

  // Lark wraps everything in HTTP 200 — we have to read the body to know.
  const payload = (await response.json()) as LarkTokenEnvelope;

  const hasErrorCode = typeof payload.code === 'number' && payload.code !== 0;
  if (!response.ok || hasErrorCode) {
    const reason =
      payload.error_description ?? payload.msg ?? payload.error ?? `HTTP ${response.status}`;
    throw new Error(`Lark OAuth token request failed: ${reason}`);
  }
  return payload;
};

/**
 * Exchange the authorization code returned by Lark's authorize redirect for
 * an access_token + refresh_token pair. Used once per consent.
 */
export const exchangeCode = async (params: ExchangeCodeParams): Promise<LarkTokenResult> => {
  const payload = await postTokenRequest(params.domain, {
    client_id: params.appId,
    client_secret: params.appSecret,
    code: params.code,
    grant_type: 'authorization_code',
    redirect_uri: params.redirectUri,
  });
  return toResult(payload);
};

export interface RefreshTokenParams {
  appId: string;
  appSecret: string;
  domain: LarkDomain;
  refreshToken: string;
}

/**
 * Exchange a refresh_token for a new access_token + rotated refresh_token.
 * Lark rotates the refresh token on every refresh, so the caller MUST
 * persist the new `refreshToken` (not reuse the old one).
 */
export const refreshAccessToken = async (params: RefreshTokenParams): Promise<LarkTokenResult> => {
  const payload = await postTokenRequest(params.domain, {
    client_id: params.appId,
    client_secret: params.appSecret,
    grant_type: 'refresh_token',
    refresh_token: params.refreshToken,
  });
  return toResult(payload);
};

// ---------------------------------------------------------------------------
// User info
// ---------------------------------------------------------------------------

export interface LarkUserProfile {
  avatar_url?: string;
  email?: string;
  enterprise_email?: string;
  name?: string;
  open_id?: string;
  tenant_key?: string;
  union_id?: string;
}

interface LarkUserInfoEnvelope {
  code?: number;
  data?: LarkUserProfile;
  msg?: string;
}

export interface FetchUserInfoParams {
  accessToken: string;
  domain: LarkDomain;
}

/**
 * Hit Lark's `authen/v1/user_info` endpoint to learn the user's `open_id`,
 * `union_id`, and `tenant_key`. Called once right after `exchangeCode` so we
 * can persist the binding row with denormalized identifiers — saves a
 * round-trip on every subsequent webhook fan-out.
 */
export const fetchUserInfo = async (
  params: FetchUserInfoParams,
): Promise<LarkUserProfile | null> => {
  const response = await fetch(ENDPOINTS[params.domain].userInfo, {
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
    },
  });

  if (!response.ok) return null;

  const envelope = (await response.json()) as LarkUserInfoEnvelope;
  if (typeof envelope.code === 'number' && envelope.code !== 0) return null;

  return envelope.data ?? null;
};

export type { LarkDomain };
