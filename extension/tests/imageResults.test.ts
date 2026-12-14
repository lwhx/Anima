import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createImageAttachments, splitMcpContent } from '../src/shared/imageResults.ts';
import { executeBatchCalls } from '../src/shared/batchExecutor.ts';
import type { McpImageContent, ParsedToolCall } from '../src/shared/types.ts';

const image: McpImageContent = {
  type: 'image',
  mimeType: 'image/png',
  data: 'iVBORw0KGgo=',
};

test('MCP image content stays separate from text and is reconstructed as a File', async () => {
  const result = splitMcpContent([{ type: 'text', text: 'one.png' }, image]);
  assert.equal(result.text, 'one.png');
  assert.deepEqual(result.images, [image]);
  const { files, names } = createImageAttachments([[], result.images, [image, image]]);
  assert.deepEqual(names, [[], ['anima-image-2-1.png'], ['anima-image-3-1.png', 'anima-image-3-2.png']]);
  assert.equal(files[0]?.type, 'image/png');
  assert.deepEqual(new Uint8Array(await files[0]!.arrayBuffer()), Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]));
});

test('batch results keep the images without embedding their bytes in result XML', async () => {
  const call: ParsedToolCall = { id: 'c1', name: 'read_image', arguments: {}, rawBlock: '' };
  const { outcomes, combinedMessage } = await executeBatchCalls([call], async () => ({
    text: 'image listed', isError: false, images: [image],
  }));
  assert.deepEqual(outcomes[0]?.images, [image]);
  assert.ok(!combinedMessage.includes(image.data));
  assert.ok(combinedMessage.includes('image listed'));
});

test('bad image MIME, invalid base64, oversized and excessive image batches fail', () => {
  assert.throws(() => splitMcpContent([{ type: 'image', mimeType: 'image/svg+xml', data: 'AA==' }]));
  assert.throws(() => splitMcpContent([{ type: 'image', mimeType: 'image/png' }]));
  assert.throws(() => createImageAttachments([[{ ...image, data: 'not base64!' }]]));
  assert.throws(() => createImageAttachments([[{ ...image, data: 'A'.repeat(6 * 1024 * 1024) }]]));
  assert.throws(() => createImageAttachments([Array.from({ length: 9 }, () => image)]));
});
