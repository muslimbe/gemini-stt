import ffmpeg from 'fluent-ffmpeg';
import { stat } from 'node:fs/promises';
import { promisify } from 'node:util';

const ffprobe = promisify(ffmpeg.ffprobe);

export async function probe(path) {
  let meta;
  try {
    meta = await ffprobe(path);
  } catch (err) {
    let size = '?';
    try {
      size = (await stat(path)).size;
    } catch {}
    throw new Error(`ffprobe failed on ${path} (size: ${size} bytes): ${err.message}`);
  }
  const duration = parseFloat(meta.format.duration);
  const size = Number(meta.format.size) || (await stat(path)).size;
  return { duration, size };
}

// Short clips skip FILTERS: on a few-second voice note the speedup and silence
// trim cost Gemini words ("34 ming" heard as "30-o'rin") and save next to nothing.
const MIN_FILTER_SECONDS = 120;

// Trim silences (>0.5s, <-50dB, with 0.5s padding) and speed up 1.25×.
const FILTERS =
  'silenceremove=start_periods=1:start_duration=0.5:start_silence=0.5:start_threshold=-50dB:stop_periods=-1:stop_duration=0.5:stop_silence=0.5:stop_threshold=-50dB,atempo=1.25';

// ffmpeg gets at least 5 minutes, and a second per second of audio on longer
// inputs, so a slow disk can't kill a long job halfway.
const ffmpegTimeout = seconds => Math.max(300, Math.ceil(seconds || 0));

// Encodes `input` (or only its `range` in seconds, for one part of a long file).
// `plain` keeps the pauses and the tempo.
export async function optimize(input, output, { range = null, plain = false } = {}) {
  const before = range ? { duration: range.end - range.start, size: null } : await probe(input);
  const filtered = !plain && before.duration >= MIN_FILTER_SECONDS;

  let ffmpegStderr = '';
  await new Promise((resolve, reject) => {
    const cmd = ffmpeg(input, { timeout: ffmpegTimeout(before.duration) });
    // Input options: an output -t would count sped-up seconds and run into the next part.
    if (range) cmd.inputOptions(['-ss', String(range.start), '-t', String(before.duration)]);
    cmd
      .noVideo()
      .audioCodec('libopus')
      .audioBitrate('24k')
      .audioFrequency(16000)
      .audioChannels(1)
      .format('ogg')
      .audioFilters(filtered ? FILTERS : [])
      .on('stderr', line => {
        ffmpegStderr += line + '\n';
      })
      .on('error', err => reject(new Error(`ffmpeg failed: ${err.message}\nstderr tail:\n${ffmpegStderr.slice(-800)}`)))
      .on('end', resolve)
      .save(output);
  });

  const outStat = await stat(output).catch(() => null);
  if (!outStat || (filtered && outStat.size < 1000)) {
    throw new Error(`Optimization produced empty/tiny output (${outStat?.size ?? 'no file'} bytes); silenceremove consumed (almost) the entire input.`);
  }

  const after = await probe(output);

  return {
    originalDuration: before.duration,
    optimizedDuration: after.duration,
    originalSize: before.size,
    optimizedSize: after.size,
    durationSavings: 1 - after.duration / before.duration,
  };
}

// Only the sound of a video, whole, as an MP3 to keep.
export async function toMp3(input, output) {
  const { streams, format } = await ffprobe(input);
  if (!streams.some(s => s.codec_type === 'audio')) throw new Error("Bu videoda ovoz yo'q.");
  await new Promise((resolve, reject) => {
    ffmpeg(input, { timeout: ffmpegTimeout(parseFloat(format.duration)) })
      .noVideo()
      .audioCodec('libmp3lame')
      .audioBitrate('128k')
      .format('mp3')
      .on('error', err => reject(new Error(`ffmpeg failed: ${err.message}`)))
      .on('end', resolve)
      .save(output);
  });
}

// Long recordings go to Gemini in parts: one request on hours of audio comes
// back cut off. Parts are about PART_SECONDS long and end in a pause near that
// mark, so no word is cut in half.
// Recordings up to SPLIT_OVER_SECONDS stay whole, so speaker labels stay consistent.
export const SPLIT_OVER_SECONDS = 30 * 60;
const PART_SECONDS = 20 * 60;
const CUT_WINDOW_SECONDS = 90;

export async function split(input, duration) {
  const count = Math.ceil(duration / PART_SECONDS);
  if (count <= 1) return [{ start: 0, end: duration }];
  const pauses = await findPauses(input, duration);
  const cuts = [];
  for (let i = 1; i < count; i++) {
    const target = (duration * i) / count;
    const near = pauses.filter(p => Math.abs(p - target) <= CUT_WINDOW_SECONDS);
    cuts.push(near.length ? near.reduce((a, b) => (Math.abs(b - target) < Math.abs(a - target) ? b : a)) : target);
  }
  const edges = [0, ...cuts, duration];
  return edges.slice(1).map((end, i) => ({ start: edges[i], end }));
}

// Midpoints of the pauses (≥0.4s under -35dB) ffmpeg's silencedetect hears.
async function findPauses(input, duration) {
  const pauses = [];
  let start = null;
  let ffmpegStderr = '';
  await new Promise((resolve, reject) => {
    ffmpeg(input, { timeout: ffmpegTimeout(duration / 4) })
      .noVideo()
      .audioFilters('silencedetect=noise=-35dB:d=0.4')
      .format('null')
      .on('stderr', line => {
        ffmpegStderr = (ffmpegStderr + line + '\n').slice(-2000);
        const startMatch = line.match(/silence_start: ([\d.]+)/);
        const endMatch = line.match(/silence_end: ([\d.]+)/);
        if (startMatch) start = parseFloat(startMatch[1]);
        if (endMatch && start != null) {
          pauses.push((start + parseFloat(endMatch[1])) / 2);
          start = null;
        }
      })
      .on('error', err => reject(new Error(`ffmpeg silencedetect failed: ${err.message}\nstderr tail:\n${ffmpegStderr.slice(-800)}`)))
      .on('end', resolve)
      .save('/dev/null');
  });
  return pauses;
}
