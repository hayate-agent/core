import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { message, type MessageKey } from '../src/language.js';
for (const locale of ['en','de','es','ru']) {
 test(`all catalog outputs and missing-parameter errors: ${locale}`, () => {
  const catalog = JSON.parse(readFileSync(new URL(`../src/locales/${locale}.json`, import.meta.url), 'utf8'));
  for (const [key, text] of Object.entries(catalog) as [MessageKey,string][]) {
   const names = [...text.matchAll(/\{([A-Za-z][A-Za-z0-9]*)\}/g)].map(m=>m[1]);
   const values = Object.fromEntries(names.map(n=>[n,'$& {literal} 🙂']));
   const expected = text.replace(/\{([A-Za-z][A-Za-z0-9]*)\}/g, (_,n)=>values[n]);
   assert.equal(message(locale,key,values),expected,key);
   if(names.length) assert.throws(()=>message(locale,key),/Missing message parameter/);
   else assert.equal(message(locale,key),text);
  }
 });
}
test('locale fallback and invalid locale retain behavior',()=>{
 assert.equal(message('de-DE','usage.tool.started'),'gestartet');
 assert.equal(message('fr','usage.tool.started'),'started');
 assert.throws(()=>message('not a locale','usage.tool.started'));
});
