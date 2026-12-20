import { realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, resolve, sep } from 'node:path';
import { inspect } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { config } from './config.js';
import { run } from './pipeline.js';
import { extractReason } from './gemini.js';
import { log } from './logger.js';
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
  return mcp;
}

const server = createServer(async (req, res) => {
  if (req.url !== '/mcp') return res.writeHead(404).end();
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
