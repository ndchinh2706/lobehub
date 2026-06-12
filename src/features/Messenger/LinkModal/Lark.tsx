'use client';

import { Icon, Text } from '@lobehub/ui';
import { LinkIcon } from 'lucide-react';
import { memo } from 'react';
import { useTranslation } from 'react-i18next';

import { PlatformAvatar } from '../constants';

interface LarkLinkBodyProps {
  /** Brand-name label (e.g. `"Lark"`) sourced from the registry. */
  name: string;
}

// Lark is a single operator-owned bot with no public deep link / QR install
// surface — the user finds the bot inside Lark and DMs it. So the link modal
// just shows the bot identity plus the generic "open the bot, send /start"
// instructions (same copy the Telegram/Discord not-configured fallback uses).
const LarkLinkBody = memo<LarkLinkBodyProps>(({ name }) => {
  const { t } = useTranslation('messenger');

  return (
    <>
      <PlatformAvatar platform="lark" size={56} />
      <Text strong style={{ fontSize: 18 }}>
        {t('messenger.linkModal.continueIn', { platform: name })}
      </Text>
      <Text style={{ textAlign: 'center' }} type="secondary">
        {t('messenger.linkModal.instructions')}
      </Text>
      <Icon icon={LinkIcon} size={20} />
    </>
  );
});

LarkLinkBody.displayName = 'MessengerLarkLinkBody';

export default LarkLinkBody;
