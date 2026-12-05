import test from 'node:test';
import assert from 'node:assert/strict';
import { catalogLanguage, message } from '../src/language.js';

test('regional, script and extension locales fall back to their base catalog', () => {
  for (const [locale, expected] of [
    ['de-DE', 'de'], ['DE-de', 'de'], ['de-Latn-DE', 'de'],
    ['en-US', 'en'], ['en-GB-u-ca-gregory', 'en'], ['es-MX', 'es'],
    ['ru-RU', 'ru'], ['fr-FR', 'en'], ['zh-Hans-CN', 'en'], ['fr', 'en'],
    ['en', 'en'], ['de', 'de'], ['es', 'es'], ['ru', 'ru'],
  ]) {
    assert.equal(catalogLanguage(locale), expected, locale);
    assert.equal(message(locale, 'usage.skill.loaded', { name: 'fixture' }),
      message(expected, 'usage.skill.loaded', { name: 'fixture' }), locale);
  }
});
test('invalid locale validation remains in force', () => {
  for (const locale of ['und', '', 'x', '__proto__', 'bad_tag', 'a'.repeat(65)]) {
    assert.throws(() => catalogLanguage(locale), /Invalid BCP 47 language tag/);
  }
});
