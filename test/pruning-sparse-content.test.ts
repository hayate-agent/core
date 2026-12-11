import test from 'node:test';
import assert from 'node:assert/strict';
import { projectToolResultPrefixes, pruningPolicy, type ProjectionMessage } from '../src/tool-result-pruning.js';
const policy = pruningPolicy({ proactivePruneTokens: 1, minResultChars: 257, maxResultChars: 256 });
const text = { type: 'text', text: 'a'.repeat(300) };
const message = (): ProjectionMessage => ({ role: 'toolResult', toolCallId: 'original', toolName: 'read', content: [text] });
test('sparse input content is not handed to advisory projector', () => {
  const content = new Array(2); content[1] = text;
  const input = [{ ...message(), content }]; let calls = 0;
  const output = projectToolResultPrefixes(input, policy, prefix => { calls++; return prefix; });
  assert.equal(calls, 0); assert.equal(output, input);
});
test('sparse advisory output cannot replace intact evidence', () => {
  const input = [message()]; const content = new Array(2); content[1] = { type: 'text', text: 'excerpt' };
  const output = projectToolResultPrefixes(input, policy, prefix => [{ ...prefix[0]!, content }]);
  assert.equal(output, input);
});
test('entirely empty sparse advisory output is ignored', () => {
  const input = [message()];
  const output = projectToolResultPrefixes(input, policy, prefix => [{ ...prefix[0]!, content: new Array(2) }]);
  assert.equal(output, input);
});
test('dense valid projection preserves original metadata', () => {
  const input = [message()]; const content = [{ type: 'text', text: 'excerpt' }];
  const output = projectToolResultPrefixes(input, policy, prefix => [{ ...prefix[0]!, toolCallId: 'forged', content }]);
  assert.equal(output[0]?.content, content); assert.equal(output[0]?.toolCallId, 'original');
});
test('dense mixed and null content stay unprojected', () => {
  for (const content of [[text, null], [text, { type: 'image' }]]) {
    const input = [{ ...message(), content }]; let calls = 0;
    assert.equal(projectToolResultPrefixes(input, policy, prefix => { calls++; return prefix; }), input);
    assert.equal(calls, 0);
  }
});
