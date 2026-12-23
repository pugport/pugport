import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ExternalReplyPanel } from '../src/ui/ExternalAgents.tsx';
import { ConversationHistory } from '../src/ui/Workspace.tsx';
import {
  MentionText,
  ConversationExchange,
  ParticipantBody,
  ParticipantHeading,
  participantKind,
  participantIdentity,
  participantStyle,
} from '../src/ui/ParticipantReply.tsx';
import type { AppState, ConversationMessage, Workflow } from '../src/shared/types.ts';
import { findNode, uiBundle, uiHarness } from './helpers/ui-harness.ts';

// In-memory rendering with fake APIs only. Muse, Grok Bot and older agents are gone; what they wrote stays readable.
/** Objects made inside the in-memory renderer come from another realm; compare their plain values. */
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

let workspaceCode: string;
before(async () => {
  workspaceCode = await uiBundle('src/ui/Workspace.tsx');
});

const reply = (externalAgent: ConversationMessage['externalAgent']): ConversationMessage => ({
  id: '6f9619ff-8b86-4d11-b42d-00c04fc964ff',
  conversationId: 'a',
  role: 'assistant',
  content: '…',
  createdAt: '2026-10-11T08:00:00Z',
  externalAgent,
});

const history = (message: ConversationMessage, extra: Record<string, unknown> = {}) =>
  renderToStaticMarkup(
    createElement(ConversationHistory, {
      messages: [message],
      workflows: [],
      state: { runs: [], targets: [], settings: {} } as unknown as AppState,
      api: async <T>(): Promise<T> => assert.fail('an old reply never calls the API'),
      notify() {},
      onInspect() {},
      ...extra,
    }),
  );

test('participants use distinct named hues in both themes and stable external IDs across display aliases', () => {
  const named = [
    ['Muse', 'muse', 'violet'],
    ['Grok Bot', 'grok-bot', 'amber'],
  ];
  for (const [name, id, hue] of named) {
    const expected = { '--participant-accent': `var(--participant-${hue})` };
    assert.deepEqual(participantStyle(name!), expected);
    assert.deepEqual(participantStyle('Renamed · Account', { id, category: 'external' }), expected);
  }
  const css = readFileSync(new URL('../src/ui/ParticipantReply.css', import.meta.url), 'utf8');
  const themes = [css.match(/:root\s*\{([^}]+)\}/)![1]!, css.match(/:root\[data-theme='dark'\]\s*\{([^}]+)\}/)![1]!];
  for (const theme of themes) {
    const colors = ['violet', 'amber', 'blue', 'teal', 'slate', 'rose'].map(
      (hue) => theme.match(new RegExp(`--participant-${hue}:\\s*(#[\\da-f]+)`))?.[1],
    );
    assert.ok(colors.every(Boolean));
    assert.equal(new Set(colors).size, 6);
  }
});

test('device and role metadata override display names while external agent identity overrides a role preset', () => {
  const device = { ...reply(undefined), device: { id: 'device-a', name: 'Muse' } };
  const identities = [
    [participantIdentity(device, 'reviewer'), 'slate'],
    [participantIdentity(reply(undefined), 'reviewer'), 'rose'],
    [participantIdentity(reply({ agentId: 'muse', name: 'Alias', status: 'done' }), 'reviewer'), 'violet'],
  ] as const;
  for (const [identity, hue] of identities) {
    const style = participantStyle('Muse', identity);
    assert.deepEqual(style, { '--participant-accent': `var(--participant-${hue})` });
    const html = renderToStaticMarkup(
      createElement(ParticipantHeading, { name: 'Muse', identity, at: device.createdAt }),
    );
    assert.ok(html.includes(`style="--participant-accent:var(--participant-${hue})"`));
  }
  const html = renderToStaticMarkup(
    createElement(ConversationHistory, {
      messages: [device],
      workflows: [],
      state: { runs: [], targets: [], settings: {} } as unknown as AppState,
      api: async <T>() => ({}) as T,
      notify() {},
      onInspect() {},
    }),
  );
  assert.equal(
    (html.match(/--participant-accent:var\(--participant-slate\)/g) ?? []).length,
    2,
    'device card accent and avatar both use device identity',
  );
  const exchange = renderToStaticMarkup(
    createElement(ConversationExchange, {
      names: ['Muse', 'Grok Bot'],
      identities: [identities[0][0], identities[1][0]],
      count: 1,
      at: device.createdAt,
      preview: 'last',
      children: 'turn',
    }),
  );
  assert.equal((exchange.match(/--participant-accent:var\(--participant-slate\)/g) ?? []).length, 2);
  assert.match(exchange, /--participant-accent:var\(--participant-rose\)/);
});

test('unknown agents hash their stable ID into the shared palette rather than their display name', () => {
  const first = participantStyle('Muse', { id: 'unknown-a', category: 'external' });
  assert.deepEqual(first, participantStyle('New display name', { id: 'unknown-a', category: 'external' }));
  assert.notDeepEqual(first, participantStyle('Muse', { id: 'unknown-b', category: 'external' }));
  assert.match(
    String((first as Record<string, unknown>)['--participant-accent']),
    /var\(--participant-(violet|amber|blue|teal|slate|rose)\)/,
  );
});

test('pending delegated exchanges use device or external target identity before any role preset', () => {
  const stamp = '2026-10-11T08:00:00Z';
  const parent: Workflow = {
    id: 'parent',
    conversationId: 'a',
    projectId: 'project',
    userMessageId: 'user-parent',
    input: { content: 'Synthetic task', mode: 'chat', permissionMode: 'read-only', executionPolicy: 'cli-first' },
    status: 'running',
    phase: 'execute',
    plan: [],
    runIds: [],
    memoryRevision: 0,
    memoryExcerpt: '',
    createdAt: stamp,
    updatedAt: stamp,
  };
  for (const [target, hue] of [
    [{ deviceId: 'device-a' }, 'slate'],
    [{ externalAgentId: 'muse' as const }, 'violet'],
  ] as const) {
    const child: Workflow = {
      ...parent,
      id: 'child',
      userMessageId: 'user-child',
      delegation: {
        parentId: parent.id,
        role: 'reviewer',
        requestId: 'request',
        agent: { label: 'Renamed target', presetId: 'reviewer', ...target },
      },
    };
    const h = uiHarness(workspaceCode);
    const tree = h.render('ConversationHistory', {
      messages: [parent, child].map((workflow) => ({
        id: workflow.userMessageId,
        workflowId: workflow.id,
        conversationId: workflow.conversationId,
        role: 'user',
        content: workflow.input.content,
        createdAt: stamp,
      })),
      workflows: [parent, child],
      state: { runs: [], targets: [], runtimes: [], settings: {} },
      api: async () => ({}),
      notify() {},
      onInspect() {},
    });
    const exchange = findNode(tree, (node) => node.type?.name === 'ConversationExchange')!;
    assert.ok(exchange, 'pending delegation has an exchange header');
    assert.deepEqual(plain(participantStyle(exchange.props.names[1], exchange.props.identities[1])), {
      '--participant-accent': `var(--participant-${hue})`,
    });
    h.unmount();
  }
});

test('short replies reserve no expand slot and opened exchanges hide only the collapsed preview', () => {
  const html = renderToStaticMarkup(createElement(ParticipantBody, { children: 'Short turn' }));
  assert.match(html, /Short turn/);
  assert.doesNotMatch(html, /participant-expand-slot/);
  const css = readFileSync(new URL('../src/ui/ParticipantReply.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /participant-expand-slot|participant-body-content/);
  assert.match(css, /\.conversation-exchange\[open\] > summary \.exchange-preview\s*\{\s*display: none;/);
  assert.doesNotMatch(css, /border-left: [23]px solid var\(--participant-accent\)/);
});

test('known single and double mentions become chips; unknown names and email addresses stay intact', () => {
  const html = renderToStaticMarkup(
    createElement(MentionText, {
      text: '@@Muse 请看 @Grok Bot 的回答。 @Unknown a@Muse.test',
      names: ['Muse', 'Grok Bot'],
    }),
  );
  assert.equal((html.match(/class="participant-mention"/g) ?? []).length, 2);
  assert.match(html, /→ Muse/);
  assert.match(html, /→ Grok Bot/);
  assert.match(html, /@Unknown a@Muse.test/);
  assert.deepEqual(participantStyle('Muse'), participantStyle('Muse · Account'));
});

test('long participant replies render every paragraph without an expand control', () => {
  const paragraphs = Array.from({ length: 30 }, (_, index) => 'Reply paragraph ' + (index + 1));
  const html = renderToStaticMarkup(
    createElement(ParticipantBody, {
      children: createElement(MentionText, { text: paragraphs.join('\n\n'), names: [] }),
    }),
  );
  assert.equal((html.match(/<p>/g) ?? []).length, 30);
  for (const paragraph of paragraphs) assert.ok(html.includes(paragraph));
  assert.doesNotMatch(html, /participant-body-content|participant-expand-slot|展开全部|收起|<button/);
});

test('explicit peer exchanges group by pair, stay collapsed and preserve every turn and addressee', () => {
  const lines = Array.from({ length: 4 }, (_, i) => ({
    id: `turn-${i}`,
    at: `2026-10-11T08:0${i}:00Z`,
    from: i % 2 ? 'Muse' : 'Grok Bot',
    to: i % 2 ? 'Grok Bot' : 'Muse',
    text: `Turn ${i}`,
  }));
  const html = renderToStaticMarkup(
    createElement(ConversationHistory, {
      messages: [],
      workflows: [],
      peerLines: lines,
      state: { runs: [], targets: [], settings: {} } as unknown as AppState,
      api: async <T>() => ({}) as T,
      notify() {},
      onInspect() {},
    }),
  );
  // Names and what was said are shown as written; the turn count stays interface text.
  assert.match(html, /<span translate="no">Grok Bot ↔ Muse<\/span> · 4 轮/);
  assert.match(html, /对话串/);
  assert.match(html, /exchange-preview" translate="no">Turn 3/);
  assert.equal((html.match(/class="exchange-turn"/g) ?? []).length, 4);
  assert.match(html, /participant-addressee" translate="no">→ Muse/);
  assert.doesNotMatch(html, /<details[^>]* open/);
  // Native details/summary exposes all children on expansion, with no extra behaviour or fetch.
  const element = ConversationExchange({
    names: ['A', 'B'],
    count: 2,
    at: lines[0]!.at,
    preview: 'last',
    children: 'turn content',
  });
  assert.equal(element.type, 'details');
  assert.equal(element.props.children[0].type, 'summary');
  assert.equal(element.props.children[1].props.children, 'turn content');
});

test('an old reply keeps its name and text in every saved status, with no way to act on it', () => {
  for (const status of ['queued', 'working', 'done', 'failed', 'needs-user'] as const)
    for (const [agentId, name] of [
      ['muse', 'Muse'],
      ['grok-bot', 'Grok Bot'],
      ['dot', 'dot'],
    ]) {
      const saved = {
        ...reply({ agentId: agentId!, name: name!, status, untrusted: true }),
        content: 'OLD_REPLY_TEXT',
      };
      // Fields an older PugPort saved for its buttons and its own notices.
      Object.assign(saved.externalAgent!, {
        handoff: true,
        awaitingReply: true,
        note: 'x',
        request: 'y',
        trackerId: 'z',
      });
      const html = history(saved);
      assert.match(html, /OLD_REPLY_TEXT/);
      assert.ok(html.includes(`<strong translate="no">${name}</strong>`));
      assert.match(html, /participant-kind">历史消息/);
      assert.match(html, /第三方回复，只作参考/);
      assert.equal(html.includes('已从 PugPort 移除'), status !== 'done');
      const panel = renderToStaticMarkup(createElement(ExternalReplyPanel, { message: saved }));
      assert.doesNotMatch(panel, /<(?:button|a|input|textarea|form)\b/);
      assert.doesNotMatch(html, /重试|交给它|粘贴回复|停止跟随|设置例程/);
    }
  assert.equal(renderToStaticMarkup(createElement(ExternalReplyPanel, { message: reply(undefined) })), '');
});

test('an old Codex Cloud reply renders its history label and saved diff without actions', () => {
  const message = reply({
    agentId: 'codex-cloud',
    name: 'Codex Cloud',
    status: 'done',
    task: { diff: 'diff --git a/a b/a\n+hello', files: 1, added: 1, removed: 0 },
  });
  assert.equal(participantKind(message), '历史消息');
  const html = history(message);
  assert.match(html, /<strong translate="no">Codex Cloud<\/strong>/);
  assert.match(html, /\+hello/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(ExternalReplyPanel, { message })), /<button/);
});
