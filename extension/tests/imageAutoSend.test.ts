import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createImageSendGate, type ImageComposerSnapshot } from '../src/shared/imageAutoSend.ts';

const empty: ImageComposerSnapshot = { previews: [], busy: false, otherAttachments: false };
const names = ['anima-image-1-1.webp', 'anima-image-1-2.webp'];
const ready: ImageComposerSnapshot = {
  ...empty,
  previews: names.map((name, index) => ({ key: 'blob:' + index, loaded: true, name })),
};

test('image auto-send waits for all previews, idle upload, enabled submit and stable readiness', () => {
  const gate = createImageSendGate(names, empty, 1200)!;
  assert.equal(gate({ ...ready, previews: ready.previews.slice(0, 1) }, true, 1000), false);
  assert.equal(gate({ ...ready, busy: true }, true, 1500), false);
  assert.equal(gate(ready, false, 2000), false);
  assert.equal(gate(ready, true, 2100), false);
  assert.equal(gate(ready, true, 3299), false);
  assert.equal(gate(ready, true, 3300), true);
});

test('existing attachments or an in-flight upload disable automatic image send', () => {
  assert.equal(createImageSendGate(names, ready), null);
  assert.equal(createImageSendGate(names, { ...empty, busy: true }), null);
  assert.equal(createImageSendGate(names, { ...empty, otherAttachments: true }), null);
  assert.equal(createImageSendGate([], empty), null);
  assert.equal(createImageSendGate([names[0]!, names[0]!], empty), null);
});

test('unexpected names, extra files, unloaded or replaced previews reset readiness', () => {
  const gate = createImageSendGate(names, empty, 1200)!;
  assert.equal(gate(ready, true, 100), false);
  assert.equal(gate({ ...ready, otherAttachments: true }, true, 1500), false);
  const wrong = { ...ready, previews: [ready.previews[0]!, { key: 'blob:other', loaded: true, name: 'other.jpg' }] };
  assert.equal(gate(wrong, true, 3000), false);
  assert.equal(gate({ ...ready, previews: [...ready.previews, ready.previews[0]!] }, true, 4000), false);
  assert.equal(gate({ ...ready, previews: ready.previews.map(p => ({ ...p, loaded: false })) }, true, 5000), false);
  assert.equal(gate(ready, true, 6000), false);
  const replaced = { ...ready, previews: ready.previews.map(p => ({ ...p, key: p.key + '-new' })) };
  assert.equal(gate(replaced, true, 7500), false);
  assert.equal(gate(replaced, true, 8700), true);
});

test('unnamed site previews are checked by exact count, loaded state and stable keys', () => {
  const gate = createImageSendGate(names, empty, 1200)!;
  const anonymous = { ...ready, previews: ready.previews.map(({ key, loaded }) => ({ key, loaded })) };
  assert.equal(gate(anonymous, true, 100), false);
  assert.equal(gate(anonymous, true, 1300), true);
});
