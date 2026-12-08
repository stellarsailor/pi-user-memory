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
  await invoke(fresh, 'before_agent_start', event, fresh.ctx);
  assert.match(event.systemPromptOptions.sections.pi_user_memory, /light minimalist interiors/);
  await invoke(h, 'session_shutdown');
  await invoke(fresh, 'session_shutdown');
});

test('pause/resume and forget work through commands; no raw transcript included in export', async () => {
  const h = harness({
    sessionId: 'cmd-lifecycle-session',
    entryId: 'cmd-lifecycle-entry',
    content: 'I strongly prefer linen curtains in the living room.',
    response: JSON.stringify({
      operations: [{
        action: 'upsert',
        category: 'preferences',
        key: 'curtain_fabric',
        value: 'Prefers linen curtains in the living room',
        confidence: 0.95,
        importance: 'high',
        sensitive: false,
        source_entry: 'cmd-lifecycle-entry',
      }],
    }),
  });
  try {
    await invoke(h, 'agent_settled', { aborted: false }, h.ctx);
    assert.equal(h.calls.length, 1);

    await command(h, 'pause');
    const pausedEvent = { messageType: 'user', prompt: 'curtains', systemPromptOptions: { sections: {} } };
    await invoke(h, 'before_agent_start', pausedEvent, h.ctx);
    assert.equal(pausedEvent.systemPromptOptions.sections.pi_user_memory, undefined);

    await command(h, 'resume');
    const resumedEvent = { messageType: 'user', prompt: 'curtains', systemPromptOptions: { sections: {} } };
    await invoke(h, 'before_agent_start', resumedEvent, h.ctx);
    assert.match(resumedEvent.systemPromptOptions.sections.pi_user_memory, /linen curtains/);

    await command(h, 'forget preferences/curtain_fabric');
    const memory = new MemoryStore(join(dir, 'memory.sqlite'));
    try {
      assert.equal(memory.findMatches('preferences/curtain_fabric').length, 0);
    } finally { memory.close(); }

    await command(h, 'export');
    const exportedPath = h.notifications.find((n) => n.startsWith('Memory exported: '))?.split('Memory exported: ')[1];
    assert.ok(exportedPath && existsSync(exportedPath));
    assert.equal(statSync(exportedPath).mode & 0o777, 0o600);
    const exportedText = readFileSync(exportedPath, 'utf8');
    assert.equal(exportedText.includes('I strongly prefer linen curtains'), false);
    assert.equal(JSON.parse(exportedText).facts.some((f) => f.key === 'curtain_fabric'), false);
  } finally {
    await command(h, 'resume');
    await invoke(h, 'session_shutdown');
  }
});

test('does not transmit user messages when localOnly blocks a remote or non-HTTP model', async () => {
  const remote = harness({
    modelUrl: 'https://api.example.com/v1',
    sessionId: 'remote-default-blocked-session',
    entryId: 'remote-default-blocked-entry',
  });
  try {
    await invoke(remote, 'agent_settled', { aborted: false }, remote.ctx);
    assert.equal(remote.calls.length, 0);
  } finally {
    await invoke(remote, 'session_shutdown');
  }

  const nonHttp = harness({
    modelUrl: 'file://localhost/v1',
    sessionId: 'nonhttp-local-blocked-session',
    entryId: 'nonhttp-local-blocked-entry',
  });
  try {
    await invoke(nonHttp, 'agent_settled', { aborted: false }, nonHttp.ctx);
    assert.equal(nonHttp.calls.length, 0);
  } finally {
    await invoke(nonHttp, 'session_shutdown');
  }

  // Malformed falsy enabled values must not silently disable memory; only explicit false does.
  const configPath = join(dir, 'config.json');
  try {
    writeFileSync(configPath, JSON.stringify({ enabled: 0 }));
    const stillEnabled = harness({
      sessionId: 'enabled-coercion-on-session',
      entryId: 'enabled-coercion-on-entry',
    });
    try {
      await command(stillEnabled, 'status');
      assert.match(stillEnabled.notifications[0], /User memory: ON/);
    } finally { await invoke(stillEnabled, 'session_shutdown'); }

    writeFileSync(configPath, JSON.stringify({ enabled: false }));
    const disabled = harness({
      sessionId: 'enabled-coercion-off-session',
      entryId: 'enabled-coercion-off-entry',
    });
    try {
      await command(disabled, 'status');
      assert.match(disabled.notifications[0], /User memory: OFF/);
      await invoke(disabled, 'agent_settled', { aborted: false }, disabled.ctx);
      assert.equal(disabled.calls.length, 0);
    } finally { await invoke(disabled, 'session_shutdown'); }
  } finally {
    rmSync(configPath, { force: true });
  }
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

test('sources command, includeSourcesInContext fail-closed/opt-in, index command, and zero-vector/secret recall skips', async () => {
  const configPath = join(dir, 'config.json');
  const origFetch = globalThis.fetch;
  const fetchBodies = [];
  globalThis.fetch = async (_url, req) => {
    const body = JSON.parse(req.body);
    fetchBodies.push(body);
    return {
      ok: true,
      json: async () => ({
        data: body.input.map((_t, index) => ({ index, embedding: [1, 0] })),
      }),
    };
  };
  try {
    // Seed one fact directly via store (no vectors yet).
    const seed = new MemoryStore(join(dir, 'memory.sqlite'));
    try {
      seed.apply([{
        action: 'upsert',
        category: 'projects',
        key: 'studio_theme',
        value: 'Prefers warm natural oak finishes',
        confidence: 0.95,
      }], { sessionId: 'sess-src-1', entryId: 'entry-src-1' });
    } finally { seed.close(); }

    // Embeddings disabled: /user-memory index warns, malformed includeSourcesInContext fails closed.
    writeFileSync(configPath, JSON.stringify({ includeSourcesInContext: 'true' }));
    const hDisabled = harness();
    try {
      await command(hDisabled, 'index');
      assert.ok(hDisabled.notifications.some((n) => n.includes('Enable embeddings')));

      await command(hDisabled, 'sources projects/studio_theme');
      const srcNotice = hDisabled.notifications.find((n) => n.includes('[projects/studio_theme]'));
      assert.ok(srcNotice);
      assert.match(srcNotice, /Current source: session="sess-src-1", entry="entry-src-1"/);
      assert.match(srcNotice, /source pointers, not verified transcript quotations/);

      const evMalformed = { messageType: 'user', prompt: 'woodworking', systemPromptOptions: { sections: {} } };
      await invoke(hDisabled, 'before_agent_start', evMalformed, hDisabled.ctx);
      assert.match(evMalformed.systemPromptOptions.sections.pi_user_memory, /warm natural oak/);
      assert.doesNotMatch(evMalformed.systemPromptOptions.sections.pi_user_memory, /source: session=/);
    } finally { await invoke(hDisabled, 'session_shutdown'); }

    // Enable embeddings and explicit includeSourcesInContext: true.
    writeFileSync(configPath, JSON.stringify({
      includeSourcesInContext: true,
      embeddings: { enabled: true, baseUrl: 'http://127.0.0.1:11434/v1', model: 'ext-embed' },
    }));
    const h = harness();
    try {
      // No vectors for ext-embed yet -> skip embedding HTTP call.
      const evNoVec = { messageType: 'user', prompt: 'woodworking', systemPromptOptions: { sections: {} } };
      await invoke(h, 'before_agent_start', evNoVec, h.ctx);
      assert.equal(fetchBodies.length, 0, 'should skip embedding HTTP call when no vectors exist');
      assert.match(evNoVec.systemPromptOptions.sections.pi_user_memory, /source: session="sess-src-1", entry="entry-src-1"/);

      // Index pending facts via /user-memory index.
      await command(h, 'index');
      assert.equal(fetchBodies.length, 1);
      assert.ok(h.notifications.some((n) => /Indexed \d+ memory vectors/.test(n)));

      // Prompt containing a secret (sk-...) must skip embedding HTTP call.
      const evSecret = {
        messageType: 'user',
        prompt: 'Rotate key sk-proj-1234567890abcdef right now',
        systemPromptOptions: { sections: {} },
      };
      await invoke(h, 'before_agent_start', evSecret, h.ctx);
      assert.equal(fetchBodies.length, 1, 'should skip embedding HTTP call when prompt contains a secret');

      // Benign prompt with vectors present performs semantic recall.
      const evClean = { messageType: 'user', prompt: 'interior wood finishes', systemPromptOptions: { sections: {} } };
      await invoke(h, 'before_agent_start', evClean, h.ctx);
      assert.equal(fetchBodies.length, 2, 'should query embeddings when vectors exist and prompt is clean');
    } finally { await invoke(h, 'session_shutdown'); }
  } finally {
    globalThis.fetch = origFetch;
    rmSync(configPath, { force: true });
  }
});

test('session_shutdown during in-flight recall and indexing completes cleanly without database-not-open errors', async () => {
  const configPath = join(dir, 'config.json');
  const origFetch = globalThis.fetch;
  try {
    writeFileSync(configPath, JSON.stringify({
      embeddings: { enabled: true, baseUrl: 'http://127.0.0.1:11434/v1', model: 'shutdown-embed' },
    }));

    // Ensure a fact and vector exist for shutdown-embed so recall triggers fetch.
    const seed = new MemoryStore(join(dir, 'memory.sqlite'));
    try {
      seed.apply([{
        action: 'upsert',
        category: 'workflows',
        key: 'shutdown_recall_fact',
        value: 'Runs tests before committing',
        confidence: 0.95,
      }], { sessionId: 'sess-sd-1', entryId: 'entry-sd-1' });
      const fact = seed.facts().find((f) => f.key === 'shutdown_recall_fact');
      assert.ok(fact);
      seed.saveVector(fact.id, fact.value, 'shutdown-embed', [1, 0]);
    } finally { seed.close(); }

    // 1. Shutdown while before_agent_start semantic recall is in-flight.
    let resolveRecallFetch;
    let recallFetchStarted;
    const recallStartedPromise = new Promise((r) => { recallFetchStarted = r; });
    globalThis.fetch = async () => {
      recallFetchStarted();
      return new Promise((resolve) => {
        resolveRecallFetch = () => resolve({
          ok: true,
          json: async () => ({ data: [{ index: 0, embedding: [1, 0] }] }),
        });
      });
    };
    const hRecall = harness();
    const ev = { messageType: 'user', prompt: 'git workflow tips', systemPromptOptions: { sections: {} } };
    const recallPromise = invoke(hRecall, 'before_agent_start', ev, hRecall.ctx);
    await recallStartedPromise;
    await invoke(hRecall, 'session_shutdown');
    resolveRecallFetch();
    await recallPromise;
    assert.equal(ev.systemPromptOptions.sections.pi_user_memory, undefined);

    // 2. Shutdown while /user-memory index is in-flight (and verify concurrent index call skips).
    const seed2 = new MemoryStore(join(dir, 'memory.sqlite'));
    try {
      seed2.apply([{
        action: 'upsert',
        category: 'workflows',
        key: 'shutdown_index_fact',
        value: 'Uses descriptive commit messages',
        confidence: 0.95,
      }], { sessionId: 'sess-sd-2', entryId: 'entry-sd-2' });
    } finally { seed2.close(); }

    let resolveIndexFetch;
    let indexFetchStarted;
    let indexFetchCount = 0;
    const indexStartedPromise = new Promise((r) => { indexFetchStarted = r; });
    globalThis.fetch = async (_url, req) => {
      indexFetchCount++;
      const body = JSON.parse(req.body);
      indexFetchStarted();
      return new Promise((resolve) => {
        resolveIndexFetch = () => resolve({
          ok: true,
          json: async () => ({
            data: body.input.map((_t, index) => ({ index, embedding: [0, 1] })),
          }),
        });
      });
    };
    const hIndex = harness();
    const indexPromise = command(hIndex, 'index');
    await indexStartedPromise;
    await command(hIndex, 'index');
    assert.equal(indexFetchCount, 1, 'concurrent /user-memory index should not double-index');
    assert.ok(hIndex.notifications.some((n) => n.includes('already running')));
    await invoke(hIndex, 'session_shutdown');
    resolveIndexFetch();
    await indexPromise;

    // 3. Shutdown while agent_settled indexing is in-flight.
    let resolveSettledFetch;
    let settledFetchStarted;
    const settledStartedPromise = new Promise((r) => { settledFetchStarted = r; });
    globalThis.fetch = async (_url, req) => {
      const body = JSON.parse(req.body);
      settledFetchStarted();
      return new Promise((resolve) => {
        resolveSettledFetch = () => resolve({
          ok: true,
          json: async () => ({
            data: body.input.map((_t, index) => ({ index, embedding: [0.5, 0.5] })),
          }),
        });
      });
    };
    const hSettled = harness({
      sessionId: 'sess-sd-3',
      entryId: 'entry-sd-3',
      content: 'I prefer concise changelogs.',
      response: JSON.stringify({
        operations: [{
          action: 'upsert',
          category: 'workflows',
          key: 'shutdown_settled_fact',
          value: 'Prefers concise changelogs',
          confidence: 0.95,
          importance: 'normal',
          sensitive: false,
          source_entry: 'entry-sd-3',
        }],
      }),
    });
    const settledPromise = invoke(hSettled, 'agent_settled', { aborted: false }, hSettled.ctx);
    await settledStartedPromise;
    await invoke(hSettled, 'session_shutdown');
    resolveSettledFetch();
    await settledPromise;
    assert.equal(hSettled.notifications.some((n) => n.includes('database is not open')), false);
  } finally {
    globalThis.fetch = origFetch;
    rmSync(configPath, { force: true });
  }
});

test('/user-memory forget confirms with full unbounded match count and forgets rows older than 3,000 facts', async () => {
  const dbPath = join(dir, 'memory.sqlite');
  const seed = new MemoryStore(dbPath);
  let beforeCount;
  try {
    const insert = seed.db.prepare(
      'INSERT INTO facts(id,category,fact_key,value,confidence,updated_at,source_session,source_entry) VALUES(?,?,?,?,?,?,?,?)'
    );
    seed.db.exec('BEGIN');
    for (let i = 0; i < 3040; i++) {
      const value = ((i >= 0 && i < 20) || (i >= 3020 && i < 3040))
        ? `extension-unbounded-forget-target ${i}`
        : `filler fact ${i}`;
      insert.run(`ext-bulk-${i}`, 'other', `ext_fact_${i}`, value, 0.9, new Date(i).toISOString(), 's', 'e');
    }
    seed.db.exec('COMMIT');
    beforeCount = seed.count();
    assert.equal(seed.facts().some((f) => f.key === 'ext_fact_0'), false);
    assert.equal(seed.facts().some((f) => f.key === 'ext_fact_3039'), true);
  } finally {
    seed.close();
  }

  const confirms = [];
  const h = harness();
  h.ctx.ui.confirm = async (title, message) => {
    confirms.push({ title, message });
    return true;
  };
  try {
    await command(h, 'forget extension-unbounded-forget-target');
    assert.equal(confirms.length, 1);
    assert.equal(confirms[0].title, 'Forget memories?');
    assert.equal(confirms[0].message, 'Delete 40 matching facts?');
    assert.ok(h.notifications.some((n) => n === '40 fact(s) forgotten. Original Pi transcripts are NOT deleted.'));
  } finally {
    await invoke(h, 'session_shutdown');
  }

  const verify = new MemoryStore(dbPath);
  try {
    assert.equal(verify.count(), beforeCount - 40);
    assert.equal(verify.findMatches('extension-unbounded-forget-target').length, 0);
    assert.equal(verify.facts(null).some((f) => f.key === 'ext_fact_0'), false);
    assert.equal(verify.facts(null).some((f) => f.key === 'ext_fact_3039'), false);
    for (const i of [0, 19, 3020, 3039]) {
      assert.ok(verify.db.prepare('SELECT 1 FROM tombstones WHERE category=? AND fact_key=?').get('other', `ext_fact_${i}`));
    }
  } finally {
    verify.close();
  }
});

test('graceful error recovery in before_agent_start, agent_settled, and /user-memory command, plus mid-extraction pause check', async () => {
  const origGetSetting = MemoryStore.prototype.getSetting;
  const origContext = MemoryStore.prototype.context;
  const origCount = MemoryStore.prototype.count;
  const h = harness({
    sessionId: 'error-recovery-session',
    entryId: 'error-recovery-entry',
    content: 'I enjoy pour-over coffee.',
  });
  try {
    // Transient SQLite failure in before_agent_start skips injection instead of throwing.
    MemoryStore.prototype.context = function () {
      throw new Error('SQLITE_BUSY: database is locked');
    };
    const ev1 = { messageType: 'user', prompt: 'coffee', systemPromptOptions: { sections: {} } };
    await assert.doesNotReject(() => invoke(h, 'before_agent_start', ev1, h.ctx));
    assert.equal(ev1.systemPromptOptions.sections.pi_user_memory, undefined);
    MemoryStore.prototype.context = origContext;

    // Transient SQLite failure in getSetting degrades cleanly in both before_agent_start and agent_settled.
    MemoryStore.prototype.getSetting = function () {
      throw new Error('SQLITE_BUSY: database is locked');
    };
    const ev2 = { messageType: 'user', prompt: 'coffee', systemPromptOptions: { sections: {} } };
    await assert.doesNotReject(() => invoke(h, 'before_agent_start', ev2, h.ctx));
    assert.equal(ev2.systemPromptOptions.sections.pi_user_memory, undefined);

    await assert.doesNotReject(() => invoke(h, 'agent_settled', { aborted: false }, h.ctx));
    assert.ok(h.notifications.some((n) => n.includes('User memory extraction failed (will retry): SQLITE_BUSY')));
    MemoryStore.prototype.getSetting = origGetSetting;

    // Command handler catches unexpected store errors and notifies cleanly.
    MemoryStore.prototype.count = function () {
      throw new Error('disk I/O error');
    };
    await assert.doesNotReject(() => command(h, 'status'));
    assert.ok(h.notifications.some((n) => n.includes('User memory command failed: disk I/O error')));
    MemoryStore.prototype.count = origCount;

    // Pausing while modelRegistry.complete is in-flight prevents committing extracted facts.
    let resolveComplete;
    let completeStarted;
    const startedPromise = new Promise((r) => { completeStarted = r; });
    const hPause = harness({
      sessionId: 'mid-pause-session',
      entryId: 'mid-pause-entry',
      content: 'I prefer dark roasted beans.',
    });
    hPause.ctx.modelRegistry.complete = async () => {
      completeStarted();
      return new Promise((resolve) => {
        resolveComplete = () => resolve({
          stopReason: 'stop',
          content: [{
            type: 'text',
            text: JSON.stringify({
              operations: [{
                action: 'upsert',
                category: 'preferences',
                key: 'mid_pause_coffee',
                value: 'Prefers dark roasted beans',
                confidence: 0.95,
                importance: 'normal',
                sensitive: false,
                source_entry: 'mid-pause-entry',
              }],
            }),
          }],
        });
      });
    };
    try {
      const settledPromise = invoke(hPause, 'agent_settled', { aborted: false }, hPause.ctx);
      await startedPromise;
      await command(hPause, 'pause');
      resolveComplete();
      await settledPromise;

      const verify = new MemoryStore(join(dir, 'memory.sqlite'));
      try {
        assert.equal(verify.findMatches('preferences/mid_pause_coffee').length, 0);
        assert.equal(verify.isSeen('mid-pause-session', 'mid-pause-entry'), false);
      } finally { verify.close(); }
    } finally {
      await command(hPause, 'resume');
      await invoke(hPause, 'session_shutdown');
    }
  } finally {
    MemoryStore.prototype.getSetting = origGetSetting;
    MemoryStore.prototype.context = origContext;
    MemoryStore.prototype.count = origCount;
    await invoke(h, 'session_shutdown');
  }
});

test('/user-memory export writes unbounded >3,000 facts and avoids same-millisecond filename collisions', async () => {
  const dbPath = join(dir, 'memory.sqlite');
  const seed = new MemoryStore(dbPath);
  try {
    seed.clear();
    const insert = seed.db.prepare(
      'INSERT INTO facts(id,category,fact_key,value,confidence,updated_at,source_session,source_entry) VALUES(?,?,?,?,?,?,?,?)'
    );
    seed.db.exec('BEGIN');
    for (let i = 0; i < 3005; i++) {
      insert.run(`exp-${i}`, 'other', `export_fact_${i}`, `Export value ${i}`, 0.9, new Date(i).toISOString(), 's', 'e');
    }
    seed.db.exec('COMMIT');
  } finally { seed.close(); }

  const origNow = Date.now;
  const h = harness();
  try {
    Date.now = () => 1765000000000;
    await command(h, 'export');
    await command(h, 'export');

    const exportedPaths = h.notifications
      .filter((n) => n.startsWith('Memory exported: '))
      .map((n) => n.split('Memory exported: ')[1]);
    assert.equal(exportedPaths.length, 2, 'two same-millisecond exports should both succeed');
    assert.notEqual(exportedPaths[0], exportedPaths[1], 'same-millisecond export paths must be distinct');
    for (const p of exportedPaths) {
      assert.match(p, /user-memory-export-1765000000000-[0-9a-f]{8}\.json$/);
      assert.ok(existsSync(p));
      assert.equal(statSync(p).mode & 0o777, 0o600);
      const parsed = JSON.parse(readFileSync(p, 'utf8'));
      assert.equal(parsed.facts.length, 3005, 'export must not truncate at 3,000 facts');
    }
  } finally {
    Date.now = origNow;
    await invoke(h, 'session_shutdown');
    const cleanup = new MemoryStore(dbPath);
    try { cleanup.clear(); } finally { cleanup.close(); }
  }
});

test.after(() => { rmSync(dir, { recursive: true, force: true }); });
