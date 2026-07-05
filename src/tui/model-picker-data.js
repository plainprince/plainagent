import { getLiveModelsCatalog } from '@cline/sdk';

let cachedCatalog = null;
let cachedProviders = null;
let cachedModels = null;

// Display names for known providers (clarifies cloud vs local)
const PROVIDER_LABELS = {
  'cline': 'Cline',
  'cline-pass': 'Cline Pass',
  'ollama': 'Ollama (local)',
  'lmstudio': 'LM Studio (local)',
  'litellm': 'LiteLLM',
  'openai-compatible': 'OpenAI Compatible',
  'opencode': 'OpenCode',
  'claude-code': 'Claude Code',
  'openai-native': 'OpenAI',
  'openai-codex': 'OpenAI Codex',
  'openai-codex-cli': 'OpenAI Codex CLI',
  'anthropic': 'Anthropic',
  'gemini': 'Gemini (Google)',
  'bedrock': 'AWS Bedrock',
  'vertex': 'GCP Vertex AI',
  'deepseek': 'DeepSeek',
  'xai': 'xAI (Grok)',
  'together': 'Together AI',
  'fireworks': 'Fireworks AI',
  'groq': 'Groq',
  'poolside': 'Poolside',
  'mistral': 'Mistral AI',
  'openrouter': 'OpenRouter',
  'huggingface': 'HuggingFace',
  'cerebras': 'Cerebras',
  'sambanova': 'SambaNova',
  'nebius': 'Nebius AI',
  'baseten': 'Baseten',
  'requesty': 'Requesty',
  'aihubmix': 'AIHubMix',
  'hicap': 'HiCap',
  'nousResearch': 'Nous Research',
  'huawei-cloud-maas': 'Huawei Cloud MaaS',
  'wandb': 'Weights & Biases',
  'xiaomi': 'Xiaomi',
  'kilo': 'Kilo',
  'zai': 'ZAI',
  'zai-coding-plan': 'ZAI Coding Plan',
  'qwen': 'Qwen',
  'qwen-code': 'Qwen Code',
  'doubao': 'Doubao',
  'moonshot': 'Moonshot',
  'asksage': 'AskSage',
  'minimax': 'MiniMax',
  'dify': 'Dify',
  'oca': 'OCA',
  'sapaicore': 'SAP AI Core',
  'vercel-ai-gateway': 'Vercel AI Gateway',
  'v0': 'v0',
};

const defaultLabel = (id) => {
  return PROVIDER_LABELS[id] || id;
};

export async function getProviders() {
  if (cachedProviders) return cachedProviders;
  try {
    if (!cachedCatalog) cachedCatalog = await getLiveModelsCatalog();
    const ids = Object.keys(cachedCatalog || {}).filter(Boolean);
    cachedProviders = ids.map(id => ({ id, label: defaultLabel(id) })).sort((a, b) => a.label.localeCompare(b.label));
    // Ensure 'cline' is always in the provider list (it's the tool's own provider and may not be in the external catalog)
    if (!cachedProviders.some(p => p.id === 'cline')) {
      cachedProviders.unshift({ id: 'cline', label: defaultLabel('cline') });
    }
  } catch {
    cachedProviders = [{ id: 'cline', label: defaultLabel('cline') }];
  }
  return cachedProviders;
}

function flattenCatalog(catalog) {
  const all = [];
  for (const [prov, models] of Object.entries(catalog || {})) {
    for (const [id, info] of Object.entries(models || {})) {
      all.push({ id: prov + '/' + id, label: (info && info.name) || id });
    }
  }
  return all;
}

export async function getModels(providerId) {
  if (!cachedModels) cachedModels = {};
  if (providerId) {
    if (cachedModels[providerId]) return cachedModels[providerId];
  } else {
    if (cachedModels['']) return cachedModels[''];
  }
  try {
    if (!cachedCatalog) cachedCatalog = await getLiveModelsCatalog();
    if (!providerId || providerId === 'cline') {
      // 'cline' is a virtual provider, return flat list from catalog
      const all = flattenCatalog(cachedCatalog);
      cachedModels['cline'] = all;
      cachedModels[''] = all;
      return all;
    }
    const providerMap = cachedCatalog[providerId] || {};
    const models = Object.entries(providerMap).map(([id, info]) => ({
      id: providerId + '/' + id,
      label: (info && info.name) || id,
    }));
    cachedModels[providerId] = models;
    return models;
  } catch {
    cachedModels[providerId] = [];
    return [];
  }
}
