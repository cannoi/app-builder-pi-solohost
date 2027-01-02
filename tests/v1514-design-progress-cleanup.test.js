import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('v1.51.4 design quality + progress bar cleanup', () => {
  it('chat progress has track only (no white status meta line)', () => {
    const html = readFileSync(path.join(root, 'public/index.html'), 'utf8');
    assert.ok(html.includes('id="chatPlanProgress"'));
    assert.ok(html.includes('id="chatPlanProgressFill"'));
    assert.equal(html.includes('id="chatPlanProgressLabel"'), false);
    assert.equal(html.includes('id="chatPlanProgressPct"'), false);
    assert.equal(html.includes('chatPlanProgressMeta'), false);
  });

  it('UI guard includes Design + Responsive quality contracts', () => {
    const src = readFileSync(path.join(root, 'src/templates/first-run-quality.js'), 'utf8');
    assert.ok(src.includes('DESIGN QUALITY CONTRACT'));
    assert.ok(src.includes('RESPONSIVE QUALITY CONTRACT'));
    assert.ok(src.includes('ui_missing_overflow_guard'));
    assert.ok(src.includes('≥44') || src.includes('44×44') || src.includes('44px'));
  });

  it('design direction prompt mentions responsive breakpoints', () => {
    const src = readFileSync(path.join(root, 'src/design/design-direction.js'), 'utf8');
    assert.ok(src.includes('1440') || src.includes('390'));
    assert.ok(src.includes('WCAG') || src.includes('Contrast'));
  });
});
