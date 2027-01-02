import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { parse } from 'acorn';

const appJs = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const appAst = parse(appJs, { ecmaVersion: 'latest', sourceType: 'module' });

function functionSource(name) {
  const declaration = appAst.body.find((node) => node.type === 'FunctionDeclaration' && node.id?.name === name);
  assert.ok(declaration, `public/app.js must define ${name}`);
  return appJs.slice(declaration.start, declaration.end);
}

function createElement() {
  return {
    children: [],
    dataset: {},
    appendChild(child) { this.children.push(child); },
    textContent: '',
    className: '',
    type: '',
  };
}

test('hard budget recovery card does not offer Resume and prepares an explicit focused run', () => {
  const chat = createElement();
  const input = { value: '', focus() {}, dispatchEvent() {} };
  const context = {
    document: { createElement },
    state: { busy: false, projectId: 'p1', lastFailedMissionId: 'm1' },
    uiLangCode: () => 'vi',
    recoveryCopy: (key) => key,
    isPromotionOnlyFailure: () => false,
    $: (id) => (id === 'chat' ? chat : id === 'message' ? input : null),
    scrollBuilderChat: null,
  };
  vm.runInNewContext(
    `${functionSource('isHardBudgetStop')}\n${functionSource('renderRecoveryCard')}\n`
      + 'globalThis.testIsHardBudgetStop = isHardBudgetStop; globalThis.testRenderRecoveryCard = renderRecoveryCard;',
    context,
  );

  assert.equal(context.testIsHardBudgetStop('[BUDGET_TOKENS] internal token-enforcement count reached'), true);
  assert.equal(context.testIsHardBudgetStop('AI quota temporarily unavailable'), false);

  const card = context.testRenderRecoveryCard({
    missionId: 'm1',
    reason: '[BUDGET_TOKENS] AI token budget reached (internal token-enforcement count: 500000/500000; not provider billing).',
  });
  const actions = card.children.at(-1);
  const labels = actions.children.map((button) => button.textContent);
  assert.deepEqual(labels, ['budgetNewRun', 'undo']);
  assert.match(card.children[1].textContent, /budgetBlockedBody/);
});
