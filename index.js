#!/usr/bin/env bun
/**
 * PlainAgent - Multi-Model Agent Orchestration System
 *
 * A sophisticated agent system where prompts get "improved" by a small model,
 * then orchestrated by a powerful model that delegates to specialized sub-agents.
 *
 * Usage:
 *   bun run index.js              # Interactive TUI mode
 *   bun run index.js "prompt"     # Direct mode (skip TUI)
 *   cat prompt.txt | bun run index.js  # Pipe mode
 *
 * Environment variables:
 *   PLAINAGENT_GOOD_PROVIDER  - Provider for the good model (default: cline)
 *   PLAINAGENT_GOOD_MODEL     - Model ID (default: anthropic/claude-sonnet-4.6)
 *   PLAINAGENT_SMALL_PROVIDER - Provider for the small model (default: cline)
 *   PLAINAGENT_SMALL_MODEL    - Model ID (default: google/gemini-3-flash-preview)
 *   PLAINAGENT_API_KEY        - API key for providers
 */

import React from 'react';
import { render } from 'ink';

async function main() {
  // Preload all prompt files into the in-memory cache so agents never
  // need to do synchronous file reads during tool execution.
  const { preloadAll } = await import('./src/agents/prompts/loader.js');
  await preloadAll();

  const args = process.argv.slice(2);

  // Check for pipe input or direct prompt
  let directPrompt = null;
  if (args.length > 0) {
    directPrompt = args.join(' ');
  } else if (!process.stdin.isTTY) {
    directPrompt = await new Promise((resolve) => {
      let data = '';
      process.stdin.on('data', (chunk) => { data += chunk; });
      process.stdin.on('end', () => resolve(data.trim()));
    });
  }

  if (directPrompt) {
    await runDirect(directPrompt);
  } else {
    await runTUI();
  }
}

async function runAuthGate() {
  const { ensureAuthenticated } = await import('./src/auth/index.js');
  await ensureAuthenticated();
}

async function runTUI() {
  await runAuthGate();
  const { default: App } = await import('./src/tui/app.jsx');
  const { waitUntilExit } = render(React.createElement(App, { onQuit: () => process.exit(0) }));
  await waitUntilExit();
}

async function runDirect(prompt) {
  await runAuthGate();
  const { config, validateConfig } = await import('./src/config.js');
  const { improvePrompt } = await import('./src/agents/prompt-improver.js');
  const { runOrchestrator } = await import('./src/agents/orchestrator.js');
  const { enableDirectModeFeedback } = await import('./src/agents/hitl-state.js');

  const warnings = validateConfig();
  if (warnings.length > 0) {
    warnings.forEach(w => console.warn('Warning:', w));
  }

  // Enable direct mode feedback (read from stdin when human_feedback is called)
  enableDirectModeFeedback();

  // Show improving
  process.stdout.write('── Improving Prompt ──\n');
  const improvementResult = await improvePrompt(prompt, (event) => {
    if (event.type === 'tool-start') process.stdout.write('.');
    if (event.type === 'tool-end') process.stdout.write('✓');
  });
  process.stdout.write('\n');

  // Show the improved prompt
  console.log('\n━━━ Improved Prompt ━━━');
  console.log(improvementResult.improvedPrompt);
  if (improvementResult.context) {
    console.log('\n━━━ Context ━━━');
    console.log(improvementResult.context.slice(0, 2000));
  }
  if (improvementResult.approach) {
    console.log('\n━━━ Approach ━━━');
    console.log(improvementResult.approach.slice(0, 2000));
  }

  process.stdout.write('\n── Orchestrating (small model default) ──\n');
  const enhancedContext = {
    improvedPrompt: improvementResult.improvedPrompt,
    context: improvementResult.context,
    approach: improvementResult.approach,
  };

  const orchestratorResult = await runOrchestrator(enhancedContext, (event) => {
    if (event.type === 'orchestrator-tool') {
      const mode = event.tool?.includes('switch_to') ? ' [HANDOFF]' : '';
      process.stdout.write(`\n  ${event.tool}${mode}: ${event.input?.task?.slice(0, 80) || event.input?.reason?.slice(0, 80) || ''}`);
    }
    if (event.type === 'orchestrator-delta') {
      process.stdout.write(event.text);
    }
  });

  if (orchestratorResult.success) {
    console.log('\n── Orchestration complete! ──');
    console.log('\n━━━ Final output ━━━');
    console.log(orchestratorResult.output);
  } else {
    console.error('\n── Orchestration failed ──');
    console.error('Error:', orchestratorResult.error);
    if (orchestratorResult.output) {
      console.log('\n━━━ Partial output ━━━');
      console.log(orchestratorResult.output);
    }
  }

  process.exit(orchestratorResult.success ? 0 : 1);
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});

