// Lift Node's bundled undici headersTimeout (default 5 min) so long Gemini
// transcriptions don't fail with UND_ERR_HEADERS_TIMEOUT after we've been
// billed. Done via the public global-dispatcher symbol to avoid pulling a
// separate `undici` npm package, which would clash with Node's bundled version.
{
  const sym = Symbol.for('undici.globalDispatcher.1');
  fetch('data:,').catch(() => {}); // trigger lazy init of the global dispatcher
  const Agent = globalThis[sym].constructor;
  globalThis[sym] = new Agent({ headersTimeout: 60 * 60 * 1000, bodyTimeout: 60 * 60 * 1000 });
}

function str(name, fallback) {
  const v = process.env[name] || fallback;
  if (v === undefined) throw new Error(`Missing required env var: ${name}`);
  return v;
}

function int(name, fallback) {
  const v = str(name, fallback);
  const n = Number(v);
  if (!Number.isInteger(n)) throw new Error(`Invalid ${name}: ${v}`);
  return n;
}

export const config = {
  // MCP server
  port: int('PORT', 8080),
  // Where the bot's attachments are mounted; the same path as inside the tars
  // container, so the path in an [attachment: …] marker works here verbatim.
  mediaDir: str('MEDIA_DIR', '/app/data/attachments'),

  // Gemini
  geminiApiKey: str('GEMINI_API_KEY'),
  geminiModel: str('GEMINI_MODEL', 'gemini-3.5-flash'),
  // Answers when the main model is overloaded or too slow.
  geminiFallbackModel: str('GEMINI_FALLBACK_MODEL', 'gemini-2.5-flash'),
  // Read text aloud (/speech), tried in this order: each has its own daily quota.
  ttsModels: str('GEMINI_TTS_MODELS', 'gemini-3.8-flash-tts,gemini-3.1-flash-tts-preview,gemini-3.8-flash-lite-tts').split(','),
  // Draws pictures (/image). Paid only: about 5 cents each.
  imageModel: str('GEMINI_IMAGE_MODEL', 'gemini-nano-banana-3'),

  // Gapi transcribes recordings of up to 5 minutes, and Gemini what it can't;
  // empty means Gemini does everything.
  gapiToken: str('GAPI_TOKEN', ''),
  gapiVoice: str('GAPI_VOICE', 'zebo'),

  // What each request to Gemini cost, one JSON line each, in a volume both services share.
  usageFile: str('USAGE_FILE', '/app/usage/gemini.jsonl'),

  // YouTube. The bgutil PO token provider's URL (the compose `pot` service); empty
  // means yt-dlp goes without. The cookies file is used only when it exists.
  potProviderUrl: str('POT_PROVIDER_URL', ''),
  youtubeCookiesFile: str('YTDLP_COOKIES_FILE', '/app/cookies/youtube.txt'),

  // Concurrency
  maxConcurrent: Math.max(1, int('MAX_CONCURRENT', 4)),
};

// Read only by the bot, so the MCP server runs without a Telegram token.
export const botConfig = () => ({
  botToken: str('BOT_TOKEN'),
  adminUserId: int('ADMIN_USER_ID'),
  // A local Bot API server's URL (the compose `tgapi` service), for files up to
  // 2 GB; empty means Telegram's cloud one, up to 20 MB.
  telegramApiRoot: str('TELEGRAM_API_ROOT', ''),
  // The Cho'rtkesar Mini App's HTTPS URL; empty means no "Cut" button.
  trimAppUrl: str('TRIM_APP_URL', ''),
});
