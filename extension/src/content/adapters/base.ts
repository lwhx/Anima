import { isComposerEffectivelyEmpty } from '../../shared/batchExecutor.ts';
import {
  attachFileToDom,
  attachFilesToDom,
  findFirstVisible,
  isButtonEnabled,
  pollUntil,
  readEditor,
  readTextExcludingThoughts,
  writeEditor,
} from './domUtils.ts';
import type { SiteAdapter, SiteId } from './types.ts';

export interface DeclarativeSiteSpec {
  id: SiteId;
  label: string;
  tier?: SiteAdapter['tier'];
  matches: (hostname: string, pathname?: string) => boolean;
  subMode?: () => string | undefined;
  isSameConversation?: (prevUrl: string, nextUrl: string) => boolean;
  inputSelectors: string[];
  sendSelectors: string[];
  fileInputSelectors?: string[];
  dropZoneSelectors?: string[];
  inlineAnchorSelectors?: string[];
  messageSelectors: string[];
  stopSelectors: string[];
  excludeClosest?: string;
}

/**
 * Factory for declarative, isolated site adapters that inherit DOM writing,
 * thought-block filtering, file/drop attachment, inline anchor discovery,
 * and async send polling without cross-site coupling.
 */
export function createSiteAdapter(spec: DeclarativeSiteSpec): SiteAdapter {
  const findInput = () => findFirstVisible(spec.inputSelectors, spec.excludeClosest);
  const findFirst = (selectors: string[]): Element | null => {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  };

  const clickSendOnce = (): boolean => {
    const btn = findFirst(spec.sendSelectors) as HTMLButtonElement | null;
    if (!isButtonEnabled(btn)) return false;
    btn!.click();
    return true;
  };

  const isGeneratingNow = (): boolean => Boolean(findFirst(spec.stopSelectors));

  return {
    id: spec.id,
    label: spec.label,
    tier: spec.tier ?? 'standard',
    matches: spec.matches,
    subMode: spec.subMode,
    isSameConversation: spec.isSameConversation ?? ((a, b) => a === b),
    getInputText: () => readEditor(findInput()),
    insertText: text => writeEditor(findInput(), text),
    attachFile: file =>
      attachFileToDom(file, {
        fileInputSelectors: spec.fileInputSelectors ?? ['input[type="file"]'],
        dropZoneSelectors: spec.dropZoneSelectors ?? spec.inputSelectors,
        editor: findInput(),
      }),
    attachFiles: files =>
      attachFilesToDom(files, {
        fileInputSelectors: spec.fileInputSelectors ?? ['input[type="file"]'],
        dropZoneSelectors: spec.dropZoneSelectors ?? spec.inputSelectors,
        editor: findInput(),
      }),
    getInlineAnchor: () => findFirstVisible(spec.inlineAnchorSelectors ?? []),
    clickSend: clickSendOnce,
    clickSendAsync: (timeoutMs = 5000, canSend = () => true) => {
      const started = Date.now();
      let lastClick = 0;
      return pollUntil(() => {
        const generating = isGeneratingNow();
        if (lastClick && (generating || isComposerEffectivelyEmpty(readEditor(findInput())))) {
          return true;
        }
        const now = Date.now();
        const waiting = now - started < 150 || (lastClick > 0 && now - lastClick < 600);
        if (waiting || generating || !canSend()) return false;
        if (clickSendOnce()) {
          lastClick = now;
        }
        return false;
      }, timeoutMs);
    },
    getLatestAssistantMessage: () => {
      for (const sel of spec.messageSelectors) {
        const source = Array.from(document.querySelectorAll(sel)).pop();
        if (!source) continue;
        return { source, text: readTextExcludingThoughts(source) };
      }
      return null;
    },
    getLatestAssistantTexts: () => {
      const results: string[] = [];
      for (const sel of spec.messageSelectors) {
        const nodes = document.querySelectorAll(sel);
        if (nodes.length > 0) {
          nodes.forEach(node => {
            const txt = readTextExcludingThoughts(node);
            if (txt.includes('<anima_call')) {
              results.push(txt);
            }
          });
          if (results.length > 0) break;
        }
      }
      return results;
    },
    isGenerating: isGeneratingNow,
  };
}
