import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { Telegraf, Input } from 'telegraf';
import { message } from 'telegraf/filters';
import { config, botConfig } from './config.js';
import * as allowlist from './allowlist.js';
import { toMp3 } from './audio.js';
import { downloadFile } from './download.js';
import { run } from './pipeline.js';
import { fmtOutput, fmtBytes } from './format.js';
import { log } from './logger.js';
import { withRetry } from './network.js';
import { acquireSlot, releaseSlot } from './queue.js';
import * as status from './status.js';
import { trimUrl } from './trim.js';
import { compress } from './video.js';
import { findYoutubeUrl, fetchYoutube } from './youtube.js';

const cfg = botConfig();

// getFile's limit: a local Bot API server has none, so there it is what a user can send (2 GB).
const MAX_DOWNLOAD = (cfg.telegramApiRoot ? 2000 : 20) * 1024 * 1024;

const isAdmin = id => id === cfg.adminUserId;
const isAllowed = id => isAdmin(id) || allowlist.has(id);
const userTag = u => `${u.username ? `@${u.username}` : [u.first_name, u.last_name].filter(Boolean).join(' ')} (${u.id})`;

const bot = new Telegraf(cfg.botToken, {
  handlerTimeout: 60 * 60 * 1000, // media handlers are fire-and-forget, so this only guards command replies; keep it above the undici timeouts (config.js) so a stalled Telegram call times out there first
  telegram: cfg.telegramApiRoot ? { apiRoot: cfg.telegramApiRoot } : {},
});

// Every Bot API call (replies, status edits, getFile) retries network failures.
const callApi = bot.telegram.callApi.bind(bot.telegram);
bot.telegram.callApi = (method, ...args) =>
  withRetry(
    () => callApi(method, ...args),
    (err, attempt) => log(`telegram ${method} failed (${err.code ?? err.message}), retry ${attempt}`),
  );

// DM-only: silently drop anything from groups/channels.
bot.use((ctx, next) => (ctx.chat?.type === 'private' ? next() : undefined));

const WELCOME = 'Send me a voice note, audio file, video, or a YouTube link. I will transcribe and reply.';

const fmtWhoami = (u, allowed) => `ID: ${u.id}\nUsername: @${u.username ?? '(none)'}\nStatus: ${allowed ? 'authorized ✓' : 'not authorized — contact the admin'}`;

// /start and /whoami work for everyone in DMs (regardless of allowlist).
bot.start(ctx => {
  const u = ctx.from;
  const allowed = isAllowed(u.id);
  if (allowed) return ctx.reply(WELCOME);
  log(`/start unauthorized — id=${u.id}, username=@${u.username ?? 'none'}`);
  return ctx.reply(`${WELCOME}\n\n${fmtWhoami(u, false)}`);
});

bot.command('whoami', ctx => {
  const u = ctx.from;
  const allowed = isAllowed(u.id);
  if (!allowed) {
    log(`/whoami unauthorized — id=${u.id}, username=@${u.username ?? 'none'}`);
  }
  return ctx.reply(fmtWhoami(u, allowed));
});

// Admin commands.
bot.command('allow', ctx => {
  if (!isAdmin(ctx.from.id)) return;
  const id = Number(ctx.message.text.split(' ')[1]);
  if (!Number.isInteger(id)) return ctx.reply('Usage: /allow <user_id>');
  allowlist.add(id);
  return ctx.reply(`Allowed: ${id}`);
});

bot.command('deny', ctx => {
  if (!isAdmin(ctx.from.id)) return;
  const id = Number(ctx.message.text.split(' ')[1]);
  if (!Number.isInteger(id)) return ctx.reply('Usage: /deny <user_id>');
  allowlist.remove(id);
  return ctx.reply(`Denied: ${id}`);
});

bot.command('list', ctx => {
  if (!isAdmin(ctx.from.id)) return;
  const ids = allowlist.list();
  return ctx.reply(ids.length ? `Allowed users (${ids.length}):\n${ids.join('\n')}` : 'Allowlist is empty.');
});

// Allowlist: everyone else gets told once per run (not once per message) and is otherwise ignored.
const refused = new Set();
bot.use((ctx, next) => {
  const u = ctx.from;
  if (isAllowed(u?.id)) return next();
  if (!u || refused.has(u.id)) return;
  refused.add(u.id);
  log(`unauthorized message — id=${u.id}, username=@${u.username ?? 'none'}`);
  return ctx.reply(fmtWhoami(u, false));
});

// Media handlers — audio + video (ffmpeg extracts a video's audio track). Nothing
// starts on its own: the user picks transcribing, a video's sound, compressing or cutting, since
// waiting for a transcript is wasted time when they came to cut.
bot.on(message('voice'), ctx => offer(ctx, ctx.message.voice, 'voice.ogg'));
bot.on(message('audio'), ctx => offer(ctx, ctx.message.audio, 'audio'));
bot.on(message('video'), ctx => offer(ctx, ctx.message.video, 'video.mp4', { isVideo: true }));
bot.on(message('video_note'), ctx => offer(ctx, ctx.message.video_note, 'video_note.mp4', { isVideo: true }));
bot.on(message('document'), ctx => {
  const d = ctx.message.document;
  const mime = d.mime_type ?? '';
  if (!mime.startsWith('audio/') && !mime.startsWith('video/')) {
    return ctx.reply(`Document is not audio or video (mime: ${mime || '?'}). Ignored.`);
  }
  return offer(ctx, d, 'file', { isVideo: mime.startsWith('video/') });
});

// A YouTube link starts right away: transcribing is the only thing to do with it.
// Fire-and-forget, like the "Transcribe" button below.
bot.on(message('text'), ctx => {
  const url = findYoutubeUrl(ctx.message.text);
  if (!url) return ctx.reply(WELCOME);
  void handle(ctx, (ui, dir, progress) => fromYoutube(url, ui, dir, progress), ctx.message.message_id);
});

const CHOOSE = 'Nima qilamiz?';
const TRANSCRIBE = 'transcribe';
const EXTRACT = 'extract';
const COMPRESS = 'compress';
const transcribeRow = [{ text: "📝 Matnga o'girish", callback_data: TRANSCRIBE }];
const videoRows = [
  [{ text: '🎵 Ovozini olish', callback_data: EXTRACT }],
  [{ text: '🗜 Siqish', callback_data: COMPRESS }],
];

// The "Cut" button opens the Mini App with this file; over Telegram's
// download cap it opens the Mini App's own file picker instead.
function cutRow(ctx, file, fallbackName) {
  if (!cfg.trimAppUrl) return [];
  const url =
    file.file_size > MAX_DOWNLOAD
      ? cfg.trimAppUrl
      : trimUrl(cfg.trimAppUrl, { fileId: file.file_id, userId: ctx.from.id, name: file.file_name ?? fallbackName, botToken: cfg.botToken });
  return [[{ text: '✂️ Kesish', web_app: { url } }]];
}

function offer(ctx, file, fallbackName, { isVideo = false } = {}) {
  const tooBig = file.file_size > MAX_DOWNLOAD;
  const text = tooBig ? `${CHOOSE}\n\nFayl ${fmtBytes(file.file_size)}: Telegram botga ${MAX_DOWNLOAD / 1024 / 1024} MB gacha beradi, shuning uchun matnga o'girib bo'lmaydi. Kesish uchun faylni ilovada qayta tanlang.` : CHOOSE;
  const rows = [...(tooBig ? [] : [transcribeRow]), ...(isVideo && !tooBig ? videoRows : []), ...cutRow(ctx, file, fallbackName)];
  if (!rows.length) return ctx.reply(text, { reply_parameters: { message_id: ctx.message.message_id } });
  return ctx.reply(text, { reply_parameters: { message_id: ctx.message.message_id }, reply_markup: { inline_keyboard: rows } });
}

// The file a choice message is about: the media message it replies to.
function chosenFile(msg) {
  const m = msg?.reply_to_message;
  return m && (m.voice ?? m.audio ?? m.video ?? m.video_note ?? m.document);
}

// "Transcribe", "Get the sound" or "Compress" pressed: drop that button (it can't run twice),
// keep the others, run the job.
// Fire-and-forget (`void`): Telegraf won't fetch the next getUpdates batch until
// every handler resolves, so awaiting a multi-minute transcription here would
// freeze /start and all other updates for its whole duration. The jobs never
// reject, so dropping the promise is safe.
const onChoice = (choice, job) => bot.action(choice, async ctx => {
  const msg = ctx.callbackQuery.message;
  const file = chosenFile(msg);
  if (!file) return ctx.answerCbQuery('Fayl topilmadi, qaytadan yuboring.');
  await ctx.answerCbQuery();
  const rows = (msg.reply_markup?.inline_keyboard ?? []).filter(row => row[0]?.callback_data !== choice);
  await ctx.editMessageReplyMarkup({ inline_keyboard: rows }).catch(() => {});
  void job(ctx, file, msg.reply_to_message.message_id);
});

onChoice(TRANSCRIBE, (ctx, file, replyTo) => handle(ctx, (ui, dir) => download(ctx, file, ui, dir), replyTo));
onChoice(EXTRACT, fileJob('sound of a video', sendSound));
onChoice(COMPRESS, fileJob('compressed video', sendCompressed));

// One status message per job, edited as it moves along; the transcript is a
// reply to the user's file or link. `getInput(ui, dir, progress)` resolves to
// what pipeline.run's `source` does. Never rejects: every failure ends up in the
// status message or the log.
async function handle(ctx, getInput, replyTo) {
  const ui = status.createStatus(ctx);
  const progress = { block: '', retry: null, done: 0, caption: undefined };
  let text;
  try {
    text = await run({ label: userTag(ctx.from), source: dir => getInput(ui, dir, progress), ui: hooks(ui, progress) });
  } catch (err) {
    ui.stopTicker();
    await ui.finish(status.failure(progress.block, err?.message ?? String(err))).catch(() => {});
    return;
  }
  ui.stopTicker();
  try {
    await sendTranscript(ctx, text, replyTo, progress.caption);
    await ui.finish(progress.block);
  } catch (err) {
    log(`✗ ${userTag(ctx.from)} · transcript not delivered: ${err?.message ?? err}`);
  }
}

// A job that turns the chosen file into another one and sends it as a reply.
// `make` gets the downloaded file and returns the closing status text. The job
// never rejects, like handle().
function fileJob(label, make) {
  return async (ctx, file, replyTo) => {
    const ui = status.createStatus(ctx);
    let dir;
    await acquireSlot(pos => ui.show(status.queued(pos)).catch(() => {}));
    try {
      dir = await mkdtemp(join(tmpdir(), 'gemini-stt-'));
      const { path } = await download(ctx, file, ui, dir);
      const name = parse(file.file_name ?? 'video').name;
      await ui.finish(await make({ ctx, path, dir, ui, name, reply: { reply_parameters: { message_id: replyTo } } }));
      log(`✓ ${userTag(ctx.from)} · ${label} (${fmtBytes(file.file_size)})`);
    } catch (err) {
      log(`✗ ${userTag(ctx.from)} · ${label}: ${err.message}`);
      await ui.finish(status.failure('', err.message.slice(0, 1000))).catch(() => {});
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true });
      releaseSlot();
    }
  };
}

// A video's sound as an MP3.
async function sendSound({ ctx, path, dir, ui, name, reply }) {
  await ui.show(status.EXTRACTING);
  const mp3 = join(dir, 'sound.mp3');
  await toMp3(path, mp3);
  await ctx.replyWithAudio(Input.fromLocalFile(mp3, `${name}.mp3`), reply);
  return status.EXTRACTED;
}

// The same video in a much smaller file.
async function sendCompressed({ ctx, path, dir, ui, name, reply }) {
  let percent = 0;
  ui.startTicker(() => status.compressing(percent));
  const mp4 = join(dir, 'small.mp4');
  const { size, ...shape } = await compress(path, mp4, p => (percent = p));
  ui.stopTicker();
  await ui.show(status.SENDING);
  await ctx.replyWithVideo(Input.fromLocalFile(mp4, `${name}.mp4`), { ...reply, ...shape, supports_streaming: true });
  return status.compressed((await stat(path)).size, size);
}

async function download(ctx, file, ui, dir) {
  await ui.show(status.DOWNLOADING);
  const path = join(dir, 'input');
  await downloadFile(ctx.telegram, file.file_id, path);
  return { path };
}

// The video's title goes on the transcript file, since the status message moves on.
async function fromYoutube(url, ui, dir, progress) {
  await ui.show(status.YOUTUBE_INFO);
  const video = await fetchYoutube(url, dir, info => ui.show(status.youtubeDownloading(info)));
  progress.caption = `🎬 ${video.title}`;
  if (video.transcript) progress.block = status.FROM_SUBTITLES;
  return video;
}

// Pipeline progress → status message. Queue position is cosmetic, so its send
// failures don't fail the job.
const hooks = (ui, progress) => ({
  queued: pos => ui.show(status.queued(pos)).catch(() => {}),
  optimizing: () => ui.show(status.OPTIMIZING),
  optimized: opt => {
    progress.block = status.optimizedBlock(opt);
    ui.startTicker(() => status.transcribing(progress.block, progress.retry));
  },
  retry: r => {
    progress.retry = r;
  },
  splitting: () => ui.show(status.SPLITTING),
  parts: (duration, count) => {
    progress.block = status.partsBlock(duration, count);
    ui.startTicker(() => status.transcribingParts(progress.block, progress.done, count));
  },
  partDone: done => {
    progress.done = done;
  },
});

function sendTranscript(ctx, text, replyTo, caption) {
  const extra = { reply_parameters: { message_id: replyTo } };
  const output = fmtOutput(text, randomBytes(3).toString('hex'));
  if (output.kind === 'message') return ctx.reply(output.text, extra);
  return ctx.replyWithDocument(Input.fromBuffer(Buffer.from(output.content), output.filename), { ...extra, caption });
}

// Graceful shutdown
process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));

log(`▶ starting bot`);
log(`  model:         ${config.geminiModel}`);
log(`  admin:         ${cfg.adminUserId}`);
log(`  allowed users: ${allowlist.list().join(', ') || '(none — only admin works)'}`);

const baseCommands = [
  { command: 'start', description: 'Welcome message' },
  { command: 'whoami', description: 'Show your Telegram ID and authorization status' },
];

await bot.telegram.setMyCommands(baseCommands);

// Extra commands visible only in the admin's DM with the bot.
await bot.telegram.setMyCommands(
  [
    ...baseCommands,
    { command: 'allow', description: 'Allow a user — /allow <user_id>' },
    { command: 'deny', description: 'Deny a user — /deny <user_id>' },
    { command: 'list', description: 'List allowed users' },
  ],
  { scope: { type: 'chat', chat_id: cfg.adminUserId } },
);

bot.launch();
