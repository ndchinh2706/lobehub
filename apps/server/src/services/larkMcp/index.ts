import debug from 'debug';

import { getMessengerLarkConfig } from '@/config/messenger';
import { MCPClient } from '@/libs/mcp/client';
import type { McpTool, ToolCallResult } from '@/libs/mcp/types';
import {
  LarkUserOAuthAuthorizationRequiredError,
  LarkUserOAuthService,
} from '@/server/services/larkUserOAuth';
import type { LarkDomain } from '@/server/services/larkUserOAuth/larkOAuth';
import {
  allowedToolsForGrantedScopes,
  missingScopesForTool,
} from '@/server/services/larkUserOAuth/scopeCatalog';

const log = debug('lobe-server:lark-mcp:service');

/** lark-mcp's npm package — bundled into the docker image so spawns skip the cold fetch. */
const LARK_MCP_PACKAGE = '@larksuiteoapi/lark-mcp';

/** Idle TTL — kill a process that's seen no tool calls for this long to free RAM. */
const IDLE_TTL_MS = 10 * 60 * 1000;

/**
 * LRU cap on live processes. Self-host deployments run 1-5 active Lark-authed
 * users at most; the cap exists to bound RAM in case the multi-tenant cloud
 * variant ever runs more. Picked low intentionally — if you hit it, switch
 * lark-mcp to `--mode streamable` and run a pool of HTTP servers instead.
 */
const MAX_LIVE_PROCESSES = 50;

interface PoolKey {
  tenantKey: string;
  userId: string;
}

interface PoolEntry {
  /** Bound access token the child was spawned with. Refreshes invalidate this. */
  accessToken: string;
  /** Tool subset the child was spawned with, sorted for cheap comparison. */
  allowedTools: string[];
  client: MCPClient;
  /** Last tool-call wall-clock — used for idle eviction. */
  lastUsedAt: number;
  /** Background timer that disconnects + removes this entry. */
  reapTimer: NodeJS.Timeout;
}

const poolKey = (key: PoolKey): string => `${key.userId}::${key.tenantKey}`;

/**
 * Pool of lark-mcp child processes, one per (LobeHub user, Lark tenant).
 *
 * Why per-user: Lark's `-u <token>` is a process-startup flag, so a single
 * shared child can't switch identities mid-flight. Keeping it per-user means
 * spawn cost (~2-4 s npx + node boot) lands on the first call and every
 * subsequent call inside the user's chat turn reuses the warm process.
 *
 * Respawn on token rotation: refresh changes the access token (and Lark
 * rotates the refresh token too), but the child is bound to the OLD token
 * via env. We disconnect the old child and spawn a new one with the fresh
 * token. The 5-minute refresh leeway in `LarkUserOAuthService` means this
 * is rare (~once per 2 h per active user).
 */
export class LarkMcpService {
  private readonly oauth: LarkUserOAuthService;
  private readonly domain: LarkDomain;
  private readonly pool = new Map<string, PoolEntry>();

  /** Per-pool-key spawn lock so concurrent first-calls don't race two children. */
  private readonly spawning = new Map<string, Promise<PoolEntry>>();

  constructor(options: { domain?: LarkDomain; oauth?: LarkUserOAuthService } = {}) {
    this.domain = options.domain ?? 'lark';
    this.oauth = options.oauth ?? new LarkUserOAuthService({ domain: this.domain });
  }

  /**
   * Call a single lark-mcp tool as the user. Resolves the user's valid
   * access token (auto-refresh inside), spawns or reuses the child, and
   * delegates. Throws `LarkUserOAuthAuthorizationRequiredError` when the
   * user must re-consent; the tool-runtime adapter catches it and produces
   * the `needs_authorization` result.
   */
  async callTool(args: {
    /** Args to forward as the MCP tool call payload. */
    arguments: Record<string, unknown>;
    tenantKey?: string;
    tool: string;
    userId: string;
  }): Promise<ToolCallResult> {
    const tenantKey = args.tenantKey ?? '';

    const requiredScopes = this.requireKnownScopes(args.tool);
    const { accessToken, binding } = await this.oauth.getValidAccessToken(
      args.userId,
      requiredScopes,
      tenantKey,
    );

    // The scope check inside getValidAccessToken already guarantees the
    // user has every required scope — but we recompute here so the spawn
    // arg list (`-t`) doesn't expose tools the user hasn't granted.
    const allowedTools = allowedToolsForGrantedScopes(binding.scopes);
    const entry = await this.acquire({
      accessToken,
      allowedTools,
      key: { tenantKey, userId: args.userId },
    });

    entry.lastUsedAt = Date.now();
    this.armReapTimer(entry, { tenantKey, userId: args.userId });

    return entry.client.callTool(args.tool, args.arguments);
  }

  /**
   * List the tools the user currently has access to. Used by the agent
   * runtime to decide what to surface to the model. Returns an empty list
   * (not throw) when the user has no binding — the model just sees no
   * Lark tools, and the very first call to one will hit `acquire` and
   * trigger `needs_authorization`.
   */
  async listAllowedTools(userId: string, tenantKey = ''): Promise<McpTool[]> {
    const binding = await this.oauth.getBinding(userId, tenantKey);
    if (!binding) return [];

    const allowedTools = allowedToolsForGrantedScopes(binding.scopes);
    if (allowedTools.length === 0) return [];

    // Reuse the child if it's already up; otherwise spawn so we can ask
    // it for the manifest. listTools is rare enough that the spawn cost
    // is fine — it's invoked once per chat turn, not per tool call.
    const { accessToken } = await this.oauth.getValidAccessToken(userId, [], tenantKey);
    const entry = await this.acquire({
      accessToken,
      allowedTools,
      key: { tenantKey, userId },
    });
    entry.lastUsedAt = Date.now();
    this.armReapTimer(entry, { tenantKey, userId });
    return entry.client.listTools();
  }

  /**
   * Drop the child for a specific user (called on disconnect / token wipe).
   * No-op if there's no live entry.
   */
  async dispose(userId: string, tenantKey = ''): Promise<void> {
    const key = poolKey({ tenantKey, userId });
    const entry = this.pool.get(key);
    if (!entry) return;
    await this.evict(key, entry);
  }

  /** For tests + diagnostics. */
  get liveProcessCount(): number {
    return this.pool.size;
  }

  // ----- private -----

  private requireKnownScopes(tool: string): string[] {
    // `missingScopesForTool` returns null for unknown tools — the catalog
    // is the source of truth for what we expose. Refuse to touch anything
    // the catalog doesn't list so a hallucinated tool name can't bypass
    // the consent flow.
    const probe = missingScopesForTool(tool, []);
    if (probe === null) {
      throw new Error(
        `Lark MCP tool "${tool}" is not in the scope catalog. Add it to scopeCatalog.ts before exposing.`,
      );
    }
    // The full required-scope list lives in scopesForTool; the missing
    // probe with empty grants returns it verbatim.
    return probe;
  }

  private async acquire(args: {
    accessToken: string;
    allowedTools: string[];
    key: PoolKey;
  }): Promise<PoolEntry> {
    const key = poolKey(args.key);
    const sortedTools = [...args.allowedTools].sort();

    const existing = this.pool.get(key);
    if (
      existing &&
      existing.accessToken === args.accessToken &&
      this.toolListsEqual(existing.allowedTools, sortedTools)
    ) {
      return existing;
    }

    if (existing) {
      // Same user but the token rotated or the granted-scope set grew —
      // tear down and respawn so the child's `-u` and `-t` flags match
      // the new world.
      log(
        'acquire: respawning child for key=%s (token-rot=%s, tools-grew=%s)',
        key,
        existing.accessToken !== args.accessToken,
        !this.toolListsEqual(existing.allowedTools, sortedTools),
      );
      await this.evict(key, existing);
    }

    const inflight = this.spawning.get(key);
    if (inflight) return inflight;

    const promise = this.spawn({ ...args, allowedTools: sortedTools, key });
    this.spawning.set(key, promise);
    try {
      const entry = await promise;
      this.pool.set(key, entry);
      this.enforceLruCap(key);
      this.armReapTimer(entry, args.key);
      return entry;
    } finally {
      this.spawning.delete(key);
    }
  }

  private async spawn(args: {
    accessToken: string;
    allowedTools: string[];
    key: PoolKey;
  }): Promise<PoolEntry> {
    const appCfg = await getMessengerLarkConfig();
    if (!appCfg) {
      throw new Error(
        'Lark App credentials not configured. Seed the system_bot_providers row for platform=lark first.',
      );
    }

    if (args.allowedTools.length === 0) {
      throw new LarkUserOAuthAuthorizationRequiredError(
        args.key.userId,
        [],
        'under_scoped',
        'No granted scopes cover any catalog tool; the user must consent before lark-mcp can spawn.',
      );
    }

    const cmdArgs = [
      '-y',
      LARK_MCP_PACKAGE,
      'mcp',
      '-a',
      appCfg.appId,
      '-s',
      appCfg.appSecret,
      '-u',
      args.accessToken,
      '-t',
      args.allowedTools.join(','),
      '-m',
      'stdio',
      '--token-mode',
      'user_access_token',
    ];
    if (this.domain === 'lark') {
      cmdArgs.push('--domain', 'https://open.larksuite.com');
    }

    log(
      'spawn: launching lark-mcp for key=%s with %d allowed tools',
      poolKey(args.key),
      args.allowedTools.length,
    );

    const client = new MCPClient({
      args: cmdArgs,
      command: 'npx',
      type: 'stdio',
    });
    await client.initialize();

    const entry: PoolEntry = {
      accessToken: args.accessToken,
      allowedTools: args.allowedTools,
      client,
      lastUsedAt: Date.now(),
      // Set a placeholder timer immediately so the entry shape is consistent;
      // armReapTimer replaces it as soon as the caller registers a use.
      reapTimer: setTimeout(() => {}, IDLE_TTL_MS),
    };
    return entry;
  }

  private toolListsEqual(a: string[], b: string[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  private armReapTimer(entry: PoolEntry, key: PoolKey): void {
    clearTimeout(entry.reapTimer);
    entry.reapTimer = setTimeout(() => {
      const live = this.pool.get(poolKey(key));
      if (!live) return;
      const idleFor = Date.now() - live.lastUsedAt;
      if (idleFor >= IDLE_TTL_MS) {
        log('reap: evicting idle child for key=%s (idle %dms)', poolKey(key), idleFor);
        void this.evict(poolKey(key), live);
        return;
      }
      // Caller bumped lastUsedAt while we slept — rearm.
      this.armReapTimer(live, key);
    }, IDLE_TTL_MS);
  }

  private async evict(key: string, entry: PoolEntry): Promise<void> {
    this.pool.delete(key);
    clearTimeout(entry.reapTimer);
    try {
      await entry.client.disconnect();
    } catch (err) {
      log('evict: disconnect failed for key=%s err=%O', key, err);
    }
  }

  private enforceLruCap(justAddedKey: string): void {
    if (this.pool.size <= MAX_LIVE_PROCESSES) return;

    // Map iteration is insertion-ordered in JS — the OLDEST key (which is
    // also the least-recently-spawned) is the first one out. We evict that
    // unless it's the one we just added (degenerate case).
    for (const [key, entry] of this.pool) {
      if (key === justAddedKey) continue;
      log('lru-cap: evicting %s to make room', key);
      void this.evict(key, entry);
      return;
    }
  }
}

// ----- singleton accessor -----

let singleton: LarkMcpService | null = null;

/**
 * Process-wide singleton — the pool needs to be shared across every request
 * handler so reuse actually works. Tests can construct their own instance
 * with `new LarkMcpService(...)`.
 */
export const getLarkMcpService = (): LarkMcpService => {
  if (!singleton) singleton = new LarkMcpService();
  return singleton;
};
