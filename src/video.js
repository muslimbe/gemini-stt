import ffmpeg from 'fluent-ffmpeg';
import { stat } from 'node:fs/promises';
import { promisify } from 'node:util';

const ffprobe = promisify(ffmpeg.ffprobe);

// The short side is at most 1080 pixels; both sides come out even, as H.264 needs.
const SCALE = "scale=w='if(gt(iw,ih),-2,trunc(min(1080,iw)/2)*2)':h='if(gt(iw,ih),trunc(min(1080,ih)/2)*2,-2)'";

// Re-encodes a video to a much smaller MP4: a screen recording shrinks 30 times
// and more, a camera video several times. `onProgress` hears 0-100. Returns
// what Telegram needs to show the result: its size, width, height and duration.
export async function compress(input, output, onProgress = () => {}) {
  const duration = parseFloat((await ffprobe(input)).format.duration);
  await new Promise((resolve, reject) => {
    let stderr = '';
    // Slow for a big camera video, so the limit is generous; below normal priority, so transcripts don't wait for it.
    ffmpeg(input, { timeout: Math.max(600, Math.ceil(duration * 4) || 0), niceness: 10 })
      .outputOptions(['-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p', '-fpsmax', '30'])
      .videoFilters(SCALE)
      .audioCodec('aac')
      .audioBitrate('96k')
      .outputOptions(['-movflags', '+faststart'])
      .format('mp4')
      .on('stderr', line => {
        stderr = `${stderr}${line}\n`.slice(-800);
      })
      .on('progress', p => onProgress(Math.min(100, Math.max(0, Math.round(p.percent || 0)))))
      .on('error', err => reject(new Error(`ffmpeg failed: ${err.message}\n${stderr}`)))
      .on('end', resolve)
      .save(output);
  });
  const { size } = await stat(output);
  if (size >= (await stat(input)).size) throw new Error("Bu video allaqachon yaxshi siqilgan, bundan kichik bo'lmadi.");
  const { width, height } = (await ffprobe(output)).streams.find(s => s.codec_type === 'video');
  return { size, width, height, duration: Math.round(duration) };
}
