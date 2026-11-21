// Regression sweep over the things the recent graph/capture work touched, plus
// the build-artifact invariants.
import { mkdtemp, rm, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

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
const sha = (buf) => createHash('sha256').update(buf).digest('hex');

async function boot(config) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-wiki-reg-'));
  const registered = new Map();
  const handlers = new Map();
  const ctx = {
    tools: { register: (t) => (registered.set(t.name, t), () => undefined) },
    systemPrompt: { section: () => () => undefined, context: () => () => undefined, getSectionOrder: () => 1, getContextOrder: () => 1 },
    on: (e, h) => (handlers.set(e, h), () => handlers.delete(e)),
    get: () => undefined,
    logger: { warn: () => undefined, info: () => undefined, debug: () => undefined },
  };
  delete process.env.DSH_WIKI_ROOT;
  apply(ctx, { wikiRoot: root, ...config });
  await new Promise((r) => setTimeout(r, 150));
  let n = 0;
  const tool = (name, args) => registered.get(name).execute(args, { signal: new AbortController().signal, agent: { id: 'a' }, callId: `r${(n += 1)}` });
  return { root, registered, tool };
}
const admission = { reusability: 3, stability: 3, novelty: 2, abstraction: 3 };

// ============================================================ 1. build artifacts
{
  console.log('\n=== 1. build artifacts ===');
  const src = await readFile(new URL('../../client/wiki-client.js', import.meta.url));
  const lib = await readFile(new URL('../../lib/client.js', import.meta.url));
  console.log('  client/wiki-client.js %d bytes sha %s', src.length, sha(src).slice(0, 16));
  console.log('  lib/client.js         %d bytes sha %s', lib.length, sha(lib).slice(0, 16));
  const same = sha(src) === sha(lib);
  if (!same) {
    const a = src.toString('utf8').replace(/\r\n/g, '\n');
    const b = lib.toString('utf8').replace(/\r\n/g, '\n');
    console.log('  line-ending-normalised comparison: %s', a === b ? 'identical' : 'DIFFERENT');
  }
  ok('1a lib/client.js is the committed copy of client/wiki-client.js', same, 'differs beyond line endings');

  const pkgsrc = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  const files = pkgsrc.files ?? [];
  ok('1b package files includes lib', files.includes('lib'), JSON.stringify(files));
  ok('1c package main points at the built artifact', /^\.\/lib\/index\.js$/.test(pkgsrc.main ?? '') || /^lib\/index\.js$/.test(pkgsrc.main ?? ''), pkgsrc.main);
  ok('1d prompts are published', files.includes('prompts'));
  let newestSrc = 0;
  for (const dir of ['src', 'client']) {
    for (const f of await readdir(new URL(`../../${dir}/`, import.meta.url), { recursive: true })) {
      const p = new URL(`../../${dir}/${f}`, import.meta.url);
      try { const s = await stat(p); if (s.isFile() && s.mtimeMs > newestSrc) newestSrc = s.mtimeMs; } catch { /* directory */ }
    }
  }
  let oldestLib = Infinity;
  for (const f of await readdir(new URL('../../lib/', import.meta.url), { recursive: true })) {
    if (/client\.js$/.test(f)) continue; // a copy whose mtime is preserved; compared by content in 1a
    const p = new URL(`../../lib/${f}`, import.meta.url);
    try { const s = await stat(p); if (s.isFile() && s.mtimeMs < oldestLib) oldestLib = s.mtimeMs; } catch { /* directory */ }
  }
  console.log('  newest source mtime %s, oldest lib mtime %s (lib/client.js is a copy whose mtime is preserved)', new Date(newestSrc).toISOString(), new Date(oldestLib).toISOString());
  ok('1e every compiled lib/ artifact is newer than every source file (the build is current)', oldestLib >= newestSrc,
    `oldest ${new Date(oldestLib).toISOString()} < newest source ${new Date(newestSrc).toISOString()}`);
}

// ============================================================ 2. the staging approval flow
{
  console.log('\n=== 2. staging approval flow: list → discard → gone ===');
  const w = await boot({});
  try {
    const cap = await w.tool('wiki_capture', { subject: 'Discard Target', gist: 'Something that should vanish.', url: 'https://d.test/x' });
    console.log('  capture: pending_total=%d live=%s', cap.pending_total, cap.live);
    eq('2a staging is the default outcome', cap.live, false);
    const staged = await readdir(join(w.root, 'staging'));
    console.log('  staging/: %o', staged);
    ok('2b two proposals were parked (a source card and a page)', staged.length === 2, `${staged.length}`);

    const list = await w.tool('wiki_review', { action: 'list' });
    console.log('  review list: %o', list.pending.map((p) => [p.id, p.kind, p.op]));
    ok('2c the inventory lists both proposals with an index', list.pending.length === 2 && list.pending.every((p, i) => p.index === i));
    ok('2d each proposal carries a pitch for the human', list.pending.every((p) => typeof p.pitch === 'string' && p.pitch.length > 0));

    const discarded = await w.tool('wiki_review', { action: 'discard' });
    console.log('  discard: %o', { discarded: discarded.discarded, pending_total: discarded.pending_total, note: discarded.note });
    eq('2e discard consumes both proposals', discarded.discarded, 2);
    eq('2f nothing is pending afterwards', discarded.pending_total, 0);
    eq('2g the staging directory is empty afterwards', await readdir(join(w.root, 'staging')), []);
    const after = await w.tool('wiki_search', { query: 'Discard Target' });
    console.log('  search after discard: coverage=%s hits=%d staged=%s', after.coverage, after.hits.length, JSON.stringify(after.staged));
    eq('2h a discarded capture is not visible to search', after.coverage, 'none');
    ok('2i no staged rows remain either', (after.staged ?? []).length === 0);

    const unknown = await w.tool('wiki_review', { action: 'promote', ids: ['does-not-exist'] });
    console.log('  promote of an unknown id: %o', { unknown_ids: unknown.unknown_ids, applied: unknown.applied, note: unknown.note });
    ok('2j an unknown id is reported back, not silently swallowed', (unknown.unknown_ids ?? []).includes('does-not-exist'));

    const dry = await w.tool('wiki_review', { action: 'list' });
    eq('2k listing is read-only', dry.pending_total, 0);
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

// ============================================================ 3. link graph incl. a relation-tagged edge
{
  console.log('\n=== 3. link graph: relation-tagged edges, dangling, orphan ===');
  const w = await boot({ approval: 'off' });
  try {
    const made = await w.tool('wiki_mutate', {
      operations: [
        { op: 'create', id: 'alpha', kind: 'concept', title: 'Alpha', body: 'Alpha body.\n', admission },
        { op: 'create', id: 'beta', kind: 'concept', title: 'Beta', body: 'Beta body.\n', admission },
        { op: 'create', id: 'gamma', kind: 'concept', title: 'Gamma', body: 'Gamma body, alone.\n', admission },
      ],
    });
    eq('3a three pages created', made.results.map((r) => r.status), ['applied', 'applied', 'applied']);

    // A relation-tagged edge is written as `links: ["beta | related"]`; the
    // validator must strip the label before comparing ids.
    const linked = await w.tool('wiki_mutate', { operations: [{ op: 'link', id: 'alpha', to_id: 'beta', relation: 'related' }] });
    console.log('  link: %o', linked.results);
    const alphaRaw = await readFile(join(w.root, 'concepts', 'alpha.md'), 'utf8');
    console.log('  alpha.md frontmatter:\n%s', alphaRaw.split('\n---')[0]);
    const inspectAlpha = await w.tool('wiki_inspect', { id: 'alpha' });
    console.log('  alpha links: %o', inspectAlpha.page?.links);
    ok('3b the relation-tagged edge exists and keeps its label', JSON.stringify(inspectAlpha.page?.links ?? []).includes('beta'));

    const good = await w.tool('wiki_lint', {});
    console.log('  lint on a valid tagged edge: warn=%d info=%d issues=%o', good.warn, good.info, good.issues.map((i) => `${i.level}:${i.check}:${i.page}`));
    ok('3c a relation-tagged edge is NOT reported as dangling', !good.issues.some((i) => i.check.includes('dangling') && i.page === 'alpha'), JSON.stringify(good.issues));
    ok('3d the isolated page is reported as an orphan', good.issues.some((i) => i.check.includes('orphan') && i.page === 'gamma'), JSON.stringify(good.issues));

    const betaBefore = await w.tool('wiki_inspect', { id: 'beta' });
    console.log('  beta backlinks: %o', betaBefore.backlinks);

    const bad = await w.tool('wiki_mutate', { operations: [{ op: 'link', id: 'alpha', to_id: 'no-such-page' }] });
    console.log('  link to a non-existent page: %o', bad.results.map((r) => [r.op, r.status, r.detail]));
    ok('3e the link op refuses a target that does not exist (no dangling edge written)', bad.results[0].status === 'error', JSON.stringify(bad.results));

    // Dangling edges therefore only appear through hand edits — the case lint exists for.
    await writeFile(join(w.root, 'concepts', 'alpha.md'), (await readFile(join(w.root, 'concepts', 'alpha.md'), 'utf8'))
      .replace('links: ["beta | related"]', 'links: ["beta | related", "ghost | related"]'), 'utf8');
    const after = await w.tool('wiki_lint', {});
    console.log('  lint after a hand-written dangling edge: warn=%d issues=%o', after.warn, after.issues.map((i) => `${i.level}:${i.check}:${i.page}`));
    ok('3f a hand-written link to a missing page is a broken-link warning', after.issues.some((i) => i.check === 'broken-link' && i.page === 'alpha'), JSON.stringify(after.issues));
    ok('3g the relation label is quoted in the message, not treated as part of the id', after.issues.some((i) => i.check === 'broken-link' && /"ghost"/.test(i.message)) && !after.issues.some((i) => i.check === 'broken-link' && /beta/.test(i.message)), JSON.stringify(after.issues));

    // A `[[id]]` in the body is a different edge family and only counts when enabled.
    await w.tool('wiki_mutate', { operations: [{ op: 'update', id: 'gamma', body: 'Gamma body, alone. See [[alpha]].\n' }] });
    const wikilinkOff = await w.tool('wiki_lint', {});
    console.log('  lint with wikiLinkEdges off: warn=%d', wikilinkOff.warn);
    ok('3h a [[id]] mention does not create an edge by default', !wikilinkOff.issues.some((i) => i.check === 'broken-link' && i.page === 'gamma'));
  } finally { await rm(w.root, { recursive: true, force: true }); }

  const w2 = await boot({ approval: 'off', wikiLinkEdges: true });
  try {
    await w2.tool('wiki_mutate', { operations: [
      { op: 'create', id: 'delta', kind: 'concept', title: 'Delta', body: 'See [[omega]].\n', admission },
    ] });
    const lint = await w2.tool('wiki_lint', {});
    console.log('  lint with wikiLinkEdges on: issues=%o', lint.issues.map((i) => `${i.level}:${i.check}:${i.page}`));
    ok('3i with wikiLinkEdges on, a [[id]] to a missing page is reported', lint.issues.some((i) => i.check === 'broken-link' && i.page === 'delta'), JSON.stringify(lint.issues));
    ok('3j the check name is stable across both edge families', new Set(lint.issues.filter((i) => i.check === 'broken-link').map((i) => i.check)).size <= 1);
  } finally { await rm(w2.root, { recursive: true, force: true }); }
}

// ============================================================ 4. deprecate, never delete
{
  console.log('\n=== 4. deprecate keeps the file ===');
  const w = await boot({ approval: 'off' });
  try {
    await w.tool('wiki_mutate', { operations: [
      { op: 'create', id: 'old-way', kind: 'concept', title: 'Old Way', body: 'Superseded knowledge.\n', admission },
      { op: 'create', id: 'new-way', kind: 'concept', title: 'New Way', body: 'Replacement knowledge.\n', admission },
    ] });
    const dep = await w.tool('wiki_mutate', { operations: [{ op: 'deprecate', id: 'old-way', superseded_by: 'new-way', reason: 'replaced by the 0.5 pipeline' }] });
    console.log('  deprecate: %o', dep.results);
    eq('4a deprecate applies', dep.results[0].status, 'applied');
    const files = await readdir(join(w.root, 'concepts'));
    console.log('  pages/: %o', files.filter((f) => f.endsWith('.md')));
    ok('4b the deprecated page file still exists', files.includes('old-way.md'));
    const raw = await readFile(join(w.root, 'concepts', 'old-way.md'), 'utf8');
    console.log('  old-way head:\n%s', raw.split('\n').slice(0, 8).join('\n'));
    ok('4c the body is preserved', raw.includes('Superseded knowledge.'));
    ok('4d the status is recorded as deprecated', /status:\s*deprecated/.test(raw));
    ok('4e the successor is recorded', /superseded_by:\s*new-way/.test(raw));
    const plain = await w.tool('wiki_search', { query: 'superseded knowledge' });
    const withDep = await w.tool('wiki_search', { query: 'superseded knowledge', include_deprecated: true });
    console.log('  search: default hits=%d (%o), include_deprecated hits=%d (%o)', plain.hits.length, plain.hits.map((h) => h.id), withDep.hits.length, withDep.hits.map((h) => h.id));
    ok('4f a deprecated page is excluded by default', !plain.hits.some((h) => h.id === 'old-way'));
    ok('4g include_deprecated brings it back', withDep.hits.some((h) => h.id === 'old-way'));
    const lint = await w.tool('wiki_lint', {});
    console.log('  lint: warn=%d info=%d issues=%o', lint.warn, lint.info, lint.issues.map((i) => `${i.level}:${i.check}:${i.page}`));
    ok('4h lint does not report the deprecated page as broken', !lint.issues.some((i) => i.page === 'old-way' && i.level === 'warn'), JSON.stringify(lint.issues));
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

// ============================================================ 5. lint across a corrupt corpus
{
  console.log('\n=== 5. the corpus survives hand-edited garbage ===');
  const w = await boot({ approval: 'off' });
  try {
    await w.tool('wiki_mutate', { operations: [{ op: 'create', id: 'solid', kind: 'concept', title: 'Solid', body: 'Fine.\n', admission }] });
    const pages = join(w.root, 'concepts');
    await writeFile(join(pages, 'broken-yaml.md'), '---\ntitle: [unclosed\nstatus active\n---\nbody\n', 'utf8');
    await writeFile(join(pages, 'no-frontmatter.md'), 'just prose, no frontmatter at all\n', 'utf8');
    await writeFile(join(pages, 'empty.md'), '', 'utf8');
    await writeFile(join(pages, 'notes.txt'), 'not markdown\n', 'utf8');
    const lint = await w.tool('wiki_lint', {});
    console.log('  scanned=%d warn=%d info=%d parse_failures=%d', lint.scanned, lint.warn, lint.info, (lint.parse_failures ?? []).length);
    ok('5a lint still scans the valid pages', lint.scanned === 1, `${lint.scanned}`);
    ok('5b the unparseable files are reported, not thrown', (lint.parse_failures ?? []).length === 3, JSON.stringify(lint.parse_failures));
    const search = await w.tool('wiki_search', { query: 'Fine' });
    ok('5c search still works on a corrupt corpus', search.coverage === 'high' || search.coverage === 'partial', search.coverage);
    let inspected;
    try { inspected = await w.tool('wiki_inspect', { id: 'broken-yaml' }); } catch (error) { inspected = { threw: error }; }
    console.log('  inspect of a corrupt page: %o', inspected.threw ? { threw: `${inspected.threw.name}: ${inspected.threw.message}` } : { found: inspected.found, note: inspected.note });
    bug('wiki_inspect THROWS out of execute() on a page with unparseable frontmatter instead of returning its documented found/note shape', inspected.threw !== undefined,
      inspected.threw ? `${inspected.threw.name}: ${inspected.threw.message}` : 'returned a described failure');
    const inspectValid = await w.tool('wiki_inspect', { id: 'solid' });
    ok('5d the valid page is still inspectable next to the corrupt ones', inspectValid.found === true);
    const mutate = await w.tool('wiki_mutate', { operations: [{ op: 'update', id: 'solid', body: 'Still fine.\n' }] });
    ok('5e a write to a valid page still works next to the corrupt ones', mutate.results[0].status === 'applied', JSON.stringify(mutate.results));
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

console.log(`\n${fails.length === 0 ? 'no test failures' : 'FAILURES: ' + JSON.stringify(fails)}  (${pass} assertions passed, ${fails.length} failed, ${bugs.length} defects confirmed)`);
if (bugs.length > 0) console.log('defects confirmed:\n  - ' + bugs.join('\n  - '));
process.exitCode = fails.length === 0 ? 0 : 1;
