import { and, eq, type SQL } from 'drizzle-orm';

import type { LarkUserOAuthItem, NewLarkUserOAuth } from '../schemas';
import { larkUserOAuth } from '../schemas';
import type { LobeChatDatabase } from '../type';

interface GateKeeper {
  decrypt: (ciphertext: string) => Promise<{ plaintext: string }>;
  encrypt: (plaintext: string) => Promise<string>;
}

/**
 * Plaintext shape of `credentials` after decryption. Kept narrow on purpose —
 * the OAuth callback writes exactly these two tokens, the lark-mcp adapter
 * reads them, nothing else lives here.
 */
export interface LarkUserOAuthCredentials {
  accessToken: string;
  refreshToken: string;
}

/**
 * `LarkUserOAuthItem` with `credentials` already decrypted. The model returns
 * this from every read so call sites don't juggle the gatekeeper themselves.
 */
export interface DecryptedLarkUserOAuth extends Omit<LarkUserOAuthItem, 'credentials'> {
  credentials: LarkUserOAuthCredentials;
}

interface UpsertParams {
  /** Plaintext credentials JSON; the model encrypts before writing. */
  credentials: LarkUserOAuthCredentials;
  expiresAt: Date;
  openId: string;
  refreshExpiresAt: Date;
  scopes: string[];
  tenantKey?: string;
  unionId?: string | null;
  userId: string;
}

interface RotatedTokenParams {
  /** New plaintext credentials JSON; the model encrypts before writing. */
  credentials: LarkUserOAuthCredentials;
  expiresAt: Date;
  refreshExpiresAt: Date;
  /**
   * Union of scopes after the rotation. Lark's refresh response echoes the
   * scope string, so callers pass that in here and we overwrite atomically.
   * Never narrows — see schema comment on `scopes`.
   */
  scopes: string[];
}

/**
 * CRUD for `lark_user_oauth`. Server-side only — every call site (OAuth
 * callback, lark-mcp adapter, settings disconnect button) runs with a
 * resolved `userId`, so the model exposes static methods rather than
 * a user-scoped instance.
 */
export class LarkUserOAuthModel {
  // --------------- Lookup ---------------

  static findByUser = async (
    db: LobeChatDatabase,
    userId: string,
    tenantKey: string = '',
    gateKeeper?: GateKeeper,
  ): Promise<DecryptedLarkUserOAuth | null> => {
    const conditions: SQL[] = [
      eq(larkUserOAuth.userId, userId),
      eq(larkUserOAuth.tenantKey, tenantKey),
    ];

    const [result] = await db
      .select()
      .from(larkUserOAuth)
      .where(and(...conditions))
      .limit(1);

    if (!result) return null;
    return decryptRow(result, gateKeeper);
  };

  static findByOpenId = async (
    db: LobeChatDatabase,
    openId: string,
    tenantKey: string = '',
    gateKeeper?: GateKeeper,
  ): Promise<DecryptedLarkUserOAuth | null> => {
    const [result] = await db
      .select()
      .from(larkUserOAuth)
      .where(and(eq(larkUserOAuth.openId, openId), eq(larkUserOAuth.tenantKey, tenantKey)))
      .limit(1);

    if (!result) return null;
    return decryptRow(result, gateKeeper);
  };

  // --------------- Mutation ---------------

  /**
   * Insert or update by `(userId, tenantKey)`. Re-consent overwrites
   * credentials / expiry / scopes but keeps `id` and `createdAt`. The scope
   * array is REPLACED, not unioned, here — the OAuth callback computes the
   * union upstream (existing scopes ∪ newly granted) and passes the final
   * list. Doing the union at the model layer would race with concurrent
   * step-ups for the same user.
   */
  static upsert = async (
    db: LobeChatDatabase,
    params: UpsertParams,
    gateKeeper?: GateKeeper,
  ): Promise<LarkUserOAuthItem> => {
    const credentialsCipher = await encryptCredentials(params.credentials, gateKeeper);

    const insertValue: NewLarkUserOAuth = {
      credentials: credentialsCipher,
      expiresAt: params.expiresAt,
      openId: params.openId,
      refreshExpiresAt: params.refreshExpiresAt,
      scopes: params.scopes,
      tenantKey: params.tenantKey ?? '',
      unionId: params.unionId ?? null,
      userId: params.userId,
    };

    const [result] = await db
      .insert(larkUserOAuth)
      .values(insertValue)
      .onConflictDoUpdate({
        set: {
          credentials: insertValue.credentials,
          expiresAt: insertValue.expiresAt,
          openId: insertValue.openId,
          refreshExpiresAt: insertValue.refreshExpiresAt,
          scopes: insertValue.scopes,
          unionId: insertValue.unionId,
          updatedAt: new Date(),
        },
        target: [larkUserOAuth.userId, larkUserOAuth.tenantKey],
      })
      .returning();
    return result;
  };

  /**
   * Atomic write after a successful `refresh_token` exchange. The refresh
   * response carries a new access_token + a (rotated) refresh_token + the
   * granted-scope string — all three land in one round-trip so a rotation
   * never leaves the row torn (e.g. fresh access with stale refresh).
   */
  static updateRotatedToken = async (
    db: LobeChatDatabase,
    id: string,
    params: RotatedTokenParams,
    gateKeeper?: GateKeeper,
  ): Promise<LarkUserOAuthItem | undefined> => {
    const credentialsCipher = await encryptCredentials(params.credentials, gateKeeper);

    const [updated] = await db
      .update(larkUserOAuth)
      .set({
        credentials: credentialsCipher,
        expiresAt: params.expiresAt,
        refreshExpiresAt: params.refreshExpiresAt,
        scopes: params.scopes,
        updatedAt: new Date(),
      })
      .where(eq(larkUserOAuth.id, id))
      .returning();
    return updated;
  };

  static deleteByUser = async (
    db: LobeChatDatabase,
    userId: string,
    tenantKey: string = '',
  ): Promise<void> => {
    await db
      .delete(larkUserOAuth)
      .where(and(eq(larkUserOAuth.userId, userId), eq(larkUserOAuth.tenantKey, tenantKey)));
  };
}

// --------------- Private helpers ---------------

async function encryptCredentials(
  credentials: LarkUserOAuthCredentials,
  gateKeeper?: GateKeeper,
): Promise<string> {
  const json = JSON.stringify(credentials);
  if (!gateKeeper) return json;
  return gateKeeper.encrypt(json);
}

async function decryptRow(
  row: LarkUserOAuthItem,
  gateKeeper?: GateKeeper,
): Promise<DecryptedLarkUserOAuth> {
  if (!row.credentials) {
    return { ...row, credentials: { accessToken: '', refreshToken: '' } };
  }

  try {
    const credentials = gateKeeper
      ? JSON.parse((await gateKeeper.decrypt(row.credentials)).plaintext)
      : JSON.parse(row.credentials);
    return { ...row, credentials };
  } catch {
    return { ...row, credentials: { accessToken: '', refreshToken: '' } };
  }
}
