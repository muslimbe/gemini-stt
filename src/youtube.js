import { execFile } from 'node:child_process';
import { copyFile, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { config } from './config.js';
import { fmtClock, fmtDuration } from './format.js';
import { log } from './logger.js';

const exec = promisify(execFile);

// Longer videos are almost always streams or compilations nobody meant to send.
const MAX_SECONDS = 5 * 60 * 60;
const INFO_TIMEOUT_MS = 2 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;

// YouTube's player needs a JS runtime to solve its challenges; node is already in the image.
const BASE_ARGS = ['--no-playlist', '--no-warnings', '--js-runtimes', 'node'];

// Only YouTube links: given any URL, yt-dlp would fetch it, internal addresses included.
const HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);

// The first YouTube link in `text`, with or without https://, or null.
export function findYoutubeUrl(text) {
  for (const word of text?.split(/\s+/).map(w => w.replace(/[.,;!?)\]]+$/, '')) ?? []) {
    try {
      const url = new URL(/^https?:\/\//i.test(word) ? word : `https://${word}`);
      if (HOSTS.has(url.hostname.toLowerCase()) && url.pathname.length > 1) return url.href;
    } catch {}
  }
  return null;
}

// Gets a YouTube video ready for the pipeline: `{ title, transcript }` when the
// uploader's own subtitles already are one, otherwise `{ title, path }` with its
// audio downloaded into `dir`. `onInfo({ title, duration })` hears about the
// video before the download starts.
export async function fetchYoutube(url, dir, onInfo = () => {}) {
  const args = await accessArgs(dir);
  const info = JSON.parse(await ytdlp([...args, '--print', '%(.{title,duration,is_live,language,subtitles})j', url], INFO_TIMEOUT_MS));
  if (info.is_live) throw new Error('This is a live stream. Send the link again once it has ended.');
  if (info.duration > MAX_SECONDS) {
    throw new Error(`The video is ${fmtDuration(info.duration)} long; the limit is ${fmtDuration(MAX_SECONDS)}.`);
  }
  await onInfo(info);
  const title = info.title ?? url;

  // A broken subtitle file only costs the fast path; the audio still gets transcribed.
  const transcript = await fromSubtitles(url, dir, args, info).catch(err => {
    log(`  subtitles of ${url} unusable, transcribing the audio: ${err.message}`);
    return null;
  });
  if (transcript) return { title, transcript };

  // Speech needs little bitrate, and everything is re-encoded to 24 kbps Opus anyway.
  const out = await ytdlp([...args, '-f', 'ba[abr<=80]/ba/b', '-o', join(dir, 'youtube.%(ext)s'), '--print', 'after_move:filepath', '--no-simulate', '--no-progress', url], DOWNLOAD_TIMEOUT_MS);
  return { title, path: out.split('\n').at(-1) };
}

// From a server's IP, YouTube often asks to "confirm you're not a bot". Two
// things get past it: a PO token from the bgutil provider (the `pot` service),
// and the cookies of a signed-in account. Each job gets its own copy of the
// cookies, since yt-dlp writes them back when it exits.
async function accessArgs(dir) {
  const args = [...BASE_ARGS];
  if (config.potProviderUrl) args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${config.potProviderUrl}`);
  if (await hasCookies()) {
    const copy = join(dir, 'cookies.txt');
    try {
      await copyFile(config.youtubeCookiesFile, copy);
    } catch (err) {
      throw new Error(`Can't read the YouTube cookies file ${config.youtubeCookiesFile}: ${err.message}. The service runs as user 1000, so on the server: sudo chown 1000 cookies/youtube.txt`, { cause: err });
    }
    args.push('--cookies', copy);
  }
  return args;
}

const hasCookies = async () => (await stat(config.youtubeCookiesFile).catch(() => null))?.isFile() ?? false;

// Subtitles the uploader wrote in the video's own language are as good as a
// transcript and cost nothing. Auto-generated ones aren't used: Gemini does better.
async function fromSubtitles(url, dir, args, { language, subtitles }) {
  if (!language || !subtitles) return null;
  const base = lang => lang.split('-')[0].toLowerCase();
  const lang = Object.keys(subtitles).find(l => l !== 'live_chat' && base(l) === base(language));
  if (!lang) return null;
  await ytdlp([...args, '--skip-download', '--write-subs', '--sub-langs', lang, '--sub-format', 'vtt', '-o', join(dir, 'subs.%(ext)s'), url], INFO_TIMEOUT_MS);
  const file = (await readdir(dir)).find(f => f.startsWith('subs.') && f.endsWith('.vtt'));
  if (!file) throw new Error(`yt-dlp wrote no .vtt file for ${lang}`);
  const transcript = fmtVtt(await readFile(join(dir, file), 'utf8'));
  log(`  ${url}: using the uploader's ${lang} subtitles (${transcript.length} chars)`);
  return transcript || null;
}

// One paragraph per few minutes of video, each starting with its timestamp,
// like the parts of a long Gemini transcript.
const PARAGRAPH_SECONDS = 5 * 60;
const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };

export function fmtVtt(vtt) {
  const paragraphs = [];
  let current = null;
  let last = '';
  for (const cue of vtt.split(/\r?\n\r?\n/)) {
    const lines = cue.split(/\r?\n/);
    const timing = lines.findIndex(l => l.includes('-->'));
    if (timing < 0) continue;
    const text = lines
      .slice(timing + 1)
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, e => ENTITIES[e])
      .replace(/\s+/g, ' ')
      .trim();
    if (!text || text === last) continue;
    last = text;
    const start = lines[timing].split('-->')[0].trim().split(':').reduce((sum, part) => sum * 60 + parseFloat(part), 0);
    if (!current || start >= current.start + PARAGRAPH_SECONDS) {
      current = { start, lines: [] };
      paragraphs.push(current);
    }
    current.lines.push(text);
  }
  return paragraphs.map(p => `[${fmtClock(p.start)}]\n${p.lines.join(' ')}`).join('\n\n');
}

async function ytdlp(args, timeoutMs) {
  try {
    const { stdout } = await exec('yt-dlp', args, { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 });
    return stdout.trim();
  } catch (err) {
    // yt-dlp's own "ERROR: …" line, without its boilerplate about filing a bug report.
    const line = err.stderr?.split('\n').findLast(l => l.startsWith('ERROR:'));
    if (/confirm you.re not a bot/.test(line)) throw new Error(await botCheckAdvice(), { cause: err });
    const reason =
      err.code === 'ENOENT' ? 'yt-dlp is not installed.'
      : err.killed ? `no answer in ${timeoutMs / 1000}s.`
      : line ? line.replace(/^ERROR:\s*/, '').replace(/; please report this issue.*$/, '')
      : err.message;
    throw new Error(`YouTube download failed: ${reason}`, { cause: err });
  }
}

// The bot shows this to the user as is, so it says what to do.
async function botCheckAdvice() {
  if (await hasCookies()) {
    return `YouTube cookies bilan ham "bot emasligingizni tasdiqlang" deyapti, demak cookies eskirgan. Ularni qayta eksport qilib serverdagi gemini-stt/cookies/youtube.txt o'rniga qo'ying (README, "YouTube cookies" bo'limi) va havolani qayta yuboring.`;
  }
  return `YouTube bu serverdan "bot emasligingizni tasdiqlang" deb so'rayapti. YouTube cookies faylini serverdagi gemini-stt/cookies/youtube.txt ga qo'ying (README, "YouTube cookies" bo'limi), keyin havolani qayta yuboring. Qayta ishga tushirish shart emas.`;
}
