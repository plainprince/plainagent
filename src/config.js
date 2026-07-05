/**
 * Configuration for PlainAgent.
 * 
 * Priority: localStorage → environment variables → defaults
 * 
 * Environment variables:
 *   PLAINAGENT_GOOD_PROVIDER   - Provider for the good model (default: cline)
 *   PLAINAGENT_GOOD_MODEL      - Model ID for the good model (default: anthropic/claude-sonnet-4.6)
 *   PLAINAGENT_SMALL_PROVIDER  - Provider for the small model (default: cline)
 *   PLAINAGENT_SMALL_MODEL     - Model ID for the small model (default: google/gemini-3-flash-preview)
 *   PLAINAGENT_API_KEY         - API key for providers (if needed)
 *   PLAINAGENT_CWD             - Working directory (default: process.cwd())
 *   PLAINAGENT_MAX_ITERATIONS  - Max agent iterations (default: 25)
 *   ANTHROPIC_API_KEY          - Anthropic API key fallback
 *   OPENAI_API_KEY             - OpenAI API key fallback
 *   GOOGLE_API_KEY             - Google API key fallback
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { getStoredClineApiKey } from './auth/index.js';

const envOr = (key, fallback) => process.env[key]?.trim() || fallback;

const CONFIG_DIR = join(homedir(), '.plainagent');
const CONFIG_FILE = join(CONFIG_DIR, 'config.json');

function ensureConfigDir() {
  try {
    if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, { recursive: true });
  } catch {}
}

function readConfigFile() {
  try {
    ensureConfigDir();
    if (existsSync(CONFIG_FILE)) return JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
  } catch {}
  return {};
}

function writeConfigFile(data) {
  try {
    ensureConfigDir();
    const existing = readConfigFile();
    writeFileSync(CONFIG_FILE, JSON.stringify({ ...existing, ...data }, null, 2), 'utf8');
  } catch {}
}

export function getPersistedItem(key) {
  return readConfigFile()[key];
}

export function setPersistedItem(key, value) {
  writeConfigFile({ [key]: value });
}

// Load saved model config from persistent file (set by the UI's model picker)
function loadSavedModel(key) {
  try {
    const saved = getPersistedItem(key);
    if (saved) return saved;
  } catch {}
  return null;
}

function makeModelConfig(envProvider, envModel, envApiKey, lsKey) {
  const saved = loadSavedModel(lsKey);
  let providerId = saved?.providerId || envProvider;
  let modelId = saved?.modelId || envModel;
  const apiKey = saved?.apiKey || envApiKey || getClineApiKeyForProvider(providerId);

  // When using the "cline" virtual provider, modelIds from the flattened catalog
  // include the actual provider prefix (e.g. "openrouter/cohere/north-mini-code:free").
  // Split on the first slash to get the bare model name, since cline's API
  // validates the format "provider/model" and rejects multi-slash model IDs.
  // The providerId stays "cline" so cline's authentication and routing are used.
  if (modelId && modelId.includes('/') && providerId === 'cline') {
    const slashIndex = modelId.indexOf('/');
    modelId = modelId.slice(slashIndex + 1);
  }

  return { providerId, modelId, apiKey };
}

export const config = {
  // Good model (used by orchestrator and QA bridge)
  good: makeModelConfig(
    envOr('PLAINAGENT_GOOD_PROVIDER', 'cline'),
    envOr('PLAINAGENT_GOOD_MODEL', 'anthropic/claude-sonnet-4.6'),
    envOr('PLAINAGENT_API_KEY', envOr('ANTHROPIC_API_KEY', '')),
    'pa.model.good',
  ),

  // Small model (used by prompt improver and subagents)
  small: makeModelConfig(
    envOr('PLAINAGENT_SMALL_PROVIDER', 'cline'),
    envOr('PLAINAGENT_SMALL_MODEL', 'google/gemini-3-flash-preview'),
    envOr('PLAINAGENT_API_KEY', envOr('GOOGLE_API_KEY', '')),
    'pa.model.small',
  ),

  // Global settings
  cwd: envOr('PLAINAGENT_CWD', process.cwd()),
  maxIterations: parseInt(envOr('PLAINAGENT_MAX_ITERATIONS', '25'), 10),
};

// Validate config
const hasApiKey = (cfg) => {
  if (cfg.apiKey) return true;
  // cline provider alias may resolve api key internally
  if (cfg.providerId === 'cline') return true;
  return false;
};

export function validateConfig() {
  const warnings = [];
  if (!hasApiKey(config.good)) {
    warnings.push(`No API key found for good model provider "${config.good.providerId}". Set PLAINAGENT_API_KEY or ${config.good.providerId.toUpperCase()}_API_KEY`);
  }
  if (!hasApiKey(config.small)) {
    warnings.push(`No API key found for small model provider "${config.small.providerId}". Set PLAINAGENT_API_KEY or ${config.small.providerId.toUpperCase()}_API_KEY`);
  }
  return warnings;
}

function getClineApiKeyForProvider(providerId) {
  if (providerId === 'cline') {
    return getStoredClineApiKey();
  }
  return undefined;
}
