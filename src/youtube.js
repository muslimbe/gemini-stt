import { execFile } from 'node:child_process';
import { open, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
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
// IPv4 only, since Docker's default network gives the containers no IPv6.
// Short socket timeout and one retry: a video host that doesn't answer is
// better left for its fallback host (downloadMedia) than retried for minutes.
const BASE_ARGS = ['--no-playlist', '--no-warnings', '--js-runtimes', 'node', '--force-ipv4', '--socket-timeout', '10', '--retries', '1'];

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
  const cookies = await copyCookies(dir);
  try {
    return await fetchVideo(url, dir, accessArgs(cookies), onInfo);
  } finally {
    if (cookies) await keepCookies(cookies).catch(err => log(`  can't save the refreshed YouTube cookies: ${err.message}`));
  }
}

async function fetchVideo(url, dir, args, onInfo) {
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
  return { title, path: await downloadAudio(url, dir, args) };
}

// Speech needs little bitrate, and everything is re-encoded to 24 kbps Opus anyway.
const FORMAT = ['-f', 'ba[abr<=80]/ba/b'];

// A googlevideo.com host sometimes stops answering from a server (connect
// timeouts, "no usable address") while the video's fallback host serves it
// fine, and yt-dlp can't switch hosts. So when yt-dlp can't connect, we take
// the media URL from it and download ourselves: the fallback host, then the
// original; and once more with a fresh URL.
async function downloadAudio(url, dir, args) {
  try {
    const out = await ytdlp([...args, ...FORMAT, '-o', join(dir, 'youtube.%(ext)s'), '--print', 'after_move:filepath', '--no-simulate', '--no-progress', url], DOWNLOAD_TIMEOUT_MS);
    return out.split('\n').at(-1);
  } catch (err) {
    if (!isConnectionError(err)) throw err;
    log(`  ${url}: yt-dlp couldn't reach the video host, trying its fallback host: ${err.message}`);
  }
  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const media = JSON.parse(await ytdlp([...args, ...FORMAT, '--print', '%(.{url,ext,protocol,http_headers})j', url], INFO_TIMEOUT_MS));
    if (media.protocol !== 'https') throw new Error(`YouTube download failed: the audio comes over ${media.protocol}, which only yt-dlp can download.`);
    const path = join(dir, `youtube.${media.ext}`);
    try {
      await downloadMedia(media, path);
      return path;
    } catch (err) {
      lastErr = err;
      log(`  ${url}: download attempt ${attempt}/2 with a fresh URL failed: ${err.message}`);
    }
  }
  throw new Error('YouTube serveri javob bermadi. Birozdan keyin havolani qayta yuboring.', { cause: lastErr });
}

const isConnectionError = err =>
  err.cause?.killed || /Got error|Giving up after|timed out|Network unreachable|Failed to resolve|no usable address|Connection (refused|reset)|Unable to connect/i.test(err.cause?.stderr ?? '');

// YouTube slows down one long request, so the media comes in ranges of this
// size (yt-dlp uses the same).
const CHUNK_BYTES = 10 * 1024 * 1024;
const CONNECT_TIMEOUT_MS = 10_000;
const CHUNK_TIMEOUT_MS = 2 * 60 * 1000;

// Node's own undici Agent (see config.js), over IPv4 like yt-dlp.
const Agent = globalThis[Symbol.for('undici.globalDispatcher.1')].constructor;
const ipv4 = new Agent({ connect: { family: 4, timeout: CONNECT_TIMEOUT_MS }, headersTimeout: CONNECT_TIMEOUT_MS, bodyTimeout: 30_000 });

const isGooglevideo = url => url.protocol === 'https:' && url.hostname.endsWith('.googlevideo.com');

// The host YouTube's own player falls back to, from the URL's parameters:
// rr<fvip>---<second mn>.googlevideo.com, marked with fallback_count=1.
export function fallbackUrl(mediaUrl) {
  const url = new URL(mediaUrl);
  const fvip = url.searchParams.get('fvip');
  const mn = url.searchParams.get('mn')?.split(',')[1];
  if (!/^\d+$/.test(fvip ?? '') || !/^[\w-]+$/.test(mn ?? '')) return null;
  url.hostname = `rr${fvip}---${mn}.googlevideo.com`;
  url.searchParams.set('fallback_count', '1');
  return url.href;
}

// Downloads `media` ({ url, http_headers } from yt-dlp) to `path`: from the
// fallback host first, then from the URL's own host. Only googlevideo.com hosts.
export async function downloadMedia(media, path) {
  let lastErr;
  for (const href of [fallbackUrl(media.url), media.url].filter(Boolean)) {
    const url = new URL(href);
    if (!isGooglevideo(url)) throw new Error(`YouTube download failed: refusing to download from ${url.hostname}, not a googlevideo.com host.`);
    try {
      await downloadRanges(url, media.http_headers ?? {}, path);
      return;
    } catch (err) {
      lastErr = err;
      log(`  ${url.hostname} failed: ${err.cause?.code ?? err.cause?.message ?? err.message}`);
    }
  }
  throw lastErr;
}

async function downloadRanges(url, headers, path) {
  const file = await open(path, 'w');
  try {
    for (let start = 0, total = Infinity; start < total; ) {
      const end = Math.min(start + CHUNK_BYTES, total) - 1;
      // One retry per range, so a blip late in a long download doesn't restart it.
      const range = await fetchRange(url, headers, start, end).catch(() => fetchRange(url, headers, start, end));
      await file.write(range.bytes);
      start += range.bytes.length;
      total = range.total;
    }
  } finally {
    await file.close();
  }
}

async function fetchRange(url, headers, start, end) {
  const res = await fetch(url, {
    headers: { ...headers, Range: `bytes=${start}-${end}` },
    dispatcher: ipv4,
    signal: AbortSignal.timeout(CHUNK_TIMEOUT_MS),
  });
  // 200 means the host sent the whole file at once.
  if (res.status !== 206 && !(res.status === 200 && start === 0)) throw new Error(`HTTP ${res.status} from ${url.hostname}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const total = res.status === 200 ? bytes.length : Number(res.headers.get('content-range')?.split('/')[1]);
  if (!bytes.length || !Number.isFinite(total)) throw new Error(`Bad range response from ${url.hostname}: ${bytes.length} bytes, Content-Range ${res.headers.get('content-range')}`);
  return { bytes, total };
}

// From a server's IP, YouTube often asks to "confirm you're not a bot". Two
// things get past it: a PO token from the bgutil provider (the `pot` service),
// and the cookies of a signed-in account.
function accessArgs(cookies) {
  const args = [...BASE_ARGS];
  if (config.potProviderUrl) args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${config.potProviderUrl}`);
  if (cookies) args.push('--cookies', cookies.path);
  return args;
}

// Each job gets its own copy of the cookies, since yt-dlp writes them back when
// it exits: `{ path, original }`, or null without a cookies file.
async function copyCookies(dir) {
  if (!(await hasCookies())) return null;
  const path = join(dir, 'cookies.txt');
  try {
    const original = await readFile(config.youtubeCookiesFile, 'utf8');
    await writeFile(path, original, { mode: 0o600 });
    return { path, original };
  } catch (err) {
    throw new Error(`Can't read the YouTube cookies file ${config.youtubeCookiesFile}: ${err.message}. The service runs as user 1000, so on the server: sudo chown -R 1000 cookies`, { cause: err });
  }
}

// YouTube replaces a session's cookies now and then, and the old ones stop
// working, so what yt-dlp got becomes the cookies file. Not when YouTube signed
// the session out (LOGIN_INFO is gone), nor when the file changed meanwhile: a
// new export or another job's cookies.
async function keepCookies({ path, original }) {
  const refreshed = await readFile(path, 'utf8');
  if (refreshed === original || !/\tLOGIN_INFO\t/.test(refreshed)) return;
  if ((await readFile(config.youtubeCookiesFile, 'utf8')) !== original) return;
  const next = `${config.youtubeCookiesFile}.${process.pid}.tmp`;
  await writeFile(next, refreshed, { mode: 0o600 });
  await rename(next, config.youtubeCookiesFile);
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
