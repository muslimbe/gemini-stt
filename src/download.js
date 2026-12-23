import { createWriteStream } from 'node:fs';
import { symlink } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { withRetry } from './network.js';

// Puts a file sent to the bot at `destPath`. The cloud Bot API serves it over
// HTTPS (up to 20 MB). A local Bot API server has already saved it on the shared
// volume and answers with its absolute path; a link to it is enough, and keeps
// that path, which holds the bot token, out of ffmpeg's error messages.
export async function downloadFile(telegram, fileId, destPath) {
  const file = await telegram.getFile(fileId);
  if (isAbsolute(file.file_path)) return symlink(file.file_path, destPath);
  const url = await telegram.getFileLink(file);
  await withRetry(async () => {
    const res = await fetch(url);
    if (!res.ok || !res.body) {
      throw new Error(`Download failed: HTTP ${res.status}`);
    }
    await pipeline(res.body, createWriteStream(destPath));
  });
}
