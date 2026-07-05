import { Agent, createTool } from '@cline/sdk';
import { z } from 'zod';
import { config } from '../config.js';
import { resolveReferences } from '../tools/file-reference.js';
import { createReadFileTool, createListDirectoryTool, createSearchCodebaseTool } from '../tools/file-tools.js';
import { requestInterrupt, waitForFeedback } from './hitl-state.js';
import { loadPrompt } from './prompts/loader.js';

export async function improvePrompt(rawPrompt, onEvent, preResolved = null) {
  const systemPrompt = await loadPrompt('prompt-improver');

  const resolved = preResolved || resolveReferences(rawPrompt, config.cwd);
  const { prompt: resolvedPrompt, contexts, refs } = resolved;

  const tools = [
    createReadFileTool({ cwd: config.cwd }),
    createListDirectoryTool({ cwd: config.cwd }),
    createSearchCodebaseTool({ cwd: config.cwd }),
    createTool({
      name: 'ask_human',
      description: 'Ask the user clarifying questions when the request is vague. You may ask multiple questions sequentially if needed.',
      inputSchema: z.object({
        question: z.string().describe('The clarifying question to ask the user.'),
        options: z.array(z.string()).optional().describe('Optional multiple choice options'),
      }),
      async execute(input) {
        requestInterrupt();
        const feedback = await waitForFeedback();
        if (feedback) {
          return JSON.stringify({ answer: feedback, question: input.question, options: input.options });
        }
        return JSON.stringify({ answer: null, question: input.question, options: input.options, message: 'Continue on your own.' });
      },
    }),
    createTool({
      name: 'set_improved_prompt',
      description: 'Finalize the enriched prompt. For code modification tasks: include ## Relevant files and ## Approach sections. For questions/meta/non-code requests: just clean up and pass through. Never pass through the original text verbatim.',
      inputSchema: z.object({
        prompt: z.string().min(1).describe('The enriched prompt. For code modifications: user request + ## Relevant files + ## Approach. For questions/meta: just the cleaned-up request.'),
      }),
      async execute(input) {
        return JSON.stringify({ status: 'set', prompt: input.prompt });
      },
    }),
  ];

  const agent = new Agent({
    providerId: config.small.providerId, modelId: config.small.modelId,
    apiKey: config.small.apiKey, systemPrompt, tools,
    maxIterations: config.maxIterations,
  });

  let ctxBlock = '';
  if (refs.length > 0) {
    ctxBlock = '\n\n## User-attached files (start here)\n' + refs.map(r => r.path).join(', ') + '\n';
    if (contexts.length) ctxBlock += '\n' + contexts.join('\n\n') + '\n';
  }
  const hasRefs = refs.length > 0;
  const input = ctxBlock + 'User request: ' + (hasRefs ? resolvedPrompt : rawPrompt);

  let clarificationUsed = false;
  let finalPrompt = null;
  agent.subscribe(event => {
    if (event.type === 'assistant-text-delta' && event.text) onEvent?.({ type: 'delta', text: event.text });
    if (event.type === 'tool-started') {
      onEvent?.({ type: 'tool-start', tool: event.toolCall?.toolName, input: event.toolCall?.input, toolCallId: event.toolCall?.toolCallId });
    }
    if (event.type === 'tool-finished') {
      const toolResult = event.message?.content?.find(p => p.type === 'tool-result');
      const toolName = event.toolCall?.toolName;
      if (toolName === 'ask_human') clarificationUsed = true;
      if (toolName === 'set_improved_prompt') {
        try {
          const parsed = JSON.parse(toolResult?.output || '{}');
          if (parsed.prompt) finalPrompt = parsed.prompt;
        } catch { /* swallow */ }
        try {
          const direct = event.toolCall?.input?.prompt;
          if (!finalPrompt && direct) finalPrompt = direct;
        } catch { /* swallow */ }
      }
      onEvent?.({ type: 'tool-end', tool: toolName, input: event.toolCall?.input, toolCallId: event.toolCall?.toolCallId, output: toolResult?.output, isError: toolResult?.isError });
    }
    if (event.type === 'usage-updated' && event.usage) {
      onEvent?.({ type: 'usage', usage: event.usage });
    }
  });

  const RETRY_DELAYS = [5000, 20000, 60000];

  async function withRetry(fn, onRetry) {
    for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (attempt === RETRY_DELAYS.length) throw err;
        const msg = (err.message || '').toLowerCase();
        const isApiError = msg.includes('api') || msg.includes('ratelimit') || msg.includes('rate limit') || msg.includes('rate_limit') || msg.includes('timeout') || msg.includes('429') || msg.includes('503') || msg.includes('502') || msg.includes('too many') || msg.includes('temporary');
        if (!isApiError) throw err;
        const delay = RETRY_DELAYS[attempt];
        onEvent?.({ type: 'delta', text: ` [retry ${attempt + 1}/${RETRY_DELAYS.length} in ${delay/1000}s] ` });
        await new Promise(r => setTimeout(r, delay));
      }
    }
  }

  let result;
  try {
    result = await withRetry(() => agent.run(input));
  } catch (err) {
    throw err;
  }
  const improvedPrompt = (finalPrompt && finalPrompt.trim()) || rawPrompt;
  return {
    originalPrompt: rawPrompt,
    improvedPrompt,
    context: '',
    approach: '',
    fullOutput: result.outputText || '',
    resolvedRefs: refs,
    resolvedContexts: contexts,
    iterations: result.iterations,
    usage: result.usage,
    clarified: clarificationUsed,
    modelInfo: result.model,
  };
}
