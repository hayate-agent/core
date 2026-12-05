import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hashtagReferences } from '../src/hashtags.js';
import type { ArchiveEntry } from '../src/session-archive.js';

test('references select the newest unseen matching user through non-user noise', () => {
  const entry = (id: string, role: string, text = '#alpha') => ({ id, type: 'message', role, text } as ArchiveEntry);
  const entries = [entry('old', 'user'), entry('selected', 'user'), entry('seen', 'user'), entry('assistant', 'assistant'), entry('tool', 'toolResult')];
  const previous = new Set(['seen']);
  const expected = [{tag:'alpha', sessionId:'session', messageId:'selected', date:'date'}];
  assert.deepEqual(hashtagReferences('session', '#alpha', entries, 'date', previous), expected);
  assert.deepEqual(hashtagReferences('session', '#alpha', entries, 'date', previous, ['alpha']), expected);
  assert.deepEqual(hashtagReferences('session', '#alpha', entries.slice(3), 'date', previous), []);
  assert.deepEqual(hashtagReferences('session', '#alpha', [], 'date', previous), []);
  assert.deepEqual(hashtagReferences('session', '#alpha', entries, 'date', previous, []), []);
  assert.deepEqual([...previous], ['seen']);
});
