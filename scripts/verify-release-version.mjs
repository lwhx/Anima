import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const daemon = read('daemon/Cargo.toml').match(/^version\s*=\s*"([^"]+)"/m)?.[1];
const locked = read('daemon/Cargo.lock').match(/^name = "anima"\r?\nversion = "([^"]+)"/m)?.[1];
const extension = JSON.parse(read('extension/package.json')).version;
const manifest = JSON.parse(read('extension/public/manifest.json')).version;
assert.ok(daemon, 'Missing daemon version');
assert.equal(locked, daemon, 'Cargo.lock version must match Cargo.toml');
assert.equal(extension, daemon, 'Extension package version must match daemon');
assert.equal(manifest, daemon, 'Extension manifest version must match daemon');
const ref = process.env.GITHUB_REF ?? '';
if (ref.startsWith('refs/tags/')) {
  assert.equal(ref, 'refs/tags/v' + daemon, 'Release tag must match component versions');
}
console.log('Release version verified: v' + daemon);
