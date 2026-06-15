// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getTestDB } from '../../core/getTestDB';
import { larkUserOAuth, users } from '../../schemas';
import type { LobeChatDatabase } from '../../type';
import { LarkUserOAuthModel } from '../larkUserOAuth';

const serverDB: LobeChatDatabase = await getTestDB();

const userA = 'lark-oauth-user-a';
const userB = 'lark-oauth-user-b';

const baseCredentials = { accessToken: 'u-access-a', refreshToken: 'u-refresh-a' };
const now = () => new Date();
const inHours = (h: number) => new Date(Date.now() + h * 3_600_000);

beforeEach(async () => {
  await serverDB.delete(users);
  await serverDB.insert(users).values([{ id: userA }, { id: userB }]);
});

afterEach(async () => {
  await serverDB.delete(larkUserOAuth);
  await serverDB.delete(users);
});

describe('LarkUserOAuthModel', () => {
  describe('upsert', () => {
    it('inserts a fresh row when the user has no Lark binding yet', async () => {
      const row = await LarkUserOAuthModel.upsert(serverDB, {
        credentials: baseCredentials,
        expiresAt: inHours(2),
        openId: 'ou_alice',
        refreshExpiresAt: inHours(24 * 30),
        scopes: ['im:message:readonly'],
        userId: userA,
      });

      expect(row.userId).toBe(userA);
      expect(row.openId).toBe('ou_alice');
      expect(row.tenantKey).toBe('');
      expect(row.scopes).toEqual(['im:message:readonly']);
    });

    it('overwrites credentials + scopes when the same (userId, tenantKey) re-consents', async () => {
      await LarkUserOAuthModel.upsert(serverDB, {
        credentials: baseCredentials,
        expiresAt: inHours(2),
        openId: 'ou_alice',
        refreshExpiresAt: inHours(24 * 30),
        scopes: ['im:message:readonly'],
        userId: userA,
      });

      const grew = await LarkUserOAuthModel.upsert(serverDB, {
        credentials: { accessToken: 'u-access-b', refreshToken: 'u-refresh-b' },
        expiresAt: inHours(2),
        openId: 'ou_alice',
        refreshExpiresAt: inHours(24 * 30),
        scopes: ['im:message:readonly', 'docx:document'],
        userId: userA,
      });

      // findByUser returns the merged row with decrypted credentials.
      const found = await LarkUserOAuthModel.findByUser(serverDB, userA);
      expect(found?.id).toBe(grew.id);
      expect(found?.scopes).toEqual(['im:message:readonly', 'docx:document']);
      expect(found?.credentials.accessToken).toBe('u-access-b');
    });

    it('keeps separate rows for the same user across distinct tenants', async () => {
      const acme = await LarkUserOAuthModel.upsert(serverDB, {
        credentials: baseCredentials,
        expiresAt: inHours(2),
        openId: 'ou_alice',
        refreshExpiresAt: inHours(24 * 30),
        scopes: ['im:message:readonly'],
        tenantKey: 'T_ACME',
        userId: userA,
      });
      const beta = await LarkUserOAuthModel.upsert(serverDB, {
        credentials: baseCredentials,
        expiresAt: inHours(2),
        openId: 'ou_alice_other',
        refreshExpiresAt: inHours(24 * 30),
        scopes: ['im:message:readonly'],
        tenantKey: 'T_BETA',
        userId: userA,
      });

      expect(acme.id).not.toBe(beta.id);
    });
  });

  describe('findByUser', () => {
    it('returns null when no binding exists', async () => {
      const result = await LarkUserOAuthModel.findByUser(serverDB, userA);
      expect(result).toBeNull();
    });

    it("isolates lookups by user — userA never sees userB's row", async () => {
      await LarkUserOAuthModel.upsert(serverDB, {
        credentials: baseCredentials,
        expiresAt: inHours(2),
        openId: 'ou_bob',
        refreshExpiresAt: inHours(24 * 30),
        scopes: ['im:message:readonly'],
        userId: userB,
      });

      const aResult = await LarkUserOAuthModel.findByUser(serverDB, userA);
      expect(aResult).toBeNull();

      const bResult = await LarkUserOAuthModel.findByUser(serverDB, userB);
      expect(bResult?.openId).toBe('ou_bob');
    });
  });

  describe('findByOpenId', () => {
    it('routes an inbound webhook back to the right binding via open_id', async () => {
      await LarkUserOAuthModel.upsert(serverDB, {
        credentials: baseCredentials,
        expiresAt: inHours(2),
        openId: 'ou_alice',
        refreshExpiresAt: inHours(24 * 30),
        scopes: ['im:message:readonly'],
        userId: userA,
      });

      const found = await LarkUserOAuthModel.findByOpenId(serverDB, 'ou_alice');
      expect(found?.userId).toBe(userA);
    });
  });

  describe('updateRotatedToken', () => {
    it('writes the new access/refresh token + scope echo atomically', async () => {
      const row = await LarkUserOAuthModel.upsert(serverDB, {
        credentials: baseCredentials,
        expiresAt: inHours(2),
        openId: 'ou_alice',
        refreshExpiresAt: inHours(24 * 30),
        scopes: ['im:message:readonly'],
        userId: userA,
      });

      const rotated = await LarkUserOAuthModel.updateRotatedToken(serverDB, row.id, {
        credentials: { accessToken: 'u-access-rot', refreshToken: 'u-refresh-rot' },
        expiresAt: inHours(2),
        refreshExpiresAt: inHours(24 * 30),
        scopes: ['im:message:readonly'],
      });

      expect(rotated).toBeDefined();
      const found = await LarkUserOAuthModel.findByUser(serverDB, userA);
      expect(found?.credentials.accessToken).toBe('u-access-rot');
      expect(found?.credentials.refreshToken).toBe('u-refresh-rot');
    });
  });

  describe('deleteByUser', () => {
    it('removes the binding so the next tool call needs a full consent again', async () => {
      await LarkUserOAuthModel.upsert(serverDB, {
        credentials: baseCredentials,
        expiresAt: inHours(2),
        openId: 'ou_alice',
        refreshExpiresAt: inHours(24 * 30),
        scopes: ['im:message:readonly'],
        userId: userA,
      });

      await LarkUserOAuthModel.deleteByUser(serverDB, userA);

      const found = await LarkUserOAuthModel.findByUser(serverDB, userA);
      expect(found).toBeNull();
    });
  });

  describe('encryption', () => {
    it('round-trips credentials through a stub GateKeeper', async () => {
      const stubGateKeeper = {
        decrypt: async (ciphertext: string) => ({
          plaintext: Buffer.from(ciphertext, 'base64').toString('utf8'),
        }),
        encrypt: async (plaintext: string) => Buffer.from(plaintext, 'utf8').toString('base64'),
      };

      await LarkUserOAuthModel.upsert(
        serverDB,
        {
          credentials: { accessToken: 'u-secret-1', refreshToken: 'u-secret-2' },
          expiresAt: inHours(2),
          openId: 'ou_alice',
          refreshExpiresAt: inHours(24 * 30),
          scopes: ['im:message:readonly'],
          userId: userA,
        },
        stubGateKeeper,
      );

      // Raw row holds ciphertext, not plaintext.
      const [raw] = await serverDB.select().from(larkUserOAuth);
      expect(raw.credentials).not.toContain('u-secret-1');
      expect(raw.credentials).not.toContain('u-secret-2');

      const found = await LarkUserOAuthModel.findByUser(serverDB, userA, '', stubGateKeeper);
      expect(found?.credentials.accessToken).toBe('u-secret-1');
      expect(found?.credentials.refreshToken).toBe('u-secret-2');
    });
  });
});
