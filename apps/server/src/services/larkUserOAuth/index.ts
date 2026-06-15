import debug from 'debug';

import { getMessengerLarkConfig, type MessengerLarkConfig } from '@/config/messenger';
import { getServerDB } from '@/database/core/db-adaptor';
import { type DecryptedLarkUserOAuth, LarkUserOAuthModel } from '@/database/models/larkUserOAuth';
import { KeyVaultsGateKeeper } from '@/server/modules/KeyVaultsEncrypt';

import {
  exchangeCode,
  fetchUserInfo,
  type LarkDomain,
  type LarkTokenResult,
  refreshAccessToken,
} from './larkOAuth';

export { buildAuthorizeUrl, type LarkDomain } from './larkOAuth';
export { consumeOAuthState, issueOAuthState, type LarkOAuthStatePayload } from './stateStore';

const log = debug('lobe-server:lark-user-oauth:service');

/**
 * Refresh the access token when it has less than this window left. Picked
 * larger than typical request latency (~5 s p99) plus a safety margin so
 * back-to-back tool calls inside a chat turn never race against expiry.
 */
const REFRESH_LEEWAY_MS = 5 * 60 * 1000;

/**
 * Hard cap on how long we wait for an in-flight refresh from another
 * concurrent caller. Lark's token endpoint p99 is well under 5 s in
 * practice; if we cross this, something is wrong upstream and waiting
 * longer doesn't help.
 */
const REFRESH_WAIT_TIMEOUT_MS = 30 * 1000;

/**
 * Per-user refresh lock. Webhooks and tool calls can hit the same user's
 * token at the same time — without a lock we'd burn N refresh tokens for
 * one rotation (only one would actually win the DB write; the rest would
 * race and fail). This Map gives every (userId, tenantKey) one inflight
 * refresh and lets every other caller `await` it.
 */
const refreshInflight = new Map<string, Promise<DecryptedLarkUserOAuth>>();

const lockKey = (userId: string, tenantKey: string): string => `${userId}::${tenantKey}`;

/**
 * Sentinel thrown when the user must run the OAuth flow again (no row exists,
 * refresh_token is past `refreshExpiresAt`, or the scopes the caller needs
 * aren't on the row). Caught by the tool-runtime adapter and converted into
 * a `needs_authorization` tool result with the consent URL.
 */
export class LarkUserOAuthAuthorizationRequiredError extends Error {
  constructor(
    public readonly userId: string,
    /** Lark scopes that triggered the requirement — superset of currently granted. */
    public readonly requestedScopes: string[],
    /** True when the row simply doesn't exist; false when it exists but is expired / under-scoped. */
    public readonly reason: 'missing' | 'expired' | 'under_scoped',
    message?: string,
  ) {
    super(
      message ?? `Lark user OAuth required (reason=${reason}, scopes=${requestedScopes.join(',')})`,
    );
    this.name = 'LarkUserOAuthAuthorizationRequiredError';
  }
}

/**
 * Compute the union of an existing scope list and a freshly required set.
 * Order-preserving (existing first, new appended) so logs are stable.
 */
export const unionScopes = (existing: string[], next: string[]): string[] => {
  const seen = new Set(existing);
  const merged = [...existing];
  for (const scope of next) {
    if (!seen.has(scope)) {
      merged.push(scope);
      seen.add(scope);
    }
  }
  return merged;
};

interface ServiceConstructorOptions {
  /**
   * Lark domain — 'lark' (international) by default, 'feishu' for China.
   * Pulled from `LARK_DOMAIN` env at the route layer; the service stays
   * pure so tests can flip this without env wrangling.
   */
  domain?: LarkDomain;
}

export class LarkUserOAuthService {
  private readonly domain: LarkDomain;

  constructor(options: ServiceConstructorOptions = {}) {
    this.domain = options.domain ?? 'lark';
  }

  /**
   * Look up the row + its current scopes, no refresh logic. Used by the
   * authorize-URL builder to compute `union(existing, required)` and by
   * the Settings UI to render the disconnect card.
   */
  async getBinding(userId: string, tenantKey = ''): Promise<DecryptedLarkUserOAuth | null> {
    const db = await getServerDB();
    const gateKeeper = await KeyVaultsGateKeeper.initWithEnvKey().catch(() => undefined);
    return LarkUserOAuthModel.findByUser(db, userId, tenantKey, gateKeeper);
  }

  /**
   * Resolve a known-good access token for the user, ready to hand to
   * lark-mcp via `-u <token>`. Throws `LarkUserOAuthAuthorizationRequiredError`
   * when re-consent is needed; the caller is responsible for turning that
   * into a `needs_authorization` tool result.
   *
   * Concurrency: only one refresh per (userId, tenantKey) is in flight at a
   * time. Other callers `await` the inflight promise instead of issuing
   * their own refresh — Lark rotates refresh tokens, so two parallel
   * refreshes guarantee one of them ends up with a stale token.
   */
  async getValidAccessToken(
    userId: string,
    requiredScopes: string[],
    tenantKey = '',
  ): Promise<{ accessToken: string; binding: DecryptedLarkUserOAuth }> {
    const binding = await this.getBinding(userId, tenantKey);
    if (!binding) {
      throw new LarkUserOAuthAuthorizationRequiredError(userId, requiredScopes, 'missing');
    }

    const missingScopes = requiredScopes.filter((scope) => !binding.scopes.includes(scope));
    if (missingScopes.length > 0) {
      throw new LarkUserOAuthAuthorizationRequiredError(
        userId,
        unionScopes(binding.scopes, requiredScopes),
        'under_scoped',
      );
    }

    const now = Date.now();
    const needsRefresh = binding.expiresAt.getTime() - now < REFRESH_LEEWAY_MS;
    if (!needsRefresh) {
      return { accessToken: binding.credentials.accessToken, binding };
    }

    if (binding.refreshExpiresAt.getTime() < now) {
      throw new LarkUserOAuthAuthorizationRequiredError(
        userId,
        unionScopes(binding.scopes, requiredScopes),
        'expired',
      );
    }

    const refreshed = await this.refreshWithLock(binding);
    return { accessToken: refreshed.credentials.accessToken, binding: refreshed };
  }

  /**
   * Mint the access_token + refresh_token after a successful consent. Also
   * fetches the user profile so the row carries denormalized `open_id` /
   * `union_id` / `tenant_key`. Returns the persisted decrypted row.
   *
   * `scopesGranted` is the union of (existing on file) + (granted this
   * round). The caller computes the union from the state payload + the
   * Lark token response so the model's `upsert` can do a simple overwrite.
   */
  async completeConsent(args: {
    code: string;
    redirectUri: string;
    scopesGranted: string[];
    userId: string;
  }): Promise<{ binding: DecryptedLarkUserOAuth; profile: ReturnType<typeof Object> | null }> {
    const appCfg = await this.requireAppConfig();
    const token = await exchangeCode({
      appId: appCfg.appId,
      appSecret: appCfg.appSecret,
      code: args.code,
      domain: this.domain,
      redirectUri: args.redirectUri,
    });
    const profile = await fetchUserInfo({
      accessToken: token.accessToken,
      domain: this.domain,
    });
    const binding = await this.persistToken(args.userId, token, args.scopesGranted, profile);
    return { binding, profile };
  }

  /**
   * Revoke + delete the binding. Lark has no documented `auth.revoke` for
   * user tokens (the `passport/v1/logout` flow logs the user out everywhere,
   * not what we want), so we just drop the row. The stored tokens become
   * orphans on Lark's side; they'll naturally expire within 2 h.
   */
  async disconnect(userId: string, tenantKey = ''): Promise<void> {
    const db = await getServerDB();
    await LarkUserOAuthModel.deleteByUser(db, userId, tenantKey);
    log('disconnect: removed binding userId=%s tenantKey=%s', userId, tenantKey);
  }

  // ----- private -----

  private async requireAppConfig(): Promise<MessengerLarkConfig> {
    const config = await getMessengerLarkConfig();
    if (!config) {
      throw new Error(
        'Lark App credentials not configured. Seed the system_bot_providers row for platform=lark first.',
      );
    }
    return config;
  }

  private async refreshWithLock(current: DecryptedLarkUserOAuth): Promise<DecryptedLarkUserOAuth> {
    const key = lockKey(current.userId, current.tenantKey);
    const existing = refreshInflight.get(key);
    if (existing) {
      // Cap the wait so a hung Lark endpoint can't pin every caller forever.
      // Promise.race resolves with the first to settle; if the timeout wins
      // we treat the inflight as stuck and fall through to issuing a new one.
      const winner = await Promise.race([
        existing.then((value) => ({ kind: 'value' as const, value })),
        new Promise<{ kind: 'timeout' }>((resolve) =>
          setTimeout(() => resolve({ kind: 'timeout' }), REFRESH_WAIT_TIMEOUT_MS),
        ),
      ]);
      if (winner.kind === 'value') return winner.value;
      log('refreshWithLock: inflight refresh timed out for key=%s, retrying', key);
    }

    const inflight = (async () => {
      const appCfg = await this.requireAppConfig();
      try {
        const result = await refreshAccessToken({
          appId: appCfg.appId,
          appSecret: appCfg.appSecret,
          domain: this.domain,
          refreshToken: current.credentials.refreshToken,
        });
        // Refresh returns the granted scope set — Lark sometimes echoes
        // a subset when the admin revoked something. Union with the
        // existing list so we don't accidentally narrow.
        const scopes = unionScopes(current.scopes, result.scopes);
        return this.persistRotatedToken(current, result, scopes);
      } catch (err) {
        log('refreshWithLock: refresh failed for key=%s err=%O', key, err);
        throw err;
      }
    })();
    refreshInflight.set(key, inflight);
    try {
      return await inflight;
    } finally {
      // Always evict so the next refresh starts clean — leftover rejected
      // promises in the map would poison every subsequent caller.
      refreshInflight.delete(key);
    }
  }

  private async persistToken(
    userId: string,
    token: LarkTokenResult,
    scopes: string[],
    profile: { open_id?: string; tenant_key?: string; union_id?: string } | null,
  ): Promise<DecryptedLarkUserOAuth> {
    const db = await getServerDB();
    const gateKeeper = await KeyVaultsGateKeeper.initWithEnvKey().catch(() => undefined);
    const openId = profile?.open_id;
    if (!openId) {
      throw new Error('Lark user_info response missing open_id; cannot persist binding');
    }
    await LarkUserOAuthModel.upsert(
      db,
      {
        credentials: {
          accessToken: token.accessToken,
          refreshToken: token.refreshToken,
        },
        expiresAt: token.expiresAt,
        openId,
        refreshExpiresAt: token.refreshExpiresAt,
        scopes,
        tenantKey: profile?.tenant_key ?? '',
        unionId: profile?.union_id ?? null,
        userId,
      },
      gateKeeper,
    );

    const refreshed = await LarkUserOAuthModel.findByUser(
      db,
      userId,
      profile?.tenant_key ?? '',
      gateKeeper,
    );
    if (!refreshed) {
      throw new Error('Failed to read back the just-written Lark OAuth binding');
    }
    return refreshed;
  }

  private async persistRotatedToken(
    current: DecryptedLarkUserOAuth,
    token: LarkTokenResult,
    scopes: string[],
  ): Promise<DecryptedLarkUserOAuth> {
    const db = await getServerDB();
    const gateKeeper = await KeyVaultsGateKeeper.initWithEnvKey().catch(() => undefined);
    await LarkUserOAuthModel.updateRotatedToken(
      db,
      current.id,
      {
        credentials: {
          accessToken: token.accessToken,
          refreshToken: token.refreshToken,
        },
        expiresAt: token.expiresAt,
        refreshExpiresAt: token.refreshExpiresAt,
        scopes,
      },
      gateKeeper,
    );
    // Read back through the model so the caller gets a fully decrypted row
    // with fresh timestamps. The (userId, tenantKey) unique index is the
    // cheapest path; no findById on the model today.
    const row = await LarkUserOAuthModel.findByUser(
      db,
      current.userId,
      current.tenantKey,
      gateKeeper,
    );
    if (!row) {
      throw new Error('Failed to read back the just-rotated Lark OAuth binding');
    }
    return row;
  }
}
