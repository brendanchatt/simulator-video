const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const cli = path.resolve(__dirname, '../index.js');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'simulator-video-test-'));
const video = path.join(scratch, 'synthetic.mp4');

test.before(() => {
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
    '-i', 'testsrc2=size=160x120:rate=60', '-t', '2',
    '-c:v', 'mpeg4', video,
  ]);
});
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

function frameMap(output, extra = []) {
  execFileSync(process.execPath, [cli, 'frame-map', video,
    '--start', '250ms', '--duration', '1s', '--fps', '12',
    '--width', '160', '--columns', '2', '--rows', '3',
    '--out', output, ...extra], { stdio: 'pipe' });
  return JSON.parse(fs.readFileSync(path.join(output, 'manifest.json'), 'utf8'));
}

test('contact sheets cover every extracted frame with timestamps and image files', () => {
  const output = path.join(scratch, 'standard');
  const manifest = frameMap(output);
  assert.equal(manifest.extracted.frameCount, 12);
  assert.equal(manifest.frames.length, 12);
  assert.equal(manifest.frames[0].timestampMs, 250);
  assert.equal(manifest.frames[11].timestampMs, Math.round(250 + 11 * 1000 / 12));
  for (const frame of manifest.frames) {
    assert.ok(fs.statSync(path.join(output, frame.file)).size > 0);
  }
  const sheets = manifest.extracted.contactSheets;
  assert.equal(sheets.length, 2);
  assert.deepEqual(sheets.map(s => [s.startFrame, s.endFrame]), [[0, 5], [6, 11]]);
  for (const sheet of sheets) {
    const metadata = JSON.parse(execFileSync('ffprobe', [
      '-v', 'error', '-show_streams', '-of', 'json', path.join(output, sheet.file),
    ], { encoding: 'utf8' }));
    assert.ok(metadata.streams[0].width > 0);
    assert.ok(metadata.streams[0].height > 0);
  }
});

test('larger tiles split into more sheets without losing frame coverage', () => {
  const output = path.join(scratch, 'large');
  const manifest = frameMap(output, ['--width', '320', '--sheet-max-width', '320']);
  const sheets = manifest.extracted.contactSheets;
  assert.equal(sheets.length, 4);
  assert.ok(sheets.every(s => s.columns === 1));
  assert.deepEqual(sheets.flatMap(s =>
    Array.from({ length: s.endFrame - s.startFrame + 1 }, (_, i) => s.startFrame + i)),
  Array.from({ length: 12 }, (_, i) => i));
});

test('oversized frame requests fail before creating partial output', () => {
  const output = path.join(scratch, 'over-limit');
  const result = spawnSync(process.execPath, [cli, 'frame-map', video,
    '--duration', '2s', '--fps', '60', '--max-frames', '10', '--out', output],
  { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /exceeds --max-frames 10/);
  assert.equal(fs.existsSync(output), false);
});
