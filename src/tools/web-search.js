import { z } from 'zod';
import { createTool } from '@cline/sdk';

const MAX_OUTPUT_CHARS = 24000;

function limitOutput(output) {
  if (typeof output === 'string' && output.length > MAX_OUTPUT_CHARS) {
    return output.slice(0, MAX_OUTPUT_CHARS) + `\n\n[Output truncated at ${MAX_OUTPUT_CHARS} characters. ${output.length - MAX_OUTPUT_CHARS} characters omitted.]`;
  }
  return output;
}

export function createWebSearchTool() {
  return createTool({
    name: 'web_search',
    description: 'Search the web for information. Returns text content from the page.',
    inputSchema: z.object({
      query: z.string().describe('The search query or URL to fetch'),
      type: z.enum(['search', 'fetch']).optional().describe('Whether to search or fetch a specific URL'),
    }),
    async execute(input) {
      try {
        const url = input.type === 'fetch' || input.query.startsWith('http')
          ? input.query
          : `https://html.duckduckgo.com/html/?q=${encodeURIComponent(input.query)}`;

        const response = await fetch(url, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; PlainAgent/1.0)',
            'Accept': 'text/html,text/plain',
          },
          signal: AbortSignal.timeout(15000),
        });

        if (!response.ok) {
          return `Error: HTTP ${response.status} ${response.statusText}`;
        }

        const html = await response.text();
        
        // Strip HTML tags and get plain text
        const text = html
          .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
          .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
          .replace(/<[^>]+>/g, ' ')
          .replace(/&[a-z]+;/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();

        return limitOutput(text || 'No content retrieved');
      } catch (err) {
        return `Error fetching web content: ${err.message}`;
      }
    },
  });
}
