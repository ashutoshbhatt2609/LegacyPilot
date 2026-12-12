// Picks the AI provider from the configuration (LP_AI_PROVIDER).
import { ClaudeProvider } from './provider.js';
import { GeminiProvider } from './gemini.js';

export function createProvider(config) {
  return config.ai.provider === 'gemini' ? new GeminiProvider(config) : new ClaudeProvider(config);
}
