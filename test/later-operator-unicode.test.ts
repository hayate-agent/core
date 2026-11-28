import assert from 'node:assert/strict';
import { test } from 'node:test';
import { enrollTask, laterOperatorInput, type TaskBook } from '../src/task-lifecycle.js';
function project(text: string, maxChars = 2000) {
  const book: TaskBook = { tasks: [], bindings: [] };
  const ref = enrollTask(book, {sessionKey:'room',taskId:'first'}, 'Original order', 'first', 'operator', 1);
  enrollTask(book, {sessionKey:'room',taskId:'later'}, text, 'later', 'operator', 2);
  return laterOperatorInput(book, 'room', ref, 64, maxChars, 8000);
}
test('later operator evidence never bisects a supplementary character', () => {
  for (const cap of [1,2,7,90,1999,2000]) {
    const text = 'a'.repeat(cap-1) + '😀tail';
    const result = project(text, cap);
    assert.equal(result.length, 1);
    assert.equal(result[0].text, 'a'.repeat(cap-1));
    assert.equal(result[0].truncated, true);
    assert.ok(result[0].text.length <= cap);
  }
});
test('later operator evidence preserves ASCII, whole pairs and exact bounds', () => {
  for (const text of ['', 'hello', 'a'.repeat(2000), 'a'.repeat(1998)+'😀']) {
    const result = project(text || 'empty fallback');
    assert.equal(result[0].text, text || 'empty fallback');
    assert.equal(result[0].truncated, undefined);
  }
  assert.deepEqual(project('abcdefghij', 4), [{at:2,text:'abcd',truncated:true}]);
});
