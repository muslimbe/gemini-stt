import { appendFile, readFile } from 'node:fs/promises';
import { config } from './config.js';
import { log } from './logger.js';

// Dollars per 1M tokens on the paid tier; `text` output includes thinking.
// Keyed by the model that answered: Google routes retired names to newer ones
// (gemini-3.5-flash → 3.6-flash). `then` holds from 2027-01-01.
// https://aistudio.google.com/docs/pricing, checked 2026-12-24
const PRICES = {
  'gemini-3.6-flash': { input: 0.75, text: 3.75, then: { input: 1.5, text: 7.5 } },
  'gemini-3.5-flash-lite': { input: 0.3, text: 2.5 },
  'gemini-3.8-flash-tts': { input: 0.5, audio: 9, then: { input: 1, audio: 18 } },
  'gemini-3.8-flash-lite-tts': { input: 0.5, audio: 6, then: { input: 1, audio: 12 } },
  'gemini-3.1-flash-tts-preview': { input: 1, audio: 20 },
  'gemini-nano-banana-3': { input: 1.5, text: 7.5, image: 30 },
};
const NEW_PRICES_FROM = new Date('2027-01-01T00:00:00Z');

// What one answer cost in dollars, or null for a model whose price isn't known.
export function costOf(model, usage = {}, at = new Date()) {
  const known = PRICES[model];
  if (!known) return null;
  const price = at >= NEW_PRICES_FROM && known.then ? known.then : known;
  const main = price.audio ?? price.image ?? price.text;
  const details = usage.candidatesTokensDetails ?? [{ tokenCount: usage.candidatesTokenCount }];
  const output = details.reduce((sum, d) => sum + (d.tokenCount ?? 0) * (price[d.modality?.toLowerCase()] ?? main), 0);
  const thinking = (usage.thoughtsTokenCount ?? 0) * (price.text ?? main);
  return ((usage.promptTokenCount ?? 0) * price.input + output + thinking) / 1_000_000;
}

// Every request to Gemini goes through here, so what it cost is written down.
// `kind`: transcripts, speech or pictures. Answers `{ response, cost }`.
export async function askGemini(client, kind, request) {
  const response = await client.models.generateContent(request);
  const model = response.modelVersion ?? request.model;
  const cost = costOf(model, response.usageMetadata);
  const row = JSON.stringify({ at: new Date().toISOString(), kind, model, usd: cost });
  // The answer is paid for already: a full disk must not lose it.
  await appendFile(config.usageFile, row + '\n').catch(err => log(`  can't write down the cost: ${err.message}`));
  return { response, cost };
}

const dayOf = date => date.toLocaleDateString('sv-SE'); // YYYY-MM-DD, local time
const dollars = usd => `$${usd.toFixed(usd < 0.1 ? 3 : 2)}`;

// What the last `days` days cost (today included), by day and kind, as text.
export async function spending(days, now = new Date()) {
  const rows = await readRows();
  if (!rows.length) return 'Nothing written down yet.';
  const first = dayOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1));
  const recent = rows.filter(row => row.day >= first);
  return [
    `Total since ${first}: ${sumUp(recent)}`,
    ...[...Map.groupBy(recent, row => row.day)].map(([day, some]) => `${day}: ${sumUp(some)}`),
    `Written down since ${rows[0].day}: ${sumUp(rows)}`,
    'Counted from tokens and list prices; the exact bill and the balance are at aistudio.google.com/billing.',
  ].join('\n');
}

async function readRows() {
  const text = await readFile(config.usageFile, 'utf8').catch(err => {
    if (err.code === 'ENOENT') return ''; // nothing asked yet
    throw err;
  });
  return text
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line))
    .map(row => ({ ...row, day: dayOf(new Date(row.at)) }));
}

function sumUp(rows) {
  const total = some => some.reduce((sum, row) => sum + (row.usd ?? 0), 0);
  const kinds = [...Map.groupBy(rows, row => row.kind)].map(([kind, some]) => `${kind} ${dollars(total(some))} (${some.length})`);
  const unknown = [...new Set(rows.filter(row => row.usd === null).map(row => row.model))];
  const parts = kinds.length ? ` = ${kinds.join(' + ')}` : '';
  return dollars(total(rows)) + parts + (unknown.length ? `; price unknown: ${unknown.join(', ')}` : '');
}
