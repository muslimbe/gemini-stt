import test from 'node:test';
import assert from 'node:assert/strict';

process.env.GEMINI_API_KEY ??= 'test';
const { draw } = await import('../src/picture.js');

// Gemini answering with `candidate`; returns the requests it got.
function mockGemini(t, candidate) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(init.body) });
    return Response.json({ candidates: [candidate] });
  });
  return requests;
}

test('draw asks for one picture of the given shape and returns its bytes', async t => {
  const requests = mockGemini(t, { content: { parts: [{ inlineData: { mimeType: 'image/jpeg', data: Buffer.from('jpeg').toString('base64') } }] } });
  assert.deepEqual(await draw({ prompt: 'a dairy shelf', aspectRatio: '4:3' }), Buffer.from('jpeg'));
  assert.match(requests[0].url, /models\/gemini-nano-banana-3:generateContent/);
  assert.equal(requests[0].body.contents[0].parts[0].text, 'a dairy shelf');
  assert.deepEqual(requests[0].body.generationConfig.imageConfig, { aspectRatio: '4:3', imageSize: '1K' });
});

test('draw says why when Gemini refuses', async t => {
  mockGemini(t, { finishReason: 'IMAGE_SAFETY' });
  await assert.rejects(draw({ prompt: 'x', aspectRatio: '1:1' }), /drew nothing \(IMAGE_SAFETY\)/);
});
