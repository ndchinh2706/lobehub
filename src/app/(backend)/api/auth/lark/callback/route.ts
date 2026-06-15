import debug from 'debug';
import { type NextRequest, NextResponse } from 'next/server';

import { appEnv } from '@/envs/app';
import { LarkUserOAuthService } from '@/server/services/larkUserOAuth';
import { type LarkDomain } from '@/server/services/larkUserOAuth/larkOAuth';
import { consumeOAuthState } from '@/server/services/larkUserOAuth/stateStore';

const log = debug('lobe-server:lark-user-oauth:callback');

const resolveDomain = (): LarkDomain => (process.env.LARK_DOMAIN === 'feishu' ? 'feishu' : 'lark');

const resolveCallbackUrl = (origin: string): string => {
  const base = (appEnv.APP_URL || origin).replace(/\/+$/, '');
  return `${base}/api/auth/lark/callback`;
};

/**
 * Render a minimal HTML page after the consent finishes. Lark consent
 * happens in the user's regular browser (clicked from a chat message or a
 * Settings button) — no popup, no postMessage — so a plain redirect or a
 * single static page is the right surface. The link nudges the user back
 * to wherever they came from.
 */
const renderResultPage = (success: boolean, message: string, returnTo: string): NextResponse => {
  const safeReturnTo = returnTo.startsWith('/') ? returnTo : '/';
  const title = success ? 'Lark connected' : 'Lark authorization failed';
  const html = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>${title}</title>
    <meta name="robots" content="noindex" />
    <style>
      body { font-family: system-ui, -apple-system, sans-serif; padding: 48px; max-width: 480px; margin: 0 auto; color: #1f2937; }
      h1 { font-size: 20px; margin-bottom: 12px; }
      p { line-height: 1.6; color: #4b5563; }
      a.btn {
        display: inline-block; margin-top: 24px; padding: 10px 18px;
        background: #2563eb; color: white; border-radius: 6px; text-decoration: none;
      }
    </style>
  </head>
  <body>
    <h1>${title}</h1>
    <p>${message}</p>
    <a class="btn" href="${safeReturnTo}">Return to LobeHub</a>
  </body>
</html>`;
  return new NextResponse(html, {
    headers: { 'content-type': 'text/html; charset=utf-8' },
    status: success ? 200 : 400,
  });
};

/**
 * `GET /api/auth/lark/callback?code=...&state=...`
 *
 * Lark redirects the user here after the consent screen. We consume the
 * CSRF state (single-use, Redis-backed, TTL 10 min), exchange the code for
 * a fresh access_token + refresh_token, fetch the user profile so the row
 * carries denormalized identifiers, and persist via
 * `LarkUserOAuthService.completeConsent`.
 *
 * No session check — the state token IS the session binding (it was issued
 * with `lobeUserId` baked in). A drive-by visit with no valid state lands
 * on a 400 page.
 */
export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const errorParam = url.searchParams.get('error');

  // Lark surfaces user cancel as `?error=access_denied&state=...`.
  if (errorParam) {
    log('callback: Lark returned error=%s', errorParam);
    // Drop the state token regardless so a cancelled flow can't be replayed.
    if (state) await consumeOAuthState(state);
    return renderResultPage(
      false,
      `Lark returned an error: ${errorParam}. You can retry the connection from the same chat or Settings page.`,
      '/',
    );
  }

  if (!code || !state) {
    return renderResultPage(false, 'Missing `code` or `state` query parameter.', '/');
  }

  const statePayload = await consumeOAuthState(state);
  if (!statePayload) {
    return renderResultPage(
      false,
      'The authorization state expired or was already used. Re-initiate the connection from the same chat or Settings page.',
      '/',
    );
  }

  const domain = resolveDomain();
  const service = new LarkUserOAuthService({ domain });

  try {
    const { binding } = await service.completeConsent({
      code,
      redirectUri: resolveCallbackUrl(url.origin),
      // Carry the requested scopes forward — the model overwrites the row's
      // scope list with this value. The state payload's `requestedScopes` is
      // the union we asked for; for now we trust Lark's grant matches (a
      // future revision could intersect against the token response's
      // `scope` field to catch partial grants).
      scopesGranted: statePayload.requestedScopes,
      userId: statePayload.lobeUserId,
    });

    log(
      'callback: persisted binding userId=%s openId=%s scopes=%d',
      statePayload.lobeUserId,
      binding.openId,
      binding.scopes.length,
    );

    // Browser flow: send the user back where they came from. Restricted to
    // relative paths so an attacker can't smuggle a `returnTo` to phish.
    const returnTo = statePayload.returnTo ?? '/';
    if (returnTo.startsWith('/')) {
      return NextResponse.redirect(new URL(returnTo, url.origin), 302);
    }
    return renderResultPage(
      true,
      'Lark connected successfully. You can close this tab or return to the chat that started this flow.',
      '/',
    );
  } catch (err) {
    log('callback: completeConsent failed: %O', err);
    return renderResultPage(
      false,
      `We couldn't exchange the authorization code: ${err instanceof Error ? err.message : String(err)}. Retry the connection from the same chat or Settings page.`,
      statePayload.returnTo ?? '/',
    );
  }
}
