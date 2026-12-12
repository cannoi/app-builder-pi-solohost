import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PRIMARY_LOCALES,
  SECONDARY_LOCALES,
  normalizeUiLocale,
  localeFromLanguage,
  isRtlLocale,
  detectMessageLanguage,
  detectUserLanguage,
  resolveEffectiveLanguage,
} from '../src/ai/language.js';

test('9 Pi community primary locales and 5 secondary locales resolve cleanly and normalize aliases', () => {
  assert.deepEqual(PRIMARY_LOCALES, ['en', 'vi', 'id', 'fil', 'es', 'pt-BR', 'hi', 'ar', 'tr']);
  assert.deepEqual(SECONDARY_LOCALES, ['zh', 'ja', 'ko', 'fr', 'de']);

  assert.equal(normalizeUiLocale('tl-PH'), 'fil');
  assert.equal(normalizeUiLocale('fil'), 'fil');
  assert.equal(normalizeUiLocale('pt'), 'pt-BR');
  assert.equal(normalizeUiLocale('pt-br'), 'pt-BR');
  assert.equal(normalizeUiLocale('in'), 'id');

  assert.equal(localeFromLanguage('Portuguese'), 'pt-BR');
  assert.equal(localeFromLanguage('Tagalog'), 'fil');
  assert.equal(localeFromLanguage('Other'), 'en');
  assert.equal(isRtlLocale('Arabic'), true);
  assert.equal(isRtlLocale('ar'), true);
  assert.equal(isRtlLocale('vi'), false);
});

test('detects all 9 Pi community languages without returning Other', () => {
  assert.equal(detectUserLanguage('Build an inventory tracker app'), 'English');
  assert.equal(detectUserLanguage('Tạo ứng dụng quản lý đơn hàng'), 'Vietnamese');
  assert.equal(detectUserLanguage('Tolong buat aplikasi toko dan perbaiki tombol simpan'), 'Indonesian');
  assert.equal(detectUserLanguage('Gumawa ng app para sa maliit na tindahan pakiusap'), 'Filipino');
  assert.equal(detectUserLanguage('Hola quiero crear una aplicación para mi tienda'), 'Spanish');
  assert.equal(detectUserLanguage('Olá quero criar um aplicativo de vendas com botão'), 'Portuguese');
  assert.equal(detectUserLanguage('कृपया मेरी दुकान के लिए एक ऐप बनाएं'), 'Hindi');
  assert.equal(detectUserLanguage('مرحبا أريد تطبيق متجر بسيط'), 'Arabic');
  assert.equal(detectUserLanguage('Merhaba mağazam için bir uygulama yapmak istiyorum'), 'Turkish');

  // Neutral input falls back to Tier 2 selectedLocale instead of English
  assert.equal(detectMessageLanguage('12345 ???'), null);
  assert.equal(resolveEffectiveLanguage({ message: '12345 ???', selectedLocale: 'id' }), 'Indonesian');
  assert.equal(resolveEffectiveLanguage({ message: '12345 ???', selectedLocale: 'pt-BR' }), 'Portuguese');
  assert.equal(resolveEffectiveLanguage({ message: '12345 ???', fallback: 'Other' }), 'English');
});
