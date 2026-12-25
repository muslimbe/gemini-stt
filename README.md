# gemini-stt

Voice, audio, video and YouTube transcription with Gemini, in two forms from one codebase:

- **`stt`** — an MCP server for the [tars](https://github.com/muslimbe/tars) bot, with three tools: `transcribe` takes the path of a file tars received, `transcribe_youtube` takes a YouTube link; both return the transcript, and `gemini_spending` says what Gemini cost. It also reads text aloud for tars's release clips and draws pictures, see [Speech](#speech).
- **`bot`** — a standalone Telegram bot: send it a voice note, audio, video or a YouTube link, get the transcript as a reply.

Both share the same pipeline:

- **Audio optimization** — silence trim + speedup + Opus re-encode. ~30–40% cheaper Gemini calls on recordings of 2 minutes and longer; shorter clips are only re-encoded, since trimming them costs accuracy.
- **Long recordings in parts** — anything over 30 minutes is split into ~20-minute parts at pauses, transcribed 3 at a time, and joined into one transcript with each part's start time (`[1:20:05]`). A part that fails is retried once; if it still fails, the transcript marks the gap instead of losing the rest.
- **Speaker diarization**, Uzbek/Russian/English code-switching (configured in [`src/prompt.md`](src/prompt.md)).

## Setup

```bash
cp .env.example .env      # fill in GEMINI_API_KEY, BOT_TOKEN, ADMIN_USER_ID
docker compose up -d --build
docker compose logs -f
```

The bot needs its own token from [@BotFather](https://t.me/BotFather), not tars's: Telegram lets only one process poll a token. To run just one of the two, name it: `docker compose up -d stt`.

`stt` joins tars's docker network (`tars_default`), so tars must be up first. Enable it in tars's `plugins.json` and restart tars:

```json
{
  "name": "stt",
  "type": "http",
  "url": "http://stt:8080/mcp",
  "allowed_tools": ["mcp__stt"],
  "enabled": true
}
```

## How it works

**MCP (`stt`)**

1. tars saves an inbound voice note, audio or video under `data/attachments/` and shows the model an `[attachment: <path> type=audio/…]` marker.
2. The model calls `transcribe` with that path. This service sees the same directory, mounted read-only at the same path.
3. ffmpeg extracts audio (video stream dropped) and encodes it to 16 kHz mono Opus; from 2 minutes on it also trims silences and speeds up.
4. With `GAPI_TOKEN` set, a recording of up to 5 minutes goes to [Gapi](https://gapi.uz) first (as it is, without the trimming and speedup). If it isn't Uzbek, the free minutes are used up or Gapi doesn't answer in 20 s, Gemini does it as below.
5. The file is uploaded to the Gemini File API; `generateContent` runs with the system instruction from [`src/prompt.md`](src/prompt.md).
6. The transcript is the tool's result.

`transcribe_youtube` does the same with a YouTube link: [yt-dlp](https://github.com/yt-dlp/yt-dlp) downloads the audio (up to 5 hours; live streams are refused), then the pipeline above runs on it. When the uploader added subtitles in the video's own language, those are returned instead, as paragraphs with a timestamp every 5 minutes: they are accurate and instant, though without speaker labels. Auto-generated subtitles are never used.

**Telegram (`bot`)**

1. You send a voice note, audio, video, video note, or an audio/video document.
2. The bot asks what to do, with buttons: **📝 Matnga o'girish** (transcribe), **🎵 Ovozini olish** (a video's sound as an MP3), **🗜 Siqish** (the same video in a smaller file) and **✂️ Kesish** (cut). Nothing starts on its own.
3. Transcribe: one status message edited as the job moves (queued, downloading, optimizing, transcribing), then the transcript as a reply to your file — a message, or `transcript-<id>.txt` when it's too long for one.
4. A YouTube link starts transcribing right away: the status message shows the video's title, the download, then `N/M parts done`; the transcript comes back as `transcript-<id>.txt` with the title as its caption.
5. Compress: the video comes back as an MP4 of at most 1080p and 30 frames a second. A screen recording shrinks 30 times and more; a 17-minute one takes about 8 minutes on a two-core server.
6. Cut: opens the [Cho'rtkesar](https://github.com/muslimbe/chortkesar) Mini App with that file (set `TRIM_APP_URL`; it runs on this bot's token). Over 20 MB, Telegram won't hand the file to bots, so the Mini App opens its own file picker; a [local Bot API server](#files-over-20-mb) raises that to 2 GB.

Only the admin and allowlisted users get answers; anyone else is told once that they aren't authorized, with their ID to pass to the admin. `/whoami` shows anyone their ID. The admin manages the list with `/allow <id>`, `/deny <id>` and `/list`; it is kept in the `bot-data` docker volume.

Edit [`src/prompt.md`](src/prompt.md) to change transcription behavior (speaker labels, language, formatting), then `docker compose restart`.

## Speech

`stt` has four plain HTTP endpoints next to `/mcp`, for tars's narrated release clips, voice messages and pictures (`TARS_SPEECH_URL=http://stt:8080` in tars). They live here because the Gemini key and ffmpeg do.

- `POST /speech` with `{"lines": ["…", "…"], "voice": "Kore"}` reads the lines aloud in one of [Gemini's voices](https://ai.google.dev/gemini-api/docs/speech-generation#voices) and returns `{"lines": […]}`, each as base64 of 24 kHz mono 16-bit PCM. The language follows the text. All lines go in one Gemini request: the free tier allows 10 a day per model.
- `POST /aac` turns such PCM into AAC (ADTS), the audio an MP4 needs.
- `POST /voice` with `{"text": "…", "style": "warm"}` reads an Uzbek text of up to 4000 characters aloud through Gapi and returns Ogg Opus, ready for Telegram's `sendVoice`. It needs `GAPI_TOKEN` and uses the same free daily balance as transcribing: about 1000 characters weigh as much as 3 minutes of audio.
- `POST /image` with `{"prompt": "…", "aspectRatio": "4:3"}` draws a picture and returns it as a JPEG, about 5 cents each (paid tier only).

An error comes back as status 500 with the reason as text.

## Spending

Every request to Gemini, from either service, is written to the `usage-data` volume with its cost: tokens times the list prices in [`src/usage.js`](src/usage.js). The `gemini_spending` MCP tool sums it up by day, so the owner can ask the tars bot. When Google changes a price or you change a model, update the table there. The exact bill is on the [billing page](https://aistudio.google.com/billing).

## Configuration

Defaults work; tune in `.env` only if needed.

- `GEMINI_API_KEY` (required) — from <https://aistudio.google.com/apikey>.
- `GAPI_TOKEN` (optional) — from <https://console.gapi.uz>. The first 60 minutes a day are free. Voiceprints are off and the audio is deleted there right away; Gapi keeps the text for 30 days.
- `GAPI_VOICE` (default `zebo`) — who reads voice messages aloud: `zebo`, `malika` (women), `doston`, `jahongir` (men).
- `BOT_TOKEN`, `ADMIN_USER_ID` (required by `bot`) — the bot's token and your Telegram user ID.
- `TRIM_APP_URL` (optional, `bot`) — the Cho'rtkesar Mini App's HTTPS URL; adds the **✂️ Kesish** button.
- `COMPOSE_PROFILES`, `TELEGRAM_API_ROOT`, `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` (optional, `bot`) — see [Files over 20 MB](#files-over-20-mb).
- `GEMINI_MODEL` — `gemini-3.5-flash` (default). Pro models (`gemini-3.1-pro-preview`) need billing on the API key. `gemini-2.5-pro` is closed to new users.
- `GEMINI_FALLBACK_MODEL` — `gemini-2.5-flash` (default). Used when the main model is overloaded (429/5xx after one quick retry) or gives no answer within 20 s (or half the audio's length, if longer), so a busy model never stalls a transcript for minutes. After such a failure the main model is skipped for 10 minutes.
- `GEMINI_TTS_MODELS` — read text aloud, comma-separated, tried in order (default `gemini-3.8-flash-tts,gemini-3.1-flash-tts-preview,gemini-3.8-flash-lite-tts`).
- `GEMINI_IMAGE_MODEL` — draws pictures (default `gemini-nano-banana-3`).
- `MAX_CONCURRENT` — simultaneous jobs per service, the rest queue (default 4).
- `TARS_ATTACHMENTS_DIR` — host path of tars's `data/attachments` (default `../tars/data/attachments`).

Audio optimization parameters (silence trim, 1.25× speedup, the 2-minute threshold) are hardcoded in [`src/audio.js`](src/audio.js).

## Files over 20 MB

Telegram's cloud Bot API gives bots files of up to 20 MB. With its own [Bot API server](https://github.com/tdlib/telegram-bot-api) (the compose `tgapi` service) the bot takes files of up to 2 GB.

1. Sign in at <https://my.telegram.org>, open "API development tools" and create an app: it shows an `api_id` and an `api_hash`. Treat the hash like a password.
2. Add to `.env`:

   ```bash
   COMPOSE_PROFILES=local-api
   TELEGRAM_API_ROOT=http://tgapi:8081
   TELEGRAM_API_ID=…
   TELEGRAM_API_HASH=…
   ```

3. Move the bot off the cloud server, once: `docker compose stop bot`, then open `https://api.telegram.org/bot<token>/logOut`. Going back later works the other way: call `logOut` on the local server. The cloud one lets the bot in again after 10 minutes.
4. `docker compose up -d --build`.

Everything that uses the bot's token has to move with it: give Cho'rtkesar the same `TELEGRAM_API_ROOT`, the `tgapi-data` volume and this project's network. Downloaded files are deleted after 3 hours.

## YouTube from a server

From a datacenter IP (Hetzner and the like), YouTube often answers "Sign in to confirm you're not a bot". Two things get past it:

1. **PO tokens**, automatic: the `pot` service ([bgutil-ytdlp-pot-provider](https://github.com/Brainicism/bgutil-ytdlp-pot-provider)) makes the proof-of-origin tokens YouTube asks for, and yt-dlp's plugin in the image fetches them. Its image tag in `docker-compose.yml` and `POT_VERSION` in the `Dockerfile` must match. Tokens help, but often aren't enough on a datacenter IP.
2. **YouTube cookies**, if the bot still says YouTube wants proof: the cookies of a signed-in YouTube session, see below.

### YouTube cookies

Use a separate, throwaway Google account, not your own: YouTube may block an account used this way. Cookies are a signed-in session, so treat the file like a password; it is in `.gitignore` and `.dockerignore`.

1. In your browser, open a private (incognito) window and sign in to YouTube with that account.
2. In the same window, open a new tab with youtube.com/robots.txt, export the cookies of youtube.com in Netscape format (for example with the "Get cookies.txt LOCALLY" extension, allowed in private windows), and close the private window right away. Browsing YouTube in it afterwards would replace the session you just exported.
3. Put the file on the server, next to `docker-compose.yml`:

   ```bash
   mkdir -p cookies
   scp cookies.txt server:gemini-stt/cookies/youtube.txt   # from your computer
   sudo chown -R 1000 cookies && sudo chmod 600 cookies/youtube.txt   # on the server: the services run as user 1000
   ```

The file is read on every link, so no restart is needed. When YouTube refreshes the cookies during a job, the new ones are saved to the file, so it must stay writable for user 1000. When the bot says the cookies have expired, repeat these steps. See also yt-dlp's [guide to exporting YouTube cookies](https://github.com/yt-dlp/yt-dlp/wiki/Extractors#exporting-youtube-cookies).

## Limits

- tars downloads through Telegram's cloud Bot API, so files sent to it cap at 20 MB; so do the bot's, unless it uses a [local Bot API server](#files-over-20-mb) (2 GB). YouTube links have no size cap, only the 5-hour one.
- YouTube changes its site often. When downloads start failing with an error other than the bot check, raise `YTDLP_VERSION` in the [`Dockerfile`](Dockerfile) to the newest [release](https://pypi.org/project/yt-dlp/) and run `docker compose up -d --build`.
- Speaker labels restart in each part of a long recording, so "Speaker 1" in one part may be "Speaker 2" in the next.
- The bot retries Telegram calls and file downloads that fail on the network (up to 4 tries, 1–4 s apart); an error from Telegram itself is shown, not retried.
- tars ends a turn that shows no activity for 10 minutes (`TARS_LIVENESS_TIMEOUT_SECONDS`), which bounds how long one transcription may take.
