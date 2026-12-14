import type { GeneratedImage } from '../../shared/generatedImages.ts';

export type SiteId =
  | 'gemini'
  | 'aistudio'
  | 'chatgpt'
  | 'claude'
  | 'deepseek'
  | 'grok'
  | 'kimi'
  | 'qwen'
  | 'perplexity'
  | 'mistral'
  | 'openrouter'
  | 't3chat'
  | 'ghcopilot'
  | 'z'
  | 'arena'
  | 'generic';

export interface SiteAdapter {
  id: SiteId;
  label: string;
  tier: 'primary' | 'standard' | 'generic';
  matches(hostname: string, pathname?: string): boolean;
  subMode?(): string | undefined;
  isSameConversation(prevUrl: string, nextUrl: string): boolean;
  getInputText(): string;
  insertText(text: string): boolean | Promise<boolean>;
  attachFile(file: File): Promise<boolean>;
  attachFiles?(files: File[]): Promise<boolean>;
  /** Capture a clean composer before attaching. Unsupported adapters return no guard. */
  prepareImageAutoSend?(files: File[]): ((canSend: () => boolean) => Promise<boolean>) | null;
  getGeneratedImages?(): GeneratedImage[];
  getInlineAnchor(): Element | null;
  clickSend(): boolean;
  clickSendAsync(timeoutMs?: number, canSend?: () => boolean): Promise<boolean>;
  getLatestAssistantTexts(): string[];
  getLatestAssistantMessage?(): { source: Element; text: string } | null;
  isGenerating(): boolean;
}
