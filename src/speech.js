import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { config } from './config.js';
import { createClient, extractReason } from './gemini.js';
import { log } from './logger.js';
import { askGemini } from './usage.js';

const exec = promisify(execFile);
const gemini = createClient(config.geminiApiKey);

const MODEL_TIMEOUT_MS = 60_000;
const TRIES = 2;
const MAX_OUTPUT = 64 * 1024 * 1024;

// 24 kHz mono 16-bit PCM: what speak() answers with and toAac() takes.
const RATE = 24000;
const PCM = ['-f', 's16le', '-ar', String(RATE), '-ac', '1'];

// All lines go to Gemini in one request, since the free tier allows only 10 a
// day per model, and it makes them sound like one person talking. The tag asks
// for a pause between two lines. It comes out anywhere from 1 to 9 s long, so
// the lines are told apart by the longest pauses, which must stand out from
// the ones inside a line (up to about 0.6 s).
const LINE_BREAK = '\n\n[long pause]\n\n';
const MIN_BREAK_SECONDS = 0.7;
const STANDS_OUT = 1.5; // times longer than the longest pause inside a line
const QUIET = 330; // of 32768: -40 dB
const WINDOW = RATE / 100; // 10 ms
const EDGE = 5; // windows of quiet kept around a line

// Reads the lines aloud in one of Gemini's voices; one PCM buffer per line. A
// model that ran the lines together gets a second try; one that is out of quota
// or busy gives way to the next at once.
export async function speak({ lines, voice }) {
  const failures = [];
  for (const model of config.ttsModels) {
    try {
      for (let attempt = 1; attempt <= TRIES; attempt++) {
        const start = Date.now();
        const spoken = splitAtPauses(await ask(model, lines.join(LINE_BREAK), voice), lines.length);
        if (spoken) {
          log(`✓ speech · ${model} · ${voice} · ${lines.length} lines → ${spoken.map(pcm => `${(pcm.length / 2 / RATE).toFixed(1)}s`).join(' ')} · ${Date.now() - start}ms`);
          return spoken;
        }
        log(`  speech: ${model}: no clear pauses between the ${lines.length} lines (try ${attempt})`);
      }
      failures.push(`${model}: no clear pauses between the lines`);
    } catch (err) {
      failures.push(`${model}: ${extractReason(err).slice(0, 80)}`);
      log(`  speech: ${failures.at(-1)}`);
    }
  }
  throw new Error(`No speech model could read the text. ${failures.join('; ')}`);
}

// PCM to AAC (ADTS frames), the one audio format every player takes in an MP4.
export const toAac = pcm => ffmpeg(pcm, [...PCM, '-i', 'pipe:0', '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-f', 'adts', 'pipe:1']);

async function ask(model, text, voice) {
  const { response } = await askGemini(gemini, 'speech', {
    model,
    contents: text,
    config: {
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
      abortSignal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
    },
  });
  const sound = response.candidates?.[0]?.content?.parts?.find(p => p.inlineData)?.inlineData;
  if (!sound) throw new Error(`gave no sound (${response.candidates?.[0]?.finishReason ?? 'no answer'})`);
  // Some models answer with a WAV, others with bare PCM (audio/L16;codec=pcm;rate=24000).
  const bare = /l16/i.test(sound.mimeType) ? PCM : [];
  return ffmpeg(Buffer.from(sound.data, 'base64'), [...bare, '-i', 'pipe:0', ...PCM, 'pipe:1']);
}

// Cuts the sound into `count` lines at its longest pauses, the quiet around each
// line cut off; null when those pauses don't stand out.
export function splitAtPauses(pcm, count) {
  const loud = [];
  for (let w = 0; w < Math.floor(pcm.length / 2 / WINDOW); w++) if (isLoud(pcm, w)) loud.push(w);
  if (!loud.length) return null;
  const pauses = loud.slice(1).map((w, i) => ({ from: loud[i], to: w, length: w - loud[i] })).sort((a, b) => b.length - a.length);
  const breaks = pauses.slice(0, count - 1);
  const shortest = breaks.at(-1)?.length ?? Infinity;
  const inside = pauses[count - 1]?.length ?? 0;
  if (breaks.length < count - 1 || shortest < (MIN_BREAK_SECONDS * RATE) / WINDOW || shortest < inside * STANDS_OUT) return null;

  breaks.sort((a, b) => a.from - b.from);
  const starts = [loud[0], ...breaks.map(p => p.to)];
  const ends = [...breaks.map(p => p.from), loud.at(-1)];
  return starts.map((from, i) => pcm.subarray(Math.max(0, from - EDGE) * WINDOW * 2, (ends[i] + 1 + EDGE) * WINDOW * 2));
}

function isLoud(pcm, window) {
  for (let i = window * WINDOW; i < (window + 1) * WINDOW; i++) if (Math.abs(pcm.readInt16LE(i * 2)) > QUIET) return true;
  return false;
}

async function ffmpeg(input, args) {
  const run = exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args], { encoding: 'buffer', maxBuffer: MAX_OUTPUT, timeout: 60_000 });
  run.child.stdin.on('error', () => {}); // ffmpeg gone early: its exit error says why
  run.child.stdin.end(input);
  return (await run).stdout;
}
