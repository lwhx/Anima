import { formatToolResultBlock } from './callParser.ts';
import type { GrantApprovalResult, McpImageContent, ParsedToolCall, PendingGrant } from './types.ts';

export interface BatchCallOutcome {
  call: ParsedToolCall;
  text: string;
  isError: boolean;
  durationMs: number;
  images?: McpImageContent[];
}

export type ToolRunner = (
  call: ParsedToolCall,
) => Promise<{ text: string; isError: boolean; images?: McpImageContent[] }>;

/**
 * Executes a batch of tool calls concurrently, waits for all calls to settle,
 * and returns both per-call outcomes and one combined `<anima_result>` message.
 */
export async function executeBatchCalls(
  calls: ParsedToolCall[],
  runner: ToolRunner,
): Promise<{ outcomes: BatchCallOutcome[]; combinedMessage: string }> {
  const outcomes = await Promise.all(
    calls.map(async (call): Promise<BatchCallOutcome> => {
      const started = Date.now();
      try {
        const res = await runner(call);
        return {
          call,
          text: res.text,
          isError: res.isError,
          images: res.isError ? [] : res.images,
          durationMs: Date.now() - started,
        };
      } catch (err) {
        return {
          call,
          text: err instanceof Error ? err.message : String(err),
          isError: true,
          durationMs: Date.now() - started,
        };
      }
    }),
  );

  const combinedMessage = outcomes
    .map(o => formatToolResultBlock(o.call.id, o.call.name, o.text, o.isError))
    .join('\n\n');

  return { outcomes, combinedMessage };
}

/**
 * Returns true when an editor contains nothing beyond whitespace, NBSP, or zero-width placeholders.
 */
export function isComposerEffectivelyEmpty(text: string): boolean {
  return text.replace(/[\u200B\u200C\u200D\uFEFF\u00A0]/g, '').trim().length === 0;
}

function normalizeComposerText(text: string): string {
  return text
    .replace(/[\u200B\u200C\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(/[ \t]+/g, ' ').trim())
    .filter(line => line.length > 0)
    .join('\n');
}

/**
 * Rich-text editors may add blank lines, NBSPs, or zero-width placeholders.
 * Only send when the composer contains the complete result and was empty before insertion.
 */
export function shouldAutoSendAfterInsert(
  inputBeforeInsert: string,
  inputAfterInsert: string,
  insertedText: string,
): boolean {
  const expected = normalizeComposerText(insertedText);
  return (
    isComposerEffectivelyEmpty(inputBeforeInsert) &&
    expected.length > 0 &&
    normalizeComposerText(inputAfterInsert) === expected
  );
}

/**
 * Formats an approved capability grant into a crisp `<anima_result>` block so the model
 * immediately learns newly authorized roots or newly activated tool signatures on the next turn.
 */
export function formatAuthorizedCapabilityResult(
  grant: PendingGrant,
  approval: GrantApprovalResult,
): string {
  const lines: string[] = [
    `User AUTHORIZED capability request (${grant.id}):`,
    approval.message ?? 'Capability activated.',
  ];

  if (approval.added_root) {
    lines.push(`Unlocked allowed_root: ${approval.added_root}`);
  }

  if (approval.activated_tools && approval.activated_tools.length > 0) {
    lines.push('Newly active tools (ready to call immediately via <anima_call>):');
    for (const tool of approval.activated_tools) {
      const props =
        tool.inputSchema && typeof tool.inputSchema.properties === 'object'
          ? Object.keys(tool.inputSchema.properties as Record<string, unknown>).join(', ')
          : '';
      lines.push(`- ${tool.name}(${props}): ${tool.description}`);
    }
  }

  return formatToolResultBlock(grant.id, 'propose_capability', lines.join('\n'), false);
}

export type ResultDeliveryPlan =
  | { mode: 'inline'; text: string }
  | {
      mode: 'attachment';
      fileName: string;
      fileContent: string;
      pointerText: string;
    };

/**
 * Decides whether a formatted `<anima_result>` payload should be inserted inline
 * or offloaded to a `.txt` attachment to prevent bloating the web composer.
 */
export function prepareResultDelivery(
  combinedMessage: string,
  opts: { autoAttach: boolean; threshold: number; tag?: string },
): ResultDeliveryPlan {
  const threshold = Math.max(1000, opts.threshold || 12000);
  if (!opts.autoAttach || combinedMessage.length < threshold) {
    return { mode: 'inline', text: combinedMessage };
  }

  const safeTag = (opts.tag ?? String(Date.now())).replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 32);
  const fileName = `anima-result-${safeTag}.txt`;
  const pointerText = `<anima_result_attachment file="${fileName}" chars="${combinedMessage.length}">Full tool output (${combinedMessage.length} chars) is attached as ${fileName}. Inspect the attached file for the complete results.</anima_result_attachment>`;
  return {
    mode: 'attachment',
    fileName,
    fileContent: combinedMessage,
    pointerText,
  };
}
