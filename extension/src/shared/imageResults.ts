import type { McpImageContent } from './types.ts';

const EXTENSIONS: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};
const MAX_IMAGES = 8;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

/** Keep native MCP image bytes out of text results, logs and composer text. */
export function splitMcpContent(
  content: Array<{ type: string; text?: string; mimeType?: string; data?: string }>,
): { text: string; images: McpImageContent[] } {
  const text: string[] = [];
  const images: McpImageContent[] = [];
  for (const item of content) {
    if (item.type === 'image') {
      if (!item.mimeType || !Object.hasOwn(EXTENSIONS, item.mimeType) ||
          typeof item.data !== 'string' || !item.data) {
        throw new Error('Unsupported or malformed MCP image content');
      }
      images.push({ type: 'image', mimeType: item.mimeType, data: item.data });
    } else {
      text.push(item.text ?? JSON.stringify(item));
    }
  }
  return { text: text.join('\n'), images };
}

/**
 * Turn ordered MCP images into real browser attachments. The filenames contain
 * the call and image positions, so the text result can unambiguously refer to them.
 */
export function createImageAttachments(
  groups: ReadonlyArray<ReadonlyArray<McpImageContent>>,
): { files: File[]; names: string[][] } {
  const count = groups.reduce((sum, group) => sum + group.length, 0);
  if (count > MAX_IMAGES) throw new Error('Too many image attachments; read at most 8 per message');
  const files: File[] = [];
  const names: string[][] = [];
  let total = 0;
  for (const [callIndex, group] of groups.entries()) {
    const groupNames: string[] = [];
    for (const [imageIndex, image] of group.entries()) {
      if (!Object.hasOwn(EXTENSIONS, image.mimeType) ||
          image.data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) {
        throw new Error('Unsupported image or image byte limit exceeded');
      }
      const raw = atob(image.data);
      total += raw.length;
      if (!raw.length || raw.length > MAX_IMAGE_BYTES || total > MAX_BYTES) {
        throw new Error('Image byte limit exceeded; use smaller image batches');
      }
      const bytes = Uint8Array.from(raw, char => char.charCodeAt(0));
      const name = `anima-image-${callIndex + 1}-${imageIndex + 1}.${EXTENSIONS[image.mimeType]}`;
      files.push(new File([bytes], name, { type: image.mimeType }));
      groupNames.push(name);
    }
    names.push(groupNames);
  }
  return { files, names };
}
