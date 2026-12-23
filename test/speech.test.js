import test from 'node:test';
import assert from 'node:assert/strict';

process.env.GEMINI_API_KEY ??= 'test';
const { speak, toAac } = await import('../src/speech.js');

const RATE = 24000;
const quiet = seconds => Buffer.alloc(Math.round(seconds * RATE) * 2);
function tone(seconds) {
  const pcm = quiet(seconds);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(9000 * Math.sin(i / 10)), i * 2);
  return pcm;
}
const sound = (...parts) => ({ inlineData: { mimeType: `audio/L16;codec=pcm;rate=${RATE}`, data: Buffer.concat(parts).toString('base64') } });

// Gemini answering each model in turn; returns the requests it got.
function mockGemini(t, answers) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const answer = answers[requests.length];
    requests.push({ model: /models\/([^:]+):/.exec(String(url))[1], body: JSON.parse(init.body) });
    if (answer === 'quota') return Response.json({ error: { code: 429, message: 'You exceeded your current quota' } }, { status: 429 });
    return Response.json({ candidates: [{ content: { parts: [answer] } }] });
  });
  return requests;
}

test('speak reads all lines in one request and splits them at the long pauses', async t => {
  // The first line has a comma's pause inside; the model adds quiet at both ends.
  const requests = mockGemini(t, [sound(quiet(0.3), tone(1), quiet(0.6), tone(1), quiet(3), tone(1.5), quiet(0.5))]);
  const spoken = await speak({ lines: ['Здесь, в меню, нажмите «Слева».', 'Готово.'], voice: 'Kore' });
  assert.deepEqual(spoken.map(pcm => Math.round((pcm.length / 2 / RATE) * 10) / 10), [2.7, 1.6]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.contents[0].parts[0].text, 'Здесь, в меню, нажмите «Слева».\n\n[long pause]\n\nГотово.');
  assert.equal(requests[0].body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Kore');
});

test('speak moves on from a model out of quota and from one that ran the lines together', async t => {
  const requests = mockGemini(t, ['quota', sound(tone(1), quiet(0.5), tone(1)), sound(tone(1), quiet(3), tone(1))]);
  assert.equal((await speak({ lines: ['Раз.', 'Два.'], voice: 'Kore' })).length, 2);
  assert.deepEqual(requests.map(r => r.model), ['gemini-3.8-flash-tts', 'gemini-3.1-flash-tts-preview', 'gemini-3.8-flash-lite-tts']);
});

test('speak says why when no model could read the text', async t => {
  mockGemini(t, ['quota', 'quota', 'quota']);
  await assert.rejects(speak({ lines: ['Раз.'], voice: 'Kore' }), /No speech model could read the text.*429 You exceeded your current quota/);
});

test('toAac makes ADTS frames of 48 kHz mono AAC-LC', async () => {
  const aac = await toAac(tone(1));
  assert.equal(aac.readUInt16BE(0) & 0xfff6, 0xfff0); // ADTS sync word
  assert.equal(aac[2] >> 6, 1); // AAC-LC
  assert.equal((aac[2] >> 2) & 15, 3); // 48 kHz
  assert.equal(((aac[2] & 1) << 2) | (aac[3] >> 6), 1); // mono
});
