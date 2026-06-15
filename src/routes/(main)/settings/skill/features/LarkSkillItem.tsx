'use client';

import { Avatar, Button, DropdownMenu, Flexbox, Icon, stopPropagation } from '@lobehub/ui';
import { confirmModal } from '@lobehub/ui/base-ui';
import { LinkIcon, Loader2, MoreHorizontalIcon, Unplug } from 'lucide-react';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { lambdaClient } from '@/libs/trpc/client';

import { styles } from './style';

/**
 * Static Lark integration card. The user clicks "Connect", a popup opens
 * the consent flow at `/api/auth/lark/authorize`, and once the popup
 * closes we re-query status to flip the badge to "Đã kết nối". No store
 * slice yet — the SkillStore is queried fresh on mount + after each
 * connect/disconnect; that keeps this slice-free wedge small enough to
 * land alongside the backend without touching the full Tool store.
 */

const LARK_ICON =
  'https://sf3-cn.feishucdn.com/obj/eden-cn/k_dljulhmlpobtdzeh/ljhwZthlaukjlkulzlp/lark-favicon.png';

interface LarkStatus {
  allowedTools: string[];
  hasFullGrant: boolean;
  isConnected: boolean;
  openId?: string;
  scopes: string[];
  tokenExpiresAt?: string;
}

interface LarkSkillItemProps {
  isSelected?: boolean;
  onSelect?: () => void;
}

const POPUP_FEATURES = 'width=480,height=720,menubar=no,toolbar=no,location=yes,status=no';
const POLL_INTERVAL_MS = 2_000;
const POLL_TIMEOUT_MS = 5 * 60 * 1000;

const LarkSkillItem = memo<LarkSkillItemProps>(({ isSelected, onSelect }) => {
  const { t } = useTranslation(['setting', 'plugin', 'common']);
  const [status, setStatus] = useState<LarkStatus | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isWorking, setIsWorking] = useState(false);
  const popupRef = useRef<Window | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const refresh = useCallback(async (): Promise<LarkStatus> => {
    const next = (await lambdaClient.larkUserOAuth.getStatus.query()) as LarkStatus;
    setStatus(next);
    return next;
  }, []);

  useEffect(() => {
    refresh()
      .catch(() => setStatus(null))
      .finally(() => setIsLoading(false));
    return () => {
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
    };
  }, [refresh]);

  const stopPolling = () => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  const startPolling = () => {
    stopPolling();
    const startedAt = Date.now();
    pollTimerRef.current = setInterval(async () => {
      if (Date.now() - startedAt > POLL_TIMEOUT_MS) {
        stopPolling();
        setIsWorking(false);
        return;
      }
      // Popup closed by the user (success or abort) → check the binding.
      if (popupRef.current?.closed) {
        try {
          const next = await refresh();
          if (next.isConnected) {
            stopPolling();
            setIsWorking(false);
          } else {
            // User cancelled before consent; let polling expire on the timeout.
            stopPolling();
            setIsWorking(false);
          }
        } catch {
          stopPolling();
          setIsWorking(false);
        }
      }
    }, POLL_INTERVAL_MS);
  };

  const handleConnect = async () => {
    if (isWorking) return;
    setIsWorking(true);
    try {
      const { authorizeUrl } = await lambdaClient.larkUserOAuth.getAuthorizeUrl.mutate({
        returnTo: window.location.pathname,
        scopes: [],
      });
      // Popup-based consent so the user lands back on Settings after success.
      popupRef.current = window.open(authorizeUrl, 'lark-oauth', POPUP_FEATURES);
      if (!popupRef.current) {
        // Popup blocked — fall back to same-tab navigation.
        window.location.href = authorizeUrl;
        return;
      }
      startPolling();
    } catch (err) {
      setIsWorking(false);
      console.error('[Lark] getAuthorizeUrl failed:', err);
    }
  };

  const handleDisconnect = () => {
    if (isWorking) return;
    confirmModal({
      cancelText: t('cancel', { ns: 'common' }),
      content: t('lark.disconnectConfirm', {
        defaultValue:
          'Bạn có chắc muốn ngắt kết nối Lark? Tất cả tool Lark sẽ ngừng hoạt động cho tới khi kết nối lại.',
        ns: 'setting',
      }),
      okButtonProps: { danger: true },
      okText: t('lark.disconnectAction', {
        defaultValue: 'Ngắt kết nối',
        ns: 'setting',
      }),
      onOk: async () => {
        setIsWorking(true);
        try {
          await lambdaClient.larkUserOAuth.disconnect.mutate();
          await refresh();
        } finally {
          setIsWorking(false);
        }
      },
      title: t('lark.disconnectTitle', {
        defaultValue: 'Ngắt kết nối Lark',
        ns: 'setting',
      }),
    });
  };

  const title = t('lark.title', { defaultValue: 'Lark', ns: 'setting' });
  const isConnected = !!status?.isConnected;

  const renderStatus = () => {
    if (isLoading) return null;
    if (isConnected) {
      return (
        <span className={styles.connected}>
          {t('lark.connected', { defaultValue: 'Đã kết nối', ns: 'setting' })}
        </span>
      );
    }
    return (
      <span className={styles.disconnected}>
        {t('lark.notConnected', { defaultValue: 'Chưa kết nối', ns: 'setting' })}
      </span>
    );
  };

  const renderActions = () => {
    if (isLoading) {
      return <Icon spin icon={Loader2} />;
    }
    if (isConnected) {
      return (
        <DropdownMenu
          placement="bottomRight"
          items={[
            {
              icon: <Icon icon={LinkIcon} />,
              key: 'reauthorize',
              label: t('lark.reauthorize', {
                defaultValue: 'Cấp lại quyền (Re-authorize)',
                ns: 'setting',
              }),
              onClick: handleConnect,
            },
            {
              danger: true,
              icon: <Icon icon={Unplug} />,
              key: 'disconnect',
              label: t('lark.disconnectAction', {
                defaultValue: 'Ngắt kết nối',
                ns: 'setting',
              }),
              onClick: handleDisconnect,
            },
          ]}
        >
          <Button icon={MoreHorizontalIcon} />
        </DropdownMenu>
      );
    }
    return (
      <Button icon={isWorking ? Loader2 : LinkIcon} loading={isWorking} onClick={handleConnect}>
        {t('lark.connectAction', {
          defaultValue: 'Kết nối',
          ns: 'setting',
        })}
      </Button>
    );
  };

  return (
    <Flexbox
      horizontal
      align="center"
      className={styles.container}
      gap={8}
      justify="space-between"
      style={{
        ...(isSelected ? { background: 'var(--ant-color-primary-bg)', borderRadius: 6 } : {}),
        ...(onSelect ? { cursor: 'pointer' } : {}),
      }}
      onClick={onSelect}
    >
      <Flexbox horizontal align="center" gap={8} style={{ flex: 1, overflow: 'hidden' }}>
        <Flexbox horizontal align="center" gap={8}>
          <div className={`${styles.icon} ${!isConnected ? styles.disconnectedIcon : ''}`}>
            <Avatar avatar={LARK_ICON} size={16} />
          </div>
          <span className={`${styles.title} ${!isConnected ? styles.disconnectedTitle : ''}`}>
            {title}
          </span>
        </Flexbox>
        {!isConnected && renderStatus()}
      </Flexbox>
      {!onSelect && (
        <Flexbox horizontal align="center" gap={8} onClick={stopPropagation}>
          {isConnected && renderStatus()}
          {renderActions()}
        </Flexbox>
      )}
    </Flexbox>
  );
});

LarkSkillItem.displayName = 'LarkSkillItem';

export default LarkSkillItem;
