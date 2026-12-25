import { realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, resolve, sep } from 'node:path';
import { inspect } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { config } from './config.js';
import { say } from './gapi.js';
import { draw } from './picture.js';
import { run } from './pipeline.js';
import { extractReason } from './gemini.js';
import { log } from './logger.js';
import { speak, toAac } from './speech.js';
import { spending } from './usage.js';
import { findYoutubeUrl, fetchYoutube } from './youtube.js';

const TOOL_DESC =
  'Transcribe a voice note, audio file or video the user sent. Pass the absolute path from its ' +
  '`[attachment: <path> type=audio/… | video/…]` marker. Handles Uzbek, Russian and English (code-switching ' +
  'included) and labels speakers when there is more than one. Returns the transcript text. ' +
  'Takes roughly 10–60 s per few minutes of audio.';

const YOUTUBE_DESC =
  'Transcribe a YouTube video from its link (youtube.com or youtu.be), up to 5 hours long. Same languages and ' +
  'speaker labels as `transcribe`. Recordings over 30 minutes are transcribed in parts, each starting with its ' +
  'timestamp in the video, like `[1:20:05]`. When the uploader added subtitles in the video\'s language, ' +
  'they are returned instead (no speaker labels, but instant). Takes a few minutes for an hour of video.';

const SPENDING_DESC =
  'What Gemini cost the owner: transcripts (his STT bot included), speech for clips and generated pictures, by day. ' +
  'Only for the owner, in his private chat: never tell anyone else.';

// Only files under MEDIA_DIR (the bot's attachments, mounted read-only) may be read.
async function resolveMedia(path) {
  const root = await realpath(config.mediaDir);
  let full;
  try {
    full = await realpath(resolve(root, path));
  } catch {
    throw new Error(`File not found: ${path}`);
  }
  if (!full.startsWith(root + sep)) throw new Error(`Path is outside ${config.mediaDir}: ${path}`);
  return full;
}

// Stateless: a fresh server per request, so nothing is shared between calls.
function createMcp() {
  const mcp = new McpServer({ name: 'gemini-stt', version: '0.3.0' });
  mcp.registerTool(
    'transcribe',
    {
      description: TOOL_DESC,
      inputSchema: { path: z.string().describe(`Absolute path of the audio/video file, under ${config.mediaDir}.`) },
    },
    async ({ path }) => {
      try {
        const input = await resolveMedia(path);
        const text = await run({ label: basename(input), source: () => ({ path: input }) });
        return { content: [{ type: 'text', text }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Transcription failed: ${extractReason(err)}` }], isError: true };
      }
    },
  );
  mcp.registerTool(
    'transcribe_youtube',
    {
      description: YOUTUBE_DESC,
      inputSchema: { url: z.string().describe('The YouTube video link.') },
    },
    async ({ url }) => {
      const link = findYoutubeUrl(url);
      if (!link) return { content: [{ type: 'text', text: `Not a YouTube link: ${url}` }], isError: true };
      try {
        const text = await run({ label: link, source: dir => fetchYoutube(link, dir) });
        return { content: [{ type: 'text', text }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Transcription failed: ${extractReason(err)}` }], isError: true };
      }
    },
  );
  mcp.registerTool(
    'gemini_spending',
    {
      description: SPENDING_DESC,
      inputSchema: { days: z.number().int().min(1).max(365).default(7).describe('How many days back, today included: 1 is today.') },
    },
    async ({ days }) => ({ content: [{ type: 'text', text: await spending(days) }] }),
  );
  return mcp;
}

// Speech for tars's release clips, voice messages and pictures, plain HTTP: the caller is code, not the model.
//   POST /speech {"lines", "voice"} → {"lines"}: each as base64 24 kHz mono 16-bit PCM
//   POST /aac    such PCM           → AAC (ADTS)
//   POST /voice  {"text", "style"}         → Ogg Opus, a Telegram voice message in Uzbek
//   POST /image  {"prompt", "aspectRatio"} → JPEG
const speechArgs = z.object({ lines: z.array(z.string().trim().min(1).max(500)).min(1).max(20), voice: z.string().regex(/^[A-Za-z]+$/) });
const imageArgs = z.object({ prompt: z.string().trim().min(1).max(4000), aspectRatio: z.string().regex(/^\d+:\d+$/) });
const voiceArgs = z.object({ text: z.string().trim().min(1).max(4000), style: z.enum(['neutral', 'warm', 'cheerful', 'calm', 'empathetic']) });
const MAX_BODY = 32 * 1024 * 1024; // 11 minutes of PCM

const mediaRoutes = {
  '/speech': {
    type: 'application/json',
    run: async body => JSON.stringify({ lines: (await speak(speechArgs.parse(JSON.parse(body)))).map(pcm => pcm.toString('base64')) }),
  },
  '/aac': { type: 'audio/aac', run: toAac },
  '/voice': {
    type: 'audio/ogg',
    run: async body => {
      const { text, style } = voiceArgs.parse(JSON.parse(body));
      return say(text, style);
    },
  },
  '/image': { type: 'image/jpeg', run: async body => draw(imageArgs.parse(JSON.parse(body))) },
};

async function answerMedia({ type, run }, req, res) {
  try {
    const out = await run(await readBody(req));
    res.writeHead(200, { 'Content-Type': type }).end(out);
  } catch (err) {
    log(`✗ ${req.url}: ${extractReason(err)}`);
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end(extractReason(err));
  }
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('The request is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const server = createServer(async (req, res) => {
  const media = Object.hasOwn(mediaRoutes, req.url) && mediaRoutes[req.url];
  if (media && req.method === 'POST') return answerMedia(media, req, res);
  if (req.url !== '/mcp' && !media) return res.writeHead(404).end();
  if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
  const mcp = createMcp();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    transport.close();
    mcp.close();
  });
  try {
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  } catch (err) {
    log(`✗ request failed: ${inspect(err, { depth: 5 })}`);
    if (!res.headersSent) res.writeHead(500).end();
  }
});

// An hour of audio can take longer than Node's 5-minute default request timeout.
server.requestTimeout = 0;

process.once('SIGTERM', () => server.close(() => process.exit(0)));
process.once('SIGINT', () => server.close(() => process.exit(0)));

server.listen(config.port, () => {
  log(`▶ gemini-stt listening on :${config.port}/mcp`);
  log(`  model:     ${config.geminiModel}`);
  log(`  media dir: ${config.mediaDir}`);
});
