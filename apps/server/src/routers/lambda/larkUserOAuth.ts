import { z } from 'zod';

import { getMessengerLarkConfig } from '@/config/messenger';
import { appEnv } from '@/envs/app';
import { authedProcedure, router } from '@/libs/trpc/lambda';
import { getLarkMcpService } from '@/server/services/larkMcp';
import {
  LarkUserOAuthAuthorizationRequiredError,
  LarkUserOAuthService,
  unionScopes,
} from '@/server/services/larkUserOAuth';
import { buildAuthorizeUrl, type LarkDomain } from '@/server/services/larkUserOAuth/larkOAuth';
import {
  allowedToolsForGrantedScopes,
  KNOWN_LARK_MCP_TOOLS,
  missingScopesForTool,
} from '@/server/services/larkUserOAuth/scopeCatalog';
import { issueOAuthState } from '@/server/services/larkUserOAuth/stateStore';

/**
 * Resolve the Lark domain from env. Defaults to international (`lark`); set
 * `LARK_DOMAIN=feishu` to point the OAuth flow at the China domain.
 */
const resolveDomain = (): LarkDomain => (process.env.LARK_DOMAIN === 'feishu' ? 'feishu' : 'lark');

const resolveCallbackUrl = (): string => {
  const base = (appEnv.APP_URL || '').replace(/\/+$/, '');
  return `${base}/api/auth/lark/callback`;
};

/**
 * Status snapshot returned to the SkillStore UI. Mirrors
 * `lobehubSkillStore`'s `LobehubSkillServer` shape so the rendering code
 * upstream can reuse the same components with minimal branching.
 */
export interface LarkOAuthStatusSnapshot {
  /** Empty when not connected; populated from token + catalog otherwise. */
  allowedTools: string[];
  /**
   * Whether the current binding satisfies every catalog scope (`true` when
   * the user front-loaded the full grant; `false` is the normal step-up
   * state).
   */
  hasFullGrant: boolean;
  /** True when a binding row exists and its refresh token isn't past TTL. */
  isConnected: boolean;
  /** The user's Lark `open_id`, surfaced as a badge in the connected card. */
  openId?: string;
  /** Granted scopes, for the "Permissions granted" list in the detail view. */
  scopes: string[];
  /** Wall-clock ISO of the access-token expiry — useful for the disconnect card. */
  tokenExpiresAt?: string;
}

export const larkUserOAuthRouter = router({
  /**
   * Snapshot the user's current Lark binding for the Settings + SkillStore UI.
   * Returns `isConnected: false` when no row exists. Doesn't trigger a token
   * refresh — the SkillStore card just needs to know "connected or not".
   */
  getStatus: authedProcedure.query(async ({ ctx }): Promise<LarkOAuthStatusSnapshot> => {
    const service = new LarkUserOAuthService({ domain: resolveDomain() });
    const binding = await service.getBinding(ctx.userId);
    if (!binding) {
      return { allowedTools: [], hasFullGrant: false, isConnected: false, scopes: [] };
    }

    const now = Date.now();
    const refreshExpired = binding.refreshExpiresAt.getTime() < now;
    const allowedTools = allowedToolsForGrantedScopes(binding.scopes);

    return {
      allowedTools,
      hasFullGrant: allowedTools.length === KNOWN_LARK_MCP_TOOLS.length,
      isConnected: !refreshExpired,
      openId: binding.openId,
      scopes: binding.scopes,
      tokenExpiresAt: binding.expiresAt.toISOString(),
    };
  }),

  /**
   * Build a fresh authorize URL — used by the SkillStore "Connect" button so
   * the popup can `window.open(url)` directly. The URL bakes in the scope
   * union the caller wants (typically the full catalog when invoked from a
   * "Connect All" flow) plus a CSRF state bound to the LobeHub user.
   */
  getAuthorizeUrl: authedProcedure
    .input(
      z.object({
        /**
         * Scopes the caller wants this consent to add (on top of whatever the
         * user already granted). Empty array means "the full catalog" — used
         * by the SkillStore "Connect" button on first install.
         */
        scopes: z.array(z.string()).default([]),
        /** Path inside LobeHub to return to after success. Must be relative. */
        returnTo: z.string().default('/'),
      }),
    )
    .mutation(async ({ ctx, input }): Promise<{ authorizeUrl: string }> => {
      const appCfg = await getMessengerLarkConfig();
      if (!appCfg) {
        throw new Error(
          'Lark App credentials are not configured. Seed system_bot_providers for platform=lark.',
        );
      }
      const domain = resolveDomain();
      const service = new LarkUserOAuthService({ domain });
      const existing = await service.getBinding(ctx.userId);

      // No explicit scopes from the caller → assume "everything in the catalog"
      // so the "Connect" button kicks off a single front-load consent.
      const requested = input.scopes.length === 0 ? catalogFullScopeSet() : input.scopes;
      const requestedUnion = unionScopes(existing?.scopes ?? [], requested);

      const state = await issueOAuthState({
        lobeUserId: ctx.userId,
        requestedScopes: requestedUnion,
        returnTo: input.returnTo,
      });

      return {
        authorizeUrl: buildAuthorizeUrl({
          appId: appCfg.appId,
          domain,
          redirectUri: resolveCallbackUrl(),
          scopes: requestedUnion,
          state,
        }),
      };
    }),

  /**
   * Drop the row and tear down the live lark-mcp child process (if any).
   * Idempotent — calling disconnect on a never-connected user is a no-op.
   */
  disconnect: authedProcedure.mutation(async ({ ctx }) => {
    const service = new LarkUserOAuthService({ domain: resolveDomain() });
    await service.disconnect(ctx.userId);
    await getLarkMcpService().dispose(ctx.userId);
    return { success: true as const };
  }),

  /**
   * Probe whether a single lark-mcp tool would be callable right now without
   * triggering consent. The SkillStore detail view uses this to render a
   * "Need consent" badge per tool category. Returns the missing scopes so
   * the badge can deep-link straight to a scoped consent URL.
   */
  checkToolAvailability: authedProcedure
    .input(z.object({ tool: z.string() }))
    .query(async ({ ctx, input }): Promise<{ available: boolean; missingScopes: string[] }> => {
      const service = new LarkUserOAuthService({ domain: resolveDomain() });
      const binding = await service.getBinding(ctx.userId);
      const granted = binding?.scopes ?? [];
      const missing = missingScopesForTool(input.tool, granted);
      if (missing === null) {
        // Unknown tool — treat as unavailable + no recoverable consent (caller
        // surfaces this as "tool not supported by this LobeHub install").
        return { available: false, missingScopes: [] };
      }
      return { available: missing.length === 0, missingScopes: missing };
    }),

  /**
   * Server-side tool dispatch. Agent runtime → this mutation → LarkMcpService.
   * Catches `LarkUserOAuthAuthorizationRequiredError` and converts it into a
   * structured result the model can read as a `needs_authorization` signal
   * (the AI then surfaces the URL to the user inline).
   */
  callTool: authedProcedure
    .input(
      z.object({
        arguments: z.record(z.string(), z.unknown()).default({}),
        tool: z.string(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const domain = resolveDomain();
      try {
        const result = await getLarkMcpService().callTool({
          arguments: input.arguments,
          tool: input.tool,
          userId: ctx.userId,
        });
        return { result, success: true as const };
      } catch (err) {
        if (err instanceof LarkUserOAuthAuthorizationRequiredError) {
          // Build a fresh authorize URL pre-populated with the union of
          // existing + required scopes. The model reads this and replies
          // with the link inline so the user can click straight from chat.
          const service = new LarkUserOAuthService({ domain });
          const existing = await service.getBinding(ctx.userId);
          const appCfg = await getMessengerLarkConfig();
          if (!appCfg) {
            return {
              error: {
                message:
                  'Lark App credentials are not configured. Ask the LobeHub admin to seed system_bot_providers for platform=lark.',
                reason: 'not_configured' as const,
                type: 'needs_authorization' as const,
              },
              success: false as const,
            };
          }
          const state = await issueOAuthState({
            lobeUserId: ctx.userId,
            requestedScopes: err.requestedScopes,
            returnTo: '/',
          });
          return {
            error: {
              authorizeUrl: buildAuthorizeUrl({
                appId: appCfg.appId,
                domain,
                redirectUri: resolveCallbackUrl(),
                scopes: err.requestedScopes,
                state,
              }),
              grantedScopes: existing?.scopes ?? [],
              message: err.message,
              reason: err.reason,
              requestedScopes: err.requestedScopes,
              type: 'needs_authorization' as const,
            },
            success: false as const,
          };
        }
        throw err;
      }
    }),
});

const catalogFullScopeSet = (): string[] => {
  const set = new Set<string>();
  for (const tool of KNOWN_LARK_MCP_TOOLS) {
    const required = missingScopesForTool(tool, []);
    if (required) for (const s of required) set.add(s);
  }
  return Array.from(set);
};

export type LarkUserOAuthRouter = typeof larkUserOAuthRouter;
