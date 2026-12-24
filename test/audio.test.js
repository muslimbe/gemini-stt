import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probe, toMp3 } from '../src/audio.js';

const dir = await mkdtemp(join(tmpdir(), 'gemini-stt-test-'));
after(() => rm(dir, { recursive: true, force: true }));

// Two seconds of a test picture, with a tone when `sound`.
function makeVideo(name, sound) {
  const path = join(dir, name);
  const tone = sound ? ['-f', 'lavfi', '-i', 'sine=duration=2'] : [];
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=64x64:rate=5', ...tone, path]);
  return path;
}

test('toMp3 keeps the whole sound of a video', async () => {
  const mp3 = join(dir, 'sound.mp3');
  await toMp3(makeVideo('talk.mp4', true), mp3);
  const { duration } = await probe(mp3);
  assert.ok(Math.abs(duration - 2) < 0.2, `${duration}s`);
});

test('toMp3 says so when the video is silent', async () => {
  await assert.rejects(toMp3(makeVideo('silent.mp4', false), join(dir, 'none.mp3')), /ovoz yo'q/);
});
