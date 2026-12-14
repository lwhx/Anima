import { isComposerEffectivelyEmpty } from '../../../shared/batchExecutor.ts';
import { resolveInlineMountTarget } from '../../ui/InlineChip.ts';
import {
  attachFileToDom,
  attachFilesToDom,
  dispatchPlainEnter,
  isButtonEnabled,
  isElementVisible,
  pollUntil,
  readEditor,
  readTextExcludingThoughts,
  writeEditor,
} from '../domUtils.ts';
import type { SiteAdapter } from '../types.ts';

const ARENA_INPUT_SELECTORS = [
  'div.tiptap.ProseMirror[contenteditable="true"]',
  'div.ProseMirror[contenteditable="true"]',
  'form div[contenteditable="true"][role="textbox"]',
  'form div[contenteditable="true"]',
  'form textarea:not([name="g-recaptcha-response"])',
];

const ARENA_INLINE_ANCHOR_SELECTORS = [
  'button[aria-label="Add files"]',
  'button[aria-label="Mode"]',
  'button[data-perf-target="model_picker"]',
];

const ARENA_EXPLICIT_ASSISTANT_SELECTOR =
  '[data-message-author-role="assistant"], [data-role="assistant"], [data-turn="assistant"]';

const ARENA_PROSE_FALLBACK_SELECTOR =
  '.prose:not(.tiptap):not([contenteditable="true"]), [class*="markdown"]:not(.tiptap):not([contenteditable="true"])';

const ARENA_EXCLUDE_CLOSEST =
  'form, .tiptap, [contenteditable="true"], .self-end, #anima-bridge-shadow-host, [data-anima-ui]';

const STOP_LABEL_RE = /(\bstop\b|\bcancel\b|停止|中止)/i;
const RERUN_LABEL_RE = /(rerun|retry|regenerate|重试|重試)/i;
const SEND_LABEL_RE = /(\bsend\b|\bsubmit\b|发送|發送|傳送|送出|提交)/i;

function normalizePath(pathname: string): string {
  const stripped = pathname.replace(/\/+$/, '');
  return stripped || '/';
}

/**
 * Arena lands on `/`, `/chat`, `/direct`, or `/battle` and allocates `/c/<id>` or `/agent/<id>`
 * once the first prompt is submitted; keep turn tracking alive across that migration.
 */
export function isSameArenaConversation(prevUrl: string, nextUrl: string): boolean {
  if (prevUrl === nextUrl) return true;
  try {
    const a = new URL(prevUrl);
    const b = new URL(nextUrl);
    if (a.origin !== b.origin) return false;
    const pa = normalizePath(a.pathname);
    const pb = normalizePath(b.pathname);
    if (pa === pb) return true;
    const isLanding = pa === '/' || pa === '/chat' || pa === '/direct' || pa === '/battle';
    if (isLanding && (pb.startsWith('/c/') || pb.startsWith('/agent/'))) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * Arena reuses `data-perf-target="send"` for send, stop, and rerun controls.
 */
export function classifyArenaButton(opts: {
  ariaLabel?: string | null;
  type?: string | null;
  perfTarget?: string | null;
  hasStopRect?: boolean;
}): 'send' | 'stop' | 'other' {
  const aria = (opts.ariaLabel ?? '').trim();
  if (RERUN_LABEL_RE.test(aria)) {
    return 'other';
  }
  if (opts.hasStopRect || STOP_LABEL_RE.test(aria)) {
    return 'stop';
  }
  if (opts.perfTarget === 'send' || opts.type === 'submit' || SEND_LABEL_RE.test(aria)) {
    return 'send';
  }
  return 'other';
}

function isVisibleComposerInput(el: Element): boolean {
  if (!isElementVisible(el)) return false;
  if (typeof el.getBoundingClientRect === 'function') {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 && rect.height <= 1) return false;
  }
  return true;
}

function findArenaInput(): Element | null {
  for (const sel of ARENA_INPUT_SELECTORS) {
    for (const el of document.querySelectorAll(sel)) {
      if (isVisibleComposerInput(el)) return el;
    }
  }
  return null;
}

function findArenaForm(): Element | null {
  return findArenaInput()?.closest('form') ?? document.querySelector('form');
}

function classifyArenaButtonElement(btn: Element): 'send' | 'stop' | 'other' {
  return classifyArenaButton({
    ariaLabel: btn.getAttribute('aria-label'),
    type: btn.getAttribute('type'),
    perfTarget: btn.getAttribute('data-perf-target'),
    hasStopRect: Boolean(btn.querySelector('rect[x="6"][y="6"][width="12"][height="12"]')),
  });
}

function findArenaButton(role: 'send' | 'stop'): HTMLButtonElement | null {
  const form = findArenaForm();
  if (form) {
    for (const btn of form.querySelectorAll('button')) {
      if (!isElementVisible(btn)) continue;
      if (classifyArenaButtonElement(btn) === role) {
        return btn as HTMLButtonElement;
      }
    }
  }
  if (role === 'stop') {
    for (const btn of document.querySelectorAll('button[data-perf-target="send"]')) {
      if (!isElementVisible(btn)) continue;
      if (classifyArenaButtonElement(btn) === 'stop') {
        return btn as HTMLButtonElement;
      }
    }
  }
  return null;
}

function isArenaGeneratingNow(): boolean {
  return Boolean(findArenaButton('stop'));
}

function normalizeCheckText(text: string): string {
  return text.replace(/[\u200B\u200C\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ').trim();
}

async function insertArenaText(text: string): Promise<boolean> {
  const input = findArenaInput();
  if (!input) return false;
  if (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement) {
    return writeEditor(input, text);
  }

  const htmlEl = input as HTMLElement;
  const beforeNorm = normalizeCheckText(readEditor(htmlEl));
  const payload = beforeNorm.length > 0 ? `\n\n${text}` : text;

  htmlEl.focus();
  const sel = window.getSelection();
  if (sel) {
    const range = document.createRange();
    range.selectNodeContents(htmlEl);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    await new Promise(resolve => setTimeout(resolve, 40));
  }

  if (!htmlEl.isConnected) return false;

  try {
    const dt = new DataTransfer();
    dt.setData('text/plain', payload);
    htmlEl.dispatchEvent(
      new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      }),
    );
  } catch {
    return writeEditor(htmlEl, text);
  }

  await new Promise(resolve => setTimeout(resolve, 50));

  const afterNorm = normalizeCheckText(readEditor(htmlEl));
  const probe = normalizeCheckText(text).slice(0, 24);
  if (afterNorm.length > beforeNorm.length && (!probe || afterNorm.includes(probe))) {
    return true;
  }

  return writeEditor(htmlEl, text);
}

function findArenaInlineAnchor(): Element | null {
  const form = findArenaForm();
  if (!form) return null;

  for (const sel of ARENA_INLINE_ANCHOR_SELECTORS) {
    for (const el of form.querySelectorAll(sel)) {
      if (!isElementVisible(el)) continue;
      const target = resolveInlineMountTarget(el);
      if (target && target.isConnected) return target;
    }
  }

  return isElementVisible(form) ? form : null;
}

function collectAssistantNodes(): Element[] {
  const filterNodes = (candidates: NodeListOf<Element>): Element[] => {
    const valid = Array.from(candidates).filter(el => !el.closest(ARENA_EXCLUDE_CLOSEST));
    return valid.filter(el => !valid.some(other => other !== el && other.contains(el)));
  };

  const explicit = filterNodes(document.querySelectorAll(ARENA_EXPLICIT_ASSISTANT_SELECTOR));
  if (explicit.length > 0) return explicit;

  return filterNodes(document.querySelectorAll(ARENA_PROSE_FALLBACK_SELECTOR));
}

/**
 * Arena's conversation thread uses `flex-col-reverse`, placing the visually newest
 * turn at DOM index 0 instead of the tail.
 */
export function pickLatestArenaTurn<T>(turns: T[], reversed: boolean): T | null {
  if (turns.length === 0) return null;
  return reversed ? turns[0]! : turns[turns.length - 1]!;
}

function isInsideReversedList(el: Element): boolean {
  let cur: Element | null = el;
  while (cur && cur !== document.body) {
    if (cur.classList?.contains('flex-col-reverse')) return true;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      if (window.getComputedStyle(cur).flexDirection === 'column-reverse') return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

function getLatestArenaAssistantMessage(): { source: Element; text: string } | null {
  const nodes = collectAssistantNodes();
  if (nodes.length === 0) return null;

  const grouped = new Map<Element, string[]>();
  const turnOrder: Element[] = [];

  for (const node of nodes) {
    const text = readTextExcludingThoughts(node);
    if (text.trim().length === 0) continue;
    const turnRoot = node.closest('ol > *') ?? node;
    let parts = grouped.get(turnRoot);
    if (!parts) {
      parts = [];
      grouped.set(turnRoot, parts);
      turnOrder.push(turnRoot);
    }
    parts.push(text);
  }

  const turns = turnOrder.map(source => ({
    source,
    text: (grouped.get(source) ?? []).join('\n\n'),
  }));

  return pickLatestArenaTurn(turns, isInsideReversedList(nodes[0]!));
}

export const arenaAdapter: SiteAdapter = {
  id: 'arena',
  label: 'Arena',
  tier: 'standard',
  matches: hostname => /(^|\.)(arena\.ai|lmarena\.ai)$/i.test(hostname),
  subMode: () => {
    const form = findArenaForm();
    const modeBtn = form?.querySelector('button[aria-label="Mode"]') as HTMLElement | null;
    const text = (modeBtn?.innerText ?? modeBtn?.textContent ?? '').trim();
    return text || undefined;
  },
  isSameConversation: isSameArenaConversation,
  getInputText: () => readEditor(findArenaInput()),
  insertText: text => insertArenaText(text),
  attachFile: file =>
    attachFileToDom(file, {
      fileInputSelectors: ['input[type="file"][multiple]', 'input[type="file"]'],
      dropZoneSelectors: ['.tiptap.ProseMirror', '.editor-content', 'form'],
      editor: findArenaInput(),
    }),
  attachFiles: files =>
    attachFilesToDom(files, {
      fileInputSelectors: ['input[type="file"][multiple]', 'input[type="file"]'],
      dropZoneSelectors: ['.tiptap.ProseMirror', '.editor-content', 'form'],
      editor: findArenaInput(),
    }),
  getInlineAnchor: findArenaInlineAnchor,
  clickSend: () => {
    const btn = findArenaButton('send');
    if (!isButtonEnabled(btn)) return false;
    btn!.click();
    return true;
  },
  clickSendAsync: (timeoutMs = 5000, canSend = () => true) => {
    const started = Date.now();
    let lastClick = 0;
    let enterFallbackTried = false;
    return pollUntil(() => {
      const generating = isArenaGeneratingNow();
      if (lastClick && (generating || isComposerEffectivelyEmpty(readEditor(findArenaInput())))) {
        return true;
      }

      const now = Date.now();
      const waiting = now - started < 250 || (lastClick > 0 && now - lastClick < 600);
      if (waiting || generating || !canSend()) return false;

      const btn = findArenaButton('send');
      if (isButtonEnabled(btn)) {
        lastClick = now;
        btn!.click();
        return false;
      }

      if (!enterFallbackTried && now - started >= 1800) {
        enterFallbackTried = true;
        if (dispatchPlainEnter(findArenaInput())) {
          lastClick = now;
        }
      }
      return false;
    }, timeoutMs);
  },
  getLatestAssistantMessage: getLatestArenaAssistantMessage,
  getLatestAssistantTexts: () => {
    const results: string[] = [];
    for (const node of collectAssistantNodes()) {
      const txt = readTextExcludingThoughts(node);
      if (txt.includes('<anima_call')) {
        results.push(txt);
      }
    }
    return results;
  },
  isGenerating: isArenaGeneratingNow,
};
