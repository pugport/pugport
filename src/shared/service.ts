import { isLoopbackUrl } from './api-providers.ts';
import type { Provider, RuntimeTarget } from './types.ts';

export type ServiceId = 'claude' | 'codex' | 'grok' | 'cursor' | 'gemini' | 'local' | 'other';

const byProvider: Partial<Record<Provider, ServiceId>> = {
  claude: 'claude',
  codex: 'codex',
  grok: 'grok',
  cursor: 'cursor',
  gemini: 'gemini',
  antigravity: 'gemini',
};

/** Which service a card belongs to; a model server on this computer counts as its own. */
export function serviceOf(target: Pick<RuntimeTarget, 'provider'> & Partial<RuntimeTarget>): ServiceId {
  return isLoopbackUrl(target.apiBaseUrl) ? 'local' : (byProvider[target.provider] ?? 'other');
}
