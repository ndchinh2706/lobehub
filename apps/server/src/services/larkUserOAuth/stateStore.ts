import { randomUUID } from 'node:crypto';

import debug from 'debug';

import { getAgentRuntimeRedisClient } from '@/server/modules/AgentRuntime/redis';

const log = debug('lobe-server:lark-user-oauth:state');

/** 10 minutes — Lark consent screen is interactive but the round-trip is quick. */
const STATE_TTL_SECONDS = 600;
const KEY_PREFIX = 'lark-user-oauth-state:';

const stateKey = (state: string): string => `${KEY_PREFIX}${state}`;

export interface LarkOAuthStatePayload {
  /**
   * LobeHub user who initiated the consent. Persisted on the
   * `lark_user_oauth` row so the callback can recover ownership without
   * re-authenticating.
   */
  lobeUserId: string;
  /**
   * Union of scopes we asked Lark for. Echoed back on the callback so
   * we can compare against what Lark actually granted (the user may
   * have unchecked some on the consent screen).
   */
  requestedScopes: string[];
  /**
   * Where to send the user after the callback finishes (absolute or
   * relative path within LobeHub). Defaults to `/` if unset.
   */
  returnTo?: string;
  /** Issuance timestamp (ms epoch) for diagnostics. */
  ts: number;
}

/**
 * Issue a single-use OAuth state token bound to the LobeHub user who
 * initiated the consent. Returns the opaque `state` string the caller
 * passes to Lark's authorize URL — Lark echoes it back in the callback.
 *
 * Same Redis-backed single-use pattern as `messenger/oauth/stateStore` so
 * the security properties (TTL expiry, single consume, no replay) are
 * familiar.
 */
export const issueOAuthState = async (
  payload: Omit<LarkOAuthStatePayload, 'ts'>,
): Promise<string> => {
  const redis = getAgentRuntimeRedisClient();
  if (!redis) throw new Error('Redis is required for Lark user OAuth state storage');

  const state = randomUUID().replaceAll('-', '');
  const value: LarkOAuthStatePayload = { ...payload, ts: Date.now() };

  await redis.set(stateKey(state), JSON.stringify(value), 'EX', STATE_TTL_SECONDS);
  log('issueOAuthState: issued state for user=%s ttl=%ds', payload.lobeUserId, STATE_TTL_SECONDS);
  return state;
};

/**
 * Read + delete the state. Replay is impossible after the first consume —
 * the Redis key is gone. Returns null if the state is invalid / expired /
 * already consumed.
 */
export const consumeOAuthState = async (state: string): Promise<LarkOAuthStatePayload | null> => {
  const redis = getAgentRuntimeRedisClient();
  if (!redis) return null;

  const raw = await redis.get(stateKey(state));
  if (!raw) return null;
  await redis.del(stateKey(state));

  try {
    return JSON.parse(raw) as LarkOAuthStatePayload;
  } catch {
    return null;
  }
};
