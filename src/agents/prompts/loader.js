import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const cache = new Map();

/**
 * Load a prompt from a .md file. Uses in-memory cache — only reads
 * from disk once per prompt name.
 */
export async function loadPrompt(name) {
  if (cache.has(name)) return cache.get(name);
  const path = join(__dirname, `${name}.md`);
  const content = await readFile(path, 'utf-8');
  cache.set(name, content);
  return content;
}

/**
 * Synchronous variant. Used when prompts are needed at Agent construction
 * time (subagent spawn functions). Bun ESM supports readFileSync natively.
 */
export function loadPromptSync(name) {
  if (cache.has(name)) return cache.get(name);
  const path = join(__dirname, `${name}.md`);
  const content = readFileSync(path, 'utf-8');
  cache.set(name, content);
  return content;
}

/**
 * Preload all prompts into cache. Call at startup.
 */
export async function preloadAll() {
  const names = [
    'prompt-improver',
    'orchestrator-small',
    'orchestrator-big',
    'orchestrator-guidance',
    'subagent-reader',
    'subagent-thinker',
    'subagent-worker',
  ];
  await Promise.all(names.map(n => loadPrompt(n)));
}
