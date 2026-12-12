import test from 'node:test';
import assert from 'node:assert/strict';
import {languageTag, resolveLanguage} from '../src/language.js';

test('canonical language cache reuses successes, evicts old keys and never retains failures', () => {
  const original = Intl.getCanonicalLocales;
  let calls = 0;
  Intl.getCanonicalLocales = ((...args: Parameters<typeof original>) => { calls++; return original(...args); }) as typeof original;
  try {
    const tag = 'fr-Latn-CA';
    const expected = original(tag)[0];
    assert.equal(languageTag(tag), expected);
    const warmed = calls;
    for (let i=0;i<20;i++) assert.equal(resolveLanguage({default:tag}, {kind:'system'}), expected);
    assert.equal(calls, warmed);
    // Distinct valid numeric regions force eviction without any private cache access.
    for(let i=100;i<140;i++) assert.equal(languageTag(`en-${i}`), original(`en-${i}`)[0]);
    const evicted = calls;
    assert.equal(languageTag(tag), expected);
    assert.equal(calls, evicted + 1);
    for (const invalid of ['und', 'en-abcde-abcde']) {
      const before = calls;
      for(let i=0;i<3;i++) assert.throws(()=>languageTag(invalid));
      assert.equal(calls, before+3);
    }
    for(const invalid of [null, 12, '', 'en_GB', 'de-DE\n']) assert.throws(()=>languageTag(invalid));
    assert.equal(resolveLanguage({default:'en-GB',system:'fr-CA',background:'es-MX',mcp:{server:'de-AT'}},{kind:'mcp',server:'server'}),'de-AT');
    assert.equal(resolveLanguage({default:'en-GB',system:'fr-CA'},{kind:'system',language:'pt-br'}),'pt-BR');
  } finally { Intl.getCanonicalLocales = original; }
});
