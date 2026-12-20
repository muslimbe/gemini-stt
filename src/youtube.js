import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fmtDuration } from './format.js';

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

// Downloads the audio of a YouTube video into `dir`. `onInfo({ title, duration })`
// hears about the video before the download starts.
export async function downloadYoutube(url, dir, onInfo = () => {}) {
  const info = JSON.parse(await ytdlp(['--print', '%(.{title,duration,is_live})j', url], INFO_TIMEOUT_MS));
  if (info.is_live) throw new Error('This is a live stream. Send the link again once it has ended.');
  if (info.duration > MAX_SECONDS) {
    throw new Error(`The video is ${fmtDuration(info.duration)} long; the limit is ${fmtDuration(MAX_SECONDS)}.`);
  }
  await onInfo(info);
  // Speech needs little bitrate, and everything is re-encoded to 24 kbps Opus anyway.
  const out = await ytdlp(['-f', 'ba[abr<=80]/ba/b', '-o', join(dir, 'youtube.%(ext)s'), '--print', 'after_move:filepath', '--no-simulate', '--no-progress', url], DOWNLOAD_TIMEOUT_MS);
  return { path: out.split('\n').at(-1), title: info.title ?? url };
}

async function ytdlp(args, timeoutMs) {
  try {
    const { stdout } = await exec('yt-dlp', [...BASE_ARGS, ...args], { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 });
    return stdout.trim();
  } catch (err) {
    throw new Error(`YouTube download failed: ${ytdlpReason(err, timeoutMs)}`, { cause: err });
  }
}

// yt-dlp's own "ERROR: …" line, without its boilerplate about filing a bug report.
function ytdlpReason(err, timeoutMs) {
  if (err.code === 'ENOENT') return 'yt-dlp is not installed.';
  if (err.killed) return `no answer in ${timeoutMs / 1000}s.`;
  const line = err.stderr?.split('\n').findLast(l => l.startsWith('ERROR:'));
  return line ? line.replace(/^ERROR:\s*/, '').replace(/; please report this issue.*$/, '') : err.message;
}
