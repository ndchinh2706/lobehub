import { index, pgTable, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { createInsertSchema } from 'drizzle-zod';

import { timestamps, timestamptz, varchar255 } from './_helpers';
import { users } from './user';

/**
 * Per-user Lark OAuth credential vault. Stores the `user_access_token` /
 * `refresh_token` pair we obtain from the consent callback at
 * `/api/auth/lark/callback`, plus the union of scopes the user has granted so
 * far so the runtime can decide ahead of every tool dispatch whether to spawn
 * lark-mcp or surface a step-up consent URL.
 *
 * Distinct from `messenger_account_links` (which only maps Lark `open_id` ↔
 * LobeHub user for the bot DM channel) and from `system_bot_providers` (which
 * holds the App-level `app_id` / `app_secret` operating the bot itself). Both
 * of those tables stay agnostic of user-identity API calls; this table is
 * specifically the user-acting-as-themselves capability.
 *
 * `credentials` is AES-GCM encrypted JSON via `KeyVaultsGateKeeper` — same
 * gatekeeper as `messenger_installations` / `system_bot_providers`. The
 * plaintext shape is:
 *
 *   { accessToken: string; refreshToken: string }
 *
 * Lark TTLs (current as of 2026-06): user_access_token = 2 h,
 * refresh_token = 30 d. We refresh proactively at `expiresAt - 5 min` (or on
 * Lark 99991668 / 99991663) inside a per-user in-process lock, and update the
 * row atomically because Lark rotates the refresh token on every refresh.
 */
export const larkUserOAuth = pgTable(
  'lark_user_oauth',
  {
    id: uuid('id').primaryKey().defaultRandom(),

    userId: text('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),

    /**
     * Lark `open_id` (`ou_xxx`) — opaque per-app user identifier. Denormalized
     * from `messenger_account_links` for cheap reverse lookups (e.g. mapping
     * an inbound webhook back to the LobeHub user holding this token).
     */
    openId: varchar255('open_id').notNull(),

    /**
     * Lark `union_id` (`on_xxx`) — opaque per-tenant user identifier, stable
     * across apps under the same tenant. Optional because the
     * `authen/v1/user_info` payload sometimes omits it for guest accounts.
     */
    unionId: varchar255('union_id'),

    /**
     * Lark `tenant_key` — empty string `''` for solo Lark accounts. Together
     * with `userId` this is the binding's unique key: a single LobeHub user
     * may link Lark identities under multiple tenants, but only one per
     * tenant. Matches the `tenant_id` shape on `messenger_account_links` so
     * cross-table joins on `(userId, tenantKey)` line up.
     */
    tenantKey: varchar255('tenant_key').notNull().default(''),

    /**
     * AES-GCM encrypted JSON `{ accessToken, refreshToken }`. Plaintext access
     * tokens never leave this row — the lark-mcp adapter decrypts just-in-time
     * before spawning the child process and discards immediately.
     */
    credentials: text('credentials').notNull(),

    /** Wall-clock expiry of the access token. We refresh 5 min before. */
    expiresAt: timestamptz('expires_at').notNull(),

    /**
     * Wall-clock expiry of the refresh token (30 d by default). After this
     * point the row is read-only — any tool call must full-re-consent via
     * `/api/auth/lark/authorize`.
     */
    refreshExpiresAt: timestamptz('refresh_expires_at').notNull(),

    /**
     * Granted Lark OAuth scopes (e.g. `im:message:readonly`,
     * `docx:document`). Union of every step-up grant — never shrinks unless
     * the user explicitly disconnects (which deletes the row). The step-up
     * adapter requests `union(scopes, required_for_call)` on the next
     * consent so prior grants are preserved through the refresh.
     */
    scopes: text('scopes').array().notNull().default([]),

    ...timestamps,
  },
  (t) => [
    // One Lark identity per (userId, tenantKey). Lift this only when we
    // support a user linking multiple Lark accounts under the same tenant
    // (no current use case).
    uniqueIndex('lark_user_oauth_user_tenant_unique').on(t.userId, t.tenantKey),
    // Reverse lookup by open_id for inbound webhook fan-out.
    index('lark_user_oauth_open_id_idx').on(t.openId),
  ],
);

export const insertLarkUserOAuthSchema = createInsertSchema(larkUserOAuth);

export type NewLarkUserOAuth = typeof larkUserOAuth.$inferInsert;
export type LarkUserOAuthItem = typeof larkUserOAuth.$inferSelect;
