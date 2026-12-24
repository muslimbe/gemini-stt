import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from './config.js';
import { optimize, probe, split, SPLIT_OVER_SECONDS } from './audio.js';
import { askGapi, GAPI_MAX_SECONDS } from './gapi.js';
import { createClient, transcribe, extractReason } from './gemini.js';
import { acquireSlot, releaseSlot } from './queue.js';
import { fmtClock } from './format.js';
import { log, logSuccess, logFailure } from './logger.js';

const gemini = createClient(config.geminiApiKey);
const noop = () => {};

// A long recording's parts go to Gemini a few at a time, within the job's one queue slot.
const PART_CONCURRENCY = 3;
const PART_ATTEMPTS = 2;

// One job, shared by the MCP tools and the bot. `source(tempDir)` resolves to
// `{ path }` of the input file (the bot downloads it into tempDir), or to
// `{ transcript }` when there is one already (a YouTube video's subtitles).
// `ui` hooks let the bot show progress; the MCP tools pass none. Returns the transcript; throws with the
// reason on failure, after logging it under `label`.
export async function run({ label, source, ui = {} }) {
  const { queued = noop, optimizing = noop, optimized = noop, retry = noop, splitting = noop, parts = noop, partDone = noop } = ui;
  await acquireSlot(queued);

  const jobStart = Date.now();
  let tempDir = null;
  let opt = null;
  let retryCount = 0;
  const onRetry = r => {
    if (r) retryCount++;
    retry(r);
  };

  try {
    tempDir = await mkdtemp(join(tmpdir(), 'gemini-stt-'));
    const { path: input, transcript } = await source(tempDir);
    if (transcript) {
      log(`✓ ${label} · from subtitles · ${transcript.length} chars`);
      return transcript;
    }
    const { duration, size } = await probe(input);

    if (duration > SPLIT_OVER_SECONDS) {
      await splitting();
      const ranges = await split(input, duration);
      parts(duration, ranges.length);
      const job = await transcribeParts({ input, ranges, tempDir, partDone, onRetry });
      opt = { ...job.opt, originalSize: size };
      logSuccess({ label: `${label} · ${job.summary}`, opt, result: job.result, cost: job.cost, retryCount, jobStart });
      return job.result.text;
    }

    await optimizing();
    if (config.gapiToken && duration <= GAPI_MAX_SECONDS) {
      const plainPath = join(tempDir, 'plain.ogg');
      opt = await optimize(input, plainPath, { plain: true });
      optimized(opt);
      const text = await askGapi(plainPath);
      if (text) {
        logSuccess({ label, opt, result: { model: 'gapi', text }, cost: 0, retryCount, jobStart });
        return text;
      }
    }

    const optimizedPath = join(tempDir, 'optimized.ogg');
    opt = await optimize(input, optimizedPath);
    optimized(opt);

    const result = await askGemini(optimizedPath, opt.optimizedDuration, onRetry);
    logSuccess({ label, opt, result, cost: result.cost, retryCount, jobStart });
    return result.text.trim();
  } catch (err) {
    logFailure({ label, opt, retryCount, jobStart, err });
    throw err;
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    releaseSlot();
  }
}

async function askGemini(path, seconds, onRetry) {
  const result = await transcribe(gemini, path, {
    model: config.geminiModel,
    fallbackModel: config.geminiFallbackModel,
    seconds,
    onRetry,
  });
  if (!result.text?.trim()) throw new Error('Got an empty transcript.');
  return result;
}

// Each part is retried once; a part that still fails leaves a marked gap in the
// transcript rather than throwing away hours of work. Only when every part
// fails does the job fail.
async function transcribeParts({ input, ranges, tempDir, partDone, onRetry }) {
  let done = 0;
  const parts = await mapLimit(ranges, PART_CONCURRENCY, async (range, i) => {
    const part = await transcribePart(input, range, join(tempDir, `part-${i}.ogg`), onRetry).catch(err => ({ err }));
    partDone(++done, ranges.length);
    return part;
  });

  const failed = parts.filter(p => p.err);
  if (failed.length === parts.length) throw failed[0].err;
  const ok = parts.filter(p => !p.err);

  const text = parts
    .map((p, i) => `[${fmtClock(ranges[i].start)}]\n${p.err ? `(This part could not be transcribed: ${extractReason(p.err)})` : p.result.text.trim()}`)
    .join('\n\n');

  const sum = values => values.reduce((a, b) => a + b, 0);
  const originalDuration = sum(ok.map(p => p.opt.originalDuration));
  const optimizedDuration = sum(ok.map(p => p.opt.optimizedDuration));
  const costs = ok.map(p => p.result.cost);

  return {
    opt: {
      originalDuration: sum(ranges.map(r => r.end - r.start)),
      optimizedDuration,
      optimizedSize: sum(ok.map(p => p.opt.optimizedSize)),
      durationSavings: 1 - optimizedDuration / originalDuration,
    },
    result: {
      text,
      model: [...new Set(ok.map(p => p.result.model))].join(' + '),
      fallbackReason: ok.find(p => p.result.fallbackReason)?.result.fallbackReason,
    },
    cost: costs.includes(null) ? null : sum(costs),
    summary: `${parts.length} parts${failed.length ? `, ${failed.length} failed` : ''}`,
  };
}

async function transcribePart(input, range, path, onRetry) {
  for (let attempt = 1; ; attempt++) {
    try {
      const opt = await optimize(input, path, { range });
      return { opt, result: await askGemini(path, opt.optimizedDuration, onRetry) };
    } catch (err) {
      log(`  part at ${fmtClock(range.start)} failed (attempt ${attempt}/${PART_ATTEMPTS}): ${extractReason(err)}`);
      if (attempt >= PART_ATTEMPTS) throw err;
    }
  }
}

// Runs fn over items with at most `limit` running at once; keeps the order.
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
