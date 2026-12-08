import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MemoryStore, hasSensitiveContent } from '../src/store.mjs';
import { embeddingSettings, embedTexts, indexPendingFacts, queryEmbedding, createResilientRecall } from '../src/semantic.mjs';

const opts = {
  localOnly: true,
  embeddings: { enabled: true, baseUrl: 'http://127.0.0.1:11434/v1', model: 'test-embed' },
};
const source = { sessionId: 'session-abc', entryId: 'msg-123' };
const add = (db, key, value, session = source) => db.apply([
  { action: 'upsert', category: 'projects', key, value, confidence: 0.95 },
], session);

test('embeddings are opt-in, loopback-only by default, and reject redirects', async () => {
  assert.deepEqual(await embedTexts(['test'], {}), []);
  let sent = 0;
  const mock = async (url, req) => {
    sent++;
    assert.equal(url, 'http://127.0.0.1:11434/v1/embeddings');
    assert.equal(req.redirect, 'error');
    assert.equal(req.method, 'POST');
    assert.deepEqual(JSON.parse(req.body).input, ['hello']);
    return { ok: true, json: async () => ({ data: [{ index: 0, embedding: [1, 0] }] }) };
  };
  assert.deepEqual(await embedTexts(['hello'], opts, mock), [[1, 0]]);
  await assert.rejects(embedTexts(['secret'], {
    ...opts, embeddings: { ...opts.embeddings, baseUrl: 'https://example.com/v1' },
  }, mock), /localOnly/);
  assert.equal(sent, 1, 'private text must not reach an external endpoint');
  await assert.rejects(embedTexts(['hello'], opts, async () => ({
    ok: true, json: async () => ({ data: [{ index: 0, embedding: [NaN] }] }),
  })), /invalid vector/);
});

test('index pending facts, rank by cosine, invalidate on updates and forget', async () => {
  const db = new MemoryStore();
  add(db, 'ui_palette', 'Uses a sea-green interface');
  add(db, 'hosting', 'Deploys projects on a cloud platform');
  const facts = db.facts();
  const vectorsByText = (s) => s.includes('sea-green') ? [1, 0] : [0, 1];
  const fakeFetch = async (_url, req) => {
    const texts = JSON.parse(req.body).input;
    return { ok: true, json: async () => ({
      data: texts.map((t, index) => ({ index, embedding: vectorsByText(t) })),
    }) };
  };
  assert.equal(db.hasVectors('test-embed'), false);
  assert.equal(await indexPendingFacts(db, opts, 24, fakeFetch), 2);
  assert.equal(db.hasVectors('test-embed'), true);
  assert.equal(db.hasVectors('other-model'), false);
  const rawBlob = db.db.prepare('SELECT embedding FROM fact_vectors LIMIT 1').get().embedding;
  assert.ok(rawBlob instanceof Uint8Array, 'vectors should be stored as compact Float32 BLOBs');
  assert.equal(rawBlob.byteLength, 2 * 4);
  assert.equal(await indexPendingFacts(db, opts, 24, fakeFetch), 0);
  const query = await queryEmbedding('coastal atmosphere', opts,
    async () => ({ ok: true, json: async () => ({ data: [{ index: 0, embedding: [1, 0] }] }) }));
  const scores = db.semanticScores(query, 'test-embed');
  const ranked = db.context('coastal atmosphere', 2000, scores);
  assert.ok(ranked.indexOf('sea-green') < ranked.indexOf('cloud platform'),
    'semantic similarity should influence ranking even without exact word overlap');
  assert.doesNotMatch(ranked, /source: session=/, 'default memory context should remain compact');
  assert.match(db.context('coastal atmosphere', 2000, scores, {includeSources: true}),
    /source: session="session-abc", entry="msg-123"/);

  const color = facts.find((f) => f.key === 'ui_palette');
  assert.ok(db.sourceReferences('projects/ui_palette').evidence.length === 1);
  // Re-confirming an identical value should preserve the existing vector.
  add(db, 'ui_palette', 'Uses a sea-green interface', { sessionId: 'session-same', entryId: 'msg-same' });
  assert.equal(db.pendingVectors('test-embed').length, 0, 'unchanged fact value should keep its vector');
  assert.ok(db.semanticScores(query, 'test-embed').has(color.id));
  // Changing the value invalidates the old vector.
  add(db, 'ui_palette', 'Now uses navy blue', { sessionId: 'session-def', entryId: 'msg-456' });
  assert.ok(!db.semanticScores(query, 'test-embed').has(color.id), 'old vectors must be invalidated');
  assert.equal(db.saveVector(color.id, 'Uses a sea-green interface', 'test-embed', [1, 0]), false,
    'an in-flight embedding cannot overwrite a concurrently updated fact');
  assert.equal(db.pendingVectors('test-embed').length, 1);
  const refs = db.sourceReferences('projects/ui_palette');
  assert.equal(refs.fact.sourceEntry, 'msg-456');
  assert.equal(refs.evidence.length, 3, 'source history retains all message references');
  assert.ok(refs.evidence.some((e) => e.entryId === 'msg-123'));
  assert.equal(await indexPendingFacts(db, opts, 24, fakeFetch), 1);
  assert.equal(db.forget('projects/ui_palette'), 1);
  assert.equal(db.sourceReferences('projects/ui_palette'), null);
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM fact_vectors').get().n, 1,
    'forgotten fact vectors are cascade-deleted');
  db.close();
});

test('short recall timeout, temporary backoff and configuration-change recovery', async () => {
  let clock = 1000;
  let attempts = 0;
  let fail = true;
  const fakeFetch = async (_url, options) => {
    attempts++;
    if (fail) {
      return new Promise((_resolve, reject) => {
        // AbortSignal.timeout uses an unref timer: retain a live handle in this mocked
        // hung-request test so Node's test runner does not cancel the pending promise.
        const keepAlive = setTimeout(() => reject(new Error('mock server still hung')), 250);
        options.signal.addEventListener('abort', () => {
          clearTimeout(keepAlive);
          reject(options.signal.reason);
        }, { once: true });
      });
    }
    return { ok: true, json: async () => ({data: [{index: 0, embedding: [1, 0]}]}) };
  };
  const recall = createResilientRecall({
    fetchImpl: fakeFetch, now: () => clock, cooldownMs: 1000, recallTimeoutMs: 35,
  });
  assert.equal(await recall('ocean colors', opts), null, 'hung fetch should not block indefinitely');
  assert.equal(attempts, 1);
  fail = false;
  assert.equal(await recall('ocean colors', opts), null, 'failure should trigger temporary lexical fallback');
  assert.equal(attempts, 1, 'a prompt during cooldown should not request embeddings');
  clock = 2001;
  assert.deepEqual(await recall('ocean colors', opts), [1, 0], 'resume semantic ranking after backoff');
  assert.equal(attempts, 2);

  // A changed model should clear the previous endpoint's breaker immediately.
  fail = true;
  const changed = {...opts, embeddings: {...opts.embeddings, model: 'test-embed-2'}};
  assert.equal(await recall('ocean colors', changed), null);
  assert.equal(attempts, 3);
  fail = false;
  assert.deepEqual(await recall('ocean colors', opts), [1, 0]);
  assert.equal(attempts, 4);
});

test('endpoint canonicalization, remote opt-in and HTTP failures', async () => {
  const calls = [];
  const mock = async (url) => {
    calls.push(url);
    return {ok: true, json: async () => ({data: [{index: 0, embedding: [1, 0]}]})};
  };
  const a = {...opts, embeddings: {...opts.embeddings, baseUrl: 'http://localhost:11434/v1/embeddings?debug=1#frag'}};
  const b = {...opts, embeddings: {...opts.embeddings, baseUrl: 'http://localhost:11434/v1/?debug=1'}};
  await embedTexts(['hello'], a, mock);
  await embedTexts(['hello'], b, mock);
  assert.deepEqual(calls, ['http://localhost:11434/v1/embeddings','http://localhost:11434/v1/embeddings']);

  const remote = {...opts, localOnly: false, embeddings: {...opts.embeddings, baseUrl: 'https://api.example.com/v1'}};
  await embedTexts(['hello'], remote, mock);
  assert.equal(calls[2], 'https://api.example.com/v1/embeddings');
  await assert.rejects(embedTexts(['hello'], opts, async () => ({ok: false, status: 503})), /HTTP 503/);
});

test('rejects mismatched vector dimensions and excessively large responses', async () => {
  await assert.rejects(embedTexts(['first', 'second'], opts,
    async () => ({ok: true, json: async () => ({data: [
      {index:0, embedding:[1,0]}, {index:1, embedding:[0,1,0]},
    ]})})), /dimensions differ/);
  await assert.rejects(embedTexts(['single'], opts, async () => ({
    ok: true, json: async () => ({data: [{index:0, embedding:[1]}], junk: 'x'.repeat(4*1024*1024)}),
  })), /response too large/);
  await assert.rejects(embedTexts(['single'], opts, async () => ({
    ok: true, json: async () => ({data: [null]}),
  })), /invalid vector/);
  await assert.rejects(embedTexts(['single'], opts, async () => ({
    ok: true, json: async () => ({data: [{index: '0', embedding: [1]}]}),
  })), /invalid vector/);
});

test('streaming Response bodies under and over 4 MiB limit and error body cancellation', async () => {
  const enc = new TextEncoder();
  const payload = JSON.stringify({ data: [{ index: 0, embedding: [0.25, 0.75] }] });
  const underStream = new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(payload.slice(0, 12)));
      controller.enqueue(enc.encode(payload.slice(12)));
      controller.close();
    },
  });
  const vecs = await embedTexts(['hello'], opts, async () => new Response(underStream, { status: 200 }));
  assert.deepEqual(vecs, [[0.25, 0.75]]);

  let overCanceled = false;
  const chunk = new Uint8Array(1024 * 1024).fill(65);
  let sentChunks = 0;
  const overStream = new ReadableStream({
    pull(controller) {
      if (sentChunks++ < 6) controller.enqueue(chunk);
      else controller.close();
    },
    cancel() { overCanceled = true; },
  });
  await assert.rejects(
    embedTexts(['hello'], opts, async () => new Response(overStream, { status: 200 })),
    /response too large/,
  );
  assert.equal(overCanceled, true, 'oversized streaming response must cancel the reader');

  let errCanceled = false;
  const errStream = new ReadableStream({
    start(controller) { controller.enqueue(enc.encode('error body')); },
    cancel() { errCanceled = true; },
  });
  await assert.rejects(
    embedTexts(['hello'], opts, async () => new Response(errStream, { status: 500 })),
    /HTTP 500/,
  );
  assert.equal(errCanceled, true, 'non-OK response body should be cancelled');
});

test('rejects credentialed and non-HTTP URLs and falls back on malformed embedding settings', async () => {
  assert.deepEqual(embeddingSettings({ embeddings: { enabled: true, baseUrl: 123, model: ['bad'] } }), {
    enabled: true,
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen3-embedding:0.6b',
  });
  assert.deepEqual(embeddingSettings({ embeddings: { enabled: true, baseUrl: '   ', model: '  ' } }), {
    enabled: true,
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen3-embedding:0.6b',
  });
  assert.deepEqual(embeddingSettings({ embeddings: [] }), {
    enabled: false,
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen3-embedding:0.6b',
  });

  const neverFetch = async () => { throw new Error('should not fetch'); };
  await assert.rejects(embedTexts(['hello'], {
    localOnly: true,
    embeddings: { enabled: true, baseUrl: 'http://user:pass@127.0.0.1:11434/v1', model: 'test-embed' },
  }, neverFetch), /credentials/);
  await assert.rejects(embedTexts(['hello'], {
    localOnly: false,
    embeddings: { enabled: true, baseUrl: 'file:///etc/passwd', model: 'test-embed' },
  }, neverFetch), /HTTP\(S\)/);
  await assert.rejects(embedTexts(['hello'], {
    localOnly: false,
    embeddings: { enabled: true, baseUrl: 'ftp://127.0.0.1/v1', model: 'test-embed' },
  }, neverFetch), /HTTP\(S\)/);
});

test('upgrades a v0.1.0 database without fact_vectors and cascades deletes cleanly', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'pi-user-memory-v010-'));
  const dbPath = join(tmpDir, 'memory.sqlite');
  try {
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE facts (
        id TEXT PRIMARY KEY, category TEXT NOT NULL, fact_key TEXT NOT NULL,
        value TEXT NOT NULL, importance TEXT NOT NULL DEFAULT 'normal',
        confidence REAL NOT NULL, updated_at TEXT NOT NULL,
        source_session TEXT NOT NULL, source_entry TEXT NOT NULL,
        UNIQUE(category,fact_key)
      );
      CREATE TABLE evidence (
        id TEXT PRIMARY KEY, fact_id TEXT NOT NULL, source_session TEXT NOT NULL,
        source_entry TEXT NOT NULL, recorded_at TEXT NOT NULL,
        FOREIGN KEY(fact_id) REFERENCES facts(id) ON DELETE CASCADE
      );
      CREATE TABLE tombstones (
        category TEXT NOT NULL, fact_key TEXT NOT NULL,
        removed_at TEXT NOT NULL, PRIMARY KEY(category,fact_key)
      );
      CREATE TABLE seen_entries (
        session_id TEXT NOT NULL, entry_id TEXT NOT NULL,
        PRIMARY KEY(session_id,entry_id)
      );
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    const now = new Date().toISOString();
    legacy.prepare(`INSERT INTO facts(id,category,fact_key,value,importance,confidence,updated_at,source_session,source_entry)
      VALUES(?,?,?,?,?,?,?,?,?)`).run('legacy-fact-1', 'preferences', 'editor', 'Uses Neovim', 'normal', 0.95, now, 'old-sess', 'old-entry');
    legacy.prepare(`INSERT INTO evidence(id,fact_id,source_session,source_entry,recorded_at)
      VALUES(?,?,?,?,?)`).run('legacy-ev-1', 'legacy-fact-1', 'old-sess', 'old-entry', now);
    legacy.close();

    const store = new MemoryStore(dbPath);
    try {
      assert.equal(store.count(), 1);
      assert.equal(store.hasVectors('test-embed'), false);
      assert.equal(store.pendingVectors('test-embed', Number.NaN).length, 1);
      const indexed = await indexPendingFacts(store, opts, 24, async () => ({
        ok: true,
        json: async () => ({ data: [{ index: 0, embedding: [0.6, 0.8] }] }),
      }));
      assert.equal(indexed, 1);
      assert.equal(store.hasVectors('test-embed'), true);
      const scores = store.semanticScores([0.6, 0.8], 'test-embed');
      assert.ok((scores.get('legacy-fact-1') ?? 0) > 0.99);

      // Corrupted BLOB length and legacy JSON string vectors are handled safely.
      store.db.prepare('INSERT INTO fact_vectors(fact_id,model,embedding) VALUES(?,?,?) ON CONFLICT(fact_id) DO UPDATE SET embedding=excluded.embedding')
        .run('legacy-fact-1', 'test-embed', Buffer.from([1, 2, 3]));
      assert.equal(store.semanticScores([0.6, 0.8], 'test-embed').size, 0);
      store.db.prepare('UPDATE fact_vectors SET embedding=? WHERE fact_id=?')
        .run(JSON.stringify([0.6, 0.8]), 'legacy-fact-1');
      assert.ok((store.semanticScores([0.6, 0.8], 'test-embed').get('legacy-fact-1') ?? 0) > 0.99);

      const refs = store.sourceReferences('preferences/editor', Number.NaN);
      assert.equal(refs?.fact.sourceSession, 'old-sess');
      assert.equal(refs?.evidence.length, 1);

      assert.equal(store.forget('preferences/editor'), 1);
      assert.equal(store.db.prepare('SELECT count(*) AS n FROM fact_vectors').get().n, 0);
      assert.equal(store.db.prepare('SELECT count(*) AS n FROM evidence').get().n, 0);
    } finally {
      store.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('hasSensitiveContent detects secret tokens including sk- prefixes', () => {
  assert.equal(hasSensitiveContent('Use key sk-proj-abc1234567890 for tests'), true);
  assert.equal(hasSensitiveContent('My password is secret'), true);
  assert.equal(hasSensitiveContent('How should I organize my desk-lamp setup?'), false);
});
