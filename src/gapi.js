import { readFile } from 'node:fs/promises';
import { config } from './config.js';
import { log } from './logger.js';

// Gapi (gapi.uz) hears Uzbek better and faster than Gemini, and its first 60
// minutes a day are free. https://console.gapi.uz/docs/api.html
const API = 'https://console.gapi.uz/v1';
export const GAPI_MAX_SECONDS = 5 * 60; // what /transcribe takes

// It answers 3 minutes of audio in about 4 s. After a timeout it is skipped for
// a while, so an outage doesn't slow every message down.
const TIMEOUT_MS = 20_000;
const SAY_TIMEOUT_MS = 130_000;
const PAUSE_MS = 10 * 60 * 1000;
let pausedUntil = 0;

// A new project has everything on. No voiceprints, and nothing about the person.
const SETTINGS = {
  diarization: true,
  language_detection: true,
  speaker_identification: false,
  enroll: 'off',
  gender: false,
  speaker_roles: false,
  call_outcome: false,
  voice_events: false,
  summary: false,
  pii: false,
};

// Below this share of Uzbek, Gemini does better: Gapi is made for Uzbek.
const MIN_UZBEK = 0.8;

// The transcript, or undefined (with the reason logged) when Gemini should do it.
export async function askGapi(path) {
  if (Date.now() < pausedUntil) return undefined;
  try {
    return await transcribe(path);
  } catch (err) {
    if (err.name === 'TimeoutError') pausedUntil = Date.now() + PAUSE_MS;
    log(`  gapi: ${err.message}${err.cause ? ` (${err.cause.message})` : ''}; asking Gemini`);
    return undefined;
  }
}

async function transcribe(path) {
  const form = new FormData();
  form.set('file', new Blob([await readFile(path)]), 'audio.ogg');
  form.set('settings', JSON.stringify(SETTINGS));
  const res = await call('POST', '/transcribe', { body: form, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status !== 200) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
  const result = await res.json();
  void deleteAudio(res.headers.get('x-job-id'));

  const uzbek = result.language?.share?.uz ?? 0;
  if (uzbek < MIN_UZBEK) throw new Error(`only ${Math.round(uzbek * 100)}% Uzbek`);
  const text = asTranscript(result.segments);
  if (!text) throw new Error('empty transcript');
  return text;
}

// Reads an Uzbek text aloud as a Telegram voice message (Ogg Opus). It shares the
// free daily balance with transcribing: 1000 characters cost 3.2 of its 60.
export async function say(text, style) {
  if (!config.gapiToken) throw new Error('GAPI_TOKEN is not set, so there is no voice.');
  const body = JSON.stringify({ text, voice: config.gapiVoice, role: 'assistant', style, format: 'ogg', sample_rate: 48000 });
  const res = await call('POST', '/tts', { body, headers: { ...auth(), 'content-type': 'application/json' }, signal: AbortSignal.timeout(SAY_TIMEOUT_MS) });
  // 202: still not ready after the two minutes Gapi waits.
  if (res.status !== 200) throw new Error(`Gapi ${res.status}: ${(await res.text()).slice(0, 200)}`);
  log(`✓ voice · Gapi · ${config.gapiVoice} · ${text.length} chars`);
  return Buffer.from(await res.arrayBuffer());
}

const auth = () => ({ authorization: `Bearer ${config.gapiToken}` });

const call = (method, path, init = {}) => fetch(API + path, { method, headers: auth(), ...init });

// Otherwise Gapi keeps the recording for 3 days (the text stays for 30).
async function deleteAudio(id) {
  try {
    const res = await call('DELETE', `/jobs/${id}/audio`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
  } catch (err) {
    log(`  gapi: the audio of ${id} was not deleted: ${err.message}`);
  }
}

// The same layout Gemini is asked for in prompt.md: labels only when there is
// more than one speaker.
function asTranscript(segments) {
  const turns = [];
  for (const { speaker, text } of segments) {
    if (!text?.trim()) continue;
    if (turns.at(-1)?.speaker === speaker) turns.at(-1).text += ` ${text.trim()}`;
    else turns.push({ speaker, text: text.trim() });
  }
  if (new Set(turns.map(t => t.speaker)).size < 2) return turns.map(t => t.text).join(' ');
  return turns.map(t => `Speaker ${t.speaker + 1}:\n${t.text}`).join('\n\n');
}
