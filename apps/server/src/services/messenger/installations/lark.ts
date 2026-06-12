import debug from 'debug';

import { getMessengerLarkConfig } from '@/config/messenger';

import type { InstallationCredentials, MessengerInstallationStore } from './types';

const log = debug('lobe-server:messenger:install-store:lark');

/**
 * Lark is a single operator-owned bot — one App ID / App Secret pair serves
 * every chat in the tenant — so "tenant" is meaningless at the install layer
 * (mirrors Telegram). Returns a single DB-backed credential bundle regardless
 * of the inbound payload.
 *
 * The Lark App Secret is repurposed into `InstallationCredentials.botToken`
 * (the field is semantically "the secret used for outbound API calls"); the
 * Feishu client factory reads it back as `credentials.appSecret`.
 */
export const LARK_INSTALLATION_KEY = 'lark:singleton';

const buildCreds = async (): Promise<InstallationCredentials | null> => {
  const config = await getMessengerLarkConfig();
  if (!config) return null;
  return {
    accountId: undefined,
    // Lark's "application id" is the App ID (`cli_xxxx`).
    applicationId: config.appId,
    // App Secret repurposed as botToken — see store-level doc above.
    botToken: config.appSecret,
    installationKey: LARK_INSTALLATION_KEY,
    metadata: {},
    platform: 'lark',
    tenantId: '',
  };
};

export class LarkInstallationStore implements MessengerInstallationStore {
  async resolveByPayload(): Promise<InstallationCredentials | null> {
    const creds = await buildCreds();
    if (!creds) log('resolveByPayload: lark credentials not configured in DB');
    return creds;
  }

  async resolveByKey(installationKey: string): Promise<InstallationCredentials | null> {
    if (installationKey !== LARK_INSTALLATION_KEY) return null;
    return buildCreds();
  }
}
