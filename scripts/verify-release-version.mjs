import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const daemon = read('daemon/Cargo.toml').match(/^version\s*=\s*"([^"]+)"/m)?.[1];
const locked = read('daemon/Cargo.lock').match(/^name = "anima"\r?\nversion = "([^"]+)"/m)?.[1];
const extension = JSON.parse(read('extension/package.json')).version;
const manifest = JSON.parse(read('extension/public/manifest.json')).version;
assert.ok(daemon, 'Missing daemon version');
assert.equal(locked, daemon, 'Cargo.lock version must match Cargo.toml');
assert.equal(extension, daemon, 'Extension package version must match daemon');
assert.equal(manifest, daemon, 'Extension manifest version must match daemon');
assert.match(daemon, /^\d+\.\d+\.\d+$/, 'Release requires a stable semantic version');
const ref = process.env.GITHUB_REF ?? '';
const expectedTag = 'v' + daemon;
let tag = '';
if (ref.startsWith('refs/tags/')) {
  assert.equal(ref, 'refs/tags/' + expectedTag, 'Release tag must match component versions');
  tag = expectedTag;
} else if (ref === 'refs/heads/main' && process.env.GITHUB_EVENT_NAME === 'push') {
  const request = JSON.parse(read('.github/release-request.json'));
  assert.equal(request.tag, expectedTag, 'Explicit release request must match component versions');
  tag = expectedTag;
}
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, 'tag=' + tag + '\n');
}
console.log('Release version verified: ' + expectedTag + (tag ? ' (publish requested)' : ' (build only)'));
