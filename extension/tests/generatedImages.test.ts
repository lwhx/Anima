import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  imageBase64ToBytes, imageBytesToBase64, imageSourceKind, latestImageGroup,
  parseDownloadImageArgs, selectGeneratedImages, type GeneratedImage,
} from '../src/shared/generatedImages.ts';

const img = (url: string, originalUrl?: string): GeneratedImage =>
  ({ url, originalUrl, ready: true, width: 1024, height: 1024 });

test('download arguments default to on-demand dedup and validate explicit force, index and directory', () => {
  assert.deepEqual(parseDownloadImageArgs({}), {
    directory: undefined, index: undefined, force: false, requireOriginal: false,
  });
  assert.deepEqual(parseDownloadImageArgs({ directory: 'E:/XT/05', index: 2, force: true, require_original: true }),
    { directory: 'E:/XT/05', index: 2, force: true, requireOriginal: true });
  for (const bad of [{ index: 0 }, { index: 1.5 }, { force: 'true' }, { directory: '' }, { url: 'https://example.com' }]) {
    assert.throws(() => parseDownloadImageArgs(bad));
  }
});

test('select the latest generated image group and deduplicate gallery thumbnails', () => {
  const first = img('old');
  const a = img('a');
  const b = img('b', 'original-b');
  const list = latestImageGroup([
    { group: 'old', image: first },
    { group: 'new', image: a },
    { group: 'new', image: b },
    { group: 'new', image: img('b') },
  ]);
  assert.deepEqual(list, [a, b]);
  assert.deepEqual(selectGeneratedImages(list, 2), [b]);
  assert.throws(() => selectGeneratedImages(list, 3));
  assert.throws(() => selectGeneratedImages([]));
  assert.throws(() => selectGeneratedImages(Array.from({ length: 9 }, (_, i) => img(String(i)))));
});

test('only supported AI image delivery origins and paths are accepted', () => {
  const chat = 'https://chatgpt.com/c/example';
  const gem = 'https://gemini.google.com/app/example';
  assert.equal(imageSourceKind('chatgpt', 'blob:https://chatgpt.com/id', chat), 'local');
  assert.equal(imageSourceKind('chatgpt', 'https://chatgpt.com/backend-api/estuary/content?id=1', chat), 'local');
  assert.equal(imageSourceKind('gemini', 'https://lh3.googleusercontent.com/gg-dl/token', gem), 'remote');
  assert.equal(imageSourceKind('gemini', 'blob:https://gemini.google.com/id', gem), 'local');
  assert.equal(imageSourceKind('gemini', 'https://lh3.googleusercontent.com/other/photo', gem), null);
  assert.equal(imageSourceKind('chatgpt', 'blob:https://evil.example/id', chat), null);
  assert.equal(imageSourceKind('chatgpt', 'https://localhost/private', chat), null);
  assert.equal(imageSourceKind('chatgpt', 'https://chatgpt.com/backend-api/me', chat), null);
  assert.equal(imageSourceKind('chatgpt', 'https://files.oaiusercontent.com@evil.example/file', chat), null);
  assert.equal(imageSourceKind('gemini', 'https://lh3.googleusercontent.com/gg-dl/token', chat), null);
});

test('binary image transport preserves bytes and rejects empty data', () => {
  const bytes = Uint8Array.from([0, 255, 128, 10, 42]);
  assert.deepEqual(new Uint8Array(imageBase64ToBytes(imageBytesToBase64(bytes.buffer))), bytes);
  assert.throws(() => imageBase64ToBytes(''));
});
