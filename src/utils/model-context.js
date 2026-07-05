import { getProviderCollectionSync } from '@cline/llms';

/**
 * Fallback ceiling used when the Cline SDK's compiled-in model registry
 * doesn't recognize the configured (provider, model) pair. Post-run callbacks
 * (AgentResult.model.info.contextWindow) can still refine this on a real run.
 */
export const FALLBACK_CONTEXT_WINDOW = 200_000;

/**
 * Resolve a context window (max input tokens) for a (providerId, modelId)
 * pair using the Cline SDK's compiled-in model catalog. Returns null if
 * the provider isn't in the catalog or no model entry matches.
 *
 * Accepts "/"-separated composite ids ("anthropic/claude-sonnet-4-6") or
 * separate args. The SDK keys models by their short id (no provider prefix),
 * so the prefix is stripped before lookup. Falls back to a longest-overlap
 * partial match when an exact key is missing.
 *
 * @returns {number|null} context window in tokens, or null if not in catalog
 */
export function resolveContextWindow(providerIdOrComposite, maybeModelId) {
  let providerId = providerIdOrComposite || '';
  let modelId = maybeModelId || '';
  if (!modelId && providerIdOrComposite?.includes('/')) {
    const idx = providerIdOrComposite.indexOf('/');
    providerId = providerIdOrComposite.slice(0, idx);
    modelId = providerIdOrComposite.slice(idx + 1);
  }
  // Strip the provider prefix from the modelId, if present, since the SDK
  // catalogs models by short id (e.g. "claude-sonnet-4-6" not the composite).
  const prefixed = `${providerId}/`;
  const shortId = modelId.startsWith(prefixed) ? modelId.slice(prefixed.length) : modelId;

  const collection = getProviderCollectionSync(providerId);
  if (!collection?.models) return null;
  const models = collection.models;

  // 1. Exact match on the stripped short id.
  const exact = models[shortId]?.info?.contextWindow;
  if (exact) return exact;
  // 2. Exact match on the composite form (handles weird prefixed registry keys).
  const compositeKey = `${providerId}/${shortId}`;
  const exact2 = models[compositeKey]?.info?.contextWindow;
  if (exact2) return exact2;

  // 3. Partial match — pick the registry key with the longest overlap with
  //    the configured modelId. Scoring rewards containment on either side
  //    so longer registry keys win over shorter accidental matches.
  let best = null;
  let bestScore = 0;
  for (const [key, entry] of Object.entries(models)) {
    const cw = entry?.info?.contextWindow;
    if (!cw) continue;
    let score = 0;
    if (key === shortId) score = 100;
    else if (key.includes(shortId) || shortId.includes(key)) {
      score = Math.max(key.length, shortId.length);
    }
    if (score > bestScore) { best = cw; bestScore = score; }
  }
  return best;
}

/**
 * Returns the best-guess context window, falling back to FALLBACK_CONTEXT_WINDOW.
 */
export function contextWindowFor(providerIdOrComposite, maybeModelId) {
  return resolveContextWindow(providerIdOrComposite, maybeModelId) ?? FALLBACK_CONTEXT_WINDOW;
}

/**
 * Format a token count as a short human label (1.2k, 12.3k, 1.4M, etc.).
 */
export function formatTokens(n) {
  if (n == null || isNaN(n)) return '0';
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return (n / 1_000_000).toFixed(abs >= 10_000_000 ? 0 : 1) + 'M';
  if (abs >= 1_000) return (n / 1_000).toFixed(abs >= 10_000 ? 0 : 1) + 'k';
  return String(n);
}
