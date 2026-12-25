import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.GEMINI_API_KEY ??= 'test';
process.env.GAPI_TOKEN = 'secret';
const { askGapi, say } = await import('../src/gapi.js');

const dir = await mkdtemp(join(tmpdir(), 'gemini-stt-test-'));
after(() => rm(dir, { recursive: true, force: true }));
const audio = join(dir, 'a.ogg');
await writeFile(audio, 'opus');

const said = (speaker, text) => ({ speaker, text });

// Gapi answering /transcribe with `answer`; returns the requests it got.
function mockGapi(t, answer) {
  const requests = [];
  t.mock.method(console, 'log', line => requests.logged.push(line));
  requests.logged = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ call: `${init.method} ${url}`, ...init });
    return init.method === 'DELETE' ? Response.json({ audio_deleted: true }) : answer();
  });
  return requests;
}

const result = (segments, share = { uz: 1 }) => () => Response.json({ language: { code: 'uz', share }, segments }, { headers: { 'x-job-id': 'j1' } });

test('one speaker comes back as plain text, and the audio is deleted at Gapi', async t => {
  const requests = mockGapi(t, result([said(0, 'Assalomu alaykum.'), said(0, 'Hisobot tayyor.')]));
  assert.equal(await askGapi(audio), 'Assalomu alaykum. Hisobot tayyor.');
  assert.deepEqual(requests.map(r => r.call), ['POST https://console.gapi.uz/v1/transcribe', 'DELETE https://console.gapi.uz/v1/jobs/j1/audio']);
  assert.equal(requests[0].headers.authorization, 'Bearer secret');
  assert.equal(await requests[0].body.get('file').text(), 'opus');
  const settings = JSON.parse(requests[0].body.get('settings'));
  assert.equal(settings.speaker_identification, false);
  assert.equal(settings.enroll, 'off');
});

test('several speakers are labelled the way Gemini labels them', async t => {
  mockGapi(t, result([said(0, 'Salom.'), said(0, 'Tayyormi?'), said(1, 'Ha.'), said(0, 'Zo‘r.')]));
  assert.equal(await askGapi(audio), 'Speaker 1:\nSalom. Tayyormi?\n\nSpeaker 2:\nHa.\n\nSpeaker 1:\nZo‘r.');
});

test('it leaves the audio to Gemini when it is not Uzbek, or too short to tell', async t => {
  const russian = mockGapi(t, result([said(0, 'Привет')], { ru: 0.7, uz: 0.3 }));
  assert.equal(await askGapi(audio), undefined);
  assert.match(russian.logged[0], /only 30% Uzbek; asking Gemini/);
  assert.equal(russian.at(-1).method, 'DELETE');
  t.mock.restoreAll();
  mockGapi(t, () => Response.json({ language: null, segments: [said(0, 'Ha')] }, { headers: { 'x-job-id': 'j2' } }));
  assert.equal(await askGapi(audio), undefined);
});

test('it leaves the audio to Gemini when the free minutes are used up, and asks again next time', async t => {
  const requests = mockGapi(t, () => Response.json({ error: 'insufficient_balance' }, { status: 429 }));
  assert.equal(await askGapi(audio), undefined);
  assert.equal(await askGapi(audio), undefined);
  assert.equal(requests.length, 2);
  assert.match(requests.logged[0], /429 .*insufficient_balance/);
});

test('after a timeout it is skipped for a while', async t => {
  const requests = mockGapi(t, () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  });
  assert.equal(await askGapi(audio), undefined);
  assert.equal(await askGapi(audio), undefined);
  assert.equal(requests.length, 1);
});

test('say asks for a voice message in the chosen style', async t => {
  const requests = mockGapi(t, () => new Response('OggS', { headers: { 'content-type': 'audio/ogg' } }));
  assert.equal((await say('Salom!', 'warm')).toString(), 'OggS');
  assert.equal(requests[0].call, 'POST https://console.gapi.uz/v1/tts');
  assert.equal(requests[0].headers.authorization, 'Bearer secret');
  assert.deepEqual(JSON.parse(requests[0].body), { text: 'Salom!', voice: 'zebo', role: 'assistant', style: 'warm', format: 'ogg', sample_rate: 48000 });
});

test('say passes the reason on when there is no voice', async t => {
  mockGapi(t, () => Response.json({ error: 'insufficient_balance' }, { status: 429 }));
  await assert.rejects(say('Salom!', 'warm'), /Gapi 429.*insufficient_balance/);
});
