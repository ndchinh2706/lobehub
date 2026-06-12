import { LarkApiClient } from '@lobechat/chat-adapter-feishu';
import debug from 'debug';

import { getMessengerLarkConfig } from '@/config/messenger';
import { appEnv } from '@/envs/app';
import type { PlatformClient } from '@/server/services/bot/platforms';
import { FeishuClientFactory } from '@/server/services/bot/platforms/feishu/client';

import type { InstallationCredentials } from '../../installations/types';
import { issueLinkToken } from '../../linkTokenStore';
import type { MessengerPlatformBinder, UnlinkedMessageContext } from '../../types';

const log = debug('lobe-server:messenger:lark');

const buildVerifyImUrl = (params: {
  appUrl: string;
  platformUserId: string;
  randomId: string;
}): string => {
  const url = new URL('/verify-im', params.appUrl);
  url.searchParams.set('im_type', 'lark');
  url.searchParams.set('im_user_id', params.platformUserId);
  url.searchParams.set('random_id', params.randomId);
  url.searchParams.set('utm_source', 'messenger_lark');
  return url.toString();
};

/**
 * Lark messenger binder.
 *
 * Single global bot — there is no per-tenant token exchange — so the binder
 * reads credentials from `system_bot_providers` on every call (mirrors
 * Telegram / Discord). The 30s in-memory cache in `getMessengerLarkConfig`
 * keeps the DB out of the hot path.
 *
 * MVP scope is DM-only and text-based: commands arrive as plain message text
 * and are dispatched by the router's `parseCommand`, so the interactive
 * picker / slash hooks (`sendAgentPicker`, `replyPrivately`,
 * `extractCallbackAction`) are intentionally left unset — same as the
 * Telegram fallback.
 */
export class MessengerLarkBinder implements MessengerPlatformBinder {
  constructor(private creds?: InstallationCredentials) {}

  /** Construct (and memoize) a LarkApiClient from resolved or DB-backed creds. */
  private async getApi(): Promise<LarkApiClient | null> {
    if (this.creds) {
      return new LarkApiClient(this.creds.applicationId, this.creds.botToken, 'lark');
    }
    const config = await getMessengerLarkConfig();
    if (!config) return null;
    return new LarkApiClient(config.appId, config.appSecret, 'lark');
  }

  async createClient(): Promise<PlatformClient | null> {
    const config = await getMessengerLarkConfig();
    if (!config) return null;

    return new FeishuClientFactory().createClient(
      {
        applicationId: config.appId,
        credentials: { appSecret: config.appSecret },
        platform: 'lark',
        // SystemBot Lark runs over Lark Long Connection (websocket), brought
        // up by dc-center; the messenger router only builds the adapter.
        settings: { connectionMode: 'websocket' },
      },
      { appUrl: appEnv.APP_URL },
    );
  }

  async handleUnlinkedMessage(ctx: UnlinkedMessageContext): Promise<void> {
    const appUrl = appEnv.APP_URL;
    if (!appUrl) {
      log('handleUnlinkedMessage: APP_URL not set, cannot build verify-im link');
      return;
    }

    const api = await this.getApi();
    if (!api) {
      log('handleUnlinkedMessage: lark credentials not configured');
      return;
    }

    let randomId: string;
    try {
      randomId = await issueLinkToken({
        platform: 'lark',
        platformUserId: ctx.authorUserId,
        platformUsername: ctx.authorUserName,
      });
    } catch (error) {
      log('handleUnlinkedMessage: failed to issue link token: %O', error);
      await api
        .sendMessage(
          ctx.chatId,
          'LobeHub is temporarily unavailable. Please try again in a moment.',
        )
        .catch(() => {});
      return;
    }

    const verifyUrl = buildVerifyImUrl({ appUrl, platformUserId: ctx.authorUserId, randomId });
    const text = `Welcome to LobeHub! 🤖\n\nTo continue, link your Lark account to LobeHub. The link expires in 30 minutes:\n\n${verifyUrl}\n\nAfter linking, send /agents anytime to list your agents and switch the active one.`;

    try {
      await api.sendMessage(ctx.chatId, text);
    } catch (error) {
      log('handleUnlinkedMessage: failed to send link prompt to chat=%s: %O', ctx.chatId, error);
    }
  }

  async notifyLinkSuccess(params: {
    activeAgentName?: string;
    platformUserId: string;
    /** Ignored — Lark is a global-token bot, no tenant scoping needed. */
    tenantId?: string;
  }): Promise<void> {
    const api = await this.getApi();
    if (!api) return;

    const headline = '✅ Linked successfully! Your LobeHub account is now connected.';
    const tail = params.activeAgentName
      ? `\n\nActive agent: ${params.activeAgentName}\n\nGo ahead and send your first message — send /agents any time to switch the active agent.`
      : '\n\nSend /agents to list your agents and switch the active one.';

    try {
      await api.sendMessageToOpenId(params.platformUserId, `${headline}${tail}`);
    } catch (error) {
      log('notifyLinkSuccess: failed to send message to %s: %O', params.platformUserId, error);
    }
  }

  async sendDmText(chatId: string, text: string): Promise<void> {
    const api = await this.getApi();
    if (!api) return;
    try {
      await api.sendMessage(chatId, text);
    } catch (error) {
      log('sendDmText: failed to send to chat=%s: %O', chatId, error);
    }
  }
}
