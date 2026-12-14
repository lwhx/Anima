/**
 * A conservative readiness check for adapters that can observe the composer.
 * Synthetic drop/input success alone is never enough to authorize sending.
 */
export interface ImagePreview {
  key: string;
  loaded: boolean;
  /** Real filename when the site exposes it; otherwise absent. */
  name?: string;
}

export interface ImageComposerSnapshot {
  previews: ImagePreview[];
  busy: boolean;
  otherAttachments: boolean;
}

export function createImageSendGate(
  expectedNames: readonly string[],
  before: ImageComposerSnapshot,
  stableMs = 1200,
): ((state: ImageComposerSnapshot, sendEnabled: boolean, now?: number) => boolean) | null {
  if (!expectedNames.length || before.previews.length || before.busy || before.otherAttachments) {
    return null;
  }
  const expected = new Set(expectedNames);
  if (expected.size !== expectedNames.length) return null;
  let signature: string | null = null;
  let stableSince = 0;

  return (state, sendEnabled, now = Date.now()) => {
    const names = state.previews.flatMap(p => p.name ? [p.name] : []);
    if (
      !sendEnabled || state.busy || state.otherAttachments ||
      state.previews.length !== expectedNames.length ||
      state.previews.some(p => !p.loaded || !p.key) ||
      names.some(name => !expected.has(name)) ||
      new Set(names).size !== names.length
    ) {
      signature = null;
      return false;
    }
    const next = JSON.stringify(state.previews.map(p => [p.key, p.name ?? null]));
    if (next !== signature) {
      signature = next;
      stableSince = now;
      return false;
    }
    return now - stableSince >= stableMs;
  };
}
