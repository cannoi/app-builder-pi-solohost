#!/usr/bin/env node
// Verifies that Browser QA can really work: finds Chromium, launches it through Playwright, renders a page and takes a screenshot.
// Usage: npm run check:chromium   (exit 0 = PASS, 2 = Chromium missing, 1 = launch failed)
import { detectChromiumSync, detectAutoEnvironment } from '../src/engineering/config.js';

const exe = detectChromiumSync();
const env = detectAutoEnvironment({}, {});
const out = { chromium: exe || null, engineeringToolkit: process.env.ENGINEERING_TOOLKIT || '(unset → auto)', autoMode: env.mode, ram: { freeMb: env.checks.freeMb, totalMb: env.checks.totalMb, arch: env.checks.arch } };
if (!exe) {
  console.log(JSON.stringify({ status: 'NOT_AVAILABLE', ...out, hint: 'Install Chromium (Alpine: apk add chromium) or set PLAYWRIGHT_CHROMIUM_EXECUTABLE.' }, null, 2));
  process.exit(2);
}
try {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ executablePath: exe, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  const page = await browser.newPage({ viewport: { width: 390, height: 700 } });
  await page.setContent('<h1 id="t">Xin chào · مرحبا · नमस्ते</h1><button onclick="document.title=\'clicked\'">OK</button>');
  await page.click('button');
  const shot = await page.screenshot();
  const title = await page.title();
  await browser.close();
  const ok = title === 'clicked' && shot.length > 1000;
  console.log(JSON.stringify({ status: ok ? 'PASS' : 'FAIL', ...out, clickWorked: title === 'clicked', screenshotBytes: shot.length }, null, 2));
  process.exit(ok ? 0 : 1);
} catch (err) {
  console.log(JSON.stringify({ status: 'FAIL', ...out, error: String(err?.message || err).split('\n')[0] }, null, 2));
  process.exit(1);
}
