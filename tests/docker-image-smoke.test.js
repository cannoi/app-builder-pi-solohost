import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

test('release image uses a supported Node runtime and excludes workspace project data', async () => {
  const [pkgText, dockerfile, dockerignore] = await Promise.all([
    fs.readFile(new URL('../package.json', import.meta.url), 'utf8'),
    fs.readFile(new URL('../Dockerfile', import.meta.url), 'utf8'),
    fs.readFile(new URL('../.dockerignore', import.meta.url), 'utf8'),
  ]);
  const requiredMajor = Number(JSON.parse(pkgText).engines.node.match(/>=\s*(\d+)/)?.[1]);
  const imageMajor = Number(dockerfile.match(/^FROM\s+node:(\d+)/m)?.[1]);

  assert.ok(Number.isInteger(requiredMajor), 'package.json must declare a minimum Node major version');
  assert.ok(Number.isInteger(imageMajor), 'Dockerfile must use a versioned Node base image');
  assert.ok(imageMajor >= requiredMajor, `Node ${imageMajor} image must satisfy package Node >=${requiredMajor}`);
  assert.match(dockerignore, /^\/?projects\/?$/m, 'Docker build must not bundle mutable project workspace data');
});

test('Docker entrypoint uses Unix line endings so Alpine can execute its shebang', async () => {
  const entrypoint = await fs.readFile(new URL('../docker-entrypoint.sh', import.meta.url), 'utf8');

  assert.doesNotMatch(entrypoint, /\r/, 'Docker entrypoint must use LF line endings');
});

test('smoke workflow retains failed container logs before removing the container', async () => {
  const workflow = await fs.readFile(new URL('../.github/workflows/docker.yml', import.meta.url), 'utf8');
  const cleanup = workflow.match(/cleanup_smoke\(\) \{([\s\S]*?)\n\s*\}/)?.[1] || '';

  assert.match(workflow, /docker run -d --name paf-smoke/);
  assert.doesNotMatch(workflow, /docker run -d --rm --name paf-smoke/);
  assert.match(cleanup, /docker logs paf-smoke/);
  assert.match(cleanup, /docker rm -f paf-smoke/);
});
