import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MemoryStore } from '../src/store.mjs';

const dir = mkdtempSync(join(tmpdir(), 'pi-user-memory-'));
process.env.PI_USER_MEMORY_DIR = dir;
const { default: extension } = await import('../index.ts');

function harness(opts = {}) {
  const {
    modelUrl = 'http://127.0.0.1:1234/v1',
    response = null,
    sessionId = 'demo-session',
    entryId = 'entry-1',
    content = 'I prefer light-colored minimalist interiors and dislike carpets.',
    hasUI = true,
  } = opts;
  const callbacks = new Map();
  const commands = new Map();
  const notifications = [];
  const editorCalls = [];
  const calls = [];
  const findCalls = [];
  const pi = {
    on(event, handler) { callbacks.set(event, handler); },
    registerCommand(name, command) { commands.set(name, command); },
  };
  const branch = [{type: 'message', id: entryId, message: {role: 'user', content}}];
  const model = 'model' in opts ? opts.model : { provider: 'local', id: 'example-model', baseUrl: modelUrl };
  const ctx = {
    hasUI,
    ui: {
      notify(message) { notifications.push(message); },
      async confirm() { return true; },
      async editor(title, value) { editorCalls.push({ title, value }); return value; },
    },
    model,
    modelRegistry: {
      find(provider, id) { findCalls.push([provider, id]); return model; },
      async complete(_model, prompt) {
        calls.push(prompt);
        return { stopReason: 'stop', content: [{type: 'text', text: response || JSON.stringify({ operations: [{
          action: 'upsert', category: 'preferences', key: 'interior_style', value: 'Prefers light minimalist interiors without carpeting',
          confidence: 0.95, importance: 'high', sensitive: false, source_entry: entryId,
        }]})}] };
      },
    },
    sessionManager: { getSessionId() { return sessionId; }, getBranch() { return branch; } },
  };
  extension(pi);
  return { callbacks, commands, notifications, editorCalls, calls, findCalls, ctx, branch };
}

const invoke = (h, event, ...args) => h.callbacks.get(event)(...args);
const command = (h, text) => h.commands.get('user-memory').handler(text, h.ctx);

test('extracts user fact in one session, injects it in a new session, and avoids duplicates', async () => {
  const h = harness();
  await invoke(h, 'agent_settled', { aborted: false }, h.ctx);
  assert.equal(h.calls.length, 1);
  assert.match(JSON.stringify(h.calls[0]), /minimalist interiors/);
  const memory = new MemoryStore(join(dir, 'memory.sqlite'));
  assert.equal(memory.count(), 1);
  assert.equal(statSync(join(dir, 'memory.sqlite')).mode & 0o777, 0o600);
  memory.close();
  await invoke(h, 'agent_settled', { aborted: false }, h.ctx);
  assert.equal(h.calls.length, 1, 'seen entries should not be repeatedly extracted');
  const fresh = harness();
  const event = { messageType: 'user', prompt: 'How should I furnish my new apartment?', systemPromptOptions: { sections: {} } };
  invoke(fresh, 'before_agent_start', event, fresh.ctx);
  assert.match(event.systemPromptOptions.sections.pi_user_memory, /light minimalist interiors/);
  await invoke(h, 'session_shutdown');
  await invoke(fresh, 'session_shutdown');
});

test('pause/resume and forget work through commands; no raw transcript included in export', async () => {
  const h = harness();
  await command(h, 'pause');
  const event = { messageType: 'user', prompt: 'furniture', systemPromptOptions: {sections:{}}};
  invoke(h, 'before_agent_start', event, h.ctx);
  assert.equal(event.systemPromptOptions.sections.pi_user_memory, undefined);
  await command(h, 'resume');
  await command(h, 'forget preferences/interior_style');
  const memory = new MemoryStore(join(dir, 'memory.sqlite'));
  assert.equal(memory.count(), 0);
  memory.close();
  await command(h, 'export');
  const exportedPath = h.notifications.find((n) => n.startsWith('Memory exported: '))?.split('Memory exported: ')[1];
  assert.ok(exportedPath && existsSync(exportedPath));
  assert.equal(statSync(exportedPath).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(exportedPath, 'utf8')).facts.length, 0);
  await invoke(h, 'session_shutdown');
});

test('does not transmit user messages when localOnly blocks a remote model', async () => {
  const h = harness({modelUrl: 'https://api.example.com/v1'});
  await invoke(h, 'agent_settled', {aborted: false}, h.ctx);
  assert.equal(h.calls.length, 0);
  await invoke(h, 'session_shutdown');
});

test('malformed localOnly values and array config fail closed while explicit false allows remote extraction', async () => {
  const config = join(dir, 'config.json');
  const blockedPayloads = [
    ...[null, 0, '', 'false', {}, []].map((localOnly) => ({ localOnly })),
    [],
  ];
  try {
    for (const [i, payload] of blockedPayloads.entries()) {
      writeFileSync(config, JSON.stringify(payload));
      const h = harness({
        modelUrl: 'https://api.example.com/v1',
        sessionId: `remote-blocked-session-${i}`,
        entryId: `remote-blocked-entry-${i}`,
      });
      try {
        await invoke(h, 'agent_settled', { aborted: false }, h.ctx);
        assert.equal(h.calls.length, 0, JSON.stringify(payload));
      } finally { await invoke(h, 'session_shutdown'); }
    }

    writeFileSync(config, JSON.stringify({ localOnly: false }));
    const allowed = harness({
      modelUrl: 'https://api.example.com/v1',
      sessionId: 'remote-allowed-session',
      entryId: 'remote-allowed-entry',
    });
    try {
      await invoke(allowed, 'agent_settled', { aborted: false }, allowed.ctx);
      assert.equal(allowed.calls.length, 1, 'explicit localOnly: false should allow remote extraction');
    } finally { await invoke(allowed, 'session_shutdown'); }
  } finally { rmSync(config, { force: true }); }
});

test('malformed truthy allowSensitive values block sensitive facts while explicit true allows non-credential ones', async () => {
  const config = join(dir, 'config.json');
  const sensitiveResponse = (entryId, key) => JSON.stringify({
    operations: [{
      action: 'upsert',
      category: 'identity',
      key,
      value: 'Has a severe peanut allergy',
      confidence: 0.95,
      importance: 'high',
      sensitive: true,
      source_entry: entryId,
    }],
  });
  try {
    for (const [i, allowSensitive] of ['true', 1, {}].entries()) {
      const entryId = `sensitive-blocked-entry-${i}`;
      const key = `peanut_allergy_blocked_${i}`;
      writeFileSync(config, JSON.stringify({ allowSensitive }));
      const h = harness({
        sessionId: `sensitive-blocked-session-${i}`,
        entryId,
        content: 'Please remember I have a severe peanut allergy.',
        response: sensitiveResponse(entryId, key),
      });
      try {
        await invoke(h, 'agent_settled', { aborted: false }, h.ctx);
        assert.equal(h.calls.length, 1, `extraction should run for ${JSON.stringify(allowSensitive)}`);
      } finally { await invoke(h, 'session_shutdown'); }
      const memory = new MemoryStore(join(dir, 'memory.sqlite'));
      try {
        assert.equal(memory.facts().some((f) => f.key === key), false, JSON.stringify(allowSensitive));
      } finally { memory.close(); }
    }

    const entryId = 'sensitive-allowed-entry';
    const key = 'peanut_allergy_allowed';
    writeFileSync(config, JSON.stringify({ allowSensitive: true }));
    const allowed = harness({
      sessionId: 'sensitive-allowed-session',
      entryId,
      content: 'Please remember I have a severe peanut allergy.',
      response: sensitiveResponse(entryId, key),
    });
    try {
      await invoke(allowed, 'agent_settled', { aborted: false }, allowed.ctx);
      assert.equal(allowed.calls.length, 1);
    } finally { await invoke(allowed, 'session_shutdown'); }
    const memory = new MemoryStore(join(dir, 'memory.sqlite'));
    try {
      const stored = memory.facts().find((f) => f.key === key);
      assert.ok(stored, 'explicit allowSensitive: true should allow non-credential sensitive fact');
      assert.equal(stored.value, 'Has a severe peanut allergy');
    } finally { memory.close(); }
  } finally { rmSync(config, { force: true }); }
});

test('status reports current Pi model, configured model, and invalid memoryModel config', async () => {
  const configPath = join(dir, 'config.json');
  try {
    rmSync(configPath, { force: true });

    // Default memoryModel: null with ctx.model present
    const withModel = harness();
    await command(withModel, 'status');
    assert.doesNotMatch(withModel.notifications[0], /undefined\/undefined/);
    assert.match(withModel.notifications[0], /model: current Pi model \(local\/example-model\)/);
    await invoke(withModel, 'session_shutdown');

    // Default memoryModel: null with ctx.model: undefined
    const withoutModel = harness({ model: undefined });
    await command(withoutModel, 'status');
    assert.doesNotMatch(withoutModel.notifications[0], /undefined\/undefined/);
    assert.match(withoutModel.notifications[0], /model: current Pi model \(none\)/);
    await invoke(withoutModel, 'session_shutdown');

    // Valid memoryModel config
    writeFileSync(configPath, JSON.stringify({ memoryModel: { provider: 'ollama', id: 'qwen2.5' } }));
    const configured = harness();
    await command(configured, 'status');
    assert.match(configured.notifications[0], /model: ollama\/qwen2\.5/);
    await invoke(configured, 'session_shutdown');

    // Malformed non-null memoryModel configs: status reports invalid config and agent_settled fails closed
    for (const [idx, malformed] of [{}, { provider: 'ollama' }].entries()) {
      writeFileSync(configPath, JSON.stringify({ memoryModel: malformed }));
      const h = harness({ sessionId: `malformed-session-${idx}` });
      await command(h, 'status');
      assert.match(h.notifications[0], /model: invalid memoryModel config/);
      await invoke(h, 'agent_settled', { aborted: false }, h.ctx);
      assert.equal(h.findCalls.length, 0);
      assert.equal(h.calls.length, 0);
      assert.ok(h.notifications.some((n) => n.includes('model unavailable')));
      await invoke(h, 'session_shutdown');
    }
  } finally {
    rmSync(configPath, { force: true });
  }
});

test('user-memory search validates empty args, handles no matches, and works while paused without LLM calls', async () => {
  const memory = new MemoryStore(join(dir, 'memory.sqlite'));
  try {
    memory.clear();
    memory.apply([
      { action: 'upsert', category: 'preferences', key: 'search_pet', value: 'Likes tabby cats', confidence: 0.95 },
      { action: 'upsert', category: 'projects', key: 'search_cat_app', value: 'Builds a photo organizer', confidence: 0.9 },
      { action: 'upsert', category: 'goals', key: 'search_marathon', value: 'Run a half marathon', confidence: 0.9 },
    ], { sessionId: 'search-seed', entryId: 'seed-1' });
  } finally {
    memory.close();
  }

  const h = harness();
  try {
    // Empty and whitespace-only search arguments notify usage
    await command(h, 'search');
    assert.equal(h.notifications.at(-1), 'Usage: /user-memory search <key, category or phrase>');
    await command(h, 'search   ');
    assert.equal(h.notifications.at(-1), 'Usage: /user-memory search <key, category or phrase>');

    // No-match query notifies cleanly
    await command(h, 'search definitely-not-present-xyz');
    assert.equal(h.notifications.at(-1), 'No matching saved memories.');

    // Search while paused returns matching facts with clean header and zero LLM calls
    await command(h, 'pause');
    h.notifications.length = 0;
    await command(h, 'search cat');
    assert.equal(h.notifications.length, 1);
    assert.equal(h.editorCalls.length, 0);
    assert.match(h.notifications[0], /^User memory search: 2 match\(es\)\n/);
    assert.doesNotMatch(h.notifications[0], /showing /);
    assert.match(h.notifications[0], /\[preferences\/search_pet\] Likes tabby cats/);
    assert.match(h.notifications[0], /\[projects\/search_cat_app\] Builds a photo organizer/);
    assert.doesNotMatch(h.notifications[0], /search_marathon/);
    assert.equal(h.calls.length, 0);
  } finally {
    await command(h, 'resume');
    await invoke(h, 'session_shutdown');
    const cleanup = new MemoryStore(join(dir, 'memory.sqlite'));
    try { cleanup.clear(); } finally { cleanup.close(); }
  }
});

test('user-memory search opens editor over 3500 chars with UI, truncates without UI, and shows capped count', async () => {
  const memory = new MemoryStore(join(dir, 'memory.sqlite'));
  try {
    memory.clear();
    const batch = [];
    for (let i = 0; i < 125; i++) {
      batch.push({
        action: 'upsert',
        category: 'other',
        key: `bulk_search_item_${i}`,
        value: `Bulk search marker entry ${i} ${'x'.repeat(40)}`,
        confidence: 0.9,
      });
    }
    for (let i = 0; i < batch.length; i += 25) {
      memory.apply(batch.slice(i, i + 25), { sessionId: 'bulk-seed', entryId: `bulk-${i}` });
    }
  } finally {
    memory.close();
  }

  const withUI = harness({ hasUI: true });
  const withoutUI = harness({ hasUI: false });
  try {
    await command(withUI, 'search bulk search marker');
    assert.equal(withUI.calls.length, 0);
    assert.equal(withUI.notifications.length, 0);
    assert.equal(withUI.editorCalls.length, 1);
    assert.equal(
      withUI.editorCalls[0].title,
      'User memory search: 125 match(es); showing 120 (read-only preview)',
    );
    assert.ok(withUI.editorCalls[0].value.length > 3500);
    assert.equal(withUI.editorCalls[0].value.split('\n').length, 120);

    await command(withoutUI, 'search bulk search marker');
    assert.equal(withoutUI.calls.length, 0);
    assert.equal(withoutUI.editorCalls.length, 0);
    assert.equal(withoutUI.notifications.length, 1);
    assert.match(withoutUI.notifications[0], /^User memory search: 125 match\(es\); showing 120\n/);
    assert.ok(withoutUI.notifications[0].endsWith('\n[Output truncated]'));
  } finally {
    await invoke(withUI, 'session_shutdown');
    await invoke(withoutUI, 'session_shutdown');
    const cleanup = new MemoryStore(join(dir, 'memory.sqlite'));
    try { cleanup.clear(); } finally { cleanup.close(); }
  }
});

test.after(() => { rmSync(dir, { recursive: true, force: true }); });
