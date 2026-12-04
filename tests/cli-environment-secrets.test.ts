import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureTarget } from '../src/server/adapters/process.ts';
import { withoutOtherServiceKeys } from '../src/server/native-accounts.ts';
import type { RuntimeTarget } from '../src/shared/types.ts';

// Synthetic values only. The fake CLI is this Node binary; it prints which of the variables it can see, never values.
const keys = {
  ANTHROPIC_API_KEY: 'fixture',
  CLAUDE_CODE_OAUTH_TOKEN: 'fixture',
  OPENAI_API_KEY: 'fixture',
  CODEX_API_KEY: 'fixture',
  XAI_API_KEY: 'fixture',
  GROK_API_KEY: 'fixture',
  CURSOR_API_KEY: 'fixture',
  GEMINI_API_KEY: 'fixture',
  GOOGLE_API_KEY: 'fixture',
  deepseek_api_key: 'fixture',
  OPENROUTER_API_KEY: 'fixture',
  MOONSHOT_API_KEY: 'fixture',
  DASHSCOPE_API_KEY: 'fixture',
  HF_TOKEN: 'fixture',
};
const kept = {
  GITHUB_TOKEN: 'fixture',
  ANTHROPIC_BASE_URL: 'https://fixture.invalid',
  ANTHROPIC_MODEL: 'fixture-model',
  GOOGLE_APPLICATION_CREDENTIALS: 'fixture-path',
  AWS_REGION: 'fixture-region',
  CLAUDE_CODE_GIT_BASH_PATH: 'fixture-bash',
};
const names = [...Object.keys(keys), ...Object.keys(kept)];
const printVisible = `console.log(JSON.stringify(${JSON.stringify(names)}.filter(k=>k in process.env)))`;

const target = (provider: string): RuntimeTarget =>
  ({
    id: `fixture-${provider}`,
    provider,
    label: 'Fixture CLI',
    command: process.execPath,
    environment: 'native',
    enabled: true,
  }) as RuntimeTarget;

/** Each CLI keeps its own service's keys; a Codex card bills its ChatGPT login, so it keeps no OpenAI key either. */
const own: Record<string, string[]> = {
  claude: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
  codex: [],
  grok: ['XAI_API_KEY', 'GROK_API_KEY'],
  cursor: ['CURSOR_API_KEY'],
};

for (const [provider, ownKeys] of Object.entries(own)) {
  test(`a ${provider} CLI starts without other AI services' keys`, async () => {
    const source = { ...process.env, ...keys, ...kept };
    const before = { ...source };
    const visible: string[] = JSON.parse(
      (await captureTarget(target(provider), ['-e', printVisible], { env: source, timeoutMs: 60_000 })).stdout,
    );
    assert.deepEqual(visible.sort(), [...ownKeys, ...Object.keys(kept)].sort());
    assert.deepEqual(source, before, 'the parent environment is never changed');
  });
}

test('Pi, MCP servers and installers keep the keys they were given', () => {
  const env = withoutOtherServiceKeys('pi', { ...keys, ...kept });
  assert.deepEqual(Object.keys(env).sort(), names.sort());
});
