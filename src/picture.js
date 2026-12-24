import { config } from './config.js';
import { createClient } from './gemini.js';
import { log } from './logger.js';
import { askGemini } from './usage.js';

const gemini = createClient(config.geminiApiKey);
const TIMEOUT_MS = 120_000;

// Draws a picture from a description; a JPEG about 1000 pixels wide.
export async function draw({ prompt, aspectRatio }) {
  const start = Date.now();
  const { response } = await askGemini(gemini, 'pictures', {
    model: config.imageModel,
    contents: prompt,
    config: {
      responseModalities: ['IMAGE'],
      imageConfig: { aspectRatio, imageSize: '1K' },
      abortSignal: AbortSignal.timeout(TIMEOUT_MS),
    },
  });
  const [candidate] = response.candidates ?? [];
  const image = candidate?.content?.parts?.find(p => p.inlineData)?.inlineData;
  // A refusal comes as a finish or block reason, without a picture.
  if (!image) throw new Error(`${config.imageModel} drew nothing (${candidate?.finishReason ?? response.promptFeedback?.blockReason ?? 'no answer'})`);
  if (image.mimeType !== 'image/jpeg') throw new Error(`${config.imageModel} answered with ${image.mimeType}, not a JPEG`);
  const jpeg = Buffer.from(image.data, 'base64');
  log(`✓ picture · ${config.imageModel} · ${aspectRatio} · ${Math.round(jpeg.length / 1024)} KB · ${Date.now() - start}ms`);
  return jpeg;
}
