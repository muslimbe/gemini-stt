import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Telegram } from 'telegraf';
import { downloadFile } from '../src/download.js';

const tempDir = () => mkdtemp(join(tmpdir(), 'gemini-stt-test-'));

// Telegram's client, with getFile answering `filePath`.
function telegram(filePath) {
  const tg = new Telegram('1:token');
  tg.callApi = async () => ({ file_id: 'f', file_path: filePath });
  return tg;
}

test('downloadFile fetches a file from the cloud Bot API', async t => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(String(url));
    return new Response('cloud bytes');
  });
  const dest = join(await tempDir(), 'input');
  await downloadFile(telegram('videos/file_1.mp4'), 'f', dest);
  assert.equal(await readFile(dest, 'utf8'), 'cloud bytes');
  assert.deepEqual(urls, ['https://api.telegram.org/file/bot1:token/videos/file_1.mp4']);
});

test('downloadFile links to a file the local Bot API server saved', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('nothing to fetch'));
  const saved = join(await tempDir(), 'file_1.mp4');
  await writeFile(saved, 'local bytes');
  const dest = join(await tempDir(), 'input');
  await downloadFile(telegram(saved), 'f', dest);
  assert.equal(await readFile(dest, 'utf8'), 'local bytes');
});
