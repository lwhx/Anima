export type ImageSite = 'chatgpt' | 'gemini';
export const MAX_GENERATED_IMAGE_BYTES = 32 * 1024 * 1024;
export const MAX_GENERATED_IMAGE_COUNT = 8;

export interface GeneratedImage {
  url: string;
  originalUrl?: string;
  ready: boolean;
  width: number;
  height: number;
}

export interface DownloadImageArgs {
  directory?: string;
  index?: number;
  force: boolean;
  requireOriginal: boolean;
}

export interface SavedImage {
  path: string;
  sha256: string;
  bytes: number;
  mime_type: string;
  skipped: boolean;
}

export function parseDownloadImageArgs(raw: Record<string, unknown>): DownloadImageArgs {
  const allowed = new Set(['directory', 'index', 'force', 'require_original']);
  if (Object.keys(raw).some(key => !allowed.has(key))) {
    throw new Error('Unknown download_image argument');
  }
  if (raw.directory !== undefined &&
      (typeof raw.directory !== 'string' || !raw.directory.trim() || raw.directory.includes('\0'))) {
    throw new Error('directory must be a non-empty path');
  }
  if (raw.index !== undefined &&
      (typeof raw.index !== 'number' || !Number.isSafeInteger(raw.index) || raw.index < 1)) {
    throw new Error('index must be a positive 1-based integer');
  }
  for (const key of ['force', 'require_original'] as const) {
    if (raw[key] !== undefined && typeof raw[key] !== 'boolean') {
      throw new Error(key + ' must be boolean');
    }
  }
  return {
    directory: raw.directory as string | undefined,
    index: raw.index as number | undefined,
    force: raw.force === true,
    requireOriginal: raw.require_original === true,
  };
}

export function imageSiteForPage(page: string): ImageSite | null {
  try {
    const url = new URL(page);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    if (['chatgpt.com', 'chat.openai.com'].includes(url.hostname)) return 'chatgpt';
    if (url.hostname === 'gemini.google.com') return 'gemini';
  } catch {
    // Invalid or unsupported page.
  }
  return null;
}

/** Only accept actual image delivery URLs from the active AI site, not model-supplied URLs. */
export function imageSourceKind(site: ImageSite, source: string, page: string): 'local' | 'remote' | null {
  if (imageSiteForPage(page) !== site) return null;
  try {
    const url = new URL(source, page);
    const pageOrigin = new URL(page).origin;
    if (url.protocol === 'blob:') return url.origin === pageOrigin ? 'local' : null;
    if (url.protocol === 'data:') {
      return /^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(source) ? 'local' : null;
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    if (site === 'chatgpt') {
      if (url.origin === pageOrigin &&
          /^\/backend-api\/(?:estuary\/content|files\/)/.test(url.pathname)) return 'local';
      if (url.hostname === 'files.oaiusercontent.com' ||
          url.hostname.endsWith('.oaiusercontent.com')) return 'remote';
    } else if (url.hostname === 'lh3.googleusercontent.com' &&
               /^\/(?:gg|gg-dl|rd-gg|rd-gg-dl)\//.test(url.pathname)) {
      return 'remote';
    }
  } catch {
    // Unsupported URL.
  }
  return null;
}

export function latestImageGroup<T>(
  candidates: Array<{ group: T; image: GeneratedImage }>,
): GeneratedImage[] {
  const latest = candidates.at(-1);
  if (!latest) return [];
  const unique = new Map<string, GeneratedImage>();
  for (const candidate of candidates) {
    if (candidate.group !== latest.group) continue;
    const image = candidate.image;
    const previous = unique.get(image.url);
    if (!previous) unique.set(image.url, image);
    else if ((!previous.ready && image.ready) || (!previous.originalUrl && image.originalUrl)) {
      unique.set(image.url, { ...image, originalUrl: image.originalUrl ?? previous.originalUrl });
    }
  }
  return [...unique.values()];
}

export function selectGeneratedImages(images: GeneratedImage[], index?: number): GeneratedImage[] {
  if (!images.length) throw new Error('No generated images found in this conversation');
  if (index !== undefined) {
    const image = images[index - 1];
    if (!image) throw new Error('Image index ' + index + ' is out of range (found ' + images.length + ')');
    return [image];
  }
  if (images.length > MAX_GENERATED_IMAGE_COUNT) {
    throw new Error('More than 8 images; choose a specific 1-based index');
  }
  return images;
}

/** Streaming size limit avoids loading arbitrarily large responses into the bridge. */
export async function fetchGeneratedImage(source: string, signal: AbortSignal): Promise<ArrayBuffer> {
  const response = await fetch(source, { credentials: 'include', signal, cache: 'no-store', redirect: 'error' });
  if (!response.ok) throw new Error('Image request failed: HTTP ' + response.status);
  const size = Number(response.headers.get('content-length') ?? '0');
  if (size > MAX_GENERATED_IMAGE_BYTES) throw new Error('Image exceeds 32 MiB');
  const type = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (type && !type.startsWith('image/') && !type.startsWith('application/octet-stream')) {
    throw new Error('Image URL returned a non-image response');
  }
  if (!response.body) throw new Error('Image response has no body');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > MAX_GENERATED_IMAGE_BYTES) throw new Error('Image exceeds 32 MiB');
      chunks.push(part.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (!total) throw new Error('Empty image response');
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes.buffer;
}

export function imageBytesToBase64(buffer: ArrayBuffer): string {
  if (!buffer.byteLength || buffer.byteLength > MAX_GENERATED_IMAGE_BYTES) throw new Error('Invalid image byte length');
  const bytes = new Uint8Array(buffer);
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    parts.push(String.fromCharCode(...bytes.subarray(offset, offset + 0x8000)));
  }
  return btoa(parts.join(''));
}

export function imageBase64ToBytes(data: string): ArrayBuffer {
  if (typeof data !== 'string' || data.length > Math.ceil(MAX_GENERATED_IMAGE_BYTES / 3) * 4) {
    throw new Error('Image exceeds 32 MiB');
  }
  const raw = atob(data);
  if (!raw.length || raw.length > MAX_GENERATED_IMAGE_BYTES) throw new Error('Invalid image byte length');
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes.buffer;
}
