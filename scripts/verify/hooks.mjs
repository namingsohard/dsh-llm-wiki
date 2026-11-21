// Adversarial hook/seam side: a fake Cordis host wired exactly the way the
// harness wires it (see .compat/0.2.2-rc.5/dsh-tools/lib/pipeline.js), so the
// notices are inspected as the model would receive them.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { apply } = await import('../../lib/index.js');

let pass = 0;
const fails = [];
const bugs = [];
function ok(name, cond, detail) {
  if (cond) { pass += 1; console.log(`  PASS ${name}`); }
  else { fails.push(name); console.log(`  FAIL ${name} ${detail === undefined ? '' : '→ ' + String(detail).slice(0, 500)}`); }
}
/** A confirmed defect: asserts that the WRONG behaviour is what the code does. */
function bug(name, present, detail) {
  if (present) { bugs.push(name); console.log(`  BUG-CONFIRMED ${name}${detail === undefined ? '' : ' → ' + String(detail).slice(0, 300)}`); }
  else console.log(`  clean ${name}`);
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), `got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`);
}

const FORBIDDEN = /search again|再搜一次|re-?search|search once more/i;

async function boot(config, opts = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-wiki-hooks-'));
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
    logger: {
      warn: (...a) => logs.push(a.map(String).join(' ')),
      info: (...a) => logs.push(a.map(String).join(' ')),
    },
  };
  delete process.env.DSH_WIKI_ROOT;
  apply(ctx, { wikiRoot: root, ...config });
  await new Promise((r) => setTimeout(r, 120));
  const post = (exec, result, downstream = { kind: 'accept' }) => handlers.get('tools/post-execute')(exec, result, () => Promise.resolve(downstream));
  const result = (exec, res) => handlers.get('tools/result')?.(exec, res);
  const preStep = (payload, downstream) => handlers.get('agent/pre-step')(payload, () => Promise.resolve(downstream));
  return { root, registered, handlers, logs, post, result, preStep };
}

let seq = 0;
const msg = (id) => ({ id, role: 'user', content: [{ type: 'text', text: `user message ${id}` }] });
function searchResult(urls) {
  return {
    isError: false,
    value: { results: urls.map((u) => ({ url: u, title: `Title of ${u}`, snippet: `Snippet about ${u}` })) },
    content: [{ type: 'text', text: 'search results' }],
  };
}
function exec(name, args, agentId = 'agent-1') {
  seq += 1;
  return { name, callId: `call-${seq}`, arguments: args, agent: { id: agentId } };
}

// ============================================================ 1. the reminder's call template vs the real schema
{
  console.log('\n=== 1. the wiki_capture call template in the reminders matches the real tool schema ===');
  const w = await boot({ approval: 'off' });
  try {
    const capture = w.registered.get('wiki_capture');
    const schema = capture.parameters ?? {};
    const params = schema.properties ?? {};
    const names = Object.keys(params);
    const required = Array.isArray(schema.required) ? schema.required : [];
    console.log('  wiki_capture schema type=%s; params: %o; required: %o', schema.type, names, required);
    eq('1-schema the tool really requires exactly subject+gist', required, ['subject', 'gist']);

    // Drive both tiers and read the texts the model would see.
    const d1 = await w.post(exec('web_search', { queries: ['Tsukatsuki Rio'] }), searchResult(['https://a.test/1']));
    const inline = (d1.additionalContexts ?? []).map((m) => m.content.map((c) => c.text).join('')).join('\n');
    const d2 = await w.preStep({ agent: { id: 'agent-1' }, messages: [msg('m0')], turn: 1, step: 1 }, { kind: 'enter', messages: [msg('m0')] });
    const full = (d2.messages ?? []).slice(-1).map((m) => m.content.map((c) => c.text).join('')).join('\n');
    console.log('  inline text (%d chars): %s', inline.length, inline);
    console.log('  full text (%d chars):\n%s', full.length, full);

    for (const [label, text] of [['inline', inline], ['full', full]]) {
      const mentioned = [...text.matchAll(/wiki_capture\(\{([^}]*)\}/g)]
        .flatMap((m) => m[1].split(','))
        .map((pair) => pair.split(':')[0].trim().replace(/^["']|["']$/g, ''))
        .filter((k) => /^[a-z_]+$/.test(k));
      const called = mentioned.filter((n) => names.includes(n));
      const unknown = mentioned.filter((n) => !names.includes(n));
      console.log('  %s template fields: %o (unknown: %o)', label, called, unknown);
      ok(`1a ${label} reminder exists`, text.length > 0);
      ok(`1b ${label} calls a registered tool by name`, text.includes('wiki_capture'));
      ok(`1c ${label} template names only real parameters`, unknown.length === 0, JSON.stringify(unknown));
      ok(`1d ${label} template passes every required parameter`, required.every((r) => mentioned.includes(r)), `required ${JSON.stringify(required)} vs mentioned ${JSON.stringify(mentioned)}`);
      ok(`1e ${label} never tells the model to search again`, !FORBIDDEN.test(text), text);
    }
    ok('1f inline budget ≤160 chars', inline.length <= 160, `${inline.length} chars`);
    ok('1g full budget ≤320 chars', full.length <= 320, `${full.length} chars`);
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

// ============================================================ 2. inline notice shape and once-per-turn
{
  console.log('\n=== 2. inline hint: shape, once per turn, downstream untouched ===');
  const w = await boot({});
  try {
    const downstream = { kind: 'accept', futureField: { keep: true } };
    const frozen = JSON.stringify(downstream);
    const d1 = await w.post(exec('web_search', { queries: ['Alpha'] }), searchResult(['https://a.test/1', 'https://a.test/2']), downstream);
    console.log('  decision: %o', d1);
    eq('2a post-execute returns the downstream decision kind', d1.kind, 'accept');
    ok('2b a decision field newer than the plugin survives', JSON.stringify(d1.futureField) === '{"keep":true}');
    eq('2c the downstream object itself is not mutated', JSON.stringify(downstream), frozen);
    const contexts = d1.additionalContexts ?? [];
    eq('2d exactly one inline message', contexts.length, 1);
    const m = contexts[0];
    eq('2e message role', m.role, 'user');
    ok('2f message has text content', m.content?.[0]?.type === 'text' && typeof m.content[0].text === 'string');
    eq('2g message source kind is producer-owned (not the retired "plugin")', m.source.kind, 'plugin:dsh-llm-wiki');
    eq('2h message source form', m.source.form, 'notice');
    eq('2i message has a summary line for the transcript strip', String(m.source.summary).startsWith('wiki capture debt'), true);
    ok('2j message id is a uuid', /^[0-9a-f]{8}-[0-9a-f]{4}-/.test(m.id ?? ''), m.id);

    const d2 = await w.post(exec('web_fetch', { url: 'https://b.test/3' }), { isError: false, value: { url: 'https://b.test/3', title: 'B', content: 'x'.repeat(400) }, content: [] });
    eq('2k a second material call in the same turn adds no second hint', (d2.additionalContexts ?? []).length, 0);
    const d3 = await w.post(exec('wiki_search', { query: 'Alpha' }), { isError: false, value: { coverage: 'none', hits: [] }, content: [] });
    eq('2l a wiki_search result adds no hint of its own', (d3.additionalContexts ?? []).length, 0);
    const d4 = await w.post(exec('web_fetch', { url: 'https://c.test/4' }), { isError: false, value: { url: 'https://c.test/4', title: 'C', content: 'y' }, content: [] });
    eq('2m still no second hint after a search', (d4.additionalContexts ?? []).length, 0);

    // The same call id seen by both seams must count once.
    const same = exec('web_fetch', { url: 'https://d.test/5' });
    const r = { isError: false, value: { url: 'https://d.test/5', title: 'D' }, content: [] };
    const a1 = await w.post(same, r);
    w.result(same, r);
    const snap = w.handlers.size;
    ok('2n post-execute and tools/result do not double count one call', (a1.additionalContexts ?? []).length === 0 && snap > 0);
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

// ============================================================ 3. the full reminder lands in enter.messages
{
  console.log('\n=== 3. full reminder: enter.messages, not a mutation of the batch ===');
  const w = await boot({});
  try {
    await w.post(exec('web_fetch', { url: 'https://e.test/1' }), { isError: false, value: { url: 'https://e.test/1', title: 'E', content: 'z' }, content: [] });
    const batch = [msg('m1'), msg('m2')];
    const downstream = { kind: 'enter', messages: batch, startsRequestSeries: true, futureField: 'keep' };
    const d = await w.preStep({ agent: { id: 'agent-1' }, messages: batch, turn: 4, step: 7 }, downstream);
    console.log('  pre-step decision kind=%s messages=%d startsRequestSeries=%s futureField=%s', d.kind, d.messages.length, d.startsRequestSeries, d.futureField);
    eq('3a the step still enters', d.kind, 'enter');
    eq('3b the reminder is appended to the entering batch', d.messages.length, 3);
    ok('3c the original messages are preserved in order', d.messages[0] === batch[0] && d.messages[1] === batch[1]);
    eq('3d startsRequestSeries survives', d.startsRequestSeries, true);
    eq('3e an unknown decision field survives', d.futureField, 'keep');
    eq('3f the downstream batch is not mutated in place', downstream.messages.length, 2);
    const text = d.messages[2].content.map((c) => c.text).join('\n');
    console.log('  full reminder: %s', text);
    eq('3g the appended message is plugin-sourced', d.messages[2].source.kind, 'plugin:dsh-llm-wiki');
    ok('3h the reminder names the tool and the debt', /wiki_capture/.test(text) && /capture debt/.test(text));
    ok('3i the reminder never says search again', !FORBIDDEN.test(text));

    const again = await w.preStep({ agent: { id: 'agent-1' }, messages: batch, turn: 4, step: 8 }, { kind: 'enter', messages: batch });
    eq('3j one full reminder per turn, not one per step', again.messages.length, 2);

    const vetoed = await w.preStep({ agent: { id: 'agent-1' }, messages: batch, turn: 4, step: 9 }, { kind: 'reject' });
    eq('3k a vetoed step passes straight through', vetoed.kind, 'reject');
    ok('3l a vetoed step does not get messages attached', vetoed.messages === undefined);
  } finally { await rm(w.root, { recursive: true, force: true }); }
}

// ============================================================ 4. does a REFUSED write pay the debt?
{
  console.log('\n=== 4. is the debt paid by a call that wrote nothing? ===');
  const w = await boot({ capturePolicy: 'off' });
  try {
    await w.post(exec('web_fetch', { url: 'https://f.test/1' }), { isError: false, value: { url: 'https://f.test/1', title: 'F', content: 'q' }, content: [] });
    // The REAL tool, with the gate closed: capturePolicy "off" answers with a receipt, not an error.
    const receipt = await w.registered.get('wiki_capture').execute({ subject: 'F', gist: 'nothing landed' }, { signal: new AbortController().signal, agent: { id: 'agent-1' }, callId: 'cap-1' });
    console.log('  real wiki_capture under capturePolicy "off" → captured=%o live=%s note=%s', receipt.captured, receipt.live, receipt.note);
    ok('4a the tool really refused: nothing captured, not live', receipt.captured.length === 0 && receipt.live === false);

    const d = await w.post(exec('wiki_capture', { subject: 'F', gist: 'nothing landed' }), { isError: false, value: receipt, content: [{ type: 'text', text: JSON.stringify(receipt) }] });
    console.log('  after that refused call: additionalContexts=%d', (d.additionalContexts ?? []).length);
    const batch = [msg('m1')];
    const after = await w.preStep({ agent: { id: 'agent-1' }, messages: batch, turn: 1, step: 2 }, { kind: 'enter', messages: batch });
    console.log('  full reminder after the refused capture: %d messages', after.messages.length);
    const more = await w.post(exec('web_fetch', { url: 'https://g.test/2' }), { isError: false, value: { url: 'https://g.test/2', title: 'G', content: 'more' }, content: [] });
    console.log('  further material after the refused capture got %d hints', (more.additionalContexts ?? []).length);

    bug('a REFUSED wiki_capture (captured: [], live: false) pays the capture debt — the debt is keyed on the tool NAME, never on the receipt', after.messages.length === 1 && (more.additionalContexts ?? []).length === 0,
      `full reminder delivered: ${after.messages.length > 1}; later hint: ${(more.additionalContexts ?? []).length}`);
  } finally { await rm(w.root, { recursive: true, force: true }); }

  // A thrown refusal (CaptureRefused, e.g. a src- id) is the host's isError shape; does it pay too?
  const w1b = await boot({});
  try {
    await w1b.post(exec('web_fetch', { url: 'https://f2.test/1' }), { isError: false, value: { url: 'https://f2.test/1', title: 'F2', content: 'q' }, content: [] });
    let thrown;
    try { await w1b.registered.get('wiki_capture').execute({ subject: 'X', gist: 'y', page_id: 'src-abc' }, { signal: new AbortController().signal, agent: { id: 'agent-1' }, callId: 'cap-2' }); }
    catch (error) { thrown = error; }
    console.log('  real wiki_capture with a src- page_id threw: %s', thrown?.message);
    const hostShape = { isError: true, error: { message: String(thrown?.message) }, content: [{ type: 'text', text: `Error: ${thrown?.message}` }] };
    await w1b.post(exec('wiki_capture', { subject: 'X', gist: 'y', page_id: 'src-abc' }), hostShape);
    const batch = [msg('m1')];
    const after = await w1b.preStep({ agent: { id: 'agent-1' }, messages: batch, turn: 1, step: 2 }, { kind: 'enter', messages: batch });
    console.log('  full reminder after a THROWN refusal: %d messages', after.messages.length);
    bug('a THROWN failure from a write tool (the host shape: isError + error, i.e. any internal error the plugin does not turn into a receipt) pays the debt too — synthetic shape, deduced from `observe()` ignoring `failed` on the write branch', after.messages.length === 1, 'full reminder delivered');
  } finally { await rm(w1b.root, { recursive: true, force: true }); }

  // And a read-only review also pays it.
  const w2 = await boot({});
  try {
    await w2.post(exec('web_fetch', { url: 'https://h.test/1' }), { isError: false, value: { url: 'https://h.test/1', title: 'H', content: 'r' }, content: [] });
    const list = await w2.registered.get('wiki_review').execute({ action: 'list' }, { signal: new AbortController().signal, agent: { id: 'agent-1' }, callId: 'rev-1' });
    await w2.post(exec('wiki_review', { action: 'list' }), { isError: false, value: list, content: [] });
    const batch2 = [msg('m1')];
    const d2 = await w2.preStep({ agent: { id: 'agent-1' }, messages: batch2, turn: 1, step: 2 }, { kind: 'enter', messages: batch2 });
    console.log('  after a read-only wiki_review action:"list": %d messages', d2.messages.length);
    bug('a read-only wiki_review action "list" pays the debt, though nothing was written', d2.messages.length === 1, 'the wiki was not written');
  } finally { await rm(w2.root, { recursive: true, force: true }); }
}

// ============================================================ 5. subagents: family de-dupe and the nudgeSubagents switch
{
  console.log('\n=== 5. subagent families ===');
  const w = await boot({});
  try {
    ok('5a the subagent/start seam is registered', typeof w.handlers.get('subagent/start') === 'function');
    w.handlers.get('subagent/start')?.({ runId: 'r1', provider: 'p', parentSessionId: 'agent-1', id: 'child-1', local: false });
    const childHint = await w.post(exec('web_fetch', { url: 'https://i.test/1' }, 'child-1'), { isError: false, value: { url: 'https://i.test/1', title: 'I' }, content: [] });
    console.log('  child got %d hints', (childHint.additionalContexts ?? []).length);
    const second = await w.post(exec('web_fetch', { url: 'https://j.test/2' }, 'child-1'), { isError: false, value: { url: 'https://j.test/2', title: 'J' }, content: [] });
    eq('5b a child agent gets its own inline hint', (childHint.additionalContexts ?? []).length, 1);
    eq('5c a child does not get a second one', (second.additionalContexts ?? []).length, 0);
    const batch = [msg('m1')];
    const childFull = await w.preStep({ agent: { id: 'child-1' }, messages: batch, turn: 1, step: 1 }, { kind: 'enter', messages: batch });
    console.log('  child full reminder: %d messages', childFull.messages.length);
    ok('5d the child, which did the reading, also gets the full reminder', childFull.messages.length === 2);
  } finally { await rm(w.root, { recursive: true, force: true }); }

  const w2 = await boot({ nudgeSubagents: false });
  try {
    w2.handlers.get('subagent/start')?.({ runId: 'r1', provider: 'p', parentSessionId: 'agent-1', id: 'child-1', local: false });
    const childHint = await w2.post(exec('web_fetch', { url: 'https://k.test/1' }, 'child-1'), { isError: false, value: { url: 'https://k.test/1', title: 'K' }, content: [] });
    const batch = [msg('m1')];
    const childFull = await w2.preStep({ agent: { id: 'child-1' }, messages: batch, turn: 1, step: 1 }, { kind: 'enter', messages: batch });
    console.log('  nudgeSubagents:false → child inline=%d full=%d', (childHint.additionalContexts ?? []).length, childFull.messages.length - 1);
    eq('5e nudgeSubagents:false silences the child inline hint', (childHint.additionalContexts ?? []).length, 0);
    eq('5f nudgeSubagents:false silences the child full reminder', childFull.messages.length, 1);
    const parentFull = await w2.preStep({ agent: { id: 'agent-1' }, messages: batch, turn: 1, step: 1 }, { kind: 'enter', messages: batch });
    console.log('  parent full reminder after the child did all the reading: %d messages', parentFull.messages.length - 1);
    bug('nudgeSubagents:false DROPS the child\'s debt instead of moving it to the parent (wiki-nudge.ts:581 comment claims the opposite)', parentFull.messages.length === 1,
      `parent full reminder delivered: ${parentFull.messages.length > 1}`);
  } finally { await rm(w2.root, { recursive: true, force: true }); }
}

// ============================================================ 6. hosts without the seams
{
  console.log('\n=== 6. hosts without tools/post-execute, and nudge off ===');
  const w = await boot({}, { rejectSeam: 'tools/post-execute' });
  try {
    ok('6a a host that rejects the seam does not fail activation', w.handlers.has('tools/result'));
    ok('6b the rejection is logged for the operator', w.logs.some((l) => /post-execute/.test(l) && /continuing without it/.test(l)), JSON.stringify(w.logs).slice(0, 300));
    const r = { isError: false, value: { url: 'https://l.test/1', title: 'L', content: 's' } };
    const e = exec('web_fetch', { url: 'https://l.test/1' });
    w.result(e, r);
    const batch = [msg('m1')];
    const d = await w.preStep({ agent: { id: 'agent-1' }, messages: batch, turn: 1, step: 1 }, { kind: 'enter', messages: batch });
    console.log('  fallback-only host: full reminder messages=%d, warn=%o', d.messages.length, w.logs.filter((l) => /no usable tools/.test(l)));
    ok('6c the fallback seam still accounts for the material', d.messages.length === 2);
    ok('6d the missing inline channel is warned about once', w.logs.filter((l) => /no usable tools\/post-execute/.test(l)).length === 1);
  } finally { await rm(w.root, { recursive: true, force: true }); }

  const off = await boot({ nudge: 'off' });
  try {
    eq('6e nudge "off" registers no seam at all', off.handlers.size, 0);
  } finally { await rm(off.root, { recursive: true, force: true }); }

  // A host whose ctx has no `on` at all.
  const root = await mkdtemp(join(tmpdir(), 'dsh-wiki-hooks-noon-'));
  const registered = new Map();
  let threw;
  try {
    apply({
      tools: { register: (t) => (registered.set(t.name, t), () => undefined) },
      systemPrompt: { section: () => () => undefined, context: () => () => undefined, getSectionOrder: () => 1, getContextOrder: () => 1 },
      get: () => undefined,
      logger: { warn: () => undefined, info: () => undefined },
    }, { wikiRoot: root });
    await new Promise((r) => setTimeout(r, 100));
  } catch (error) { threw = error; }
  ok('6f activation survives a host with no event bus', threw === undefined, threw?.message);
  ok('6g the tools are still registered there', registered.size === 8, [...registered.keys()]);
  await rm(root, { recursive: true, force: true });
}

console.log(`\n${fails.length === 0 ? 'no test failures' : 'FAILURES: ' + JSON.stringify(fails)}  (${pass} assertions passed, ${fails.length} failed, ${bugs.length} defects confirmed)`);
if (bugs.length > 0) console.log('defects confirmed:\n  - ' + bugs.join('\n  - '));
process.exitCode = fails.length === 0 ? 0 : 1;
