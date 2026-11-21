// Adversarial end-to-end: REAL store/mutator/staging/journal via lib/index.js
// apply(), against a throwaway wiki root. No storage is mocked; only the Cordis
// host is faked (tools/systemPrompt/on/get/logger), exactly like scripts/smoke.mjs.
// Asserts on the values a model/user actually sees, never on internal state.
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { apply } = await import('../../lib/index.js');

let pass = 0;
const fails = [];
function ok(name, cond, detail) {
  if (cond) { pass += 1; console.log(`  PASS ${name}`); }
  else { fails.push(name); console.log(`  FAIL ${name} ${detail === undefined ? '' : '→ ' + detail}`); }
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`);
}

function makeCtx(approvalOutcome, logs) {
  const registered = new Map();
  const handlers = new Map();
  const sections = [];
  const ctx = {
    tools: { register: (tool) => (registered.set(tool.name, tool), () => undefined) },
    systemPrompt: {
      section: (s) => (sections.push(s), () => undefined),
      context: () => () => undefined,
      getSectionOrder: () => 2000,
      getContextOrder: () => 120,
    },
    on: (event, handler) => (handlers.set(event, handler), () => handlers.delete(event)),
    get: (serviceName) => (serviceName === 'approval' && approvalOutcome !== undefined
      ? { request: async () => approvalOutcome }
      : undefined),
    logger: { warn: (...a) => logs.push(['warn', ...a.map(String)]), info: (...a) => logs.push(['info', ...a.map(String)]) },
  };
  return { ctx, registered, handlers, sections };
}

async function boot(config, approvalOutcome = 'allowed-once') {
  const root = await mkdtemp(join(tmpdir(), 'dsh-wiki-verify-'));
  const logs = [];
  const host = makeCtx(approvalOutcome, logs);
  delete process.env.DSH_WIKI_ROOT;
  apply(host.ctx, { wikiRoot: root, ...config });
  await new Promise((r) => setTimeout(r, 150));
  let call = 0;
  const tool = (name, args) => {
    const def = host.registered.get(name);
    if (def === undefined) throw new Error(`tool ${name} not registered`);
    call += 1;
    return def.execute(args, { signal: new AbortController().signal, agent: { id: 'agent-1' }, callId: `c${call}` });
  };
  return { root, logs, ...host, tool };
}

const BRIEF = 'The official card lists her as a white-haired mage with a navy coat and a black beret.';

// =========================================================== loop 1: staged → promote → high
{
  console.log('\n=== loop 1: search(none) → wiki_capture → promote → search(high) ===');
  const w = await boot({});
  try {
    const before = await w.tool('wiki_search', { query: 'Tsukatsuki Rio' });
    console.log('  search#1:', JSON.stringify({ coverage: before.coverage, use_wiki: before.use_wiki, hits: before.hits.length, pending: before.pending_total }));
    eq('1a search before capture is none', before.coverage, 'none');
    eq('1b search before capture says do-not-use-wiki', before.use_wiki, false);

    const cap = await w.tool('wiki_capture', { subject: 'Tsukatsuki Rio', gist: BRIEF, url: 'https://kivo.wiki/cards/tsukatsuki-rio', source_title: 'Kivo card' });
    console.log('  capture receipt:', JSON.stringify(cap));
    eq('1c capture is not live under the default gate', cap.live, false);
    eq('1d capture staged two entries (card + page)', cap.pending_total, 2);
    eq('1e receipt claims search-visible (staged)', cap.visible_to_search, true);
    ok('1f receipt names the page id', cap.captured.some((c) => c.kind === 'page' && c.id === 'tsukatsuki-rio'));

    const pendingSearch = await w.tool('wiki_search', { query: 'Tsukatsuki Rio' });
    console.log('  search#2 (pending):', JSON.stringify({ coverage: pendingSearch.coverage, use_wiki: pendingSearch.use_wiki, need_web: pendingSearch.need_web, hits: pendingSearch.hits.map((h) => [h.id, h.staged]) , pending_note: pendingSearch.pending_note }));
    eq('1g pending material reads as coverage staged', pendingSearch.coverage, 'staged');
    eq('1h staged coverage never says use_wiki', pendingSearch.use_wiki, false);
    ok('1i staged rows are labelled staged:true', pendingSearch.hits.length > 0 && pendingSearch.hits.every((h) => h.staged === true));
    ok('1j pending_note is populated', String(pendingSearch.pending_note).length > 0);

    const list = await w.tool('wiki_review', { action: 'list' });
    console.log('  review list:', JSON.stringify(list.pending.map((e) => [e.id, e.kind, e.op, e.target])));
    const ids = (list.pending ?? []).map((e) => e.id);
    console.log('  review list ids:', JSON.stringify(ids));
    ok('1k review lists both proposals', ids.length === 2);

    const promoted = await w.tool('wiki_review', { action: 'promote', ids });
    console.log('  promote:', JSON.stringify({ results: promoted.results, pending_total: promoted.pending_total, applied: promoted.applied }));
    ok('1l promote applied something', (promoted.applied ?? 0) >= 1);
    eq('1m staging drained', promoted.pending_total, 0);

    const after = await w.tool('wiki_search', { query: 'Tsukatsuki Rio' });
    console.log('  search#3 (live):', JSON.stringify({ coverage: after.coverage, use_wiki: after.use_wiki, top: after.hits[0] && [after.hits[0].id, after.hits[0].match] }));
    eq('1n live search is high coverage', after.coverage, 'high');
    eq('1o live search says use the wiki', after.use_wiki, true);
    ok('1p the top hit is the captured page', after.hits[0]?.id === 'tsukatsuki-rio');

    const page = await w.tool('wiki_inspect', { id: 'tsukatsuki-rio' });
    ok('1q page is live after promotion', page.found === true, JSON.stringify(page).slice(0, 200));
    ok('1q2 page body carries the gist', (page.page?.body ?? '').includes('white-haired'), (page.page?.body ?? '(null)').slice(0, 120));
    ok('1r page sources carry the card id', page.sources.some((s) => String(s.id ?? s).startsWith('src-')), JSON.stringify(page.sources));
    ok('1s page body cites the URL', page.page.body.includes('https://kivo.wiki/cards/tsukatsuki-rio'));

    const lint = await w.tool('wiki_lint', {});
    console.log('  lint:', JSON.stringify({ scanned: lint.scanned, warn: lint.warn, info: lint.info, issues: lint.issues?.map((i) => [i.check, i.level, i.page]) }));
    ok('1t the promoted pair lints with no dangling edge', !(lint.issues ?? []).some((f) => f.check === 'dangling-link'), JSON.stringify((lint.issues ?? []).filter((f) => f.check === 'dangling-link')));
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

// =========================================================== loop 2: direct write (approval off)
{
  console.log('\n=== loop 2: approval:"off" + capturePolicy:"stage" writes live ===');
  const w = await boot({ approval: 'off' });
  try {
    const cap = await w.tool('wiki_capture', { subject: 'Tsukatsuki Rio', gist: BRIEF, url: 'https://kivo.wiki/cards/tsukatsuki-rio' });
    console.log('  capture receipt:', JSON.stringify(cap));
    eq('2a gate-less wiki writes the capture live', cap.live, true);
    eq('2b nothing left pending', cap.pending_total, 0);
    const after = await w.tool('wiki_search', { query: 'Tsukatsuki Rio' });
    eq('2c search is high immediately', after.coverage, 'high');
    ok('2d no staged rows', !after.hits.some((h) => h.staged));
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

// =========================================================== loop 3: journal evidence
{
  console.log('\n=== loop 3: journal evidence → capture → evidence gone ===');
  const w = await boot({ approval: 'off' });
  try {
    // A real web_fetch result, delivered through the real tools/post-execute seep
    // the plugin registered (the journal is written by the nudge hook).
    const post = w.handlers.get('tools/post-execute');
    ok('3a tools/post-execute listener registered', typeof post === 'function');
    const exec = {
      name: 'web_fetch',
      callId: 'web-1',
      arguments: { url: 'https://kivo.wiki/cards/tsukatsuki-rio' },
      agent: { id: 'agent-1' },
    };
    const result = {
      isError: false,
      value: { url: 'https://kivo.wiki/cards/tsukatsuki-rio', title: 'Kivo card: Tsukatsuki Rio', content: 'Tsukatsuki Rio is a white-haired mage in a navy coat.' },
      content: [{ type: 'text', text: 'fetched' }],
    };
    const decision = await post(exec, result, () => Promise.resolve({ kind: 'accept' }));
    const hint = (decision.additionalContexts ?? []).map((m) => m.content?.[0]?.text ?? '').join('\n');
    console.log('  inline hint:', JSON.stringify(hint));
    ok('3b the fetch created an inline capture-debt hint', hint.includes('capture debt'));
    ok('3c the hint never says search again', !/search again|再搜一次/i.test(hint));

    // Give the fire-and-forget journal append a moment.
    await new Promise((r) => setTimeout(r, 150));
    const dir = join(w.root, 'journal');
    const files = await readdir(dir).catch(() => []);
    console.log('  journal files:', JSON.stringify(files));
    ok('3d the journal wrote a day file', files.length > 0);
    const raw = files.length > 0 ? await readFile(join(dir, files[0]), 'utf8') : '';
    console.log('  journal line:', raw.trim().slice(0, 300));

    const ev1 = await w.tool('wiki_search', { query: 'Tsukatsuki Rio' });
    console.log('  search#1:', JSON.stringify({ coverage: ev1.coverage, use_wiki: ev1.use_wiki, hits: ev1.hits.length, evidence: ev1.evidence }));
    eq('3e journalled-but-unwritten material reads as coverage evidence', ev1.coverage, 'evidence');
    eq('3f evidence never says use_wiki', ev1.use_wiki, false);
    ok('3g evidence row is flagged unconsumed', ev1.evidence.length > 0 && ev1.evidence.every((e) => e.unconsumed === true));
    ok('3h evidence carries the URL', ev1.evidence.some((e) => e.url === 'https://kivo.wiki/cards/tsukatsuki-rio'));

    const cap = await w.tool('wiki_capture', { subject: 'Tsukatsuki Rio', gist: BRIEF, url: 'https://kivo.wiki/cards/tsukatsuki-rio' });
    console.log('  capture:', JSON.stringify(cap));
    const ev2 = await w.tool('wiki_search', { query: 'Tsukatsuki Rio' });
    console.log('  search#2:', JSON.stringify({ coverage: ev2.coverage, use_wiki: ev2.use_wiki, evidence: ev2.evidence }));
    eq('3i the capture turns evidence into live knowledge', ev2.coverage, 'high');
    eq('3j the filed evidence is gone', ev2.evidence.length, 0);

    // And a search that only the URL can match: no page mentions the URL in a way
    // that would explain an empty evidence list.
    const ev3 = await w.tool('wiki_search', { query: 'kivo.wiki' });
    console.log('  search#3 (url only):', JSON.stringify({ coverage: ev3.coverage, evidence: ev3.evidence }));
    eq('3k markUsed really marked the record used', ev3.evidence.length, 0);
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

console.log(`\n${fails.length === 0 ? 'ALL PASS' : 'FAILURES: ' + JSON.stringify(fails)}  (${pass} assertions passed, ${fails.length} failed)`);
process.exitCode = fails.length === 0 ? 0 : 1;
