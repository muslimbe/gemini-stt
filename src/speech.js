import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { config } from './config.js';
import { createClient, extractReason } from './gemini.js';
import { log } from './logger.js';

const exec = promisify(execFile);
const gemini = createClient(config.geminiApiKey);

const MODEL_TIMEOUT_MS = 60_000;
const MAX_OUTPUT = 64 * 1024 * 1024;

// 24 kHz mono 16-bit PCM: what speak() answers with and toAac() takes.
const RATE = 24000;
const PCM = ['-f', 's16le', '-ar', String(RATE), '-ac', '1'];

// All lines go to Gemini in one request, since the free tier allows only 10 a
// day per model, and it makes them sound like one person talking. The tag puts
// a pause of about 3 s between two lines; the pauses inside a line stay under 1 s.
const LINE_BREAK = '\n\n[long pause]\n\n';
const BREAK_SECONDS = 1.5;
const QUIET = 330; // of 32768: -40 dB
const WINDOW = RATE / 100; // 10 ms
const EDGE = 5; // windows of quiet kept around a line

// Reads the lines aloud in one of Gemini's voices; one PCM buffer per line. A
// model that is out of quota, busy, or doesn't pause where told gives way to the next.
export async function speak({ lines, voice }) {
  let failure;
  for (const model of config.ttsModels) {
    const start = Date.now();
    try {
      const spoken = splitAtPauses(await ask(model, lines.join(LINE_BREAK), voice));
      if (spoken.length !== lines.length) throw new Error(`read ${lines.length} lines as ${spoken.length}`);
      log(`✓ speech · ${model} · ${voice} · ${lines.length} lines → ${spoken.map(pcm => `${(pcm.length / 2 / RATE).toFixed(1)}s`).join(' ')} · ${Date.now() - start}ms`);
      return spoken;
    } catch (err) {
      failure = err;
      log(`  speech: ${model}: ${extractReason(err)}`);
    }
  }
  throw new Error(`No speech model could read the text. The last one: ${extractReason(failure)}`);
}

// PCM to AAC (ADTS frames), the one audio format every player takes in an MP4.
export const toAac = pcm => ffmpeg(pcm, [...PCM, '-i', 'pipe:0', '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-f', 'adts', 'pipe:1']);

async function ask(model, text, voice) {
  const response = await gemini.models.generateContent({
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

// The stretches of sound between pauses of BREAK_SECONDS or more, the quiet around each cut off.
export function splitAtPauses(pcm) {
  const parts = [];
  const windows = Math.floor(pcm.length / 2 / WINDOW);
  for (let w = 0; w < windows; w++) {
    if (!isLoud(pcm, w)) continue;
    const part = parts.at(-1);
    if (part && w - part.to < (BREAK_SECONDS * RATE) / WINDOW) part.to = w;
    else parts.push({ from: w, to: w });
  }
  return parts.map(({ from, to }) => pcm.subarray(Math.max(0, from - EDGE) * WINDOW * 2, Math.min(windows, to + 1 + EDGE) * WINDOW * 2));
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
