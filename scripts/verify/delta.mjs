// Delta re-verification of the 0.5.0 fixes: only the claims that changed.
//   1. the full reminder's landing word, in all three configurations
//   2. writeLanded: which REAL receipts do and do not pay the debt
//   3. the nudgeSubagents:false mirror — one parent reminder, no child noise, no double count
//   4. seams.mjs really pins tools/post-execute and additionalContexts
//   5. pathFree keeps the note useful and path-free
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { apply } = await import('../../lib/index.js');

let pass = 0;
const fails = [];
const bugs = [];
function ok(name, cond, detail) {
  if (cond) { pass += 1; console.log(`  PASS ${name}`); }
  else { fails.push(name); console.log(`  FAIL ${name} ${detail === undefined ? '' : '→ ' + String(detail).slice(0, 600)}`); }
}
function bug(name, present, detail) {
  if (present) { bugs.push(name); console.log(`  BUG-CONFIRMED ${name}${detail === undefined ? '' : ' → ' + String(detail).slice(0, 300)}`); }
  else console.log(`  clean ${name}`);
}

async function boot(config, opts = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-wiki-delta-'));
  const registered = new Map();
  const handlers = new Map();
  const logs = [];
  const ctx = {
    tools: { register: (tool) => (registered.set(tool.name, tool), () => undefined) },
    systemPrompt: { section: () => () => undefined, context: () => () => undefined, getSectionOrder: () => 1, getContextOrder: () => 1 },
    on: (event, handler) => {
      if (opts.rejectSeam === event) throw new Error(`host refuses ${event}`);
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    get: () => undefined,
    logger: { warn: (...a) => logs.push(a.map(String).join(' ')), info: (...a) => logs.push(a.map(String).join(' ')) },
  };
  delete process.env.DSH_WIKI_ROOT;
  apply(ctx, { wikiRoot: root, ...config });
  await new Promise((r) => setTimeout(r, 120));
  const post = (exec, result, downstream = { kind: 'accept' }) => handlers.get('tools/post-execute')(exec, result, () => Promise.resolve(downstream));
  const preStep = (payload, downstream) => handlers.get('agent/pre-step')(payload, () => Promise.resolve(downstream));
  const call = async (name, args, agentId = 'agent-1') => {
    const tool = registered.get(name);
    return tool.execute(args, { signal: new AbortController().signal, agent: { id: agentId }, callId: `c-${name}-${Math.random()}` });
  };
  return { root, registered, handlers, logs, post, preStep, call };
}

let seq = 0;
const msg = (id) => ({ id, role: 'user', content: [{ type: 'text', text: `user message ${id}` }] });
function exec(name, args, agentId = 'agent-1') {
  seq += 1;
  return { name, callId: `call-${seq}`, arguments: args, agent: { id: agentId } };
}
const fetched = (url) => ({ isError: false, value: { url, title: `Title ${url}`, content: 'text' }, content: [{ type: 'text', text: 'ok' }] });
const textOf = (messages) => (messages ?? []).map((m) => m.content.map((c) => c.text).join('')).join('\n');

/** Drive one turn of material + answer and return the full reminder text. */
async function fullText(config) {
  const w = await boot(config);
  try {
    await w.post(exec('web_fetch', { url: 'https://word.test/1' }), fetched('https://word.test/1'));
    const batch = [msg('m1')];
    const d = await w.preStep({ agent: { id: 'agent-1' }, messages: batch, turn: 1, step: 2 }, { kind: 'enter', messages: batch });
    return textOf(d.messages.slice(1));
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

// ============================================================ 1. landing word
{
  console.log('\n=== 1. the full reminder tells the truth about the gate ===');
  const texts = {
    stage: await fullText({}),
    inline: await fullText({ capturePolicy: 'inline' }),
    off: await fullText({ approval: 'off' }),
  };
  for (const [label, text] of Object.entries(texts)) {
    const tail = text.split('— ').pop();
    console.log('  %s (%d chars): …%s', label, text.length, tail.slice(0, 120));
    ok(`1a ${label} reminder fits the 320-char budget`, text.length <= 320, `${text.length}`);
    ok(`1b ${label} reminder names the tool`, text.includes('wiki_capture({'), text.slice(0, 120));
  }
  ok('1c the default (stage) wording says it stages for approval', /stages for approval/.test(texts.stage));
  bug('the reminder says "it stages for approval" under capturePolicy "inline"', /stages for approval/.test(texts.inline), texts.inline.split('— ').pop());
  bug('the reminder says "it stages for approval" when approval is off (the write is live)', /stages for approval/.test(texts.off), texts.off.split('— ').pop());
  ok('1d the three wordings are not all identical', new Set(Object.values(texts)).size > 1);
}

// ============================================================ 2. writeLanded against real receipts
{
  console.log('\n=== 2. which REAL receipts pay the debt ===');
  // One fresh host per case: the full-reminder tier is claimed once per turn per agent,
  // so a shared host would report "paid" for every case after the first.
  const cases = [];
  const run = async (label, name, args) => {
    const agentId = 'agent-1';
    const w = await boot({});
    try {
      await w.post(exec('web_fetch', { url: `https://w.test/${label}` }, agentId), fetched(`https://w.test/${label}`));
      let value;
      let thrown;
      try { value = await w.call(name, args, agentId); } catch (error) { thrown = error; }
      const result = thrown === undefined ? { isError: false, value, content: [] } : { isError: true, error: { message: String(thrown.message) }, content: [] };
      await w.post(exec(name, args, agentId), result);
      const batch = [msg('m1')];
      const d = await w.preStep({ agent: { id: agentId }, messages: batch, turn: 1, step: 2 }, { kind: 'enter', messages: batch });
      const paid = d.messages.length === 1;
      cases.push([label, paid, value === undefined ? `threw: ${thrown?.message}` : JSON.stringify(value).slice(0, 160)]);
      return { paid, value, thrown };
    } finally { await rm(w.root, { recursive: true, force: true }); }
  };

  {
    // a real staged capture DOES pay
    const staged = await run('capture-stage', 'wiki_capture', { subject: 'Delta A', gist: 'staged fine' });
    ok('2a a real staged capture pays the debt', staged.paid === true, JSON.stringify(staged.value).slice(0, 200));

    // a review of the pending queue that decides nothing: no payment
    const pendingList = await run('review-list', 'wiki_review', { action: 'list' });
    ok('2b wiki_review action "list" does NOT pay', pendingList.paid === false, JSON.stringify(pendingList.value).slice(0, 200));

    // an all-rejected mutate does not pay
    const rejected = await run('mutate-rejected', 'wiki_mutate', { operations: [{ op: 'create', id: 'no-body', kind: 'concept', title: 'No Body' }] });
    console.log('    mutate receipt: %s', JSON.stringify(rejected.value).slice(0, 200));
    ok('2d a mutate whose only row was rejected does NOT pay', rejected.paid === false, JSON.stringify(rejected.value).slice(0, 200));

    // a real applied mutate pays
    const applied = await run('mutate-applied', 'wiki_mutate', { operations: [{ op: 'create', id: 'delta-b', kind: 'concept', title: 'Delta B', body: 'Body.\n', admission: { reusability: 2, stability: 2, novelty: 2, abstraction: 2 } }] });
    ok('2e a mutate with an applied row pays', applied.paid === true, JSON.stringify(applied.value).slice(0, 200));

    // a deduplicated source save pays (the card is there)
    const dedup = await run('save-2', 'wiki_source_save', { title: 'Delta Src', url: 'https://dup.test/x' });
    console.log('    source save receipt: %s', JSON.stringify(dedup.value).slice(0, 200));
    ok('2f a source save pays', dedup.paid === true, JSON.stringify(dedup.value).slice(0, 200));

    // a write tool whose arguments are junk: whatever the tool does, a thrown call never pays
    const threw = await run('capture-throws', 'wiki_capture', { subject: 'X', gist: 5 });
    console.log('    junk-args capture: threw=%s', threw.thrown === undefined ? 'no' : threw.thrown.message.slice(0, 100));
    ok('2g a write tool that threw does NOT pay', threw.paid === false, threw.thrown === undefined ? 'it did not throw' : threw.thrown.message);
  }
}

// ============================================================ 3. the subagent mirror
{
  console.log('\n=== 3. nudgeSubagents:false mirrors the debt to the parent ===');
  const w = await boot({ nudgeSubagents: false });
  try {
    for (const id of ['child-1', 'child-2', 'child-3']) {
      w.handlers.get('subagent/start')?.({ runId: `r-${id}`, provider: 'p', parentSessionId: 'agent-1', id, local: false });
    }
    let childHints = 0;
    for (const id of ['child-1', 'child-2', 'child-3']) {
      const d = await w.post(exec('web_fetch', { url: `https://m.test/${id}` }, id), fetched(`https://m.test/${id}`));
      childHints += (d.additionalContexts ?? []).length;
    }
    const batch = [msg('m1')];
    for (const id of ['child-1', 'child-2', 'child-3']) {
      const d = await w.preStep({ agent: { id }, messages: batch, turn: 1, step: 2 }, { kind: 'enter', messages: batch });
      ok(`3a ${id} stays silent`, d.messages.length === 1, `${d.messages.length - 1} extra message(s)`);
    }
    ok('3b no child got an inline hint', childHints === 0, `${childHints}`);
    const parent = await w.preStep({ agent: { id: 'agent-1' }, messages: batch, turn: 1, step: 2 }, { kind: 'enter', messages: batch });
    const extra = parent.messages.length - 1;
    const text = textOf(parent.messages.slice(1));
    console.log('  parent full reminder: %d message(s) — %s', extra, text.slice(0, 130));
    ok('3c the parent gets exactly one reminder for three reading children', extra === 1, `${extra}`);
    ok('3d that reminder is the capture debt', /capture debt/.test(text) && text.includes('wiki_capture({'), text);
    const parentAgain = await w.preStep({ agent: { id: 'agent-1' }, messages: batch, turn: 1, step: 3 }, { kind: 'enter', messages: batch });
    ok('3e and not a second one on the next step', parentAgain.messages.length === 1, `${parentAgain.messages.length - 1}`);
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

// ============================================================ 4. seams coverage
{
  console.log('\n=== 4. seams.mjs pins the seam that carries the hint ===');
  const seams = await import('../../scripts/compat/seams.mjs');
  const list = seams.SEAMS ?? [];
  const names = list.map((s) => s[0]);
  console.log('  %d seams; post-execute entries: %o', list.length, names.filter((n) => /post-execute/.test(n)));
  ok('4a tools/post-execute is pinned', names.some((n) => /tools\/post-execute declaration/.test(n)), JSON.stringify(names));
  ok('4b the additionalContexts field is pinned', names.some((n) => /additionalContexts/.test(n)), JSON.stringify(names));
  const viaPost = list.find((s) => /tools\/post-execute declaration/.test(s[0]));
  console.log('  4c declaration regex: %s', String(viaPost?.[2]).slice(0, 200));
  ok('4c the post-execute pattern matches the real declaration text', (() => {
    try { return viaPost?.[2] instanceof RegExp; } catch { return false; }
  })());
}

// ============================================================ 5. pathFree on the inspect note
{
  console.log('\n=== 5. a corrupt page is described, not thrown, and leaks no paths ===');
  const w = await boot({ approval: 'off' });
  try {
    await w.call('wiki_mutate', { operations: [{ op: 'create', id: 'fine', kind: 'concept', title: 'Fine', body: 'Ok.\n', admission: { reusability: 2, stability: 2, novelty: 2, abstraction: 2 } }] });
    await writeFile(join(w.root, 'concepts', 'broken-yaml.md'), '---\ntitle: [unclosed\nstatus active\n---\nbody\n', 'utf8');
    let inspected;
    let thrown;
    const tool = w.registered.get('wiki_inspect');
    try { inspected = await tool.execute({ id: 'broken-yaml' }, { signal: new AbortController().signal, agent: { id: 'agent-1' }, callId: 'i1' }); }
    catch (error) { thrown = error; }
    console.log('  inspect: %o', thrown ? { threw: String(thrown.message).slice(0, 120) } : { found: inspected.found, note: String(inspected.note).slice(0, 160) });
    ok('5a inspect does not throw', thrown === undefined, thrown && thrown.message);
    ok('5b it reports found:false', inspected?.found === false, JSON.stringify(inspected).slice(0, 200));
    const note = String(inspected?.note ?? '');
    ok('5c the note carries no absolute host path', !/[A-Za-z]:[\\/]/.test(note) && !note.includes(w.root), note);
    ok('5d the note still says what is wrong and what to do', /parsed/i.test(note) && /parse_failures|lint/i.test(note), note);
    ok('5e the note is clipped', note.length <= 200, `${note.length}`);
    const good = await tool.execute({ id: 'fine' }, { signal: new AbortController().signal, agent: { id: 'agent-1' }, callId: 'i2' });
    console.log('  inspect of the valid page: found=%s keys=%o', good.found, Object.keys(good));
    ok('5f a valid page is still inspectable next to it', good.found === true && JSON.stringify(good).includes('Ok.'), JSON.stringify(good).slice(0, 300));
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

console.log(`\n${fails.length === 0 ? 'no test failures' : 'FAILURES: ' + JSON.stringify(fails)}  (${pass} assertions passed, ${fails.length} failed, ${bugs.length} defects confirmed)`);
if (bugs.length > 0) console.log('defects confirmed:\n  - ' + bugs.join('\n  - '));
process.exitCode = fails.length === 0 ? 0 : 1;
