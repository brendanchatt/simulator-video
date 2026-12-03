const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const analyzer = path.resolve(__dirname, '../analyzer/index.js');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'simulator-video-cloud-test-'));
const video = path.join(scratch, 'placeholder.mp4');
const preload = path.join(scratch, 'network-stub.mjs');

// The analyzer reads bytes without decoding; cloud request behavior needs no real video.
fs.writeFileSync(video, 'synthetic input for a mocked cloud request');
fs.writeFileSync(path.join(scratch, 'gcloud'), `#!/bin/sh
if [ "$1" = auth ]; then
  echo test-access-token
else
  echo "\${STUB_PROJECT:-(unset)}"
fi
`, { mode: 0o755 });
fs.writeFileSync(preload, `
globalThis.fetch = async (url) => {
  console.log('MOCK_REQUEST_URL=' + url);
  return { json: async () => ({ candidates: [{ content: { parts: [{ text: 'Mock review' }] } }] }) };
};
`);
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

function analyze(overrides = {}) {
  return spawnSync(process.execPath, ['--import', preload, analyzer, video], {
    encoding: 'utf8',
    env: { ...process.env, PATH: scratch + path.delimiter + process.env.PATH,
      GEMINI_API_KEY: '', GOOGLE_CLOUD_PROJECT: '', GCLOUD_PROJECT: '',
      STUB_PROJECT: '', ...overrides },
  });
}

test('analyzer rejects an unconfigured project instead of choosing an account default', () => {
  const result = analyze();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Set GOOGLE_CLOUD_PROJECT/);
  assert.doesNotMatch(result.stdout, /MOCK_REQUEST_URL/);
});

test('analyzer uses an explicitly supplied project', () => {
  const result = analyze({ GOOGLE_CLOUD_PROJECT: 'example-user-project' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /MOCK_REQUEST_URL=.*\/projects\/example-user-project\//);
});

test('analyzer uses the user configured gcloud project when no env project is supplied', () => {
  const result = analyze({ STUB_PROJECT: 'example-configured-project' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /MOCK_REQUEST_URL=.*\/projects\/example-configured-project\//);
});
