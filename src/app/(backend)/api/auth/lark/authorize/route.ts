import debug from 'debug';
import { type NextRequest, NextResponse } from 'next/server';

import { auth } from '@/auth';
import { getMessengerLarkConfig } from '@/config/messenger';
import { appEnv } from '@/envs/app';
import { LarkUserOAuthService } from '@/server/services/larkUserOAuth';
import { buildAuthorizeUrl, type LarkDomain } from '@/server/services/larkUserOAuth/larkOAuth';
import { issueOAuthState } from '@/server/services/larkUserOAuth/stateStore';

const log = debug('lobe-server:lark-user-oauth:authorize');

/**
 * Resolve the Lark domain from env. Defaults to international (`lark`); set
 * `LARK_DOMAIN=feishu` to point the OAuth flow at the China domain.
 */
const resolveDomain = (): LarkDomain => (process.env.LARK_DOMAIN === 'feishu' ? 'feishu' : 'lark');

/**
 * Resolve the callback URL the consent screen sends the user back to. Must
 * match the URL registered on the Lark App's "Redirect URL" allowlist
 * exactly (Lark string-matches, not pattern-matches).
 */
const resolveCallbackUrl = (origin: string): string => {
  const base = (appEnv.APP_URL || origin).replace(/\/+$/, '');
  return `${base}/api/auth/lark/callback`;
};

const parseScopes = (raw: string | null): string[] => {
  if (!raw) return [];
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
};

/**
 * `GET /api/auth/lark/authorize?scopes=im:message,im:chat&returnTo=/chat/...`
 *
 * Step-up consent entry point. The caller (Settings UI or a chat-side
 * `needs_authorization` URL) hands us the scopes the next tool call needs;
 * we union them with what the user has already granted and bounce to
 * Lark's consent.
 *
 * Reaches require an authenticated LobeHub session — that's how we know
 * which `lark_user_oauth` row to attach the resulting tokens to.
 */
export async function GET(req: NextRequest) {
  const url = new URL(req.url);

  // 1. Session check — unauth users get bounced through sign-in and back.
  let session: Awaited<ReturnType<typeof auth.api.getSession>>;
  try {
    session = await auth.api.getSession({ headers: req.headers });
  } catch (error) {
    log('authorize: getSession failed: %O', error);
    session = null;
  }
  if (!session?.user?.id) {
    const callbackUrl = encodeURIComponent(url.pathname + url.search);
    return NextResponse.redirect(new URL(`/signin?callbackUrl=${callbackUrl}`, url.origin), 302);
  }
  const lobeUserId = session.user.id;

  // 2. Lark App must be configured — same row that the bot uses.
  const appCfg = await getMessengerLarkConfig();
  if (!appCfg) {
    return new NextResponse(
      'Lark App credentials are not configured. Seed system_bot_providers for platform=lark before initiating user OAuth.',
      { status: 503 },
    );
  }

  // 3. Compute the scope union (existing on file + freshly requested).
  const domain = resolveDomain();
  const service = new LarkUserOAuthService({ domain });
  const requested = parseScopes(url.searchParams.get('scopes'));
  if (requested.length === 0) {
    return new NextResponse(
      'Missing required `scopes` query parameter (comma- or space-separated list of Lark OAuth scopes).',
      { status: 400 },
    );
  }
  const existing = await service.getBinding(lobeUserId);
  const requestedUnion = Array.from(new Set([...(existing?.scopes ?? []), ...requested]));

  // 4. Issue the CSRF state token bound to this user + the union we asked
  //    for. The callback compares granted vs requested so we can flag a
  //    partial grant (user unchecked some).
  const returnTo = url.searchParams.get('returnTo') ?? '/';
  const state = await issueOAuthState({
    lobeUserId,
    requestedScopes: requestedUnion,
    returnTo,
  });

  // 5. Redirect to Lark consent.
  const authorizeUrl = buildAuthorizeUrl({
    appId: appCfg.appId,
    domain,
    redirectUri: resolveCallbackUrl(url.origin),
    scopes: requestedUnion,
    state,
  });
  log(
    'authorize: bouncing user=%s to Lark consent with %d scopes',
    lobeUserId,
    requestedUnion.length,
  );
  return NextResponse.redirect(authorizeUrl, 302);
}
