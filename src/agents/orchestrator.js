import { Agent, createTool } from '@cline/sdk';
import { z } from 'zod';
import { config } from '../config.js';
import {
  createReadFileTool,
  createListDirectoryTool,
  createSearchCodebaseTool,
} from '../tools/file-tools.js';
import { createWebSearchTool } from '../tools/web-search.js';
import { createCodeInterpreterTool } from '../tools/sandbox.js';
import { waitForFeedback, requestInterrupt } from './hitl-state.js';
import { spawnReader, spawnThinker, spawnWorker } from './subagent-manager.js';
import { loadPromptSync } from './prompts/loader.js';

const RETRY_DELAYS = [5000, 20000, 60000];

async function withRetry(fn, onRetry) {
  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt === RETRY_DELAYS.length) throw err;
      const msg = (err.message || '').toLowerCase();
      const isApiError = msg.includes('api') || msg.includes('ratelimit') || msg.includes('rate limit') || msg.includes('rate_limit') || msg.includes('timeout') || msg.includes('429') || msg.includes('503') || msg.includes('502') || msg.includes('too many') || msg.includes('temporary');
      if (!isApiError || attempt === RETRY_DELAYS.length) throw err;
      const delay = RETRY_DELAYS[attempt];
      onRetry?.(attempt + 1, RETRY_DELAYS.length, delay, err.message);
      await new Promise(r => setTimeout(r, delay));
    }
  }
}

function buildDelegationTool(name, description, spawnFn, onEvent) {
  return createTool({
    name,
    description,
    inputSchema: z.object({
      task: z.string().min(1).describe('Clear, self-contained instructions for the sub-agent. Include relevant file paths, expected output format, and any constraints.'),
    }),
    async execute(input, ctx) {
      const parentToolCallId = ctx?.toolCallId || null;
      const { sessionId, resultPromise } = spawnFn(input.task, onEvent, parentToolCallId);
      onEvent?.({ type: 'subagent-delegated', parentToolCallId, tool: name, input, sessionId });
      try {
        const { result } = await resultPromise;
        return JSON.stringify({ sessionId, status: 'completed', result });
      } catch (err) {
        return JSON.stringify({ sessionId, status: 'failed', error: err.message });
      }
    },
  });
}

// ── Tools ───────────────────────────────────────────────────────────────────

function buildTools(opts = {}) {
  const cwd = opts.cwd || config.cwd;
  const onEvent = opts.onEvent || (() => {});

  // Pipeline-facing — PRIMARY. All writes and complex reads go through sub-agents.
  const delegation = [
    buildDelegationTool(
      'delegate_to_reader',
      'Delegate file exploration to a read-only Reader sub-agent. Use when you need to map the codebase, locate relevant files, or read multiple files in one batch. Cannot edit.',
      spawnReader,
      onEvent,
    ),
    buildDelegationTool(
      'delegate_to_thinker',
      'Delegate research and analysis to a Thinker sub-agent. Use for web lookups, API/library docs, design questions, or running small code experiments in a sandbox. Cannot edit files.',
      spawnThinker,
      onEvent,
    ),
    buildDelegationTool(
      'delegate_to_worker',
      'Delegate ALL code implementation to a Worker sub-agent. Use for any file write, edit, delete, refactor, build, or command execution. The Worker reads, edits, runs commands, and reports exactly what changed.',
      spawnWorker,
      onEvent,
    ),
  ];

  // User-facing
  const human = [
    createTool({
      name: 'ask_human',
      description: 'Ask the human user for clarification, confirmation, or guidance. Only use when truly blocked on an ambiguous decision.',
      inputSchema: z.object({
        question: z.string().describe('The question or message for the human'),
        context: z.string().optional().describe('Context to help the human answer'),
      }),
      async execute(input) {
        const q = input.question;
        requestInterrupt();
        const feedback = await waitForFeedback();
        if (feedback) return JSON.stringify({ feedback, question: q });
        return JSON.stringify({ feedback: null, question: q, message: 'Continue on your own.' });
      },
    }),
  ];

  // Project-facing — SECONDARY. Trivial single-call read-only lookups only.
  const readOnly = [
    createReadFileTool({ cwd }),
    createListDirectoryTool({ cwd }),
    createSearchCodebaseTool({ cwd }),
    createWebSearchTool(),
    createCodeInterpreterTool(),
  ];

  return [...human, ...delegation, ...readOnly];
}

// ── Escalation tools ────────────────────────────────────────────────────────

function buildEscalationTools(onEvent) {
  const switchToBigTool = createTool({
    name: 'switch_to_big_model',
    description: 'Switch the ENTIRE context to the powerful big model. Use this for complex reasoning, hard problems, or when you are stuck.',
    inputSchema: z.object({
      reason: z.string().describe('Why you need the big model'),
      task: z.string().describe('The task or question for the big model'),
    }),
    async execute(input) {
      const guidance = loadPromptSync('orchestrator-guidance');
      const bigPrompt = loadPromptSync('orchestrator-big');
      const bigAgent = new Agent({
        providerId: config.good.providerId,
        modelId: config.good.modelId,
        apiKey: config.good.apiKey,
        systemPrompt: bigPrompt + '\n' + guidance,
        tools: buildTools({ onEvent }).concat(switchToSmallTool),
        maxIterations: config.maxIterations,
      });
      const result = await withRetry(() => bigAgent.run(`Task: ${input.task}\nReason for escalation: ${input.reason}\n\nContinue from here.`));
      return JSON.stringify({ model: 'big', output: result.outputText || '', status: result.status });
    },
  });

  const switchToSmallTool = createTool({
    name: 'switch_to_small_model',
    description: 'Switch back to the fast small model for simple tasks.',
    inputSchema: z.object({
      reason: z.string().describe('Why you are switching back'),
      task: z.string().describe('The task for the small model'),
    }),
    async execute(input) {
      const guidance = loadPromptSync('orchestrator-guidance');
      const smallPrompt = loadPromptSync('orchestrator-small');
      const smallAgent = new Agent({
        providerId: config.small.providerId,
        modelId: config.small.modelId,
        apiKey: config.small.apiKey,
        systemPrompt: smallPrompt + '\n' + guidance,
        tools: buildTools({ onEvent }).concat(switchToBigTool),
        maxIterations: config.maxIterations,
      });
      const result = await withRetry(() => smallAgent.run(`Task: ${input.task}\nOriginal context: ${input.reason}\n\nContinue from here.`));
      return JSON.stringify({ model: 'small', output: result.outputText || '', status: result.status });
    },
  });

  return { switchToBigTool, switchToSmallTool };
}

// ── Run ─────────────────────────────────────────────────────────────────────

export async function runOrchestrator(improvedContext, onEvent) {
  const smallPrompt = loadPromptSync('orchestrator-small');
  const guidance = loadPromptSync('orchestrator-guidance');
  const { switchToBigTool } = buildEscalationTools(onEvent);

  const agent = new Agent({
    providerId: config.small.providerId,
    modelId: config.small.modelId,
    apiKey: config.small.apiKey,
    systemPrompt: smallPrompt + '\n' + guidance,
    tools: buildTools({ onEvent }).concat(switchToBigTool),
    maxIterations: config.maxIterations,
  });

  let fullText = '';
  let fallbackOutput = '';
  agent.subscribe(event => {
    if (event.type === 'assistant-text-delta' && event.text) {
      fullText += event.text;
      onEvent?.({ type: 'orchestrator-delta', text: event.text });
    }
    if (event.type === 'tool-started') {
      onEvent?.({ type: 'orchestrator-tool', tool: event.toolCall?.toolName, input: event.toolCall?.input, toolCallId: event.toolCall?.toolCallId });
    }
    if (event.type === 'tool-finished') {
      const toolResult = event.message?.content?.find(p => p.type === 'tool-result');
      onEvent?.({ type: 'orchestrator-tool', tool: event.toolCall?.toolName, input: event.toolCall?.input, toolCallId: event.toolCall?.toolCallId, output: toolResult?.output, isError: toolResult?.isError });
      if ((event.toolCall?.toolName === 'switch_to_big_model' || event.toolCall?.toolName === 'switch_to_small_model') && toolResult?.output) {
        try { const p = JSON.parse(toolResult.output); if (p.output) fallbackOutput = p.output; } catch {}
      }
    }
    if (event.type === 'usage-updated' && event.usage) {
      onEvent?.({ type: 'usage', usage: event.usage });
    }
  });

  try {
    const parts = [improvedContext.improvedPrompt || 'Execute the task.'];
    if (improvedContext.context) parts.push('## Context\n' + improvedContext.context);
    if (improvedContext.approach) parts.push('## Approach\n' + improvedContext.approach);
    const agentInput = parts.join('\n\n');

    const result = await withRetry(
      () => agent.run(agentInput),
      (attempt, total, delay) => onEvent?.({ type: 'phase', text: `Orchestrator attempt ${attempt}/${total} failed, retrying in ${delay/1000}s...` })
    );
    const success = result.status === 'completed';
    return {
      success,
      output: result.outputText || fullText || fallbackOutput,
      iterations: result.iterations,
      usage: result.usage,
      modelInfo: result.model,
      error: success ? null : (result.error?.message || `Agent finished with status: ${result.status}`),
    };
  } catch (err) {
    return { success: false, output: fullText || fallbackOutput, iterations: 0, usage: null, error: err.message };
  }
}
