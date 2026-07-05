import { z } from 'zod';
import { createTool, Agent } from '@cline/sdk';
import { config } from '../config.js';

/**
 * Q&A Bridge - Allows subagents to invoke the better model when stuck.
 * This creates a temporary agent with the good model to answer a specific question.
 */

export function createQABridgeTool() {
  return createTool({
    name: 'call_better_model',
    description: 'When you are stuck or uncertain, use this to invoke the better model for advice. Provide your question and context.',
    inputSchema: z.object({
      question: z.string().describe('The specific question or problem you need help with'),
      context: z.string().optional().describe('Any relevant context (code snippets, error messages, findings so far)'),
      goal: z.string().optional().describe('What you are ultimately trying to accomplish'),
    }),
    async execute(input) {
      const systemPrompt = `You are a senior AI assistant helping a specialized sub-agent that is stuck.
The sub-agent has encountered a problem and is asking for your expertise.

Their goal: ${input.goal || 'Not specified'}
Their question: ${input.question}
${input.context ? `\nContext they provided:\n${input.context}` : ''}

Please provide clear, actionable advice to help them proceed. Be specific and detailed.`;

      const bridgeAgent = new Agent({
        providerId: config.good.providerId,
        modelId: config.good.modelId,
        apiKey: config.good.apiKey,
        systemPrompt,
        maxIterations: 3,
      });

      try {
        const result = await bridgeAgent.run(input.question);
        return result.outputText || '[No response from model]';
      } catch (err) {
        return `[Q&A Bridge Error] Failed to get advice: ${err.message}`;
      }
    },
  });
}
