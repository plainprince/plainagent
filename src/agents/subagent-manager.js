import { Agent } from '@cline/sdk';
import { config } from '../config.js';
import { createReadFileTool, createListDirectoryTool, createSearchCodebaseTool } from '../tools/file-tools.js';
import { createWebSearchTool } from '../tools/web-search.js';
import { createCodeInterpreterTool } from '../tools/sandbox.js';
import { createWriteFileTool, createEditFileTool, createDeleteFileTool, createRunCommandTool } from '../tools/write-tools.js';
import { createQABridgeTool } from './qa-bridge.js';
import { loadPromptSync } from './prompts/loader.js';

const runningSubagents = new Map();

export function getSubagent(sessionId) {
  return runningSubagents.get(sessionId) || null;
}

export function listSubagents() {
  return Array.from(runningSubagents.values()).map(s => ({
    id: s.sessionId, type: s.type, name: s.name,
    status: s.status, task: s.task?.slice(0, 100),
  }));
}

async function runSubagent(agent, sessionId, subagent, task, onEvent, parentToolCallId = null) {
  let agentText = '';
  agent.subscribe((event) => {
    switch (event.type) {
      case 'assistant-text-delta':
        if (event.text) { agentText += event.text; onEvent({ type: 'subagent-delta', sessionId, parentToolCallId, text: event.text.replace(/\n/g, ' ↵ ') }); }
        break;
      case 'tool-started':
        onEvent({ type: 'subagent-tool-start', sessionId, parentToolCallId, tool: event.toolCall?.toolName, input: event.toolCall?.input, toolCallId: event.toolCall?.toolCallId });
        break;
      case 'tool-finished':
        const toolResult = event.message?.content?.find(p => p.type === 'tool-result');
        onEvent({ type: 'subagent-tool-end', sessionId, parentToolCallId, tool: event.toolCall?.toolName, toolCallId: event.toolCall?.toolCallId, output: toolResult?.output, isError: toolResult?.isError });
        break;
      case 'usage-updated':
        if (event.usage) onEvent({ type: 'subagent-usage', sessionId, parentToolCallId, usage: event.usage });
        break;
    }
  });
  try {
    const result = await agent.run(task);
    subagent.status = 'completed';
    subagent.resultText = result.outputText || agentText;
    onEvent({ type: 'subagent-completed', sessionId, parentToolCallId, result: subagent.resultText });
    return { sessionId, result: subagent.resultText };
  } catch (err) {
    subagent.status = 'failed';
    subagent.error = err.message;
    onEvent({ type: 'subagent-failed', sessionId, parentToolCallId, error: err.message });
    throw err;
  }
}

function runWithCompletion(sessionId, task, onEvent, innerRun) {
  let resolveFn, rejectFn;
  const resultPromise = new Promise((resolve, reject) => { resolveFn = resolve; rejectFn = reject; });
  const wrapped = (ev) => {
    onEvent(ev);
    if (ev.type === 'subagent-completed') resolveFn({ sessionId, result: ev.result });
    if (ev.type === 'subagent-failed') rejectFn(new Error(ev.error));
  };
  Promise.resolve(innerRun(wrapped))
    .then((payload) => { if (payload) resolveFn(payload); })
    .catch((err) => rejectFn(err));
  return { sessionId, resultPromise };
}

function createSubagentEntry(sessionId, type, name, task, agent) {
  const entry = { sessionId, type, name, status: 'running', task, startedAt: Date.now(), agent, resultText: null, error: null };
  runningSubagents.set(sessionId, entry);
  return entry;
}

export function spawnReader(task, onEvent = () => {}, parentToolCallId = null) {
  const sessionId = `reader-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const systemPrompt = loadPromptSync('subagent-reader');
  const tools = [
    createReadFileTool({ cwd: config.cwd }),
    createListDirectoryTool({ cwd: config.cwd }),
    createSearchCodebaseTool({ cwd: config.cwd }),
  ];
  const agent = new Agent({
    providerId: config.good.providerId, modelId: config.good.modelId,
    apiKey: config.good.apiKey, systemPrompt, tools,
    maxIterations: Math.min(config.maxIterations, 15),
  });
  const entry = createSubagentEntry(sessionId, 'reader', `Reader-${sessionId.slice(-6)}`, task, agent);
  return runWithCompletion(sessionId, task, onEvent, (wrapped) => runSubagent(agent, sessionId, entry, task, wrapped, parentToolCallId));
}

export function spawnThinker(task, onEvent = () => {}, parentToolCallId = null) {
  const sessionId = `thinker-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const systemPrompt = loadPromptSync('subagent-thinker');
  const tools = [
    createReadFileTool({ cwd: config.cwd }),
    createListDirectoryTool({ cwd: config.cwd }),
    createSearchCodebaseTool({ cwd: config.cwd }),
    createWebSearchTool(),
    createCodeInterpreterTool(),
    createQABridgeTool(),
  ];
  const agent = new Agent({
    providerId: config.good.providerId, modelId: config.good.modelId,
    apiKey: config.good.apiKey, systemPrompt, tools,
    maxIterations: Math.min(config.maxIterations, 20),
  });
  const entry = createSubagentEntry(sessionId, 'thinker', `Thinker-${sessionId.slice(-6)}`, task, agent);
  return runWithCompletion(sessionId, task, onEvent, (wrapped) => runSubagent(agent, sessionId, entry, task, wrapped, parentToolCallId));
}

export function spawnWorker(task, onEvent = () => {}, parentToolCallId = null) {
  const sessionId = `worker-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const systemPrompt = loadPromptSync('subagent-worker');
  const tools = [
    createReadFileTool({ cwd: config.cwd }),
    createListDirectoryTool({ cwd: config.cwd }),
    createWriteFileTool({ cwd: config.cwd }),
    createEditFileTool({ cwd: config.cwd }),
    createDeleteFileTool({ cwd: config.cwd }),
    createRunCommandTool({ cwd: config.cwd }),
    createQABridgeTool(),
  ];
  const agent = new Agent({
    providerId: config.good.providerId, modelId: config.good.modelId,
    apiKey: config.good.apiKey, systemPrompt, tools,
    maxIterations: config.maxIterations,
  });
  const entry = createSubagentEntry(sessionId, 'worker', `Worker-${sessionId.slice(-6)}`, task, agent);
  return runWithCompletion(sessionId, task, onEvent, (wrapped) => runSubagent(agent, sessionId, entry, task, wrapped, parentToolCallId));
}
