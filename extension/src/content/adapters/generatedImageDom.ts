import {
  imageSourceKind,
  latestImageGroup,
  type GeneratedImage,
  type ImageSite,
} from '../../shared/generatedImages.ts';

const CHATGPT_IMAGES = [
  '[data-testid="generated-image-gallery"] img',
  '[data-testid="generated-image-preview"] img',
  'img[alt^="Generated image" i]',
  'img[alt^="生成的图片"]',
  'img[alt^="生成的圖像"]',
].join(', ');

const GEMINI_IMAGES = [
  'generated-image img',
  '.generated-image-container img',
  '[data-test-id="generated-image"] img',
  'model-response img[src*="lh3.googleusercontent.com/gg/"]',
  'model-response img[src*="lh3.googleusercontent.com/rd-gg/"]',
  'model-response img[src*="lh3.googleusercontent.com/gg-dl/"]',
  'model-response img[src*="lh3.googleusercontent.com/rd-gg-dl/"]',
].join(', ');

function sourceFor(img: HTMLImageElement): string {
  return img.currentSrc || img.getAttribute('src') || '';
}

function explicitDownloadUrl(img: HTMLImageElement, site: ImageSite, page: string): string | undefined {
  const anchor = img.closest<HTMLAnchorElement>('a[download]');
  if (anchor && imageSourceKind(site, anchor.href, page)) return anchor.href;

  const container = img.closest(
    site === 'chatgpt'
      ? '[data-testid="generated-image-preview"]'
      : 'generated-image, .generated-image-container',
  );
  // An anchor for a multi-image gallery might refer to a different image.
  if (container && container.querySelectorAll('img').length === 1) {
    const links = container.querySelectorAll<HTMLAnchorElement>(
      'a[download], a[href*="/gg-dl/"], a[href*="/rd-gg-dl/"]',
    );
    for (const link of links) {
      if (imageSourceKind(site, link.href, page)) return link.href;
    }
  }
  if (site === 'gemini') {
    const src = sourceFor(img);
    if (imageSourceKind(site, src, page) === 'remote' &&
        /\/(?:gg-dl|rd-gg-dl)\//.test(new URL(src, page).pathname)) return src;
  }
  return undefined;
}

/**
 * Inspect only generated-image containers, not arbitrary assistant content or
 * uploaded user photos. ChatGPT galleries can live outside the assistant article.
 * No observer calls this; it runs solely on an explicit download request.
 */
export function collectGeneratedImages(site: ImageSite): GeneratedImage[] {
  const page = location.href;
  const scope = site === 'chatgpt' ? document.querySelector('main') ?? document : document;
  const images = scope.querySelectorAll<HTMLImageElement>(
    site === 'chatgpt' ? CHATGPT_IMAGES : GEMINI_IMAGES,
  );
  const candidates: Array<{ group: Element; image: GeneratedImage }> = [];
  for (const img of images) {
    if (img.closest('form, [role="dialog"], [data-message-author-role="user"], [data-turn="user"], user-query')) continue;
    if (site === 'chatgpt' && !img.closest('[data-testid="generated-image-preview"]') &&
        !/^(?:Generated image|生成的图片|生成的圖像)/i.test(img.alt) &&
        img.naturalWidth > 0 && img.naturalWidth < 64) continue;
    const group = site === 'chatgpt'
      ? img.closest('[data-testid="generated-image-gallery"]') ??
        img.closest('article, section[data-testid^="conversation-turn-"], [data-message-author-role="assistant"]') ??
        img.closest('[data-testid="generated-image-preview"]')
      : img.closest('model-response') ?? img.closest('.model-response-text');
    if (!group) continue;
    const source = sourceFor(img);
    // Keep the latest group even if its image is not ready or its source is unsupported.
    // Otherwise a request could silently fall back to an older reply.
    const supported = source !== '' && imageSourceKind(site, source, page) !== null;
    const url = supported ? new URL(source, page).href : source;
    candidates.push({
      group,
      image: {
        url,
        originalUrl: explicitDownloadUrl(img, site, page),
        ready: supported && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0,
        width: img.naturalWidth,
        height: img.naturalHeight,
      },
    });
  }
  return latestImageGroup(candidates);
}
