import { useState, useCallback, useRef, useEffect } from 'react';
import { Box, Text, useInput, useStdout } from 'ink';
import PromptInput from './prompt-input.jsx';
import FeedbackInput from './feedback-input.jsx';
import Logo from './logo.jsx';
import { validateConfig, config } from '../config.js';
import { improvePrompt } from '../agents/prompt-improver.js';
import { runOrchestrator } from '../agents/orchestrator.js';
import { resolveReferences } from '../tools/file-reference.js';
import { requestInterrupt, requestStop, injectFeedback, clearInterrupt, isInterruptRequested } from '../agents/hitl-state.js';
import { undoTracker } from '../tools/undo-tracker.js';
import * as sessionsDb from '../storage/sessions-db.js';
import { contextWindowFor, formatTokens, FALLBACK_CONTEXT_WINDOW } from '../utils/model-context.js';

const MAX_LOG = 500;
const PULSE_TICK_MS = 600;

const SUBAGENT_ROLES = {
  delegate_to_reader: { type: 'reader', label: 'Reader', color: 'cyan' },
  delegate_to_thinker: { type: 'thinker', label: 'Thinker', color: 'magenta' },
  delegate_to_worker: { type: 'worker', label: 'Worker', color: 'green' },
};

function parseToolInput(input) {
  if (input === undefined || input === null) return {};
  if (typeof input === 'string') {
    try { return JSON.parse(input); } catch { return {}; }
  }
  return input;
}

function getToolLabel(tool, input) {
  const p = parseToolInput(input);
  switch (tool) {
    case 'read_file': return 'Read file: ' + (p.path || '?');
    case 'write_file': return 'Write file: ' + (p.path || '?');
    case 'edit_file': return 'Edit file: ' + (p.path || '?');
    case 'delete_file': return 'Delete file: ' + (p.path || '?');
    case 'run_command': return 'Run: ' + ((p.description || p.command) || '').slice(0, 120);
    case 'list_directory': return 'List: ' + (p.path || '?');
    case 'search_codebase': return 'Search: ' + (p.pattern || '?');
    case 'web_search': return 'Web search: ' + (p.query || '?');
    case 'code_interpreter': return 'Run code' + (p.language ? ' (' + p.language + ')' : '');
    case 'ask_human': return 'Ask human: ' + (p.question || '');
    case 'switch_to_big_model': return 'Switch to big model';
    case 'switch_to_small_model': return 'Switch to small model';
    case 'call_better_model': return 'Call better model';
    default: return tool;
  }
}

function renderToolOutput(toolName, output, isError, maxLines) {
  if (output === undefined || output === null) return null;
  const text = typeof output === 'string' ? output : JSON.stringify(output, null, 2);
  const lines = text.split('\n');
  const show = lines.slice(0, maxLines);
  const elements = show.map((line, i) => {
    if (/^-{3,}$/.test(line.trim())) {
      return (
        <Box key={i} minWidth={0}>
          <Text color='gray'>- - - - - -</Text>
        </Box>
      );
    }
    if (toolName === 'edit_file' && line.startsWith('+ ') && !isError) {
      return <Text key={i} color='green' wrap='wrap'>{line}</Text>;
    }
    if (toolName === 'edit_file' && line.startsWith('- ') && !isError) {
      return <Text key={i} color='red' wrap='wrap'>{line}</Text>;
    }
    return (
      <Text key={i} color={isError ? 'red' : 'white'} wrap='wrap'>{line}</Text>
    );
  });
  if (lines.length > maxLines) {
    elements.push(<Text key='more' dimColor>... ({lines.length} lines total)</Text>);
  }
  return elements;
}

function truncate(s, n) {
  if (!s) return '';
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function SubagentItem({ item, pulseOn, defaultMaxLines, columns }) {
  const role = SUBAGENT_ROLES[item.tool] || { type: 'subagent', label: 'Sub-agent', color: 'gray' };
  const isRunning = item.status === 'running';
  const isFailed = item.status === 'failed';
  const roleColor = isFailed ? 'red' : role.color;

  const headerParts = [
    <Text key="role" bold color={roleColor}>[{role.label}]</Text>,
    <Text key="sid" dimColor> {item.sessionId ? item.sessionId.slice(-6) : '?'}</Text>,
  ];

  if (isRunning) {
    const frames = pulseOn ? ['*', '*', '*'] : ['*', '.', '.'];
    headerParts.push(<Text key="pulse" color={roleColor}> >{frames.join('')}</Text>);
  } else if (isFailed) {
    headerParts.push(<Text key="status" color='redBright'> [X] failed</Text>);
  } else {
    headerParts.push(<Text key="status" color='green'> [OK] done</Text>);
    if (item.usage) {
      const total = (item.usage.inputTokens || 0)
        + (item.usage.cacheReadTokens || 0)
        + (item.usage.cacheWriteTokens || 0);
      if (total > 0) headerParts.push(<Text key="tokens" dimColor> · {formatTokens(total)} tokens</Text>);
    }
  }

  const maxLines = Math.min(8, defaultMaxLines + 4);
  const text = item.resultText || item.error || '';
  const lines = text ? text.split('\n').slice(0, maxLines) : [];
  const moreCount = text ? Math.max(0, text.split('\n').length - maxLines) : 0;
  const innerTools = item.innerTools || [];
  const innerTail = innerTools.slice(-Math.max(4, Math.floor((columns || 80) / 22)));
  const innerTrimmed = innerTools.length - innerTail.length;

  return (
    <Box borderStyle='round' borderColor={roleColor} paddingX={1} marginBottom={1}>
      <Box minWidth={0} flexDirection='column'>
        <Box>
          {headerParts}
          {item.task ? <Text dimColor wrap='wrap'> - "{truncate(item.task, 80)}"</Text> : null}
        </Box>

        {innerTools.length > 0 ? (
          <Box flexDirection='column' marginTop={1} paddingLeft={1}>
            {innerTrimmed > 0 ? (
              <Text dimColor>… {innerTrimmed} earlier step{innerTrimmed === 1 ? '' : 's'}</Text>
            ) : null}
            {innerTail.map((tool, i) => {
              const ok = tool.status === 'done';
              const icon = ok ? '[OK]' : tool.status === 'failed' ? '[X]' : '.';
              const color = ok ? 'green' : tool.status === 'failed' ? 'red' : 'gray';
              return (
                <Box key={tool.toolCallId || i}>
                  <Text color={color}>{icon} </Text>
                  <Text dimColor wrap='wrap'>{getToolLabel(tool.tool, tool.input)}</Text>
                </Box>
              );
            })}
          </Box>
        ) : null}

        {text ? (
          <Box flexDirection='column' paddingLeft={1} marginTop={isRunning ? 0 : 1}>
            {lines.map((line, i) => (
              <Text key={i} color={isFailed ? 'red' : 'white'} wrap='wrap'>
                {i === 0 && isRunning ? '… ' : '  '}{line}
              </Text>
            ))}
            {moreCount > 0 ? (
              <Text dimColor>  … {moreCount} more line{moreCount === 1 ? '' : 's'}</Text>
            ) : null}
          </Box>
        ) : isRunning ? (
          <Box paddingLeft={1} marginTop={1}>
            <Text dimColor>… working</Text>
          </Box>
        ) : null}
      </Box>
    </Box>
  );
}

function ToolItem({ tool, input, output, isError, status, maxToolLines, rows }) {
  const label = getToolLabel(tool, input);
  const borderColor = status === 'running' ? 'gray' : isError ? 'red' : 'gray';

  const outputContent = () => {
    if (output === undefined || output === null) return null;
    if (tool === 'read_file') {
      const halfScreen = Math.max(5, Math.floor((rows || 24) / 2));
      return renderToolOutput(tool, output, isError, halfScreen);
    }
    if (tool === 'ask_human') {
      let display = output;
      if (typeof output === 'string') {
        try {
          const parsed = JSON.parse(output);
          display = parsed.answer || parsed.feedback || output;
        } catch {}
      }
      return <Text color={isError ? 'red' : 'yellow'} wrap='wrap'>{String(display).slice(0, 500)}</Text>;
    }
    if (tool === 'edit_file') {
      return renderToolOutput(tool, output, isError, 50);
    }
    if (tool === 'write_file' || tool === 'delete_file') {
      return renderToolOutput(tool, output, isError, 5);
    }
    return renderToolOutput(tool, output, isError, maxToolLines);
  };

  return (
    <Box borderStyle='round' borderColor={borderColor} paddingX={1} marginBottom={1}>
      <Box minWidth={0} flexDirection='column'>
        <Text color={status === 'running' ? 'dim' : 'cyan'} wrap='wrap'>{label}</Text>
        {output !== undefined && output !== null ? (
          <Box paddingLeft={1} flexDirection='column'>
            {outputContent()}
          </Box>
        ) : null}
      </Box>
    </Box>
  );
}

function LogItem({ item, maxToolLines, rows, pulseOn, columns }) {
  if (item.type === 'tool') {
    return <ToolItem tool={item.tool} input={item.input} output={item.output} isError={item.isError} status={item.status} maxToolLines={maxToolLines} rows={rows} />;
  }
  if (item.type === 'subagent') {
    return <SubagentItem item={item} pulseOn={pulseOn} defaultMaxLines={maxToolLines} columns={columns} />;
  }
  const label = (item.tool || item.text || '').trim();
  if (!label) return null;

  // Suppress the legacy flat subagent-completed/-failed lines — they're now
  // absorbed into the dedicated subagent card.
  if (item.type === 'subagent-completed' || item.type === 'subagent-failed') return null;

  if (item.type === 'phase' && label.startsWith('You:')) {
    return (
      <Box marginY={1}>
        <Text bold color='green'>{'>'} </Text>
        <Text bold color='white' wrap='wrap'>{label.slice(4).trim()}</Text>
      </Box>
    );
  }

  const icon = item.type === 'thinking' ? '  '
    : item.type === 'error' ? '[!]'
    : item.type === 'feedback' ? '[fb]'
    : item.type === 'phase' ? ''
    : '';
  const color = item.type === 'error' ? 'redBright'
    : item.type === 'thinking' ? 'gray'
    : item.type === 'feedback' ? 'yellow'
    : 'dim';
  return (
    <Box>
      {icon && <Text color={color}>{icon} </Text>}
      <Text color={item.type === 'thinking' ? 'gray' : 'dim'} wrap='wrap'>{label}</Text>
    </Box>
  );
}

const STEPS = [
  { key: 'files', label: 'Files' },
  { key: 'improving', label: 'Improve' },
  { key: 'orchestrating', label: 'Orchestrate' },
  { key: 'complete', label: 'Done' },
];

function stepState(key, phase) {
  const order = STEPS.map(s => s.key);
  const stepIdx = order.indexOf(key);
  const phaseIdx = order.indexOf(phase);
  if (phase === 'prompt-input' || phaseIdx < 0) return 'pending';
  if (stepIdx < phaseIdx) return 'done';
  if (stepIdx === phaseIdx) return 'active';
  return 'pending';
}

function StepIndicator({ phase, stopped }) {
  return (
    <Box>
      <Text>
        {STEPS.map((s, i) => {
          const state = stepState(s.key, phase);
          let color;
          if (stopped && phase === 'complete') {
            // When stopped: Done → blue, previous steps stay gray
            color = s.key === 'complete' ? 'blue' : 'gray';
          } else {
            color = state === 'done' ? 'green' : state === 'active' ? 'cyan' : 'gray';
          }
          const isBold = !stopped && state === 'active';
          return (
            <Text key={s.key} color={color} bold={isBold}>
              {s.label}{i < STEPS.length - 1 ? ' ' : ''}
            </Text>
          );
        })}
      </Text>
    </Box>
  );
}

function ContextBar({ usage, contextWindow, running, width }) {
  const used = usage
    ? (usage.inputTokens || 0) + (usage.cacheReadTokens || 0) + (usage.cacheWriteTokens || 0)
    : 0;
  const max = contextWindow || FALLBACK_CONTEXT_WINDOW;
  const ratio = max > 0 ? Math.min(1, used / max) : 0;

  // Detect true-colour support so we can pick between hex and safe-named colors.
  const hasTruecolor = process.env.COLORTERM === 'truecolor' || process.env.COLORTERM === '24bit';

  // Idle:  white-ish bg = used,  dark-grey bg = unused.
  // Running: green bg = used,   dark-grey bg = unused.
  const usedBg = hasTruecolor ? (running ? '#33aa33' : '#c8c8c8') : (running ? 'green' : 'white');
  const unusedBg = hasTruecolor ? '#555555' : 'gray';
  // Labels contrast against the background block they sit on.
  // Black text on light-grey / green is highly readable in both states.
  const usedLabelColor = '#000000';
  const unusedLabelColor = hasTruecolor ? '#cccccc' : 'white';

  const usedLabel = formatTokens(used);
  const maxLabel = formatTokens(max);
  const total = Math.max(usedLabel.length + maxLabel.length + 4, width || 24);
  const inner = Math.max(2, total - usedLabel.length - maxLabel.length);
  const filled = Math.max(0, Math.min(inner, Math.round(ratio * inner)));
  const empty = inner - filled;

  return (
    <Box minWidth={0}>
      <Text backgroundColor={usedBg} color={usedLabelColor}>{usedLabel}</Text>
      <Text backgroundColor={usedBg} color={usedBg}>{'▓'.repeat(filled)}</Text>
      <Text backgroundColor={unusedBg} color={unusedBg}>{'░'.repeat(empty)}</Text>
      <Text backgroundColor={unusedBg} color={unusedLabelColor}>{maxLabel}</Text>
    </Box>
  );
}

function Footer({ phase, usage, contextWindow, running, columns, modelLabel, stopped }) {
  const cols = columns || 80;
  const stepWidth = STEPS.reduce((acc, s) => acc + s.label.length + 2, 0);
  const barWidth = Math.max(20, Math.min(72, cols - stepWidth - 1));
  if (cols < 55) {
    return (
      <Box marginTop={1} flexDirection='column' minWidth={0}>
        <StepIndicator phase={phase} stopped={stopped} />
        <Box marginTop={1}>
          <ContextBar
            usage={usage}
            contextWindow={contextWindow}
            running={running}
            width={barWidth}
          />
        </Box>
      </Box>
    );
  }
  return (
    <Box marginTop={1} justifyContent='space-between' minWidth={0}>
      <Box flexShrink={0}>
        <StepIndicator phase={phase} stopped={stopped} />
      </Box>
      <Box flexShrink={0}>
        <ContextBar
          usage={usage}
          contextWindow={contextWindow}
          running={running}
          width={barWidth}
        />
      </Box>
    </Box>
  );
}

function SettledPanel({ title, content, borderColor, error }) {
  const color = error ? 'red' : borderColor || 'green';
  return (
    <Box flexDirection='column' marginTop={1} paddingX={1} paddingY={0}>
      {error && <Box><Text color='red'>Error: {error}</Text></Box>}
      <Box>
        <Text color={color}>--- </Text>
        <Text bold color={color}>{title}</Text>
      </Box>
      {content ? (
        <Box paddingLeft={4}>
          <Text wrap='wrap'>{content}</Text>
        </Box>
      ) : null}
    </Box>
  );
}

function QueueDisplay({ text, sel }) {
  if (!text) return null;
  const borderColor = sel === 0 ? 'cyan' : 'green';
  return (
    <Box flexDirection='column' marginY={1}>
      <Box borderStyle='round' borderColor={borderColor} paddingX={1} flexDirection='column'>
        <Box>
          <Text bold color={borderColor}>Queue</Text>
        </Box>
        <Box paddingLeft={1}>
          <Text color={sel === 0 ? 'cyan' : 'dim'} bold={sel === 0}>
            {sel === 0 ? '> ' : '  '}{text.slice(0, 100)}{text.length > 100 ? '...' : ''}
          </Text>
        </Box>
        {sel === 0 && (
          <Box>
            <Text dimColor>r:remove e:edit Enter:run Esc:cancel</Text>
          </Box>
        )}
      </Box>
    </Box>
  );
}

function useRunningTick(isRunning, intervalMs) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!isRunning) return;
    const id = setInterval(() => setTick(t => t + 1), intervalMs);
    return () => clearInterval(id);
  }, [isRunning, intervalMs]);
  return tick % 2 === 0;
}

export default function App({ onQuit }) {
  const [phase, setPhase] = useState('prompt-input');
  const [stopped, setStopped] = useState(false);
  const [logs, setLogs] = useState([]);
  const [feedbackMode, setFeedbackMode] = useState(false);
  const [feedbackPhase, setFeedbackPhase] = useState(null);
  const [clarificationMode, setClarificationMode] = useState(false);
  const [clarificationQuestion, setClarificationQuestion] = useState(null);
  const [queuedPrompt, setQueuedPrompt] = useState(null);
  const [queueSel, setQueueSel] = useState(-1);
  const [undoConfirm, setUndoConfirm] = useState(null);
  const [historyMode, setHistoryMode] = useState(false);
  const [historyList, setHistoryList] = useState([]);
  const [historySelection, setHistorySelection] = useState(0);
  const [, forceRerender] = useState(0);
  const queuedPromptRef = useRef(null);
  const isRunning = useRef(false);
  const logsRef = useRef([]);
  const thinkingBuf = useRef(null);
  const sessionIdRef = useRef(null);
  const { stdout } = useStdout();
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  // Live token usage + model context window for the active top-level agent
  // (prompt-improver in 'improving' phase, orchestrator in 'orchestrating' phase).
  // Updated by `usage-updated` events and refined after AgentResult.
  const [currentUsage, setCurrentUsage] = useState(null);
  const [currentContextWindow, setCurrentContextWindow] = useState(FALLBACK_CONTEXT_WINDOW);
  const [currentModelLabel, setCurrentModelLabel] = useState(null);
  // Tracks the orchestrator toolCallId → start time of the most recent
  // delegation, so we can compute a sensible duration when the subagent card
  // is finalized. Keys come from `subagent-delegated` and only one delegation
  // runs at a time, so a Map is sufficient.
  const delegationStartedAt = useRef(new Map());
  // Parallel ref Map mirroring the latest subagent log entry. Lets us read
  // the canonical state (including the growing `innerTools` array) without
  // waiting for the React render cycle, so synchronous persistence can send
  // the full inner-tool history on every update.
  const subagentStateRef = useRef(new Map());

  const isRunning_ = phase === 'improving' || phase === 'orchestrating';
  const pulseOn = useRunningTick(isRunning_, PULSE_TICK_MS);

  // No session is created at mount — sessions are created lazily on the first
  // real prompt and deleted if empty so we never persist noise.
  useEffect(() => {
    return () => {
      const id = sessionIdRef.current;
      if (!id) return;
      sessionIdRef.current = null;
      if (sessionsDb.isSessionEmpty(id)) sessionsDb.deleteSession(id);
      else sessionsDb.endSession(id, { status: 'closed' });
    };
  }, []);

  useEffect(() => { queuedPromptRef.current = queuedPrompt; }, [queuedPrompt]);
  useEffect(() => { logsRef.current = logs; }, [logs]);

  // Reset live usage + model display when entering or leaving a running phase
  // so the bar reflects the current run and doesn't linger stale after 'Done'.
  // Also force-finalize any still-running subagent cards so they don't pulse
  // forever if the orchestrator got aborted before its subagent-completed
  // event ever fired.
  useEffect(() => {
    if (phase === 'improving' || phase === 'orchestrating') {
      setCurrentUsage(null);
      setCurrentContextWindow(contextWindowFor(config.small.providerId, config.small.modelId));
      const providerShort = config.small.providerId.split('/').pop();
      const modelShort = config.small.modelId.split('/').pop().slice(0, 28);
      setCurrentModelLabel(`${providerShort} · ${modelShort}`);
    } else {
      setCurrentUsage(null);
      setCurrentModelLabel(null);
      // Only allocate a new logs array if there's at least one running subagent
      // to finalize — avoid an unnecessary re-render on every phase change.
      setLogs(prev => {
        const runningCount = prev.filter(l => l.type === 'subagent' && l.status === 'running').length;
        if (runningCount === 0) return prev;
        return prev.map(l => {
          if (l.type !== 'subagent' || l.status !== 'running') return l;
          const start = delegationStartedAt.current.get(l.toolCallId);
          delegationStartedAt.current.delete(l.toolCallId);
          return {
            ...l,
            status: 'failed',
            error: 'aborted',
            durationMs: start ? Date.now() - start : null,
          };
        });
      });
    }
  }, [phase]);

  const addOrUpdateTool = useCallback((ev) => {
    if (ev.type === 'tool-start') {
      setLogs(prev => [...prev, {
        type: 'tool', tool: ev.tool, input: ev.input,
        toolCallId: ev.toolCallId, status: 'running',
      }].slice(-MAX_LOG));
    } else if (ev.type === 'tool-end') {
      setLogs(prev => {
        const next = prev.slice();
        for (let i = next.length - 1; i >= 0; i--) {
          if (next[i].type === 'tool' && next[i].toolCallId === ev.toolCallId) {
            next[i] = { ...next[i], status: 'done', output: ev.output, isError: ev.isError };
            break;
          }
        }
        return next.slice(-MAX_LOG);
      });
    }
  }, []);

  // Add/update a `subagent` log entry. Keyed by the orchestrator's toolCallId
  // (which is set on every subagent-* event via `parentToolCallId`).
  const addOrUpdateSubagent = useCallback((ev) => {
    const sid = sessionIdRef.current;
    if (ev.type === 'subagent-delegated') {
      const role = SUBAGENT_ROLES[ev.tool] || { type: 'subagent', label: 'Sub-agent', color: 'gray' };
      const input = parseToolInput(ev.input);
      const task = typeof input === 'string' ? input : (input && input.task) || '';
      delegationStartedAt.current.set(ev.parentToolCallId, Date.now());
      const entry = {
        type: 'subagent',
        tool: ev.tool,
        toolCallId: ev.parentToolCallId,
        sessionId: ev.sessionId,
        role: role.type,
        roleLabel: role.label,
        task,
        status: 'running',
        innerTools: [],
        startedAt: Date.now(),
      };
      subagentStateRef.current.set(ev.parentToolCallId, entry);
      setLogs(prev => [...prev, entry].slice(-MAX_LOG));
      if (sid) {
        sessionsDb.recordEvent({
          sessionId: sid, kind: 'subagent', refId: ev.parentToolCallId,
          data: {
            tool: ev.tool, subagentSessionId: ev.sessionId, task,
            role: role.type, roleLabel: role.label, status: 'running',
            innerTools: [],
          },
        });
      }
      return;
    }
    // All other event types read the canonical entry from the parallel ref,
    // mutate it, then mirror to React state AND persist the full updated data.
    const current = subagentStateRef.current.get(ev.parentToolCallId);
    if (!current) return;
    let updated = current;

    if (ev.type === 'subagent-inner-tool') {
      const innerTools = (current.innerTools || []).slice();
      if (ev.phase === 'start') {
        innerTools.push({ tool: ev.tool, input: ev.input, toolCallId: ev.toolCallId, status: 'running' });
        if (innerTools.length > 80) innerTools.splice(0, innerTools.length - 80);
      } else {
        const idx = innerTools.findIndex(t => t.toolCallId === ev.toolCallId);
        if (idx >= 0) innerTools[idx] = { ...innerTools[idx], status: ev.isError ? 'failed' : 'done', output: ev.output };
        else innerTools.push({ tool: ev.tool, input: ev.input, toolCallId: ev.toolCallId, status: ev.isError ? 'failed' : 'done', output: ev.output });
      }
      updated = { ...current, innerTools };
    } else if (ev.type === 'subagent-completed') {
      const start = delegationStartedAt.current.get(ev.parentToolCallId);
      delegationStartedAt.current.delete(ev.parentToolCallId);
      updated = {
        ...current,
        status: 'done',
        resultText: ev.result || current.resultText || null,
        error: null,
        durationMs: start ? Date.now() - start : null,
      };
    } else if (ev.type === 'subagent-failed') {
      const start = delegationStartedAt.current.get(ev.parentToolCallId);
      delegationStartedAt.current.delete(ev.parentToolCallId);
      updated = {
        ...current,
        status: 'failed',
        resultText: null,
        error: ev.error || 'subagent failed',
        durationMs: start ? Date.now() - start : null,
      };
    } else if (ev.type === 'subagent-usage') {
      updated = { ...current, usage: ev.usage };
    } else {
      return;
    }

    subagentStateRef.current.set(ev.parentToolCallId, updated);
    setLogs(prev => {
      const next = prev.slice();
      for (let i = next.length - 1; i >= 0; i--) {
        if (next[i].type === 'subagent' && next[i].toolCallId === ev.parentToolCallId) {
          next[i] = updated;
          break;
        }
      }
      return next.slice(-MAX_LOG);
    });
    if (sid) {
      sessionsDb.updateEventByRef({
        sessionId: sid, kind: 'subagent', refId: ev.parentToolCallId,
        data: updated,
      });
    }
  }, []);

  const addLog = useCallback((entry) => {
    if (entry.type === 'thinking') {
      setLogs(prev => {
        const next = prev.slice();
        const last = next[next.length - 1];
        if (last && last.type === 'thinking') {
          next[next.length - 1] = entry;
          return next.slice(-MAX_LOG);
        }
        return [...next, entry].slice(-MAX_LOG);
      });
      return;
    }
    setLogs(prev => [...prev, entry].slice(-MAX_LOG));
    if (entry.type !== 'thinking') thinkingBuf.current = null;
    // Persist select event kinds to the session log so they survive resume.
    if (!sessionIdRef.current) return;
    const sid = sessionIdRef.current;
    switch (entry.type) {
      case 'separator':
        sessionsDb.recordEvent({ sessionId: sid, kind: 'separator', data: {} });
        break;
      case 'error':
        sessionsDb.recordEvent({ sessionId: sid, kind: 'error', data: { text: entry.text || '' } });
        break;
      case 'feedback':
        sessionsDb.recordEvent({ sessionId: sid, kind: 'feedback', data: { text: entry.text || '' } });
        break;
      default:
        break;
    }
  }, []);

  const closePhase = useCallback((phaseName, result) => {
    setLogs(prev => {
      const startIdx = prev.findLastIndex(
        l => l.type === 'phase-marker' && l.phase === phaseName && l.action === 'start'
      );
      if (startIdx < 0) return [...prev, { type: 'phase-marker', phase: phaseName, action: 'end', startIdx: -1, result }];
      return [...prev, { type: 'phase-marker', phase: phaseName, action: 'end', startIdx, result }];
    });
    // Persist phase artifacts (large text) separately from inline phase markers
    // so we can read them back without parsing the log.
    if (!sessionIdRef.current) return;
    const sid = sessionIdRef.current;
    if (phaseName === 'files') {
      sessionsDb.recordPhaseArtifact({ sessionId: sid, phase: 'files', kind: 'paths', content: result?.content || '' });
    }
    if (phaseName === 'improving') {
      if (result?.content) sessionsDb.recordPhaseArtifact({ sessionId: sid, phase: 'improving', kind: 'improved_prompt', content: result.content });
      if (result?.context) sessionsDb.recordPhaseArtifact({ sessionId: sid, phase: 'improving', kind: 'context', content: result.context });
      if (result?.approach) sessionsDb.recordPhaseArtifact({ sessionId: sid, phase: 'improving', kind: 'approach', content: result.approach });
    }
    if (phaseName === 'orchestrating') {
      if (result?.content) sessionsDb.recordPhaseArtifact({ sessionId: sid, phase: 'orchestrating', kind: 'result', content: result.content });
      if (result?.error) sessionsDb.recordPhaseArtifact({ sessionId: sid, phase: 'orchestrating', kind: 'error', content: result.error });
    }
  }, []);

  const addPhaseStart = useCallback((phaseName) => {
    addLog({ type: 'phase-marker', phase: phaseName, action: 'start' });
  }, [addLog]);

  const buildLogDisplay = useCallback((allLogs) => {
    const filtered = [];
    for (let i = 0; i < allLogs.length; i++) {
      const l = allLogs[i];
      if (l.type === 'phase-marker' && l.action === 'start') continue;
      if (l.type === 'phase-marker' && l.action === 'end') {
        if (l.phase === 'improving' || l.phase === 'orchestrating') {
          const cleaned = filtered.filter(e => e.type !== 'thinking');
          filtered.length = 0;
          filtered.push(...cleaned);
        }
        filtered.push({ type: 'settled', ...l.result });
        continue;
      }
      filtered.push(l);
    }
    return filtered;
  }, []);

  const keyHandler = useCallback((ch, key) => {
    if (key.ctrl && ch === 'c') { onQuit(); return; }
    if (clarificationMode && key.escape) {
      clearInterrupt();
      isRunning.current = false;
      setClarificationMode(false);
      setClarificationQuestion(null);
      setPhase('complete');
      setStopped(true);
      addLog({ type: 'phase', text: 'Stopped' });
      return;
    }
    if (undoConfirm) {
      if (key.escape) { setUndoConfirm(null); return; }
      if (key.return) {
        const { action, entry } = undoConfirm;
        const result = action === 'undo' ? undoTracker.undoLast() : undoTracker.redoLast();
        if (result) {
          const word = action === 'undo' ? 'Undid' : 'Redid';
          const tail = result.errors.length ? ` (${result.errors.length} error${result.errors.length === 1 ? '' : 's'})` : '';
          addLog({ type: 'phase', text: `${word}: ${entry.label} [${result.summary}]${tail}` });
          if (result.errors.length) {
            for (const err of result.errors.slice(0, 3)) addLog({ type: 'error', text: err });
            if (result.errors.length > 3) addLog({ type: 'phase', text: `(${result.errors.length - 3} more errors)` });
          }
        } else {
          addLog({ type: 'phase', text: `Nothing to ${action}` });
        }
        forceRerender(n => n + 1);
        setUndoConfirm(null);
        return;
      }
      return;
    }
    if (historyMode) {
      if (key.escape) { setHistoryMode(false); return; }
      if (key.upArrow) { setHistorySelection(s => Math.max(0, s - 1)); return; }
      if (key.downArrow) { setHistorySelection(s => Math.min(Math.max(0, historyList.length - 1), s + 1)); return; }
      if (key.return) { loadSelectedSession(); return; }
      return;
    }
    if (!feedbackMode && isRunning.current && key.escape) {
      setFeedbackMode(true);
      setFeedbackPhase(phaseRef.current);
      requestInterrupt();
      return;
    }
    if (feedbackMode && key.escape) {
      clearInterrupt();
      setFeedbackMode(false);
      setFeedbackPhase(null);
      return;
    }
  }, [feedbackMode, clarificationMode, onQuit, undoConfirm, historyMode, historyList.length, addLog]);
  useInput(keyHandler);

  useEffect(() => {
    if (feedbackMode) return;
    const id = setInterval(() => {
      if (!isRunning.current) return;
      if (!isInterruptRequested()) return;
      if (phaseRef.current === 'improving') {
        setClarificationMode(true);
      } else {
        setFeedbackMode(true);
        setFeedbackPhase(phaseRef.current);
      }
    }, 200);
    return () => clearInterval(id);
  }, [feedbackMode]);

  const handleSubmit = useCallback(async (promptIn) => {
    if (clarificationMode) {
      injectFeedback(promptIn);
      setClarificationMode(false);
      setClarificationQuestion(null);
      return;
    }

    if (feedbackMode) {
      addLog({ type: 'feedback', text: 'Feedback: ' + promptIn.slice(0, 80) });
      injectFeedback(promptIn);
      setFeedbackMode(false);
      setFeedbackPhase(null);
      return;
    }

    if (isRunning.current) {
      setQueuedPrompt(promptIn);
      setQueueSel(-1);
      return;
    }

    // Reset stale interrupt/stop/feedback flags before starting a fresh
    // run. Without this, a stopRequested from a prior Escape press would
    // cause the next run's ask_human call to bail immediately.
    clearInterrupt();
    setStopped(false);
    isRunning.current = true;
    if (!sessionIdRef.current) {
      sessionIdRef.current = sessionsDb.startSession({ cwd: config.cwd });
    }
    const warnings = validateConfig();
    if (warnings.length) addLog({ type: 'phase', text: 'Warning: ' + warnings.join(' / ') });
    addLog({ type: 'phase', text: 'You: ' + promptIn.slice(0, 200) });
    if (sessionIdRef.current) sessionsDb.recordPrompt({ sessionId: sessionIdRef.current, text: promptIn });

    setPhase('files');
    addPhaseStart('files');
    const preResolved = resolveReferences(promptIn, config.cwd);
    const fileList = preResolved.refs.map(r => r.path).join(', ');
    closePhase('files', {
      title: 'Files',
      content: preResolved.refs.length > 0 ? fileList : 'none',
      borderColor: 'green',
      refs: preResolved.refs,
    });

    // Persist the (cwd-aware) resolved refs so resume can rebuild the Files panel.
    if (sessionIdRef.current && preResolved.refs.length > 0) {
      sessionsDb.recordEvent({
        sessionId: sessionIdRef.current,
        kind: 'files',
        data: { refs: preResolved.refs.map(r => ({ path: r.path, kind: r.kind || 'file' })) },
      });
    }

    setPhase('improving');
    addPhaseStart('improving');
    try {
      const improv = await improvePrompt(promptIn, (ev) => {
        if (!isRunning.current) return;
        if (ev.type === 'tool-start' && ev.tool === 'ask_human') {
          try {
            const q = typeof ev.input === 'string' ? JSON.parse(ev.input) : ev.input;
            setClarificationQuestion(q?.question || '');
          } catch {}
        }
        if (ev.type === 'delta') {
          thinkingBuf.current = (thinkingBuf.current || '') + ev.text;
          addLog({ type: 'thinking', text: thinkingBuf.current });
        } else if (ev.type === 'usage') {
          setCurrentUsage(prev => ({
            inputTokens: ev.usage.inputTokens ?? prev?.inputTokens ?? 0,
            outputTokens: ev.usage.outputTokens ?? prev?.outputTokens ?? 0,
            cacheReadTokens: ev.usage.cacheReadTokens ?? prev?.cacheReadTokens ?? 0,
            cacheWriteTokens: ev.usage.cacheWriteTokens ?? prev?.cacheWriteTokens ?? 0,
          }));
        } else {
          addOrUpdateTool(ev);
        }
      }, preResolved);
      if (!isRunning.current) return;

      // Refine context window from AgentResult.model.info if available.
      if (improv.usage) {
        setCurrentUsage({
          inputTokens: improv.usage.inputTokens || 0,
          outputTokens: improv.usage.outputTokens || 0,
          cacheReadTokens: improv.usage.cacheReadTokens || 0,
          cacheWriteTokens: improv.usage.cacheWriteTokens || 0,
        });
      }
      const mInfo = improv.modelInfo?.info;
      if (mInfo?.contextWindow) setCurrentContextWindow(mInfo.contextWindow);
      if (mInfo?.name) setCurrentModelLabel(`${config.small.providerId.split('/').pop()} · ${mInfo.name}`);

      closePhase('improving', {
        title: 'Improved Prompt',
        content: improv.improvedPrompt || promptIn,
        context: improv.context || '',
        approach: improv.approach || '',
        borderColor: 'green',
      });
      addLog({ type: 'separator' });

      setPhase('orchestrating');
      addPhaseStart('orchestrating');
      const orch = await runOrchestrator({
        improvedPrompt: improv.improvedPrompt,
        context: improv.context,
        approach: improv.approach,
      }, (ev) => {
        if (!isRunning.current) return;
        if (ev.type === 'orchestrator-tool') {
          // Delegations are rendered through addOrUpdateSubagent (not the
          // generic tool card). The orchestrator-tool-end for a delegation
          // is intentionally ignored: subagent-completed/-failed are the
          // single source of truth for finalize.
          if (!SUBAGENT_ROLES[ev.tool]) {
            addOrUpdateTool({
              type: ev.output === undefined ? 'tool-start' : 'tool-end',
              tool: ev.tool,
              input: ev.input,
              output: ev.output,
              isError: ev.isError,
              toolCallId: ev.toolCallId,
            });
          } else if (sessionIdRef.current && ev.toolCallId) {
            // Persist the orchestrator-initiated delegation for sessions db.
            if (ev.output === undefined) {
              sessionsDb.recordToolCallStart({
                sessionId: sessionIdRef.current,
                toolCallId: ev.toolCallId,
                toolName: ev.tool,
                input: ev.input,
                subagentId: null,
              });
            } else {
              sessionsDb.recordToolCallEnd({
                sessionId: sessionIdRef.current,
                toolCallId: ev.toolCallId,
                output: ev.output,
                isError: ev.isError,
                durationMs: null,
              });
            }
          }
        } else if (ev.type === 'orchestrator-delta') {
          thinkingBuf.current = (thinkingBuf.current || '') + ev.text;
          addLog({ type: 'thinking', text: thinkingBuf.current });
        } else if (ev.type === 'usage') {
          setCurrentUsage(prev => ({
            inputTokens: ev.usage.inputTokens ?? prev?.inputTokens ?? 0,
            outputTokens: ev.usage.outputTokens ?? prev?.outputTokens ?? 0,
            cacheReadTokens: ev.usage.cacheReadTokens ?? prev?.cacheReadTokens ?? 0,
            cacheWriteTokens: ev.usage.cacheWriteTokens ?? prev?.cacheWriteTokens ?? 0,
          }));
        } else if (ev.type === 'subagent-delegated') {
          addOrUpdateSubagent({ type: 'subagent-delegated', parentToolCallId: ev.parentToolCallId, tool: ev.tool, sessionId: ev.sessionId, input: ev.input });
        } else if (ev.type === 'subagent-tool-start') {
          addOrUpdateSubagent({ type: 'subagent-inner-tool', phase: 'start', parentToolCallId: ev.parentToolCallId, tool: ev.tool, input: ev.input, toolCallId: ev.toolCallId });
        } else if (ev.type === 'subagent-tool-end') {
          addOrUpdateSubagent({ type: 'subagent-inner-tool', phase: 'end', parentToolCallId: ev.parentToolCallId, tool: ev.tool, input: ev.input, toolCallId: ev.toolCallId, output: ev.output, isError: ev.isError });
        } else if (ev.type === 'subagent-usage') {
          addOrUpdateSubagent({ type: 'subagent-usage', parentToolCallId: ev.parentToolCallId, usage: ev.usage });
        } else if (ev.type === 'subagent-completed') {
          addOrUpdateSubagent({ type: 'subagent-completed', parentToolCallId: ev.parentToolCallId, result: ev.result });
        } else if (ev.type === 'subagent-failed') {
          addOrUpdateSubagent({ type: 'subagent-failed', parentToolCallId: ev.parentToolCallId, error: ev.error });
        }
      });
      if (!isRunning.current) return;

      // Refine context window from orchestrator result
      if (orch.usage) {
        setCurrentUsage({
          inputTokens: orch.usage.inputTokens || 0,
          outputTokens: orch.usage.outputTokens || 0,
          cacheReadTokens: orch.usage.cacheReadTokens || 0,
          cacheWriteTokens: orch.usage.cacheWriteTokens || 0,
        });
      }
      const oInfo = orch.modelInfo?.info;
      if (oInfo?.contextWindow) setCurrentContextWindow(oInfo.contextWindow);
      if (oInfo?.name) setCurrentModelLabel(`${config.small.providerId.split('/').pop()} · ${oInfo.name}`);

      const resultContent = orch.output || '';
      closePhase('orchestrating', {
        title: 'Result:',
        content: resultContent,
        borderColor: 'green',
        error: orch.success ? null : (orch.error || 'Unknown error'),
      });
      if (sessionIdRef.current && !orch.success && (orch.error || '')) {
        sessionsDb.recordEvent({
          sessionId: sessionIdRef.current,
          kind: 'phase_failed',
          data: { error: orch.error || 'Unknown error' },
        });
      }
      setPhase('complete');
      addLog({ type: 'phase', text: orch.success ? 'Done' : 'Failed' });
      addLog({ type: 'separator' });
      if (sessionIdRef.current) {
        if (orch.success && resultContent) sessionsDb.endSession(sessionIdRef.current, { status: 'completed', summary: resultContent.slice(0, 200) });
        else if (!orch.success) sessionsDb.endSession(sessionIdRef.current, { status: 'failed', summary: (orch.error || 'failed').slice(0, 200) });
      }
    } catch (err) {
      if (!isRunning.current) {
        // Stopped by user — mark complete so the context bar switches back
        closePhase('orchestrating', {
          title: 'Stopped',
          content: 'Stopped by user',
          borderColor: 'blue',
        });
        setPhase('complete');
        setStopped(true);
        addLog({ type: 'phase', text: 'Stopped' });
        addLog({ type: 'separator' });
        return;
      }
      closePhase('orchestrating', {
        title: 'Error',
        content: err.message || 'Failed',
        borderColor: 'red',
        error: err.message || 'Failed',
      });
      setPhase('complete');
      addLog({ type: 'error', text: err.message || 'Failed' });
      addLog({ type: 'separator' });
      if (sessionIdRef.current) sessionsDb.recordPhaseArtifact({ sessionId: sessionIdRef.current, phase: 'orchestrating', kind: 'error', content: err.message || 'Failed' });
      if (sessionIdRef.current) sessionsDb.endSession(sessionIdRef.current, { status: 'failed', summary: (err.message || 'failed').slice(0, 200) });
    } finally {
      isRunning.current = false;
      thinkingBuf.current = null;
      delegationStartedAt.current.clear();
      subagentStateRef.current.clear();

      const next = queuedPromptRef.current;
      if (next) {
        setQueuedPrompt(null);
        setQueueSel(-1);
        handleSubmitRef.current(next);
      }
    }
  }, [addLog, addOrUpdateTool, addOrUpdateSubagent, addPhaseStart, closePhase, clarificationMode, feedbackMode]);

  const handleSubmitRef = useRef(handleSubmit);
  handleSubmitRef.current = handleSubmit;

  const handleFeedbackSubmit = useCallback((fb) => {
    addLog({ type: 'feedback', text: 'Feedback: ' + fb.slice(0, 80) });
    injectFeedback(fb);
    setFeedbackMode(false);
    setFeedbackPhase(null);
  }, [addLog]);

  const handleFeedbackCancel = useCallback(() => {
    // Escape during feedback means: stop the agent entirely. Don't call
    // clearInterrupt() (that would let waitForFeedback resolve with null and
    // the agent would simply continue without feedback). Set the stop flag
    // so waitForFeedback rejects, propagate that reject through agent.run()
    // and out the catch block, then bail with isRunning=false so the catch
    // early-returns without spamming an error log.
    addLog({ type: 'phase', text: 'Stopped' });
    requestStop();
    isRunning.current = false;
    setFeedbackMode(false);
    setFeedbackPhase(null);
  }, [addLog]);

  const handleQueueAdd = useCallback((text) => {
    setQueuedPrompt(text);
    setQueueSel(-1);
  }, []);

  const handleQueueSelect = useCallback((idx) => {
    setQueueSel(idx);
  }, []);

  const handleQueueRemove = useCallback(() => {
    setQueuedPrompt(null);
    setQueueSel(-1);
  }, []);

  const handleQueueSubmit = useCallback(() => {
    const text = queuedPromptRef.current;
    if (!text) return;
    setQueuedPrompt(null);
    setQueueSel(-1);
    handleSubmitRef.current(text);
  }, []);

  const handleNew = useCallback(() => {
    const prevId = sessionIdRef.current;
    sessionIdRef.current = null;
    if (prevId) {
      if (sessionsDb.isSessionEmpty(prevId)) sessionsDb.deleteSession(prevId);
      else sessionsDb.endSession(prevId, { status: 'closed' });
    }
    setPhase('prompt-input');
    setStopped(false);
    setLogs([]);
    setQueuedPrompt(null);
    setQueueSel(-1);
    setClarificationMode(false);
    setClarificationQuestion(null);
    setFeedbackMode(false);
    setFeedbackPhase(null);
    setCurrentUsage(null);
    setCurrentModelLabel(null);
    subagentStateRef.current.clear();
  }, []);

  const handleUndo = useCallback(() => {
    const entry = undoTracker.lastHistoryEntry();
    if (!entry) {
      addLog({ type: 'phase', text: 'Nothing to undo' });
      return;
    }
    if (isRunning.current) {
      addLog({ type: 'phase', text: 'Cannot undo while agent is running' });
      return;
    }
    const preview = undoTracker.listHistory(1)[0];
    setUndoConfirm({ action: 'undo', entry: preview });
  }, [addLog]);

  const handleRedo = useCallback(() => {
    const entry = undoTracker.lastFutureEntry();
    if (!entry) {
      addLog({ type: 'phase', text: 'Nothing to redo' });
      return;
    }
    if (isRunning.current) {
      addLog({ type: 'phase', text: 'Cannot redo while agent is running' });
      return;
    }
    setUndoConfirm({ action: 'redo', entry: undoTracker.listHistory(50).find(e => e.id === entry.id + '') || buildPreviewFromEntry(entry) });
  }, [addLog]);

  const buildPreviewFromEntry = (entry) => {
    let c = 0, m = 0, d = 0;
    for (const ch of entry.changes) {
      if (ch.action === 'create') c++;
      else if (ch.action === 'delete') d++;
      else m++;
    }
    const parts = [];
    if (c) parts.push(`+${c}`);
    if (m) parts.push(`~${m}`);
    if (d) parts.push(`-${d}`);
    return { id: entry.id, label: entry.label, timestamp: entry.timestamp, summary: parts.join(' ') || 'no changes', pathCount: entry.changes.length };
  };

  const handleHistory = useCallback(() => {
    if (isRunning.current) {
      addLog({ type: 'phase', text: 'Cannot open sessions while agent is running' });
      return;
    }
    const sessions = sessionsDb.listSessions({ cwd: config.cwd, limit: 50 });
    setHistoryList(sessions);
    setHistorySelection(0);
    setHistoryMode(true);
  }, [addLog]);

  // Pick a past session: drop any empty in-progress session, adopt the picked
  // one as the active session (open it for further appends), and render its
  // events into the live log so the user is "in" it from now on.
  const loadSelectedSession = useCallback(() => {
    const sess = historyList[historySelection];
    if (!sess) { setHistoryMode(false); return; }
    const data = sessionsDb.loadSession(sess.id);
    if (!data) { setHistoryMode(false); return; }
    const currentId = sessionIdRef.current;
    if (currentId && currentId !== sess.id) {
      if (sessionsDb.isSessionEmpty(currentId)) sessionsDb.deleteSession(currentId);
      else sessionsDb.endSession(currentId, { status: 'closed' });
    }
    sessionIdRef.current = sess.id;
    sessionsDb.reopenSession(sess.id);
    setHistoryMode(false);
    setStopped(false);
    setPhase('complete');
    const newLogs = [];
    newLogs.push({
      type: 'phase',
      text: `── Resumed session ${sess.id.slice(0, 8)} · was ${sess.status} · started ${new Date(sess.started_at).toLocaleString()} ──`,
    });
    if (sess.summary) newLogs.push({ type: 'phase', text: `Last: ${sess.summary.slice(0, 200)}` });
    newLogs.push({ type: 'separator' });

    // Build a chronological log by interleaving prompts, events, tool calls
    // and phase artifacts (when present). All timestamps are monotonic.
    const byTs = (a, b) => (a?.ts || 0) - (b?.ts || 0);
    const tcsByTs = [...data.toolCalls].sort(byTs);
    const evsByTs = [...(data.events || [])].sort(byTs);
    const promptsByTs = [...data.prompts].sort(byTs);
    const pathArtifactsByKind = new Map();
    for (const a of (data.phaseArtifacts || [])) {
      const k = `${a.phase}:${a.kind}`;
      pathArtifactsByKind.set(k, a);
    }

    // Walk all timestamps in order. Each iter picks the next item by ts.
    let pi = 0, ti = 0, ei = 0;
    while (pi < promptsByTs.length || ti < tcsByTs.length || ei < evsByTs.length) {
      const nextP = promptsByTs[pi];
      const nextT = tcsByTs[ti];
      const nextE = evsByTs[ei];
      const cand = [];
      if (nextP) cand.push({ ts: nextP.ts, kind: 'prompt' });
      if (nextT) cand.push({ ts: nextT.ts, kind: 'tool' });
      if (nextE) cand.push({ ts: nextE.ts, kind: 'event' });
      cand.sort((a, b) => a.ts - b.ts);
      const winner = cand[0];
      if (!winner) break;
      if (winner.kind === 'prompt') {
        newLogs.push({ type: 'phase', text: 'You: ' + (nextP.prompt_text || '').slice(0, 200) });
        pi++;
      } else if (winner.kind === 'tool') {
        const tc = nextT;
        let label;
        try {
          if (tc.input_json) {
            const obj = JSON.parse(tc.input_json);
            label = obj?.path || obj?.command || obj?.pattern || obj?.query || tc.tool_name;
          } else label = tc.tool_name;
        } catch { label = tc.tool_name; }
        const displayLabel = typeof label === 'string' ? label.slice(0, 120) : tc.tool_name;
        const isDelegation = !!SUBAGENT_ROLES[tc.tool_name];
        if (!isDelegation) {
          newLogs.push({
            type: 'tool',
            tool: tc.tool_name,
            input: displayLabel,
            output: tc.output_json,
            isError: !!tc.is_error,
            status: 'done',
          });
        }
        ti++;
      } else if (winner.kind === 'event') {
        const evRow = nextE;
        const evData = (() => {
          if (!evRow.data_json) return {};
          try { return JSON.parse(evRow.data_json) || {}; } catch { return {}; }
        })();
        switch (evRow.kind) {
          case 'files': {
            const refs = Array.isArray(evData.refs) ? evData.refs : [];
            newLogs.push({
              type: 'settled',
              title: 'Files',
              content: refs.length ? refs.map(r => r.path).join(', ') : 'none',
              borderColor: 'green',
            });
            break;
          }
          case 'separator':
            newLogs.push({ type: 'separator' });
            break;
          case 'error':
            newLogs.push({ type: 'error', text: evData.text || '' });
            break;
          case 'feedback':
            newLogs.push({ type: 'feedback', text: evData.text || '' });
            break;
          case 'phase_failed':
            newLogs.push({ type: 'error', text: evData.error || '' });
            break;
          case 'subagent': {
            const innerTools = Array.isArray(evData.innerTools) ? evData.innerTools : [];
            newLogs.push({
              type: 'subagent',
              tool: evData.tool,
              toolCallId: evRow.ref_id,
              sessionId: evData.subagentSessionId,
              role: evData.role || 'subagent',
              roleLabel: evData.roleLabel || SUBAGENT_ROLES[evData.tool]?.label || 'Sub-agent',
              task: evData.task || '',
              status: evData.status || 'done',
              innerTools,
              resultText: evData.resultText || null,
              error: evData.error || null,
              durationMs: evData.durationMs ?? null,
              usage: evData.usage || null,
            });
            break;
          }
          default:
            break;
        }
        ei++;
      }
    }

    // Append phase-artifact panels (Files paths, Improved Prompt, Context,
    // Approach, Result, Error). These are usually rendered above the per-event
    // items but for resume we add them after the chronological walk so the
    // user sees the full report at the bottom.
    const artifactPanels = [];
    if (pathArtifactsByKind.has('files:paths')) {
      artifactPanels.push({ type: 'settled', title: 'Files', content: pathArtifactsByKind.get('files:paths').content || 'none', borderColor: 'green' });
    }
    if (pathArtifactsByKind.has('improving:improved_prompt')) {
      artifactPanels.push({ type: 'settled', title: 'Improved Prompt', content: pathArtifactsByKind.get('improving:improved_prompt').content, borderColor: 'green' });
    }
    if (pathArtifactsByKind.has('improving:context')) {
      artifactPanels.push({ type: 'settled', title: 'Context', content: pathArtifactsByKind.get('improving:context').content, borderColor: 'green' });
    }
    if (pathArtifactsByKind.has('improving:approach')) {
      artifactPanels.push({ type: 'settled', title: 'Approach', content: pathArtifactsByKind.get('improving:approach').content, borderColor: 'green' });
    }
    if (pathArtifactsByKind.has('orchestrating:result')) {
      artifactPanels.push({ type: 'settled', title: 'Result:', content: pathArtifactsByKind.get('orchestrating:result').content, borderColor: 'green' });
    }
    if (pathArtifactsByKind.has('orchestrating:error')) {
      artifactPanels.push({ type: 'settled', title: 'Error', content: pathArtifactsByKind.get('orchestrating:error').content, borderColor: 'red', error: pathArtifactsByKind.get('orchestrating:error').content });
    }

    // Drop the "files" settled panel we already rendered from the events
    // stream so we don't double-print it.
    const deduped = newLogs.filter(l => !(l.type === 'settled' && l.title === 'Files'));
    setLogs([...deduped, ...artifactPanels]);
  }, [historyList, historySelection]);

  useEffect(() => () => { isRunning.current = false; }, []);

  const isRunningDisp = phase === 'improving' || phase === 'orchestrating';
  const completed = phase === 'complete';
  const displayLogs = buildLogDisplay(logs);
  const rows = stdout?.rows || 24;
  const columns = stdout?.columns || 80;
  const maxToolLines = Math.max(5, Math.floor((rows - 8) / 3));

  // When a panel overlay is open, limit the log display so the panel stays
  // on-screen. We account for the actual panel height (history panels grow
  // with the session count), so the total rendered output fits in the terminal.
  const anyPanelOpen = historyMode || undoConfirm || feedbackMode;
  const maxSessionsVisible = historyMode
    ? Math.max(3, Math.min(8, historyList.length, Math.floor((rows - 20) / 2)))
    : 0;
  const panelRows = historyMode ? (5 + maxSessionsVisible) : (undoConfirm ? 6 : (feedbackMode ? 5 : 0));
  // Overhead: status(2) + panel + input(4) + footer(1) + padding(2) = 9 + panelRows
  const availableLogRows = rows - 9 - panelRows;
  const maxDisplayItems = anyPanelOpen
    ? Math.max(2, Math.floor(availableLogRows / 3))
    : displayLogs.length;
  const visibleLogs = displayLogs.slice(-maxDisplayItems);
  const logTruncated = visibleLogs.length < displayLogs.length;

  const statusText = historyMode
    ? 'Sessions | Up/Down: navigate | Enter: resume | Esc: close'
    : undoConfirm
      ? `${undoConfirm.action === 'undo' ? 'Undo' : 'Redo'}? Enter yes | Esc no`
      : clarificationMode
        ? 'Clarify: ' + (clarificationQuestion ? clarificationQuestion.slice(0, 80) : 'clarification needed')
        : feedbackMode
          ? 'Feedback'
          : isRunningDisp
            ? 'Running ' + phase + ' | Esc: interrupt'
            : phase === 'complete'
              ? (sessionIdRef.current ? 'Resumed session active' : 'Last run complete')
              : 'Ready';

  return (
    <Box flexDirection='column' padding={1}>
      <Box marginBottom={1}>
        <Text bold color='green'>plainagent</Text>
        <Text color='gray'> - </Text>
        <Text color={clarificationMode ? 'yellow' : feedbackMode ? 'yellow' : isRunningDisp ? 'cyan' : completed ? 'green' : 'dim'}>{statusText}</Text>
      </Box>

      <Logo />

      {feedbackMode && (
        <FeedbackInput
          onSubmit={handleFeedbackSubmit}
          onCancel={handleFeedbackCancel}
          placeholder={feedbackPhase === 'improving' ? 'Improve prompt with feedback...' : 'Orchestrate with feedback...'}
        />
      )}

      {undoConfirm && (
        <Box flexDirection='column' borderStyle='round' borderColor='yellow' paddingX={1} marginY={1}>
          <Text bold color='yellow'>{undoConfirm.action === 'undo' ? 'Undo last operation?' : 'Redo last undone operation?'}</Text>
          <Box marginTop={1} flexDirection='column'>
            <Text color='cyan'>{undoConfirm.entry.label}</Text>
            <Text dimColor>  {undoConfirm.entry.summary} — {undoConfirm.entry.pathCount} file{undoConfirm.entry.pathCount === 1 ? '' : 's'}</Text>
          </Box>
          <Box marginTop={1}>
            <Text color='green'>Enter</Text><Text dimColor>: </Text><Text>{undoConfirm.action === 'undo' ? 'undo' : 'redo'}</Text>
            <Text dimColor>  |  </Text>
            <Text color='red'>Esc</Text><Text dimColor>: cancel</Text>
          </Box>
        </Box>
      )}

      {historyMode && (
        <Box flexDirection='column' borderStyle='round' borderColor='cyan' paddingX={1} marginY={1}>
          <Box>
            <Text bold color='cyan'>Sessions in this folder ({historyList.length})</Text>
            <Text dimColor> · cwd: {config.cwd}</Text>
          </Box>
          {historyList.length === 0 ? (
            <Box paddingLeft={1}><Text dimColor>(no past sessions for this folder)</Text></Box>
          ) : (() => {
            const maxVis = maxSessionsVisible;
            let start = Math.max(0, historySelection - Math.floor(maxVis / 2));
            let end = Math.min(historyList.length, start + maxVis);
            if (end - start < maxVis) start = Math.max(0, end - maxVis);
            const visible = historyList.slice(start, end);
            return (
              <Box flexDirection='column'>
                {start > 0 && <Text dimColor>  ... {start} more above</Text>}
                {visible.map((s, i) => {
                  const idx = start + i;
                  const date = new Date(s.started_at).toLocaleString();
                  const isSel = idx === historySelection;
                  return (
                    <Box key={s.id} paddingLeft={1}>
                      <Text color={isSel ? 'cyan' : 'white'} bold={isSel}>{isSel ? '> ' : '  '}{String(idx + 1).padStart(2, ' ')}. {date} </Text>
                      <Text color={isSel ? 'cyan' : s.status === 'completed' ? 'green' : s.status === 'failed' ? 'red' : 'white'}>{s.status.padEnd(10)}</Text>
                      <Text dimColor> · {s.prompt_count}p · {s.tool_count}t</Text>
                      {s.summary ? <Text wrap='wrap'> · {s.summary.slice(0, 80)}</Text> : null}
                    </Box>
                  );
                })}
                {end < historyList.length && <Text dimColor>  ... {historyList.length - end} more below</Text>}
              </Box>
            );
          })()}
          <Box marginTop={1}>
            <Text dimColor>Up/Down: nav | Enter: open | Esc: close</Text>
          </Box>
        </Box>
      )}

      <Box flexDirection='column' flexGrow={anyPanelOpen ? 0 : 1} marginBottom={1}>
        {logTruncated && (
          <Box><Text dimColor>... {displayLogs.length - visibleLogs.length} earlier lines hidden (panel open)</Text></Box>
        )}
        {visibleLogs.map((it, i) => {
          if (it.type === 'settled') {
            return <SettledPanel key={i} title={it.title} content={it.content} borderColor={it.borderColor} error={it.error} />;
          }
          if (it.type === 'separator') {              const w = (stdout?.columns || 80) - 2;
            return <Box key={i} marginY={1}><Text color='gray'>{'-'.repeat(Math.max(w, 1))}</Text></Box>;
          }
          return <LogItem key={i} item={it} maxToolLines={maxToolLines} rows={rows} pulseOn={pulseOn} columns={columns} />;
        })}
      </Box>

      {!clarificationMode && (
        <QueueDisplay text={queuedPrompt} sel={queueSel} />
      )}

      <Box key={`input-border-${clarificationMode ? 'clarify' : feedbackMode ? 'feedback' : (undoConfirm || historyMode) ? 'undo' : 'normal'}`} borderStyle='round' borderColor={clarificationMode ? 'magenta' : feedbackMode ? 'yellow' : (undoConfirm || historyMode) ? 'yellow' : 'green'} paddingX={1}>
        <PromptInput
          onSubmit={handleSubmit}
          onQuit={onQuit}
          onNew={handleNew}
          onUndo={handleUndo}
          onRedo={handleRedo}
          onHistory={handleHistory}
          placeholder={clarificationMode ? 'Answer, Enter to send | Esc to stop' : null}
          active={!feedbackMode && !undoConfirm && !historyMode && !clarificationMode}
        />
      </Box>
      <Footer
        phase={phase}
        usage={currentUsage}
        contextWindow={currentContextWindow}
        modelLabel={currentModelLabel}
        running={isRunningDisp}
        columns={columns}
        stopped={stopped}
      />
    </Box>
  );
}
