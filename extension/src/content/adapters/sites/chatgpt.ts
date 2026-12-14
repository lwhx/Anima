import { collectGeneratedImages } from '../generatedImageDom.ts';
import { isComposerEffectivelyEmpty } from '../../../shared/batchExecutor.ts';
import { createImageSendGate, type ImageComposerSnapshot } from '../../../shared/imageAutoSend.ts';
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

const CHATGPT_INPUT_SELECTORS = [
  'div#prompt-textarea.ProseMirror[contenteditable="true"]',
  'div#prompt-textarea[contenteditable="true"]',
  '.ProseMirror[contenteditable="true"]',
  'div[contenteditable="true"][data-id*="prompt"]',
  'div[contenteditable="true"][role="textbox"]',
  'form div[contenteditable="true"]',
  'textarea#mobile-composer-prompt',
  'textarea#prompt-textarea',
  'textarea[name="prompt-textarea"]',
];

const CHATGPT_SEND_SELECTORS = [
  'button[data-testid="send-button"]',
  'button#composer-submit-button',
  'button[aria-label*="Send" i]',
  'button[aria-label*="发送"]',
  'button[aria-label*="發送"]',
  'button[aria-label*="傳送"]',
  'button[aria-label*="提交"]',
];

const CHATGPT_STOP_SELECTORS = [
  'button[data-testid="stop-button"]',
  'button[aria-label*="Stop" i]',
  'button[aria-label*="停止"]',
];

const CHATGPT_PLUS_BUTTON_SELECTORS = [
  'button#composer-plus-btn',
  'button[data-testid="composer-plus-btn"]',
  'button[aria-label^="Add files" i]',
  'button[aria-label*="Add photos" i]',
  'button[aria-label*="Attach" i]',
  'button[aria-label*="添加"]',
  'button[aria-label*="新增"]',
  'button[aria-label*="上传"]',
  'button[aria-label*="附件"]',
];

const CHATGPT_INLINE_CONTAINER_SELECTORS = [
  '[class*="grid-area:leading"]',
  '[grid-area="leading"]',
  '.composer-leading-actions',
  '[data-testid="composer-footer-actions"]',
  '.composer-footer-actions',
  '[data-testid="composer-trailing-actions"]',
];

const CHATGPT_ASSISTANT_SELECTORS = [
  '[data-content-search-unit-key$=":assistant"]',
  'article[data-turn="assistant"]',
  '[data-message-author-role="assistant"]',
];
const CHATGPT_ASSISTANT_COMBINED_SELECTOR = CHATGPT_ASSISTANT_SELECTORS.join(', ');

function normalizePath(pathname: string): string {
  const stripped = pathname.replace(/\/+$/, '');
  return stripped || '/';
}

/**
 * ChatGPT migrates `/` -> `/c/<id>` (or `/g/<gptId>` -> `/g/<gptId>/c/<id>`) on the
 * first turn; preserve active turn and approval state across that transition.
 */
export function isSameChatGptConversation(prevUrl: string, nextUrl: string): boolean {
  if (prevUrl === nextUrl) return true;
  try {
    const a = new URL(prevUrl);
    const b = new URL(nextUrl);
    if (a.origin !== b.origin) return false;
    const pa = normalizePath(a.pathname);
    const pb = normalizePath(b.pathname);
    if (pa === pb) return true;
    if (pa === '/' && pb.startsWith('/c/')) return true;
    const gptMatch = /^\/g\/([^/]+)(?:\/project)?$/.exec(pa);
    if (gptMatch && pb.startsWith(`/g/${gptMatch[1]}/c/`)) return true;
    return false;
  } catch {
    return false;
  }
}

function isVisibleComposerInput(el: Element): boolean {
  if (!isElementVisible(el)) return false;
  if (typeof el.getBoundingClientRect === 'function') {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 && rect.height <= 1) return false;
  }
  return true;
}

function findChatGptInput(): Element | null {
  for (const sel of CHATGPT_INPUT_SELECTORS) {
    for (const el of document.querySelectorAll(sel)) {
      if (isVisibleComposerInput(el)) return el;
    }
  }
  return null;
}

function findFirstVisibleInScope(scope: ParentNode, selectors: string[]): Element | null {
  for (const sel of selectors) {
    for (const el of scope.querySelectorAll(sel)) {
      if (isElementVisible(el)) return el;
    }
  }
  return null;
}

function findChatGptSendButton(): HTMLButtonElement | null {
  const form = findChatGptInput()?.closest('form');
  const el =
    (form ? findFirstVisibleInScope(form, [...CHATGPT_SEND_SELECTORS, 'button[type="submit"]']) : null) ??
    findFirstVisibleInScope(document, CHATGPT_SEND_SELECTORS);
  return el as HTMLButtonElement | null;
}

function isChatGptGeneratingNow(): boolean {
  const form = findChatGptInput()?.closest('form');
  if (form && findFirstVisibleInScope(form, CHATGPT_STOP_SELECTORS)) {
    return true;
  }
  return Boolean(findFirstVisibleInScope(document, ['button[data-testid="stop-button"]']));
}

const CHATGPT_IMAGE_PREVIEWS = [
  'img[src^="blob:"]',
  'img[src^="data:image/"]',
  'img[src*="/backend-api/files/"]',
  'img[src*="/backend-api/estuary/"]',
  'img[src*="oaiusercontent.com"]',
  'img[alt^="anima-image-"]',
  'img[data-testid*="attachment"]',
  'img[data-testid*="file-thumbnail"]',
  '[data-testid*="attachment"] img',
  '[data-testid*="file-thumbnail"] img',
].join(', ');

const CHATGPT_ATTACHMENT_REMOVERS = [
  'button[aria-label*="remove attachment" i]',
  'button[aria-label*="remove file" i]',
  'button[aria-label*="remove image" i]',
  'button[title*="remove attachment" i]',
  'button[data-testid*="remove-attachment"]',
  'button[aria-label*="移除附件"]',
  'button[aria-label*="删除附件"]',
  'button[aria-label*="删除文件"]',
  'button[aria-label*="移除檔案"]',
].join(', ');

const CHATGPT_UPLOAD_PENDING = [
  '[role="progressbar"]',
  '[aria-busy="true"]',
  '[data-state="uploading"]',
  '[data-testid*="upload-progress"]',
  '[data-testid*="uploading"]',
  '[aria-label*="uploading" i]',
  '[aria-label*="正在上传"]',
  '[aria-label*="正在上傳"]',
].join(', ');

function snapshotChatGptImages(form: HTMLFormElement): ImageComposerSnapshot {
  const visible = (el: Element) => {
    const rect = el.getBoundingClientRect();
    return isElementVisible(el) && rect.width > 1 && rect.height > 1;
  };
  const previews = Array.from(form.querySelectorAll<HTMLImageElement>(CHATGPT_IMAGE_PREVIEWS))
    .filter(visible)
    .map(img => {
      const labels = [img.alt, img.title, img.getAttribute('aria-label') ?? ''];
      const name = labels.find(label => /^anima-image-.*\.(?:jpg|jpeg|png|webp|gif)$/i.test(label) ||
        /\.(?:jpg|jpeg|png|webp|gif)$/i.test(label));
      return {
        key: img.currentSrc || img.getAttribute('src') || '',
        loaded: img.complete && img.naturalWidth > 0 && img.naturalHeight > 0,
        name,
      };
    });
  const removeCount = Array.from(form.querySelectorAll(CHATGPT_ATTACHMENT_REMOVERS)).filter(visible).length;
  const nonImageAttachment = Array.from(form.querySelectorAll('[data-testid="file-attachment"]'))
    .some(el => visible(el) && !el.querySelector('img'));
  return {
    previews,
    busy: Array.from(form.querySelectorAll(CHATGPT_UPLOAD_PENDING)).some(visible),
    otherAttachments: removeCount > previews.length || nonImageAttachment,
  };
}

/**
 * Only send after all expected previews have loaded, upload indicators are gone,
 * and the native submit button has remained ready. Never use the Enter fallback
 * for images. If the site layout cannot be recognized, leave the draft for review.
 */
function prepareChatGptImageAutoSend(files: File[]): ((canSend: () => boolean) => Promise<boolean>) | null {
  const form = findChatGptInput()?.closest('form');
  if (!form) return null;
  const gate = createImageSendGate(files.map(file => file.name), snapshotChatGptImages(form));
  if (!gate) return null;
  return async canSend => {
    const deadline = Date.now() + 60000;
    let clicked = false;
    while (Date.now() < deadline) {
      if (!form.isConnected || findChatGptInput()?.closest('form') !== form) return false;
      if (clicked) {
        if (isChatGptGeneratingNow() || isComposerEffectivelyEmpty(readEditor(findChatGptInput()))) {
          return true;
        }
      } else {
        if (!canSend() || isChatGptGeneratingNow()) return false;
        const btn = findFirstVisibleInScope(form, CHATGPT_SEND_SELECTORS) as HTMLButtonElement | null;
        if (gate(snapshotChatGptImages(form), isButtonEnabled(btn)) && btn && canSend()) {
          // One click only: a delayed acknowledgment must never submit twice.
          clicked = true;
          btn.click();
        }
      }
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    return false;
  };
}

function normalizeCheckText(text: string): string {
  return text.replace(/[\u200B\u200C\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ').trim();
}

/**
 * Inserts text into ChatGPT's composer. ProseMirror ignores synthetic `InputEvent` or raw DOM
 * writes during submission, so we drive ProseMirror's native `paste` handler after letting it
 * adopt the end-of-document selection, falling back to `writeEditor` only if needed.
 */
async function insertChatGptText(text: string): Promise<boolean> {
  const input = findChatGptInput();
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

function findChatGptInlineAnchor(): Element | null {
  const input = findChatGptInput();
  const form = input?.closest('form') ?? null;
  const scope: ParentNode = form ?? document;

  if (form?.matches('[data-logged-out]')) {
    const loggedOutAnchor = findFirstVisibleInScope(form, [
      'button[aria-label*="dictation" i]',
      'button[aria-label*="听写"]',
      '[data-testid="composer-trailing-actions"]',
    ]);
    const target = resolveInlineMountTarget(loggedOutAnchor);
    if (target && target.isConnected) return target;
  }

  const plusBtn =
    findFirstVisibleInScope(scope, CHATGPT_PLUS_BUTTON_SELECTORS) ??
    (scope !== document ? findFirstVisibleInScope(document, CHATGPT_PLUS_BUTTON_SELECTORS) : null);
  if (plusBtn) {
    const plusContainer =
      plusBtn.closest(
        '[class*="grid-area:leading"], [data-testid="composer-footer-actions"], .composer-leading-actions',
      ) ?? plusBtn.parentElement;
    const plusTarget = resolveInlineMountTarget(plusContainer);
    if (plusTarget && plusTarget.isConnected) {
      return plusTarget;
    }
  }

  const explicitContainer =
    findFirstVisibleInScope(scope, CHATGPT_INLINE_CONTAINER_SELECTORS) ??
    (scope !== document
      ? findFirstVisibleInScope(document, CHATGPT_INLINE_CONTAINER_SELECTORS)
      : null);
  const explicitTarget = resolveInlineMountTarget(explicitContainer);
  if (explicitTarget && explicitTarget.isConnected) {
    return explicitTarget;
  }

  if (form) {
    const formActionBtn = findFirstVisibleInScope(form, [
      ...CHATGPT_SEND_SELECTORS,
      'button[aria-label*="Voice" i]',
      'button[aria-label*="语音"]',
      'button[aria-label*="dictation" i]',
      'button[aria-label*="听写"]',
    ]);
    if (formActionBtn?.parentElement && formActionBtn.parentElement.isConnected) {
      return formActionBtn.parentElement;
    }
    if (isElementVisible(form)) return form;
  }

  return null;
}

function getLatestChatGptAssistantMessage(): { source: Element; text: string } | null {
  const nodes = Array.from(document.querySelectorAll(CHATGPT_ASSISTANT_COMBINED_SELECTOR));
  for (let i = nodes.length - 1; i >= 0; i--) {
    const source = nodes[i]!;
    const text = readTextExcludingThoughts(source);
    if (text.trim().length > 0) {
      return { source, text };
    }
  }
  return null;
}

export const chatGptAdapter: SiteAdapter = {
  id: 'chatgpt',
  label: 'ChatGPT',
  tier: 'standard',
  matches: hostname => /(^|\.)(chatgpt\.com|chat\.openai\.com)$/i.test(hostname),
  isSameConversation: isSameChatGptConversation,
  getInputText: () => readEditor(findChatGptInput()),
  insertText: text => insertChatGptText(text),
  attachFile: file =>
    attachFileToDom(file, {
      fileInputSelectors: ['input[type="file"][multiple]', 'input[type="file"]'],
      dropZoneSelectors: ['#prompt-textarea', '.ProseMirror', '[data-composer-body]', '.composer-parent'],
      editor: findChatGptInput(),
    }),
  attachFiles: files =>
    attachFilesToDom(files, {
      fileInputSelectors: ['input[type="file"][multiple]', 'input[type="file"]'],
      dropZoneSelectors: ['#prompt-textarea', '.ProseMirror', '[data-composer-body]', '.composer-parent'],
      editor: findChatGptInput(),
    }),
  prepareImageAutoSend: prepareChatGptImageAutoSend,
  getGeneratedImages: () => collectGeneratedImages('chatgpt'),
  getInlineAnchor: findChatGptInlineAnchor,
  clickSend: () => {
    const btn = findChatGptSendButton();
    if (!isButtonEnabled(btn)) return false;
    btn!.click();
    return true;
  },
  clickSendAsync: (timeoutMs = 5000, canSend = () => true) => {
    const started = Date.now();
    let lastClick = 0;
    let enterFallbackTried = false;
    return pollUntil(() => {
      const generating = isChatGptGeneratingNow();
      if (lastClick && (generating || isComposerEffectivelyEmpty(readEditor(findChatGptInput())))) {
        return true;
      }

      const now = Date.now();
      const waiting = now - started < 250 || (lastClick > 0 && now - lastClick < 600);
      if (waiting || generating || !canSend()) return false;

      const btn = findChatGptSendButton();
      if (isButtonEnabled(btn)) {
        lastClick = now;
        btn!.click();
        return false;
      }

      if (!enterFallbackTried && now - started >= 1800) {
        enterFallbackTried = true;
        if (dispatchPlainEnter(findChatGptInput())) {
          lastClick = now;
        }
      }
      return false;
    }, timeoutMs);
  },
  getLatestAssistantMessage: getLatestChatGptAssistantMessage,
  getLatestAssistantTexts: () => {
    const results: string[] = [];
    for (const node of document.querySelectorAll(CHATGPT_ASSISTANT_COMBINED_SELECTOR)) {
      const txt = readTextExcludingThoughts(node);
      if (txt.includes('<anima_call')) {
        results.push(txt);
      }
    }
    return results;
  },
  isGenerating: isChatGptGeneratingNow,
};
