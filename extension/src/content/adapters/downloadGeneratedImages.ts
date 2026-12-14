import {
  fetchGeneratedImage,
  imageBytesToBase64,
  imageSourceKind,
  imageSiteForPage,
  parseDownloadImageArgs,
  selectGeneratedImages,
  type SavedImage,
} from '../../shared/generatedImages.ts';
import type { RuntimeRequest } from '../../shared/types.ts';
import type { SiteAdapter } from './types.ts';

type SendRequest = (request: RuntimeRequest) => Promise<unknown>;
interface SaveResponse { ok?: boolean; error?: string; stage?: string; saved?: SavedImage }

/** Explicit call or manual button only. Never called by a generation observer. */
export async function downloadGeneratedImages(
  adapter: SiteAdapter,
  raw: Record<string, unknown>,
  send: SendRequest,
  canContinue: () => boolean,
): Promise<{ text: string; isError: boolean }> {
  try {
    if (!adapter.getGeneratedImages) throw new Error('download_image currently supports ChatGPT and Gemini');
    const args = parseDownloadImageArgs(raw);
    const page = location.href;
    const site = imageSiteForPage(page);
    if (!site || site !== adapter.id) throw new Error('Unsupported image page');
    if (adapter.isGenerating()) throw new Error('Image generation is still in progress; try again when finished');
    const images = selectGeneratedImages(adapter.getGeneratedImages(), args.index);
    if (images.some(image => !image.ready)) throw new Error('Latest generated image is not loaded or its source is unsupported; use the native download button if needed');
    if (args.requireOriginal && images.some(image => !image.originalUrl)) {
      throw new Error('Original download link is not exposed by this page; use the native full-size download button');
    }
    const lines: string[] = [];
    let failures = 0;
    for (const [offset, image] of images.entries()) {
      const index = args.index ?? offset + 1;
      try {
        if (!canContinue()) throw new Error('Conversation changed; download cancelled');
        const candidates = image.originalUrl
          ? [{ url: image.originalUrl, original: true }]
          : [];
        if (!args.requireOriginal && (!image.originalUrl || image.originalUrl !== image.url)) {
          candidates.push({ url: image.url, original: false });
        }
        let saved: SavedImage | undefined;
        let usedOriginal = false;
        let lastError = 'No usable image source';
        for (const candidate of candidates) {
          try {
            const kind = imageSourceKind(site, candidate.url, page);
            if (!kind) throw new Error('Image URL is not allowed');
            const data = kind === 'local'
              ? imageBytesToBase64(await fetchGeneratedImage(candidate.url, AbortSignal.timeout(45_000)))
              : undefined;
            if (!canContinue()) throw new Error('Conversation changed; download cancelled');
            const response = await send({
              type: 'ANIMA_SAVE_GENERATED_IMAGE',
              url: candidate.url,
              data,
              directory: args.directory,
              force: args.force,
            }) as SaveResponse | undefined;
            if (response?.ok && response.saved) {
              saved = response.saved;
              usedOriginal = candidate.original;
              break;
            }
            lastError = response?.error ?? 'Local save failed';
            // A filesystem/permission failure must not retry a different image.
            if (response?.stage !== 'fetch') break;
          } catch (error) {
            lastError = error instanceof Error ? error.message : String(error);
          }
        }
        if (!saved) throw new Error(lastError);
        const source = usedOriginal ? 'site download link' : 'displayed image; full resolution not verified';
        lines.push(index + '. ' + (saved.skipped ? 'Skipped duplicate: ' : 'Saved: ') +
          saved.path + ' (' + saved.mime_type + ', ' + saved.bytes + ' bytes, SHA256 ' + saved.sha256 +
          ', ' + source + ')');
      } catch (error) {
        failures++;
        lines.push(index + '. Failed: ' + (error instanceof Error ? error.message : String(error)));
        if (!canContinue()) break;
      }
    }
    return {
      text: lines.join('\n') || 'No images saved',
      isError: failures > 0 || lines.length !== images.length,
    };
  } catch (error) {
    return { text: error instanceof Error ? error.message : String(error), isError: true };
  }
}
