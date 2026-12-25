import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compress } from '../src/video.js';

const dir = await mkdtemp(join(tmpdir(), 'gemini-stt-test-'));
after(() => rm(dir, { recursive: true, force: true }));

function makeVideo(name, size, ...options) {
  const path = join(dir, name);
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc=duration=2:size=${size}:rate=10`, ...options, path]);
  return path;
}

test('compress makes a video smaller, at most 1080 pixels on its short side', async () => {
  const input = makeVideo('phone.mp4', '1441x2561', '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', '-pix_fmt', 'yuv444p');
  const output = join(dir, 'small.mp4');
  const heard = [];
  const result = await compress(input, output, p => heard.push(p));
  assert.equal(result.width, 1080);
  assert.equal(result.height % 2, 0);
  assert.equal(result.duration, 2);
  assert.equal(result.size, (await stat(output)).size);
  assert.ok(result.size < (await stat(input)).size);
  assert.ok(heard.every(p => p >= 0 && p <= 100));
});

test('compress leaves a small landscape video its size, with its sound', async () => {
  const input = makeVideo('screen.mp4', '641x361', '-f', 'lavfi', '-i', 'sine=duration=2', '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv444p');
  const { width, height } = await compress(input, join(dir, 'screen-small.mp4'));
  assert.deepEqual([width, height], [640, 360]);
});

test('compress says so when nothing is gained', async () => {
  const input = makeVideo('tiny.mp4', '320x240', '-c:v', 'libx264', '-crf', '45');
  await assert.rejects(compress(input, join(dir, 'tiny-small.mp4')), /allaqachon/);
});
