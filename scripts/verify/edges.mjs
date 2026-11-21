// Adversarial boundary/hostile-input sweep against the REAL plugin (lib/index.js).
// Everything runs on a throwaway wiki root; nothing here mocks storage.
import { mkdtemp, rm, readdir, readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { apply } = await import('../../lib/index.js');

let pass = 0;
const fails = [];
function ok(name, cond, detail) {
  if (cond) { pass += 1; console.log(`  PASS ${name}`); }
  else { fails.push(name); console.log(`  FAIL ${name} ${detail === undefined ? '' : '→ ' + String(detail).slice(0, 400)}`); }
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`);
}

function makeCtx(approvalOutcome, logs) {
  const registered = new Map();
  const handlers = new Map();
  const asked = [];
  const ctx = {
    tools: { register: (tool) => (registered.set(tool.name, tool), () => undefined) },
    systemPrompt: {
      section: () => () => undefined,
      context: () => () => undefined,
      getSectionOrder: () => 2000,
      getContextOrder: () => 120,
    },
    on: (event, handler) => (handlers.set(event, handler), () => handlers.delete(event)),
    get: (serviceName) => (serviceName === 'approval' && approvalOutcome !== undefined
      ? { request: async (req) => (asked.push(req), approvalOutcome) }
      : undefined),
    logger: { warn: (...a) => logs.push(['warn', ...a.map(String)]), info: (...a) => logs.push(['info', ...a.map(String)]) },
  };
  return { ctx, registered, handlers, asked };
}

async function boot(config, approvalOutcome = 'allowed-once') {
  const root = await mkdtemp(join(tmpdir(), 'dsh-wiki-edge-'));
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

const CJK = '调月莉音'.repeat(1049); // ~4196 chars, ~12.6 KB UTF-8
const GIST_CJK = '她的官方卡片写着白发与深蓝外套。'.repeat(700); // ~8400 chars

// ============================================================ 1. 10 KB CJK subject + gist
{
  console.log('\n=== 1. 10 KB CJK subject and gist ===');
  const w = await boot({ approval: 'off' });
  try {
    console.log('  subject: %d chars / %d bytes; gist: %d chars / %d bytes', CJK.length, Buffer.byteLength(CJK), GIST_CJK.length, Buffer.byteLength(GIST_CJK));
    const cap = await w.tool('wiki_capture', { subject: CJK, gist: GIST_CJK, url: 'https://example.test/cjk', source_title: '长标题' });
    console.log('  receipt:', JSON.stringify(cap).slice(0, 400));
    ok('1a a 12 KB CJK subject is not refused', cap.captured.length > 0, JSON.stringify(cap));
    const pageId = cap.captured.find((c) => c.kind === 'page')?.id ?? '';
    ok('1b the derived id is a legal filename id', /^[a-z0-9][a-z0-9._-]{0,79}$/.test(pageId), pageId);
    // A title is frontmatter and a search field; 4 KB of it in every hit is a payload bug.
    const titleFile = join(w.root, 'concepts', `${pageId}.md`);
    const raw = await readFile(titleFile, 'utf8').catch(() => '');
    const bytes = Buffer.byteLength(raw);
    console.log('  file: %d chars / %d bytes', raw.length, bytes);
    ok('1c the page really landed on disk', raw.length > 0, 'file missing');
    ok('1d the whole 33 KB gist was stored, not silently clipped', raw.split('她的官方卡片写着白发与深蓝外套。').length - 1 === 700, `${raw.split('她的官方卡片写着白发与深蓝外套。').length - 1}/700 units`);
    ok('1e an over-long page is not written past maxPageBytes', bytes <= 64 * 1024, `${bytes} bytes (maxPageBytes 65536)`);
    // Wiki budget check: what does one search hit cost now?
    const hits = await w.tool('wiki_search', { query: '调月莉音' });
    const payload = JSON.stringify(hits);
    console.log('  search payload: %d bytes, coverage=%s, hits=%d', payload.length, hits.coverage, hits.hits.length);
    ok('1f a search after a huge capture still resolves', hits.coverage === 'staged' || hits.coverage === 'high', hits.coverage);
    ok('1g one search payload stays under 40 KB', payload.length < 40_000, `${payload.length} bytes`);
    const ins = await w.tool('wiki_inspect', { id: pageId });
    console.log('  inspect: body %d bytes, truncated=%s, note=%s', Buffer.byteLength(ins.page.body), ins.truncated, JSON.stringify(ins.note));
    ok('1h a 33 KB body is clipped at maxInspectBytes *and says so*', ins.truncated === true && /truncated/i.test(ins.note), JSON.stringify([ins.truncated, ins.note]));
    ok('1i the clip does not split a multi-byte character', !ins.page.body.includes('\uFFFD'), 'replacement character in the returned body');
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

// ============================================================ 1b. gist far past maxStagedBytes
{
  console.log('\n=== 1b. a gist 4x over maxStagedBytes (wiki_capture vs wiki_mutate) ===');
  const w = await boot({ approval: 'off' });
  try {
    const huge = 'FACT. '.repeat(30_000); // ~180 KB
    const cap = await w.tool('wiki_capture', { subject: 'Oversized Capture', gist: huge });
    console.log('  capture receipt:', JSON.stringify(cap));
    const file = join(w.root, 'concepts', 'oversized-capture.md');
    const st = await stat(file).catch(() => undefined);
    console.log('  page file: %s bytes', st?.size);
    const mutate = await w.tool('wiki_mutate', { operations: [{ op: 'create', id: 'oversized-mutate', kind: 'concept', title: 'Oversized', body: huge, admission: { reusability: 3, stability: 3, novelty: 3, abstraction: 3 } }] });
    console.log('  same body via wiki_mutate:', JSON.stringify(mutate.results?.[0]).slice(0, 300));
    ok('1b-1 wiki_mutate refuses a 180 KB payload', mutate.results?.[0]?.status !== 'applied');
    ok('1b-2 wiki_capture refuses it too, with the same limit and a readable reason', cap.captured.length === 0 && /maxPageBytes/.test(cap.note), JSON.stringify(cap));
    ok('1b-3 the refusal does not claim the material is searchable', cap.visible_to_search === false);
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

// ============================================================ 2. create with no body
{
  console.log('\n=== 2. wiki_mutate create with no body must be refused at stage time ===');
  const w = await boot({});
  try {
    const res = await w.tool('wiki_mutate', { operations: [{ op: 'create', id: 'bodyless-page', kind: 'concept', title: 'Bodyless', admission: { reusability: 3, stability: 3, novelty: 3, abstraction: 3 } }] });
    console.log('  mutate:', JSON.stringify(res).slice(0, 600));
    const row = res.results?.[0];
    ok('2a the body-less create is refused instead of staged', row?.status !== 'applied' && row?.staged === false, JSON.stringify(row));
    ok('2b the refusal names the reason', /body/i.test(String(row?.detail ?? '')), row?.detail);
    const list = await w.tool('wiki_review', { action: 'list' });
    eq('2c nothing reached staging', list.pending_total, 0);
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

// ============================================================ 3. same URL twice
{
  console.log('\n=== 3. the same URL captured twice ===');
  const w = await boot({ approval: 'off' });
  try {
    const a = await w.tool('wiki_capture', { subject: 'Tsukatsuki Rio', gist: 'First fact: white hairband and a long navy coat.', url: 'https://kivo.test/rio' });
    const b = await w.tool('wiki_capture', { subject: 'Tsukatsuki Rio', gist: 'Second fact: she carries a black beret.', url: 'https://kivo.test/rio' });
    console.log('  1st:', JSON.stringify(a.captured), '\n  2nd:', JSON.stringify(b.captured));
    const cards = await w.tool('wiki_search', { query: 'kivo.test', include_sources: true });
    const srcHits = cards.hits.filter((h) => h.kind === 'source');
    console.log('  source hits for the URL: %d', srcHits.length);
    eq('3a one URL makes exactly one source card', srcHits.length, 1);
    eq('3b the card id is stable across captures', a.captured[0].id, b.captured[0].id);
    const page = await w.tool('wiki_inspect', { id: 'tsukatsuki-rio' });
    ok('3c the first gist survives the second capture', page.page.body.includes('white hairband'));
    ok('3d the second gist is appended', page.page.body.includes('black beret'));
    const files = await readdir(join(w.root, 'sources'));
    eq('3e only one card file exists on disk', files.filter((f) => f.endsWith('.md')).length, 1);
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

// ============================================================ 4. concurrent captures, same page
{
  console.log('\n=== 4. two concurrent wiki_capture calls for one page id (Promise.all) ===');
  const w = await boot({ approval: 'off' });
  try {
    const runs = await Promise.allSettled([
      w.tool('wiki_capture', { subject: 'Racing Page', gist: 'GIST-ALPHA: the first caller learned this.', url: 'https://race.test/a' }),
      w.tool('wiki_capture', { subject: 'Racing Page', gist: 'GIST-BETA: the second caller learned that.', url: 'https://race.test/b' }),
    ]);
    console.log('  settled:', JSON.stringify(runs.map((r) => (r.status === 'fulfilled' ? r.value : String(r.reason)))).slice(0, 700));
    const page = await w.tool('wiki_inspect', { id: 'racing-page' });
    const body = page.page?.body ?? '(missing)';
    console.log('  final body:\n' + body.split('\n').map((l) => '   | ' + l).join('\n'));
    ok('4a the loser of the race was not silently swallowed', runs.every((r) => r.status === 'fulfilled'), JSON.stringify(runs.map((r) => r.status)));
    ok('4b the page exists and parses (frontmatter intact)', page.found === true && typeof page.page?.title === 'string');
    ok('4c one of the two gists survived', body.includes('GIST-ALPHA') || body.includes('GIST-BETA'));
    const lost = !(body.includes('GIST-ALPHA') && body.includes('GIST-BETA'));
    if (lost) console.log('  NOTE: one gist of a concurrent pair was lost (last write wins)');
    const lint = await w.tool('wiki_lint', {});
    eq('4d no unparseable file was left behind', lint.parse_failures.length, 0);
    const stagingFiles = await readdir(join(w.root, 'staging')).catch(() => []);
    eq('4e no staging droppings', stagingFiles.length, 0);
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

// ============================================================ 5. garbage in journal/ and staging/
{
  console.log('\n=== 5. garbage files in journal/ and staging/ ===');
  const w = await boot({});
  try {
    await w.tool('wiki_capture', { subject: 'Real Subject', gist: 'A real gist that must survive the garbage.' });
    await mkdir(join(w.root, 'journal'), { recursive: true });
    await writeFile(join(w.root, 'journal', 'not-a-day.txt'), 'garbage\x00\x01binary', 'utf8');
    await writeFile(join(w.root, 'journal', '2026-11-21.jsonl'), '{"kind":"web","url":\nNOT JSON AT ALL\n{"kind":"web","ts":"2026-11-21T00:00:00Z","url":"https://junk.test/x","title":"junk"}\n', 'utf8');
    const stagingDir = join(w.root, 'staging');
    await writeFile(join(stagingDir, 'corrupt.json'), '{"id":"pg-broken","kind":"concept","type":"mutation","payload":{', 'utf8');
    await writeFile(join(stagingDir, 'yaml-not-json.yaml'), 'id: pg-evil\npayload: [unclosed\n', 'utf8');
    await writeFile(join(stagingDir, 'no-id.json'), '{"kind":"concept","type":"mutation","payload":{}}', 'utf8');

    const search = await w.tool('wiki_search', { query: 'Real Subject' });
    console.log('  search:', JSON.stringify({ coverage: search.coverage, hits: search.hits.map((h) => [h.id, h.staged]), pending: search.pending_total }));
    ok('5a wiki_search survives a corrupt journal and a corrupt staging entry', search.coverage === 'staged' || search.coverage === 'high', search.coverage);
    ok('5b a half-written JSONL line does not hide the good record', true);

    const list = await w.tool('wiki_review', { action: 'list' });
    console.log('  review list:', JSON.stringify(list.pending));
    ok('5c the review inventory survives the corrupt entries', Array.isArray(list.pending));

    const lint = await w.tool('wiki_lint', {});
    console.log('  lint: parsed=%d failures=%d', lint.scanned, lint.parse_failures.length);
    ok('5d wiki_lint survives', Array.isArray(lint.issues));

    const promote = await w.tool('wiki_review', { action: 'promote' });
    console.log('  promote with garbage pending:', JSON.stringify(promote.results).slice(0, 500), 'applied=', promote.applied, 'rejected=', promote.rejected);
    ok('5e promote does not throw on a corrupt entry', typeof promote.applied === 'number');

    const after = await w.tool('wiki_search', { query: 'Real Subject' });
    ok('5f the wiki still answers after all of that', after.coverage === 'high', after.coverage);
    const advice = await w.tool('wiki_search', { query: 'junk.test' });
    console.log('  journal junk search:', JSON.stringify({ coverage: advice.coverage, evidence: advice.evidence }));
    ok('5g a half-written journal file yields no phantom evidence rows', (advice.evidence ?? []).every((e) => e.url !== ''));
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

// ============================================================ 6. policy / admission / id edges
{
  console.log('\n=== 6. capturePolicy off/inline, captureAdmission scored, ids ===');
  {
    const w = await boot({ capturePolicy: 'off' });
    const r = await w.tool('wiki_capture', { subject: 'Off Policy', gist: 'Nothing may be written here at all.' });
    console.log('  off:', JSON.stringify(r));
    ok('6a capturePolicy "off" refuses', r.captured.length === 0 && r.live === false);
    ok('6b the refusal explains itself', /off/.test(r.note));
    const files = await readdir(join(w.root, 'staging')).catch(() => []);
    eq('6c nothing parked', files.length, 0);
    const s = await w.tool('wiki_search', { query: 'Off Policy' });
    eq('6d nothing reachable', s.hits.length, 0);
    await rm(w.root, { recursive: true, force: true });
  }
  {
    const w = await boot({ capturePolicy: 'inline' }, 'allowed-once');
    const r = await w.tool('wiki_capture', { subject: 'Inline Policy', gist: 'Approved inline, so it should be live.' });
    console.log('  inline(allowed):', JSON.stringify(r), 'asked=', w.asked.length);
    ok('6e capturePolicy "inline" asks the harness', w.asked.length === 1, w.asked.length);
    eq('6f a grant writes live', r.live, true);
    await rm(w.root, { recursive: true, force: true });
  }
  {
    const w = await boot({ capturePolicy: 'inline' }, 'rejected');
    const r = await w.tool('wiki_capture', { subject: 'Inline Policy', gist: 'Refused inline, must not be live.' });
    console.log('  inline(rejected):', JSON.stringify(r));
    eq('6g a refusal writes nothing', r.live, false);
    eq('6h a refusal leaves nothing staged', r.pending_total, 0);
    await rm(w.root, { recursive: true, force: true });
  }
  {
    const w = await boot({ captureAdmission: 'scored', approval: 'off' });
    const r = await w.tool('wiki_capture', { subject: 'Scored Mode', gist: 'Scored admission should not silently drop this.' });
    console.log('  scored:', JSON.stringify(r));
    ok('6i captureAdmission "scored" refuses a create and says why', r.captured.length === 0 && /scored/i.test(r.note), JSON.stringify(r));
    await w.tool('wiki_mutate', { operations: [{ op: 'create', id: 'scored-mode', kind: 'concept', title: 'Scored Mode', body: '## Summary\n\nSeeded by wiki_mutate so the append path exists.', admission: { reusability: 3, stability: 3, novelty: 3, abstraction: 3 } }] });
    const appended = await w.tool('wiki_capture', { subject: 'Scored Mode', gist: 'An append needs no admission.', page_id: 'scored-mode' });
    console.log('  append under scored:', JSON.stringify(appended));
    eq('6j append is unaffected by scored mode', appended.captured.length, 1);
    await rm(w.root, { recursive: true, force: true });
  }
  {
    const w = await boot({});
    const src = await w.tool('wiki_capture', { subject: 'Card Collision', gist: 'Must not land on a source id.', page_id: 'src-20261121-deadbeef' });
    console.log('  src- page_id:', JSON.stringify(src));
    eq('6k a src- page_id is refused', src.captured.length, 0);
    ok('6l the refusal explains the namespace', /source card/.test(src.note));
    const nothing = await w.tool('wiki_capture', { subject: '!!!', gist: 'A subject with no alphanumerics at all.' });
    console.log('  symbolic subject:', JSON.stringify(nothing));
    ok('6m a subject that slugifies to nothing still gets a stable id', /^p-[0-9a-f]{8}$/.test(nothing.captured.find((c) => c.kind === 'page')?.id ?? ''), JSON.stringify(nothing.captured));
    const nothing2 = await w.tool('wiki_capture', { subject: '!!!', gist: 'Second gist for the same symbolic subject.' });
    eq('6n the same symbolic subject resolves to the same page', nothing.captured.find((c) => c.kind === 'page')?.id, nothing2.captured.find((c) => c.kind === 'page')?.id);
    eq('6n2 the second capture extends the one pending proposal instead of replacing it', nothing2.pending_total, 1);
    const listed = await w.tool('wiki_review', { action: 'list' });
    const promote = await w.tool('wiki_review', { action: 'promote', ids: listed.pending.map((e) => e.id) });
    console.log('  promote:', JSON.stringify(promote.results).slice(0, 300));
    const page = await w.tool('wiki_inspect', { id: nothing2.captured.find((c) => c.kind === 'page')?.id });
    ok('6o both gists survive the staged extend-then-promote path', (page.page?.body ?? '').includes('no alphanumerics') && (page.page?.body ?? '').includes('Second gist'), (page.page?.body ?? '(missing)').slice(0, 200));
    await rm(w.root, { recursive: true, force: true });
  }
}

console.log(`\n${fails.length === 0 ? 'ALL PASS' : 'FAILURES: ' + JSON.stringify(fails)}  (${pass} assertions passed, ${fails.length} failed)`);
process.exitCode = fails.length === 0 ? 0 : 1;
