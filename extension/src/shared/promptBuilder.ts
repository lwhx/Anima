import type { AnimaTool } from './types.ts';

function formatCompactSignature(tool: AnimaTool): string {
  const schema = tool.inputSchema ?? {};
  const props =
    schema.properties && typeof schema.properties === 'object'
      ? (schema.properties as Record<string, { type?: string }>)
      : {};
  const required = Array.isArray(schema.required)
    ? new Set(schema.required.map(String))
    : new Set<string>();

  const args = Object.entries(props).map(([key, val]) => {
    const t = val?.type ?? 'any';
    return `${key}${required.has(key) ? '' : '?'}:${t}`;
  });

  const tag =
    tool.origin === 'forged'
      ? '[forged]'
      : tool.origin === 'upstream'
        ? `[${tool.upstream_name ?? 'upstream'}]`
        : '';

  return `- ${tool.name}(${args.join(', ')}) ${tag ? `${tag} ` : ''}- ${tool.description}`.trim();
}

export function buildAnimaInstructions(tools: AnimaTool[], routedQuery?: string): string {
  const header = [
    '[Anima Local MCP Tools]',
    'To call a local tool, emit one or more XML blocks wrapped in a fenced ```xml code block with a valid JSON object body (prevents Markdown from corrupting quotes or code):',
    '```xml',
    '<anima_call id="c1" name="tool_name">',
    '{"param": "value"}',
    '</anima_call>',
    '```',
    'Wait for <anima_result> before claiming tool outputs. Never fabricate tool results.',
    'For read_image results, inspect actual attached images in their listed order. Never treat filenames or Base64 text as visible images.',
    'Use download_image ONLY when the user explicitly requests saving/downloading generated images. Normal image generation must not create local files. Use force=true only for an explicit repeat download. Report actual saved/skipped/error results, and distinguish unverified displayed image quality from a site download link.',
  ];

  if (routedQuery) {
    header.push(`(Showing top ${tools.length} BM25-routed tools for current prompt.)`);
  }

  header.push('', `Available tools (${tools.length}):`);
  for (const tool of tools) {
    header.push(formatCompactSignature(tool));
  }

  return header.join('\n');
}
