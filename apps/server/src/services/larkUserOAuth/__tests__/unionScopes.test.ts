// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { unionScopes } from '../index';

describe('unionScopes', () => {
  it('returns the existing list when nothing new is requested', () => {
    expect(unionScopes(['a', 'b'], [])).toEqual(['a', 'b']);
  });

  it('appends new scopes preserving existing order', () => {
    expect(unionScopes(['im:message'], ['docx:document', 'calendar:calendar'])).toEqual([
      'im:message',
      'docx:document',
      'calendar:calendar',
    ]);
  });

  it('deduplicates scopes that already exist', () => {
    expect(unionScopes(['a', 'b'], ['b', 'c', 'a'])).toEqual(['a', 'b', 'c']);
  });

  it('returns a fresh array (does not mutate the input)', () => {
    const existing = ['a'];
    const merged = unionScopes(existing, ['b']);
    expect(existing).toEqual(['a']);
    expect(merged).not.toBe(existing);
  });
});
