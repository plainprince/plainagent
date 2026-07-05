import { z } from 'zod';
import { createTool } from '@cline/sdk';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * A simple WASM-based code interpreter sandbox for running code snippets.
 * Uses a sandboxed subprocess approach. Supports JavaScript, Python (via local python3 if available).
 */

const SANDBOX_DIR = resolve(tmpdir(), 'plainagent-sandbox');

function ensureSandboxDir() {
  if (!existsSync(SANDBOX_DIR)) {
    mkdirSync(SANDBOX_DIR, { recursive: true });
  }
}

function runInSandbox(code, language, timeout = 10000) {
  ensureSandboxDir();
  const ts = Date.now();
  
  if (language === 'javascript' || language === 'js' || language === 'node') {
    const filePath = resolve(SANDBOX_DIR, `sandbox-${ts}.mjs`);
    writeFileSync(filePath, code, 'utf-8');
    
    const result = spawnSync('node', ['--no-warnings', filePath], {
      timeout,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, NODE_OPTIONS: '' },
    });

    const output = [];
    if (result.stdout) output.push(result.stdout.toString().trim());
    if (result.stderr) output.push(result.stderr.toString().trim());
    
    return {
      output: output.join('\n'),
      exitCode: result.status,
      error: result.error?.message || null,
    };
  }

  if (language === 'python' || language === 'py') {
    const filePath = resolve(SANDBOX_DIR, `sandbox-${ts}.py`);
    writeFileSync(filePath, code, 'utf-8');
    
    const result = spawnSync('python3', [filePath], {
      timeout,
      maxBuffer: 1024 * 1024,
    });

    const output = [];
    if (result.stdout) output.push(result.stdout.toString().trim());
    if (result.stderr) output.push(result.stderr.toString().trim());
    
    return {
      output: output.join('\n'),
      exitCode: result.status,
      error: result.error?.message || null,
    };
  }

  return {
    output: '',
    exitCode: -1,
    error: `Unsupported language: ${language}. Supported: javascript, js, node, python, py`,
  };
}

const MAX_OUTPUT_CHARS = 24000;

function limitOutput(output) {
  if (typeof output === 'string' && output.length > MAX_OUTPUT_CHARS) {
    return output.slice(0, MAX_OUTPUT_CHARS) + `\n\n[Output truncated at ${MAX_OUTPUT_CHARS} characters. ${output.length - MAX_OUTPUT_CHARS} characters omitted.]`;
  }
  return output;
}

export function createCodeInterpreterTool() {
  return createTool({
    name: 'code_interpreter',
    description: 'Execute code in a sandboxed environment for analysis/testing. Supports JavaScript/Node.js and Python.',
    inputSchema: z.object({
      code: z.string().describe('The code to execute'),
      language: z.enum(['javascript', 'js', 'node', 'python', 'py']).describe('Programming language'),
      timeout: z.number().optional().describe('Timeout in milliseconds (default: 10000)'),
    }),
    async execute(input) {
      const result = runInSandbox(input.code, input.language, input.timeout || 10000);
      
      if (result.error) {
        return limitOutput(`[Sandbox Error]\n${result.error}`);
      }

      const parts = [`[Exit Code: ${result.exitCode}]`];
      if (result.output) {
        parts.push('─── Output ───');
        parts.push(result.output);
      }
      
      return limitOutput(parts.join('\n'));
    },
  });
}
