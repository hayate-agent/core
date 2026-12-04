import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { message, type MessageKey } from '../src/language.js';
for(const locale of ['en','de','es','ru']) {
 test(`all ${locale} catalog messages preserve substitution semantics`,async()=>{
  const catalog=JSON.parse(await readFile(new URL(`../src/locales/${locale}.json`,import.meta.url),'utf8')) as Record<MessageKey,string>;
  for(const [key,text] of Object.entries(catalog)) {
   const values:Record<string,string>={};
   for(const match of text.matchAll(/\{([A-Za-z][A-Za-z0-9]*)\}/g)) values[match[1]]=`value-$&-{${match[1]}}`;
   const expected=text.replace(/\{([A-Za-z][A-Za-z0-9]*)\}/g,(_,name)=>values[name]);
   assert.equal(message(locale,key as MessageKey,values),expected,key);
   const first=Object.keys(values)[0];
   if(first) assert.throws(()=>message(locale,key as MessageKey),new RegExp(`Missing message parameter: ${first}`));
  }
 });
}
test('literal messages preserve locale fallback and ignore unused values',()=>{
 assert.equal(message('de-DE','usage.memory.recalled'),message('de','usage.memory.recalled'));
 assert.equal(message('fr','usage.memory.recalled'),message('en','usage.memory.recalled'));
 assert.equal(message('en','usage.memory.recalled',{unused:'$&{name}'}),message('en','usage.memory.recalled'));
});
