import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = await mkdtemp(join(tmpdir(), 'gemini-stt-test-'));
after(() => rm(dir, { recursive: true, force: true }));
process.env.GEMINI_API_KEY ??= 'test';
process.env.TZ = 'Asia/Tashkent';
process.env.USAGE_FILE = join(dir, 'gemini.jsonl');
const { askGemini, costOf, spending } = await import('../src/usage.js');

const DECEMBER = new Date('2026-12-24T10:00:00Z');
const round = usd => Math.round(usd * 1e5) / 1e5;

test('costOf prices a picture with its thinking, as Gemini reported it', () => {
  const usage = { promptTokenCount: 38, candidatesTokenCount: 1120, candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 1120 }], thoughtsTokenCount: 1800 };
  assert.equal(round(costOf('gemini-nano-banana-3', usage, DECEMBER)), 0.04716);
});

test('costOf follows the price rise of 2027 and knows no price for an unknown model', () => {
  const usage = { promptTokenCount: 1_000_000, candidatesTokenCount: 100_000 };
  assert.equal(costOf('gemini-3.6-flash', usage, DECEMBER), 1.125);
  assert.equal(costOf('gemini-3.6-flash', usage, new Date('2027-01-02T00:00:00Z')), 2.25);
  assert.equal(costOf('gemini-3.5-flash-lite', usage, new Date('2027-01-02T00:00:00Z')), 0.55);
  assert.equal(costOf('gemini-9', usage, DECEMBER), null);
});

test('askGemini writes down the cost under the model that answered', async () => {
  const answer = { modelVersion: 'gemini-3.6-flash', usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100 } };
  const client = { models: { generateContent: async () => answer } };
  const { response, cost } = await askGemini(client, 'transcripts', { model: 'gemini-3.5-flash' });
  assert.equal(response, answer);
  const row = JSON.parse(await readFile(process.env.USAGE_FILE, 'utf8'));
  assert.deepEqual({ ...row, at: '' }, { at: '', kind: 'transcripts', model: 'gemini-3.6-flash', usd: cost });
});

test('spending sums up by day in local time, and by kind', async () => {
  const rows = [
    { at: '2026-12-20T10:00:00Z', kind: 'speech', model: 'a', usd: 0.01 },
    { at: '2026-12-23T18:59:00Z', kind: 'pictures', model: 'b', usd: 0.2 }, // 23:59 in Tashkent
    { at: '2026-12-23T19:01:00Z', kind: 'pictures', model: 'b', usd: 0.05 }, // the 24th there
    { at: '2026-12-24T09:00:00Z', kind: 'transcripts', model: 'new-one', usd: null },
  ];
  await writeFile(process.env.USAGE_FILE, rows.map(row => JSON.stringify(row) + '\n').join(''));
  assert.deepEqual((await spending(2, DECEMBER)).split('\n').slice(0, 4), [
    'Total since 2026-12-23: $0.25 = pictures $0.25 (2) + transcripts $0.000 (1); price unknown: new-one',
    '2026-12-23: $0.20 = pictures $0.20 (1)',
    '2026-12-24: $0.050 = pictures $0.050 (1) + transcripts $0.000 (1); price unknown: new-one',
    'Written down since 2026-12-20: $0.26 = speech $0.010 (1) + pictures $0.25 (2) + transcripts $0.000 (1); price unknown: new-one',
  ]);
});

test('spending says so when nothing is written down', async () => {
  await rm(process.env.USAGE_FILE);
  assert.equal(await spending(7), 'Nothing written down yet.');
});
