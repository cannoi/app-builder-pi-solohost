import test from 'node:test';
import assert from 'node:assert/strict';
import { detectUserLanguage, resolveEffectiveLanguage } from '../src/ai/language.js';

test('unknown language detection falls back to English rather than persisting Other', () => {
  assert.equal(detectUserLanguage('xyzzy qwerty'), 'English');
});

test('message language takes priority, then UI, then browser, then English', () => {
  assert.equal(resolveEffectiveLanguage({ message: 'Xin chào, hãy tạo ứng dụng', selectedLocale: 'en', acceptLanguage: 'ko' }), 'Vietnamese');
  assert.equal(resolveEffectiveLanguage({ selectedLocale: 'ko', acceptLanguage: 'vi' }), 'Korean');
  assert.equal(resolveEffectiveLanguage({ acceptLanguage: 'vi-VN, en-US' }), 'Vietnamese');
  assert.equal(resolveEffectiveLanguage({}), 'English');
});
