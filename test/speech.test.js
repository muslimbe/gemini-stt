import test from 'node:test';
import assert from 'node:assert/strict';

process.env.GEMINI_API_KEY ??= 'test';
const { speak, splitAtPauses, toAac } = await import('../src/speech.js');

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
  const together = sound(tone(1), quiet(0.5), tone(1));
  const requests = mockGemini(t, ['quota', together, together, sound(tone(1), quiet(3), tone(1))]);
  assert.equal((await speak({ lines: ['Раз.', 'Два.'], voice: 'Kore' })).length, 2);
  assert.deepEqual(requests.map(r => r.model), ['gemini-3.8-flash-tts', 'gemini-3.1-flash-tts-preview', 'gemini-3.1-flash-tts-preview', 'gemini-3.8-flash-lite-tts']);
});

test('splitAtPauses takes the longest pauses, however short, when they stand out', () => {
  const lengths = parts => parts?.map(pcm => Math.round((pcm.length / 2 / RATE) * 10) / 10);
  // The pauses Gemini made in an Uzbek clip: 0.98 and 0.96 s between lines, 0.5 s inside one.
  const uzbek = Buffer.concat([quiet(0.2), tone(4), quiet(0.51), tone(2), quiet(0.98), tone(2), quiet(0.96), tone(3), quiet(0.2)]);
  assert.deepEqual(lengths(splitAtPauses(uzbek, 3)), [6.6, 2.1, 3.1]);
  assert.equal(splitAtPauses(Buffer.concat([tone(1), quiet(0.9), tone(1), quiet(0.8), tone(1)]), 2), null);
  assert.equal(splitAtPauses(quiet(2), 1), null);
  assert.deepEqual(lengths(splitAtPauses(Buffer.concat([quiet(1), tone(1), quiet(0.8), tone(1), quiet(1)]), 1)), [2.9]);
});

test('speak says why when no model could read the text', async t => {
  mockGemini(t, ['quota', 'quota', 'quota']);
  await assert.rejects(speak({ lines: ['Раз.'], voice: 'Kore' }), /3\.8-flash-tts: 429 You exceeded.*3\.1-flash-tts-preview: 429 You exceeded/);
});

test('toAac makes ADTS frames of 48 kHz mono AAC-LC', async () => {
  const aac = await toAac(tone(1));
  assert.equal(aac.readUInt16BE(0) & 0xfff6, 0xfff0); // ADTS sync word
  assert.equal(aac[2] >> 6, 1); // AAC-LC
  assert.equal((aac[2] >> 2) & 15, 3); // 48 kHz
  assert.equal(((aac[2] & 1) << 2) | (aac[3] >> 6), 1); // mono
});
