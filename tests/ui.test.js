import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('settings modal can be hidden and all setup buttons exist', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.modal/);
  assert.match(css, /\.modal\[hidden\]\{display:none!important\}/);
  assert.match(html, /id="settings"[^>]*hidden/);
  assert.match(html, /id="saveSettings"/);
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.match(html, new RegExp('app\\.js\\?v=' + pkg.version.replace(/\\./g, '\\.')));
  assert.match(html, new RegExp('styles\\.css\\?v=' + pkg.version.replace(/\\./g, '\\.')));
  assert.match(html, /No docker\.sock/);
  assert.match(html, /GitHub token/);
  assert.match(html, /App Builder/);
  const js = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(js, /closeSettings/);
  assert.match(js, /FormData/);
});

test('single chat builder UI and attachment controls are present', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const js = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(html, /id="chat"/);
  assert.match(html, /id="attachBtn"/);
  // Current UI: Run / Publish are quick actions; Improve / Upgrade are routed from the chat (and Import lives in the More menu).
  assert.match(html, /data-action="run"/);
  assert.match(html, /data-action="publish"/);
  assert.match(html, /data-more="import"/);
  assert.match(js, /FormData/);
  assert.match(js, /builder_chat|\/api\/chat/);
  assert.match(js, /\/improve/);
  assert.match(js, /state\.busy/);
  assert.match(js, /previewPath/);
  assert.match(html, /id="jumpDown"/);
  assert.match(html, /id="aiSelect"/);
  assert.match(html, /class="hero"/);
  assert.match(html, /id="workPill"/);
});


test('old multi-panel workflow is removed from the main screen', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /id=\"projectView\"/);
  assert.doesNotMatch(html, /id=\"pActions\"/);
  assert.doesNotMatch(html, /id=\"advPanel\"/);
});


test('Native preview requires no Docker access or blocking access modal', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const js = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /id="dockerAccess"/);
  assert.doesNotMatch(html, /I understand/);
  assert.doesNotMatch(js, /needsDockerAccess|showDockerAccess|closeDocker|dockerDone/);
});

test('Preview results provide a direct test link', () => {
  const js = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(js, /Open the test UI/);
  assert.match(js, /previewPath/);
});


test('branding uses the full uploaded logo and non-cropped banner', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  const badge = fs.readFileSync(new URL('../src/projects/badge.js', import.meta.url), 'utf8');
  assert.match(html, /src="\/app-logo\.jpg"/);
  assert.match(css, /\.hero img\{[^}]*object-fit:contain/);
  assert.match(badge, /made-by\.png/);
  assert.match(badge, /opacity:\.5/);
  assert.match(badge, /background:transparent/);
});

test('HTTP server recognizes uploaded image assets as image content', async () => {
  const source = fs.readFileSync(new URL('../src/http.js', import.meta.url), 'utf8');
  assert.match(source, /['"]\.jpg['"]\s*:\s*['"]image\/jpeg/);
  assert.match(source, /['"]\.jpeg['"]\s*:\s*['"]image\/jpeg/);
  assert.match(source, /['"]\.webp['"]\s*:\s*['"]image\/webp/);
});

test('quick actions stay grouped without merging workflows', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const js = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(html, /data-action="run"/);
  assert.match(html, /data-action="publish"/);
  assert.match(html, /data-more="export"/);
  assert.match(html, /data-more="import"/);
  assert.match(html, /data-more="sandbox"/);
  assert.match(html, /data-more="script-github"/);
  assert.match(js, /action === 'upgrade'/);
  assert.match(js, /parseGithubInput|upgrade\/github/);
});

test('support button and Pi QR asset exist', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const js = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(html, /💛 Support/);
  assert.match(html, /GAQAZ5XLWREKQYMMN247A44PNPLAKRORZOPZNVG3CDPCSSFMEVFIYJJL/);
  assert.match(html, /0905428801/);
  assert.match(html, /support-pi-qr\.jpg/);
  assert.match(html, /img\.vietqr\.io\/image\/MB-0905428801/);
  assert.match(js, /openSupport/);
  assert.match(html, /data-more="script-run"/);
  assert.match(html, /data-more="script-github"/);
  assert.match(js, /downloadScript/);
  assert.match(js, /rollbackLast/);
  assert.equal(fs.existsSync(new URL('../public/support-pi-qr.jpg', import.meta.url)), true);
  assert.equal(fs.existsSync(new URL('../fallback/run-docker-app.ps1', import.meta.url)), true);
  assert.equal(fs.existsSync(new URL('../fallback/GitHub-ZIP-Image-Publisher-v5.0.ps1', import.meta.url)), true);
});

test('preview back bar returns to the current project', () => {
  const src = fs.readFileSync(new URL('../src/preview.js', import.meta.url), 'utf8');
  assert.match(src, /\?p=/);
  assert.match(src, /builderHome/);
  const js = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(js, /paf\.projectId/);
  assert.match(js, /savedProjectId/);
});

test('release Actions failures expose a diagnostic repair action in the chat UI', () => {
  const text = fs.readFileSync('public/app.js', 'utf8');
  assert.match(text, /github_actions_failed/);
  assert.match(text, /renderRepairAction\(result\.diagnosis\)/);
});

test('failed jobs expose a direct AI repair action in the chat UI', () => {
  const text = fs.readFileSync('public/app.js', 'utf8');
  assert.match(text, /renderRepairAction\(failure\)/);
  assert.match(text, /Diagnose & Fix/);
  assert.match(text, /Fix \$\{securityCount > 1/);
});

test('reopened security-blocked plans offer a safe repair action', () => {
  const text = fs.readFileSync('public/app.js', 'utf8');
  assert.match(text, /const savedSecurityScan = Number\(p\.security\?\.critical\) > 0 \? p\.security : p\.tests\?\.scan/);
  assert.match(text, /savedSecurityReport = \[/);
  assert.match(text, /const blockingScan = result\.tested\?\.scan \|\| result\.security/);
  assert.match(text, /function renderSecurityRepairAction\(scan\)/);
  assert.match(text, /the security gate will run again and cannot be bypassed/i);
  assert.match(text, /Fix \$\{securityCount > 1 \? `\$\{securityCount\} security issues`/);
});

test('AI Provider UI uses Add/Save flow and selected model pair without legacy mode controls', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const js = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(html, /id="hubAdd"/);
  assert.match(html, /id="saveSettings"/);
  assert.match(html, /id="hubList"/);
  assert.match(html, /id="hubLoadModels"/);
  assert.doesNotMatch(html, /data-tab="settings"/);
  assert.match(html, /id="hubKey"/);
  assert.doesNotMatch(html, /id="setProvider"/);
  assert.doesNotMatch(html, />AUTO<\/option>/);
  assert.match(js, /function loadHub/);
  assert.match(js, /loadHub\(\)/);
});

test('main AI selector exposes connected providers and routes provider selection immediately', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const js = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(html, /id="aiSelect" aria-label="AI provider"/);
  assert.match(js, /renderProviderSelector/);
  assert.match(js, /preferredProvider/);
});

test('preview return preserves the active project history', () => {
  const src = fs.readFileSync(new URL('../src/preview.js', import.meta.url), 'utf8');
  const js = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(src, /\?p=\$\{id\}/);
  assert.match(js, /workHistory/);
  assert.match(js, /rememberProject\(id\)/);
});

test('Diagnose and Advisor are not top-level quick actions', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /data-action="diagnose"/);
  assert.doesNotMatch(html, /data-action="advisor"/);
  // Diagnosis is internal (failure card + chat); the Advisor UI is no longer part of index.html (backend routes remain).
});

test('settings sheet remains scrollable so fields are not clipped', () => {
  const css = fs.readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  assert.match(css, /#settings \.sheet\{[^}]*overflow:\s*auto/);
  assert.doesNotMatch(css, /max-height:740px\)\{#settings \.compactInfo\{display:none/);
});

test('preview shows the plain Docker-free notice, not the old "limited preview" warning', () => {
  const chrome = fs.readFileSync(new URL('../src/preview.js', import.meta.url), 'utf8');
  const ui = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const i18n = fs.readFileSync(new URL('../public/i18n.js', import.meta.url), 'utf8');
  assert.doesNotMatch(chrome, /Limited preview|main page only/);
  assert.doesNotMatch(ui, /Preview is limited: main page only/);
  assert.match(i18n, /Preview không hỗ trợ Docker/);
  assert.match(i18n, /Docker isn't available in preview/);
});

test('chat compacting collapses repeated GHCR smoke errors', () => {
  const js = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(js, /function compactNotice/);
  assert.match(js, /shouldSkipNotice/);
});

test('Upgrade UI resumes saved work instead of presenting an approval gate', () => {
  const js = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(js, /Continue Upgrade/);
  assert.match(js, /upgrade\/resume/);
  const start = js.indexOf('function renderUpgradePlan');
  const end = js.indexOf('async function startDiagnose', start);
  const block = js.slice(start, end);
  assert.doesNotMatch(block, /Apply high-risk upgrade/);
  assert.doesNotMatch(block, /Apply Upgrade/);
});
