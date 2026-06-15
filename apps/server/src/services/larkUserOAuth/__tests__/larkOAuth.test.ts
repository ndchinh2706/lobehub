// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { buildAuthorizeUrl, getLarkEndpoints } from '../larkOAuth';

describe('buildAuthorizeUrl', () => {
  it('targets the lark international domain by default', () => {
    const url = buildAuthorizeUrl({
      appId: 'cli_test',
      domain: 'lark',
      redirectUri: 'https://lobehub.dev/api/auth/lark/callback',
      scopes: ['im:message', 'im:chat:readonly'],
      state: 'state-abc',
    });
    const parsed = new URL(url);
    expect(parsed.origin).toBe('https://accounts.larksuite.com');
    expect(parsed.searchParams.get('app_id')).toBe('cli_test');
    expect(parsed.searchParams.get('redirect_uri')).toBe(
      'https://lobehub.dev/api/auth/lark/callback',
    );
    expect(parsed.searchParams.get('state')).toBe('state-abc');
    expect(parsed.searchParams.get('response_type')).toBe('code');
  });

  it('targets the feishu china domain when domain is feishu', () => {
    const url = buildAuthorizeUrl({
      appId: 'cli_test',
      domain: 'feishu',
      redirectUri: 'https://lobehub.dev/api/auth/lark/callback',
      scopes: ['im:message'],
      state: 's',
    });
    expect(new URL(url).origin).toBe('https://accounts.feishu.cn');
  });

  it('encodes scopes as a single space-separated `scope` parameter', () => {
    const url = buildAuthorizeUrl({
      appId: 'cli_test',
      domain: 'lark',
      redirectUri: 'https://lobehub.dev/api/auth/lark/callback',
      scopes: ['im:message:readonly', 'docx:document', 'calendar:calendar'],
      state: 's',
    });
    expect(new URL(url).searchParams.get('scope')).toBe(
      'im:message:readonly docx:document calendar:calendar',
    );
  });
});

describe('getLarkEndpoints', () => {
  it('returns the lark international endpoints for domain=lark', () => {
    const endpoints = getLarkEndpoints('lark');
    expect(endpoints.token).toContain('open.larksuite.com');
    expect(endpoints.userInfo).toContain('open.larksuite.com');
  });

  it('returns the feishu endpoints for domain=feishu', () => {
    const endpoints = getLarkEndpoints('feishu');
    expect(endpoints.token).toContain('open.feishu.cn');
    expect(endpoints.userInfo).toContain('open.feishu.cn');
  });
});
