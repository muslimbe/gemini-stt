# gemini-stt

Voice, audio, video and YouTube transcription with Gemini, in two forms from one codebase:

- **`stt`** — an MCP server for the [tars](https://github.com/muslimbe/tars) bot, with two tools: `transcribe` takes the path of a file tars received, `transcribe_youtube` takes a YouTube link; both return the transcript.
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
4. The file is uploaded to the Gemini File API; `generateContent` runs with the system instruction from [`src/prompt.md`](src/prompt.md).
5. The transcript is the tool's result.

`transcribe_youtube` does the same with a YouTube link: [yt-dlp](https://github.com/yt-dlp/yt-dlp) downloads the audio (up to 5 hours; live streams are refused), then the pipeline above runs on it.

**Telegram (`bot`)**

1. You send a voice note, audio, video, video note, or an audio/video document.
2. The bot asks what to do, with two buttons: **📝 Matnga o'girish** (transcribe) and **✂️ Kesish** (cut). Nothing starts on its own.
3. Transcribe: one status message edited as the job moves (queued, downloading, optimizing, transcribing), then the transcript as a reply to your file — a message, or `transcript-<id>.txt` when it's too long for one.
4. A YouTube link starts transcribing right away: the status message shows the video's title, the download, then `N/M parts done`; the transcript comes back as `transcript-<id>.txt` with the title as its caption.
5. Cut: opens the [Cho'rtkesar](https://github.com/muslimbe/chortkesar) Mini App with that file (set `TRIM_APP_URL`; it runs on this bot's token). Over 20 MB, Telegram won't hand the file to bots, so the Mini App opens its own file picker.

Only the admin and allowlisted users get answers; anyone else is told once that they aren't authorized, with their ID to pass to the admin. `/whoami` shows anyone their ID. The admin manages the list with `/allow <id>`, `/deny <id>` and `/list`; it is kept in the `bot-data` docker volume.

Edit [`src/prompt.md`](src/prompt.md) to change transcription behavior (speaker labels, language, formatting), then `docker compose restart`.

## Configuration

Defaults work; tune in `.env` only if needed.

- `GEMINI_API_KEY` (required) — from <https://aistudio.google.com/apikey>.
- `BOT_TOKEN`, `ADMIN_USER_ID` (required by `bot`) — the bot's token and your Telegram user ID.
- `TRIM_APP_URL` (optional, `bot`) — the Cho'rtkesar Mini App's HTTPS URL; adds the **✂️ Kesish** button.
- `GEMINI_MODEL` — `gemini-3.5-flash` (default). Pro models (`gemini-3.1-pro-preview`) need billing on the API key. `gemini-2.5-pro` is closed to new users.
- `GEMINI_FALLBACK_MODEL` — `gemini-2.5-flash` (default). Used when the main model is overloaded (429/5xx after one quick retry) or gives no answer within 20 s (or half the audio's length, if longer), so a busy model never stalls a transcript for minutes. After such a failure the main model is skipped for 10 minutes.
- `MAX_CONCURRENT` — simultaneous jobs per service, the rest queue (default 4).
- `TARS_ATTACHMENTS_DIR` — host path of tars's `data/attachments` (default `../tars/data/attachments`).

Audio optimization parameters (silence trim, 1.25× speedup, the 2-minute threshold) are hardcoded in [`src/audio.js`](src/audio.js).

## Limits

- Both tars and the bot download through Telegram's cloud Bot API, so files sent to them cap at 20 MB. YouTube links have no size cap, only the 5-hour one.
- YouTube changes its site often and sometimes asks servers to prove they aren't bots. When downloads start failing, rebuild with `docker compose build --no-cache` to get the latest yt-dlp; the error yt-dlp gives is shown as-is.
- Speaker labels restart in each part of a long recording, so "Speaker 1" in one part may be "Speaker 2" in the next.
- The bot retries Telegram calls and file downloads that fail on the network (up to 4 tries, 1–4 s apart); an error from Telegram itself is shown, not retried.
- tars ends a turn that shows no activity for 10 minutes (`TARS_LIVENESS_TIMEOUT_SECONDS`), which bounds how long one transcription may take.
