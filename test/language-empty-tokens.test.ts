import test from 'node:test';
import assert from 'node:assert/strict';
import {inferTextLanguage} from '../src/language.js';

test('nonlinguistic inputs remain unknown',()=>{
 for(const text of ['', ' ', '\r\n\t', '1234567890', '...!?—()[]{}', '😀🚀👍', '中文测试', '日本語', 'العربية', '123 😀 !!!', 'я'.repeat(7)]) assert.equal(inferTextLanguage(text),undefined,text);
});
test('Russian detection precedes zero Latin word fallback',()=>{
 for(const text of ['я'.repeat(8), 'я'.repeat(40), '123456 русские буквы']) assert.equal(inferTextLanguage(text),'ru');
});
test('language and ambiguous controls unchanged',()=>{
 for(const [text,lang] of [['the and please','en'],['ich und bitte','de'],['por favor para','es'],['the und',undefined],['unknown',undefined],['äö','de']] as const) assert.equal(inferTextLanguage(text),lang,text);
});
