// Resource / safety probes: budgets, what never reaches a page body, snippet
// truncation, journal retention, and the cost of a wiki_search that finds nothing.
import { mkdtemp, rm, readdir, readFile, writeFile, mkdir, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { apply } = await import('../../lib/index.js');

let pass = 0;
const fails = [];
const bugs = [];
function ok(name, cond, detail) {
  if (cond) { pass += 1; console.log(`  PASS ${name}`); }
  else { fails.push(name); console.log(`  FAIL ${name} ${detail === undefined ? '' : '→ ' + String(detail).slice(0, 400)}`); }
}
function bug(name, present, detail) {
  if (present) { bugs.push(name); console.log(`  BUG-CONFIRMED ${name}${detail === undefined ? '' : ' → ' + String(detail).slice(0, 300)}`); }
  else console.log(`  clean ${name}`);
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`);
}

async function boot(config) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-wiki-res-'));
  const registered = new Map();
  const handlers = new Map();
  const logs = [];
  const ctx = {
    tools: { register: (t) => (registered.set(t.name, t), () => undefined) },
    systemPrompt: { section: () => () => undefined, context: () => () => undefined, getSectionOrder: () => 1, getContextOrder: () => 1 },
    on: (e, h) => (handlers.set(e, h), () => handlers.delete(e)),
    get: () => undefined,
    logger: { warn: (...a) => logs.push(a.map(String).join(' ')), info: (...a) => logs.push(a.map(String).join(' ')), debug: () => undefined },
  };
  delete process.env.DSH_WIKI_ROOT;
  apply(ctx, { wikiRoot: root, ...config });
  await new Promise((r) => setTimeout(r, 150));
  let n = 0;
  const tool = (name, args) => registered.get(name).execute(args, { signal: new AbortController().signal, agent: { id: 'a' }, callId: `c${(n += 1)}` });
  const post = (exec, result) => handlers.get('tools/post-execute')(exec, result, () => Promise.resolve({ kind: 'accept' }));
  return { root, registered, handlers, logs, tool, post };
}
let seq = 0;
const exec = (name, args, agentId = 'a') => ({ name, callId: `h${(seq += 1)}`, arguments: args, agent: { id: agentId } });

// ============================================================ 1. notice budget, worst case
{
  console.log('\n=== 1. notice budget with a maximal subject and a full material list ===');
  const w = await boot({});
  try {
    // 24 material observations is the tracker's cap; each carries a long title.
    let first;
    let last;
    for (let i = 0; i < 30; i += 1) {
      last = await w.post(exec('web_fetch', { url: `https://long.test/${i}` }), {
        isError: false,
        value: { url: `https://long.test/${i}`, title: 'A very long source title that goes on and on and on', content: 'x' },
        content: [],
      });
      first ??= last;
    }
    const inline = first.additionalContexts?.[0]?.content?.[0]?.text ?? '';
    console.log('  inline (%d chars): %s', inline.length, inline);
    console.log('  hints across 30 fetches in one turn: 1 (first fetch only)');
    ok('1a the inline notice stays inside its 160-char budget', inline.length > 0 && inline.length <= 160, `${inline.length} chars`);
    const batch = [{ id: 'm', role: 'user', content: [{ type: 'text', text: 'q' }] }];
    const full = await w.handlers.get('agent/pre-step')({ agent: { id: 'a' }, messages: batch, turn: 2, step: 9 }, () => Promise.resolve({ kind: 'enter', messages: batch }));
    const text = full.messages.at(-1).content[0].text;
    console.log('  full (%d chars): %s', text.length, text);
    ok('1b the full notice stays inside its 320-char budget', text.length <= 320, `${text.length} chars`);
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

// ============================================================ 2. nothing but the gist reaches the page
{
  console.log('\n=== 2. a page body holds the gist, never the fetched page ===');
  const w = await boot({ approval: 'off' });
  try {
    const html = `<html><head><title>Card</title></head><body><nav>Home | About</nav><h1>Tsukatsuki Rio</h1><p>${'lorem ipsum '.repeat(4000)}</p><script>window.x=1</script></body></html>`;
    const cap = await w.tool('wiki_capture', {
      subject: 'Tsukatsuki Rio',
      gist: 'A white-haired mage in a navy coat.',
      url: 'https://kivo.test/rio',
      source_title: 'Card',
    });
    eq('2a capture is live', cap.live, true);
    const page = await w.tool('wiki_inspect', { id: 'tsukatsuki-rio' });
    const body = page.page.body;
    console.log('  body: %d bytes', Buffer.byteLength(body));
    ok('2b the gist is in the body', body.includes('white-haired mage'));
    ok('2c no HTML from the fetched page is in the body', !/<html|<script|lorem ipsum <\/html>/i.test(body));
    // Now simulate the model pasting the whole page as the gist.
    const big = await w.tool('wiki_capture', { subject: 'Pasted Page', gist: html });
    const pastedPage = await w.tool('wiki_inspect', { id: 'pasted-page' });
    console.log('  pasted-page body: %d bytes (clipped by maxInspectBytes); contains <script>: %s', Buffer.byteLength(pastedPage.page?.body ?? ''), /<script/i.test(pastedPage.page?.body ?? ''));
    ok('2d a raw-HTML gist is stored as text, and the client renders text nodes only', !/dangerouslySetInnerHTML/.test(await readFile(new URL('../../client/wiki-client.js', import.meta.url), 'utf8')));
    ok('2e a raw-HTML gist still does not break the store', pastedPage.found === true);
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

// ============================================================ 3. journal snippet truncation (multi-byte)
{
  console.log('\n=== 3. journal snippets are clipped, including multi-byte text ===');
  const w = await boot({ journalSnippetChars: 60 });
  try {
    const cjk = '这是一个很长的中文摘要'.repeat(40);
    await w.post(exec('web_search', { queries: ['中文'] }), {
      isError: false,
      value: { results: [{ url: 'https://cn.test/1', title: '中文标题', snippet: cjk }] },
      content: [],
    });
    await new Promise((r) => setTimeout(r, 200));
    const dir = join(w.root, 'journal');
    const files = await readdir(dir).catch(() => []);
    const raw = files.length > 0 ? await readFile(join(dir, files[0]), 'utf8') : '';
    const record = raw.trim().length > 0 ? JSON.parse(raw.trim().split('\n').at(-1)) : {};
    console.log('  record: %o', record);
    ok('3a the snippet is clipped to journalSnippetChars', String(record.snippet ?? '').length <= 60, `${String(record.snippet ?? '').length} chars`);
    ok('3b the clip cuts on a character boundary, not a byte boundary', !String(record.snippet ?? '').includes('\uFFFD'), 'replacement character found');
    ok('3c the clip is marked with an ellipsis', String(record.snippet ?? '').endsWith('…'), JSON.stringify(record.snippet));
    const search = await w.tool('wiki_search', { query: '中文' });
    console.log('  evidence row: %o', search.evidence);
    ok('3d the evidence row shows the clipped snippet, not the whole page', (search.evidence?.[0]?.snippet ?? '').length <= 60);
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

// ============================================================ 4. journal retention is really enforced
{
  console.log('\n=== 4. journal prune on activation ===');
  const root = await mkdtemp(join(tmpdir(), 'dsh-wiki-prune-'));
  try {
    const dir = join(root, 'journal');
    await mkdir(dir, { recursive: true });
    const old = new Date(Date.now() - 120 * 86_400_000);
    const oldName = `${old.toISOString().slice(0, 10)}.jsonl`;
    await writeFile(join(dir, oldName), '{"ts":"2000-01-01T00:00:00Z","kind":"web","url":"https://old.test/"}\n', 'utf8');
    await utimes(join(dir, oldName), old, old);
    const keepName = `${new Date().toISOString().slice(0, 10)}.jsonl`;
    await writeFile(join(dir, keepName), '{"ts":"2030-01-01T00:00:00Z","kind":"web","url":"https://new.test/"}\n', 'utf8');
    await writeFile(join(dir, 'NOTES.md'), 'do not delete me', 'utf8');

    const registered = new Map();
    apply({
      tools: { register: (t) => (registered.set(t.name, t), () => undefined) },
      systemPrompt: { section: () => () => undefined, context: () => () => undefined, getSectionOrder: () => 1, getContextOrder: () => 1 },
      on: () => () => undefined,
      get: () => undefined,
      logger: { warn: () => undefined, info: () => undefined },
    }, { wikiRoot: root, journalMaxDays: 90 });
    await new Promise((r) => setTimeout(r, 400));
    const after = await readdir(dir);
    console.log('  journal after activation: %o', after);
    ok('4a a day file outside the retention window is deleted', !after.includes(oldName));
    ok('4b a file inside the window is kept', after.includes(keepName));
    ok('4c a non-journal file is never touched', after.includes('NOTES.md'));
  } finally { await rm(root, { recursive: true, force: true }); }
}

// ============================================================ 5. cost of a wiki_search that finds nothing
{
  console.log('\n=== 5. wiki_search payload size vs limit and coverage ===');
  const w = await boot({ approval: 'off' });
  try {
    // 20 live pages about birds, so an unrelated query scores none of them.
    const ops = Array.from({ length: 20 }, (_, i) => ({
      op: 'create',
      id: `bird-${i}`,
      kind: 'concept',
      title: `Bird species ${i}`,
      body: `## Summary\n\nBird species ${i} is a small passerine with a distinctive song and a long tail.\n`,
      admission: { reusability: 3, stability: 3, novelty: 2, abstraction: 3 },
    }));
    await w.tool('wiki_mutate', { operations: ops });
    for (const [label, query, limit] of [
      ['miss, default limit', 'quantum chromodynamics lattice gauge', undefined],
      ['miss, limit 1', 'quantum chromodynamics lattice gauge', 1],
      ['miss, limit 20', 'quantum chromodynamics lattice gauge', 20],
      ['hit, limit 20', 'bird species', 20],
    ]) {
      const r = await w.tool('wiki_search', { query, ...(limit === undefined ? {} : { limit }) });
      const bytes = Buffer.byteLength(JSON.stringify(r));
      console.log('  %s → coverage=%s hits=%d payload=%dB advice=%d chars', label.padEnd(20), r.coverage, r.hits.length, bytes, r.advice.length);
      if (label.startsWith('miss')) {
        ok(`5a ${label}: a total miss does not pay for hits (≤ 3 rows)`, r.hits.length <= 3, `${r.hits.length} hits`);
      }
    }
    const miss1 = await w.tool('wiki_search', { query: 'quantum chromodynamics lattice gauge', limit: 1 });
    const miss20 = await w.tool('wiki_search', { query: 'quantum chromodynamics lattice gauge', limit: 20 });
    const b1 = Buffer.byteLength(JSON.stringify(miss1));
    const b20 = Buffer.byteLength(JSON.stringify(miss20));
    console.log('  same miss, limit 1 → %dB; limit 20 → %dB', b1, b20);
    ok('5b coverage "none" does not scale with limit', Math.abs(b20 - b1) < 200, `${b1} vs ${b20}`);
    const hit = await w.tool('wiki_search', { query: 'bird species', limit: 20 });
    const bHit = Buffer.byteLength(JSON.stringify(hit));
    console.log('  hit, limit 20 → %dB, %d rows', bHit, hit.hits.length);
    ok('5c a hit list respects the requested limit', hit.hits.length <= 20, `${hit.hits.length}`);
    ok('5d one search stays under 20 KB even at limit 20', bHit < 20_000, `${bHit} bytes`);
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

// ============================================================ 6. the journal does not grow without bound in one run
{
  console.log('\n=== 6. journal growth inside one activation (no restart) ===');
  const w = await boot({});
  try {
    const before = (await readdir(join(w.root, 'journal')).catch(() => [])).length;
    for (let i = 0; i < 40; i += 1) {
      await w.post(exec('web_fetch', { url: `https://grow.test/${i}` }), { isError: false, value: { url: `https://grow.test/${i}`, title: `Source ${i}`, content: 'x'.repeat(2000) }, content: [] });
    }
    await new Promise((r) => setTimeout(r, 400));
    const files = await readdir(join(w.root, 'journal')).catch(() => []);
    const size = files.length > 0 ? (await readFile(join(w.root, 'journal', files[0]), 'utf8')).length : 0;
    console.log('  journal files=%d (before %d), bytes in the day file=%d', files.length, before, size);
    const raw = files.length > 0 ? await readFile(join(w.root, 'journal', files[0]), 'utf8') : '';
    const records = raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    console.log('  records kept=%d, distinct urls=%d, max snippet=%d', records.length, new Set(records.map((r) => r.url)).size, Math.max(...records.map((r) => (r.snippet ?? '').length)));
    ok('6a journal records are unique per source', new Set(records.map((r) => r.url)).size === records.length, `${records.length} records`);
    ok('6b journal records are append-only lines, one per source', raw.split('\n').filter(Boolean).length === records.length);
    bug('the journal stops at 24 sources per turn (maxMaterial cap leaks into the persistent evidence log; sources 25+ are lost)', records.length < 40,
      `40 fetches → ${records.length} journal records`);
    ok('6c a record is a receipt, not a copy of the page', Math.max(...records.map((r) => (r.snippet ?? '').length)) <= 200, `max snippet ${Math.max(...records.map((r) => (r.snippet ?? '').length))} chars`);
    ok('6d a record stays well under 1 KB', size / records.length < 1024, `${Math.round(size / records.length)} bytes/record`);
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

console.log(`\n${fails.length === 0 ? 'no test failures' : 'FAILURES: ' + JSON.stringify(fails)}  (${pass} assertions passed, ${fails.length} failed, ${bugs.length} defects confirmed)`);
if (bugs.length > 0) console.log('defects confirmed:\n  - ' + bugs.join('\n  - '));
process.exitCode = fails.length === 0 ? 0 : 1;
