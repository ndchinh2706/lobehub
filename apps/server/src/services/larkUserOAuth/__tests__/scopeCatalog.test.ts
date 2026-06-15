// @vitest-environment node
import { describe, expect, it } from 'vitest';

import {
  allowedToolsForGrantedScopes,
  KNOWN_LARK_MCP_TOOLS,
  missingScopesForTool,
  scopesForTool,
} from '../scopeCatalog';

describe('scopeCatalog', () => {
  describe('scopesForTool', () => {
    it('returns the required scope list for a known tool', () => {
      expect(scopesForTool('im.v1.message.list')).toEqual(['im:message:readonly']);
    });

    it('returns null for an unknown tool', () => {
      expect(scopesForTool('not.a.real.tool')).toBeNull();
    });

    it('returns a fresh array (callers can mutate without leaking)', () => {
      const a = scopesForTool('im.v1.message.list');
      const b = scopesForTool('im.v1.message.list');
      expect(a).not.toBe(b);
    });
  });

  describe('allowedToolsForGrantedScopes', () => {
    it('returns no tools when no scopes are granted', () => {
      expect(allowedToolsForGrantedScopes([])).toEqual([]);
    });

    it('exposes IM read tools when the user has only the IM read scope', () => {
      const tools = allowedToolsForGrantedScopes(['im:message:readonly']);
      expect(tools).toContain('im.v1.message.list');
      expect(tools).not.toContain('im.v1.message.create');
      expect(tools).not.toContain('docx.v1.document.rawContent');
    });

    it('exposes IM send tools when the user has the send scope', () => {
      const tools = allowedToolsForGrantedScopes(['im:message:send_as_user']);
      expect(tools).toContain('im.v1.message.create');
    });

    it('handles composite tools that require multiple scopes', () => {
      const partial = allowedToolsForGrantedScopes(['drive:drive']);
      expect(partial).not.toContain('docx.builtin.import');

      const full = allowedToolsForGrantedScopes(['drive:drive', 'docx:document']);
      expect(full).toContain('docx.builtin.import');
    });
  });

  describe('missingScopesForTool', () => {
    it('returns empty when all scopes are granted', () => {
      expect(missingScopesForTool('im.v1.message.list', ['im:message:readonly'])).toEqual([]);
    });

    it('returns just the missing subset', () => {
      expect(missingScopesForTool('docx.builtin.import', ['drive:drive'])).toEqual([
        'docx:document',
      ]);
    });

    it('returns null for an unknown tool so the caller can block hard', () => {
      expect(missingScopesForTool('totally.unknown', ['anything'])).toBeNull();
    });
  });

  describe('catalog integrity', () => {
    it('lists every tool exactly once', () => {
      const seen = new Set<string>();
      for (const tool of KNOWN_LARK_MCP_TOOLS) {
        expect(seen.has(tool)).toBe(false);
        seen.add(tool);
      }
    });

    it('has a non-empty scope list for every tool', () => {
      for (const tool of KNOWN_LARK_MCP_TOOLS) {
        const scopes = scopesForTool(tool);
        expect(scopes, `tool ${tool} must have at least one scope`).not.toBeNull();
        expect(scopes!.length).toBeGreaterThan(0);
      }
    });
  });
});
