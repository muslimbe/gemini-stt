import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MEDIA_URL = 'https://rr5---sn-2oh0j5-53.googlevideo.com/videoplayback?expire=1&fvip=3&mn=sn-2oh0j5-53%2Csn-2oi5h5-5j&itag=251';
const FALLBACK_HOST = 'rr3---sn-2oi5h5-5j.googlevideo.com';

process.env.GEMINI_API_KEY ||= 'test';
// A fake yt-dlp whose download can't reach the video host (test/fixtures/yt-dlp).
process.env.PATH = `${fileURLToPath(new URL('./fixtures', import.meta.url))}:${process.env.PATH}`;
process.env.FAKE_MEDIA_URL = MEDIA_URL;
const COOKIES_DIR = await mkdtemp(join(tmpdir(), 'gemini-stt-test-'));
after(() => rm(COOKIES_DIR, { recursive: true, force: true }));
const COOKIES_FILE = join(COOKIES_DIR, 'youtube.txt');
process.env.YTDLP_COOKIES_FILE = COOKIES_FILE;
const { fallbackUrl, downloadMedia, findYoutubeUrl, fetchYoutube } = await import('../src/youtube.js');

// Replaces fetch for one test: `serve(url, range)` returns a Response or throws.
function mockFetch(t, serve) {
  const requests = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (href, opts) => {
    const url = new URL(href);
    requests.push(`${url.hostname} ${opts.headers.Range}`);
    return serve(url, opts.headers.Range);
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  return requests;
}

const unreachable = () => {
  throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }) });
};

// Serves `file` by Range, like googlevideo.com.
function ranges(file) {
  return range => {
    const [start, end] = range.slice('bytes='.length).split('-').map(Number);
    const last = Math.min(end, file.length - 1);
    return new Response(file.subarray(start, last + 1), { status: 206, headers: { 'content-range': `bytes ${start}-${last}/${file.length}` } });
  };
}

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-stt-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('fetchYoutube: yt-dlp cannot reach the video host, the fallback host serves the audio', async t => {
  const file = Buffer.from('fake audio bytes');
  const requests = mockFetch(t, (url, range) => (url.hostname === FALLBACK_HOST ? ranges(file)(range) : unreachable()));
  const video = await fetchYoutube('https://youtu.be/7XLU577l0Pk', await tempDir(t));
  assert.equal(video.title, 'Test video');
  assert.deepEqual(await readFile(video.path), file);
  assert.deepEqual(requests, [`${FALLBACK_HOST} bytes=0-10485759`]);
});

test('fetchYoutube: when no host answers, a short message says to try again later', async t => {
  mockFetch(t, unreachable);
  await assert.rejects(fetchYoutube('https://youtu.be/7XLU577l0Pk', await tempDir(t)), { message: 'YouTube serveri javob bermadi. Birozdan keyin havolani qayta yuboring.' });
});

// Runs one job that starts with the cookies `before`, while YouTube turns them
// into `refreshed`; returns what the cookies file holds afterwards.
async function cookiesAfterJob(t, before, refreshed, duringJob = () => {}) {
  await writeFile(COOKIES_FILE, before);
  process.env.FAKE_COOKIES = refreshed;
  t.after(async () => {
    delete process.env.FAKE_COOKIES;
    await rm(COOKIES_FILE, { force: true });
  });
  mockFetch(t, (url, range) => ranges(Buffer.from('audio'))(range));
  await fetchYoutube('https://youtu.be/7XLU577l0Pk', await tempDir(t), duringJob);
  assert.deepEqual(await readdir(COOKIES_DIR), ['youtube.txt']);
  return readFile(COOKIES_FILE, 'utf8');
}
const cookie = (name, value) => `.youtube.com\tTRUE\t/\tTRUE\t0\t${name}\t${value}\n`;
const SIGNED_IN = cookie('LOGIN_INFO', 'a') + cookie('SIDCC', 'old');
const REFRESHED = cookie('LOGIN_INFO', 'a') + cookie('SIDCC', 'new');

test('fetchYoutube saves the cookies YouTube refreshed', async t => {
  assert.equal(await cookiesAfterJob(t, SIGNED_IN, REFRESHED), REFRESHED);
});

test('fetchYoutube keeps the cookies file when YouTube signed the session out', async t => {
  assert.equal(await cookiesAfterJob(t, SIGNED_IN, cookie('YSC', 'x')), SIGNED_IN);
});

test('fetchYoutube keeps cookies exported while a job was running', async t => {
  assert.equal(await cookiesAfterJob(t, SIGNED_IN, REFRESHED, () => writeFile(COOKIES_FILE, 'new export')), 'new export');
});

test('fallbackUrl builds rr<fvip>---<second mn> with fallback_count=1', () => {
  const url = new URL(fallbackUrl(MEDIA_URL));
  assert.equal(url.hostname, FALLBACK_HOST);
  assert.equal(url.searchParams.get('fallback_count'), '1');
  assert.equal(url.searchParams.get('itag'), '251');
  assert.equal(fallbackUrl('https://rr5---sn-x.googlevideo.com/videoplayback?fvip=3&mn=sn-x'), null);
});

test('findYoutubeUrl accepts only YouTube hosts', () => {
  assert.equal(findYoutubeUrl('look: https://youtu.be/7XLU577l0Pk, nice'), 'https://youtu.be/7XLU577l0Pk');
  assert.equal(findYoutubeUrl('https://youtube.com.evil.com/watch?v=x'), null);
});

test('downloadMedia downloads a large file in 10 MB ranges', async t => {
  const file = Buffer.alloc(25 * 1024 * 1024, 7);
  file.write('end', file.length - 3);
  const requests = mockFetch(t, (url, range) => ranges(file)(range));
  const path = join(await tempDir(t), 'audio.webm');
  await downloadMedia({ url: MEDIA_URL }, path);
  assert.deepEqual(await readFile(path), file);
  assert.deepEqual(requests, [`${FALLBACK_HOST} bytes=0-10485759`, `${FALLBACK_HOST} bytes=10485760-20971519`, `${FALLBACK_HOST} bytes=20971520-26214399`]);
});

test('downloadMedia tries the original host when the fallback host fails', async t => {
  const requests = mockFetch(t, (url, range) => (url.hostname === FALLBACK_HOST ? unreachable() : ranges(Buffer.from('ok'))(range)));
  await downloadMedia({ url: MEDIA_URL }, join(await tempDir(t), 'a'));
  // One retry per range on the fallback host, then the original.
  assert.deepEqual(
    requests.map(r => r.split(' ')[0]),
    [FALLBACK_HOST, FALLBACK_HOST, 'rr5---sn-2oh0j5-53.googlevideo.com'],
  );
});

test('downloadMedia refuses hosts other than googlevideo.com', async () => {
  await assert.rejects(downloadMedia({ url: 'https://example.com/videoplayback' }, '/tmp/never'), /not a googlevideo.com host/);
});
