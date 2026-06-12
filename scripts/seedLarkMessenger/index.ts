/**
 * Seed the Lark System Bot messenger credentials into `system_bot_providers`
 * so the Lark tile shows up in Settings → Messenger and the bot can connect.
 *
 * Lark is a single operator-owned bot (no per-tenant OAuth): one App ID +
 * App Secret pair serves every chat. The App Secret is encrypted with
 * KEY_VAULTS_SECRET before being written, same path as Slack/Discord.
 *
 * Usage:
 *   LARK_APP_ID=cli_xxx LARK_APP_SECRET=xxx \
 *     tsx scripts/seedLarkMessenger/index.ts
 *
 * Or pass via flags:
 *   tsx scripts/seedLarkMessenger/index.ts --appId=cli_xxx --appSecret=xxx
 *
 * Required env (besides the credentials):
 *   DATABASE_URL        — Postgres connection
 *   KEY_VAULTS_SECRET   — AES key used to encrypt the App Secret at rest
 */
import * as dotenv from 'dotenv';
import dotenvExpand from 'dotenv-expand';

const env = process.env.NODE_ENV || 'development';
dotenvExpand.expand(dotenv.config());
dotenvExpand.expand(dotenv.config({ override: true, path: `.env.${env}` }));
dotenvExpand.expand(dotenv.config({ override: true, path: `.env.${env}.local` }));

const parseFlag = (name: string) => {
  const prefix = `--${name}=`;
  const hit = process.argv.find((arg) => arg.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
};

const main = async () => {
  const appId = parseFlag('appId') ?? process.env.LARK_APP_ID;
  const appSecret = parseFlag('appSecret') ?? process.env.LARK_APP_SECRET;

  if (!appId || !appSecret) {
    console.error('❌ Missing Lark credentials.');
    console.error(
      '   Set LARK_APP_ID and LARK_APP_SECRET env vars, or pass --appId= and --appSecret=.',
    );
    process.exit(1);
  }

  if (!process.env.DATABASE_URL) {
    console.error('❌ DATABASE_URL is not set. Configure .env first.');
    process.exit(1);
  }

  if (!process.env.KEY_VAULTS_SECRET) {
    console.error('❌ KEY_VAULTS_SECRET is not set — cannot encrypt the App Secret.');
    process.exit(1);
  }

  const { serverDB } = await import('../../packages/database/src/server');
  const { SystemBotProviderModel } =
    await import('../../packages/database/src/models/systemBotProvider');
  const { KeyVaultsGateKeeper } = await import('../../apps/server/src/modules/KeyVaultsEncrypt');

  const gateKeeper = await KeyVaultsGateKeeper.initWithEnvKey();

  await SystemBotProviderModel.upsertByPlatform(
    serverDB,
    {
      applicationId: appId,
      connectionMode: 'websocket',
      credentials: { appSecret },
      enabled: true,
      platform: 'lark',
    },
    gateKeeper,
  );

  console.log('✅ Lark messenger seeded.');
  console.log(`   platform=lark application_id=${appId} connection_mode=websocket enabled=true`);
  console.log('   Reload Settings → Messenger — the Lark tile should now appear.');

  process.exit(0);
};

main().catch((err) => {
  console.error('❌ Seed failed:', err);
  process.exit(1);
});
