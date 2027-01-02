import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

const manifests = ['docker-compose.yml', 'SOLOHOST-docker-compose.yml'];

test('P3: root and SoloHost Compose manifests actually wire the private worker and egress relay', async () => {
  for (const file of manifests) {
    const text = await fs.readFile(path.resolve(file), 'utf8');
    assert.match(text, /^  sandbox-worker:\s*$/m, `${file}: missing sandbox-worker service`);
    assert.match(text, /^  sandbox-egress:\s*$/m, `${file}: missing sandbox-egress service`);
    assert.match(text, /BUILDER_SANDBOX_WORKER_URL:\s*"http:\/\/sandbox-egress:3128\/worker"/);
    assert.match(text, /BUILDER_SANDBOX_WORKER_TOKEN_FILE:/);
    assert.match(text, /builder_sandbox_auth:\/app\/workspace\/sandbox-auth:ro/);
    assert.match(text, /sandbox_internal:\s*\n\s+internal:\s+true/);
    assert.match(text, /read_only:\s+true/);
    assert.match(text, /cap_drop:\s*\[ALL\]/);
    assert.doesNotMatch(text, /privileged:\s*true|\/var\/run\/docker\.sock|security_opt:/i);
    const worker = text.split('  sandbox-worker:\n')[1].split('  sandbox-egress:\n')[0];
    const relay = text.split('  sandbox-egress:\n')[1].split('\nvolumes:')[0];
    assert.doesNotMatch(worker, /^\s+ports:/m, `${file}: worker port must not be published`);
    assert.doesNotMatch(relay, /^\s+ports:/m, `${file}: egress relay port must not be published`);
  }
});
