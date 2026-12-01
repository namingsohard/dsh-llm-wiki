// Smoke test for the BUILT artifact: loads lib/index.js with plain Node (no
// bundler) and drives the knowledge loop against a temporary wiki root.
// Pass 1 runs the default write gate end to end: proposal -> staging -> user
// approval through the harness seam -> live, searchable, grounded knowledge.
// Pass 2 re-runs the loop with approval: "off" (direct writes) and checks the
// link-only source card. Pass 3 simulates the agent loop around capture debt;
// pass 4 checks that `nudge: off` registers nothing; pass 5 drives the one-call
// capture path (`wiki_capture`) through staging into live knowledge.
// Run with `pnpm smoke` after `pnpm build`.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const { name, inject, Config, apply } = await import('../lib/index.js');

assert.equal(name, 'wiki');
assert.deepEqual(inject, ['tools', 'systemPrompt']);
assert.ok(Config, 'Config schema exported');

const EIGHT = [
  'wiki_capture',
  'wiki_guide',
  'wiki_inspect',
  'wiki_lint',
  'wiki_mutate',
  'wiki_review',
  'wiki_search',
  'wiki_source_save',
];

function makeCtx(approvalOutcome) {
  const registered = new Map();
  const sections = [];
  const contexts = [];
  const asked = [];
  const handlers = new Map();
  const ctx = {
    tools: { register: (tool) => (registered.set(tool.name, tool), () => undefined) },
    systemPrompt: {
      section: (s) => (sections.push(s), () => undefined),
      context: (c) => (contexts.push(c), () => undefined),
      getSectionOrder: () => 2000,
      getContextOrder: () => 120,
    },
    // Harness event seams (agent loop + tool pipeline), as cordis exposes them.
    on: (event, handler) => (handlers.set(event, handler), () => handlers.delete(event)),
    // cordis' optional service lookup: the plugin asks for 'approval' and copes
    // with a deployment that composes none.
    get: (serviceName) => (serviceName === 'approval' && approvalOutcome !== undefined
      ? { request: async (req) => (asked.push(req), approvalOutcome) }
      : undefined),
    logger: { warn: (...a) => console.warn('[warn]', ...a), info: () => undefined },
  };
  return { ctx, registered, sections, contexts, asked, handlers };
}

async function boot(config, approvalOutcome) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-wiki-smoke-'));
  const host = makeCtx(approvalOutcome);
  delete process.env.DSH_WIKI_ROOT;
  apply(host.ctx, { wikiRoot: root, ...config });
  await new Promise((r) => setTimeout(r, 100));
  const exec = { signal: new AbortController().signal, agent: { id: 'agent-1' }, callId: 'call-1' };
  return {
    root,
    ...host,
    exec,
    call: async (tool, args, at = exec) => await host.registered.get(tool).execute(args, at),
  };
}

const GOOD = { reusability: 3, stability: 3, novelty: 2, abstraction: 3 };

// ---------------------------------------------------------------- pass 1: gate
{
  const wiki = await boot({}, 'allowed-once');
  try {
    assert.deepEqual([...wiki.registered.keys()].sort(), EIGHT);
    assert.equal(wiki.sections.length, 1);
    assert.equal(wiki.sections[0].name, 'tool:wiki');
    const prompt = wiki.sections[0].text();
    assert.ok(prompt.includes('DSH-Wiki') && prompt.includes('wiki_guide'));
    assert.ok(prompt.length < 1400, `resident prompt should stay small, got ${prompt.length} chars`);
    assert.ok(!prompt.includes('Knowledge Extraction'), 'playbooks must not be inlined');

    // Live state rides in the runtime-context snapshot: an append on change,
    // never a rewrite of the cached system-prompt prefix.
    assert.equal(wiki.contexts.length, 1);
    assert.equal(wiki.contexts[0].name, 'wiki:state');
    assert.ok(wiki.contexts[0].text().startsWith('Wiki state: empty'), 'a fresh wiki reports itself empty');

    const empty = await wiki.call('wiki_search', { query: 'context compaction strategies' });
    assert.equal(empty.coverage, 'none');
    assert.equal(empty.need_web, true);
    assert.ok(empty.next_step.includes('web_search'), 'verdict must name the next call');
    assert.equal(empty.guide_topic, 'extraction');

    const saved = await wiki.call('wiki_source_save', {
      title: 'Anthropic — Effective context engineering for AI agents',
      url: 'https://example.com/ctx',
      why: 'the mechanism behind DSH compaction; reused by any long-session task',
    });
    assert.equal(saved.staged, true, 'a gated source save must not write live');
    assert.match(saved.staged_as, /^src-[0-9a-f]{8}$/);

    const mutated = await wiki.call('wiki_mutate', {
      operations: [
        {
          op: 'create',
          kind: 'concept',
          title: 'Context Compaction',
          body: 'Compaction summarizes older turns so long tasks fit the context window. Apply near the threshold, keep artifacts, re-inject summaries.',
          tags: ['llm', 'context'],
          sources: [saved.id],
          links: ['dsh | used in'],
          admission: GOOD,
          why: 'reusable mechanism, stable across releases, learned from a primary source',
          note: 'learned from context-engineering article',
        },
        {
          op: 'create',
          kind: 'concept',
          title: 'Today in standup',
          body: 'Bob mentioned the build broke at 9am.',
          admission: { reusability: 0, stability: 0, novelty: 1, abstraction: 0 },
        },
      ],
    });
    assert.equal(mutated.staged, 1, 'the admitted op is held');
    assert.equal(mutated.applied, 0, 'nothing is live before approval');
    assert.equal(mutated.results[1].status, 'rejected', 'the transient event fails admission at stage time');
    assert.equal(mutated.pending_total, 2);

    const before = await wiki.call('wiki_search', { query: 'context compaction' });
    // 0.5: pending proposals are visible to the search that would keep re-crawling
    // the same subject, as a distinct verdict that can never read as `high`.
    assert.equal(before.coverage, 'staged');
    assert.equal(before.need_web, true, 'a staged proposal is not knowledge yet');
    assert.equal(before.hits[0].staged, true);
    assert.match(before.pending_note, /await the user's approval/);
    assert.equal(before.hits[0].id, 'context-compaction');

    const listed = await wiki.call('wiki_review', { action: 'list' });
    assert.equal(listed.pending.length, 2);
    assert.equal(listed.pending[1].reason, 'reusable mechanism, stable across releases, learned from a primary source');
    assert.equal(wiki.asked.length, 0, 'listing must not prompt the user');

    const promoted = await wiki.call('wiki_review', {});
    assert.equal(wiki.asked.length, 1, 'one auditable ask per review');
    assert.ok(wiki.asked[0].reason.includes('Context Compaction'), 'the ask must carry the pitch');
    // The approval card renders `reason` as plain text in one div: newlines
    // collapse, so the items have to be separable some other way.
    assert.ok(!wiki.asked[0].reason.includes('\n'), 'the pitch must be a single line');
    assert.ok(wiki.asked[0].reason.includes('①'), 'items need markers that survive the collapse');
    assert.equal(wiki.sections[0].text(), prompt, 'the resident section must not change mid-session');
    const state = wiki.contexts[0].text();
    assert.ok(!/\d+ (page|proposal)/.test(state), 'the snapshot stays coarse: buckets, not counters');
    assert.ok(state.includes('staging/'), 'the staging reminder stays latched after the promote');
    assert.equal(promoted.applied, 2);
    assert.equal(promoted.pending_total, 0);

    const found = await wiki.call('wiki_search', { query: 'context compaction' });
    assert.equal(found.coverage, 'high');
    assert.equal(found.hits[0].id, 'context-compaction');
    assert.ok(found.next_step.includes('wiki_inspect({ id: "context-compaction" })'));

    const inspected = await wiki.call('wiki_inspect', { id: 'context-compaction' });
    assert.equal(inspected.found, true);
    assert.equal(inspected.sources[0].url, 'https://example.com/ctx');

    const lint = await wiki.call('wiki_lint', {});
    assert.ok(lint.issues.some((i) => i.check === 'broken-link' && i.page === 'context-compaction'));

    const guide = await wiki.call('wiki_guide', { topic: 'mutation' });
    assert.equal(guide.found, true);
    assert.ok(guide.playbook.includes('Incremental Mutation'));

    // An unanswered prompt is not a verdict on the content: the batch stays parked
    // where the user can still promote or drop it. A session that disables prompts
    // (full access) rejects every approval request automatically, so `rejected` can
    // arrive for a prompt nobody ever saw — deleting the queue on that signal loses
    // staged knowledge for good, while keeping it costs one entry `discard` removes.
    const stubborn = await boot({}, 'rejected');
    try {
      await stubborn.call('wiki_mutate', { operations: [{ op: 'create', title: 'Held Back', body: 'x', admission: GOOD }] });
      const refused = await stubborn.call('wiki_review', {});
      assert.equal(refused.applied, 0);
      assert.equal(refused.discarded, 0);
      assert.ok(refused.note.includes('stay in staging/'));
      const afterRefusal = await stubborn.call('wiki_review', { action: 'list' });
      assert.equal(afterRefusal.pending_total, 1, 'an unanswered review keeps the queue');
      const stillEmpty = await stubborn.call('wiki_search', { query: 'held back' });
      // Staging is not the live wiki: 0.5 lets search *see* a pending proposal as
      // `staged` coverage, but nothing about it is answerable knowledge yet.
      assert.equal(stillEmpty.coverage, 'staged', 'a parked proposal is not live knowledge');
      const dropped = await stubborn.call('wiki_review', { action: 'discard' });
      assert.equal(dropped.discarded, 1, 'only an explicit discard removes it');
    } finally {
      await rm(stubborn.root, { recursive: true, force: true });
    }

    // No approval channel composed: gated writes fail closed, they never sneak through.
    // And nobody having seen the proposal is not a decision, so it survives.
    const headless = await boot({}, undefined);
    try {
      await headless.call('wiki_mutate', { operations: [{ op: 'create', title: 'Orphan Proposal', body: 'x', admission: GOOD }] });
      const blocked = await headless.call('wiki_review', {});
      assert.equal(blocked.applied, 0);
      assert.equal(blocked.discarded, 0);
      assert.ok(blocked.note.includes('no approval channel'), blocked.note);
      assert.equal((await headless.call('wiki_review', { action: 'list' })).pending_total, 1);
    } finally {
      await rm(headless.root, { recursive: true, force: true });
    }
  } finally {
    await rm(wiki.root, { recursive: true, force: true });
  }
}

// ----------------------------------------------------- pass 2: approval "off"
{
  const wiki = await boot({ approval: 'off' }, undefined);
  try {
    const saved = await wiki.call('wiki_source_save', { title: 'Direct save', url: 'https://example.com/d' });
    assert.equal(saved.staged, false);
    assert.ok(saved.bytes < 400, `a source card must stay tiny, got ${saved.bytes} bytes`);
    const card = await wiki.call('wiki_inspect', { id: saved.id });
    assert.ok(card.page.body.includes('https://example.com/d'), 'the card must keep the link');
    assert.ok(card.page.body.includes('not stored here'), 'the card must say it stores no text');
    const mutated = await wiki.call('wiki_mutate', { operations: [{ op: 'create', title: 'Direct Page', body: 'Body.', admission: GOOD, sources: [saved.id] }] });
    assert.equal(mutated.applied, 1);
    const found = await wiki.call('wiki_search', { query: 'direct page' });
    assert.equal(found.coverage, 'high');
    const review = await wiki.call('wiki_review', { action: 'list' });
    assert.equal(review.pending_total, 0, 'nothing queues when the gate is off');
  } finally {
    await rm(wiki.root, { recursive: true, force: true });
  }
}

// ------------------------------------------------------ pass 3: capture debt
{
  const wiki = await boot({ approval: 'off' }, undefined);
  try {
    assert.deepEqual(
      [...wiki.handlers.keys()].sort(),
      ['agent/pre-step', 'subagent/start', 'tools/post-execute', 'tools/result'],
      'the nudge observes the tool pipeline and the step boundary, never the turn boundary',
    );
    const preStep = wiki.handlers.get('agent/pre-step');
    // `tools/post-execute` is the waterfall that can ride the very tool result
    // that created the debt: delegate downstream first, then add context.
    const postExec = wiki.handlers.get('tools/post-execute');
    // `tools/result` is an emit over the frozen outcome: no `next`, no decision.
    const result = wiki.handlers.get('tools/result');
    const agent = { id: 'researcher' };
    // One and the same decision object is handed in every time: the fold must
    // never mutate it, and a broken implementation would grow this batch.
    const enter = { kind: 'enter', messages: [] };
    const accept = { kind: 'accept' };
    let callId = 0;
    const tool = (toolName, value, args = {}) => ({
      name: toolName,
      agent,
      arguments: args,
      callId: `call-${(callId += 1)}`,
      value: { value },
    });
    // `additionalContexts` carries messages, not bare strings.
    const flatten = (context) => {
      if (typeof context === 'string') return context;
      const blocks = context?.content ?? [];
      return blocks.map((block) => (typeof block === 'string' ? block : block.text ?? '')).join('\n');
    };
    const inlineText = async (exec) => {
      const decision = await postExec(exec, exec.value, async () => accept);
      assert.equal(decision.kind, 'accept', 'the downstream decision is returned, not replaced');
      return (decision.additionalContexts ?? []).map(flatten).join('\n');
    };

    // A quiet turn: the agent only reads its own workspace, so nothing is owed.
    await preStep({ agent, turn: 1 }, async () => enter);
    assert.equal(result(tool('read', {}), tool('read', {}).value), undefined, 'observation returns nothing');
    assert.equal(await inlineText(tool('read', {})), '', 'a workspace read is not external material');
    let decision = await preStep({ agent, turn: 1 }, async () => enter);
    assert.equal(decision.messages.length, 0, 'a turn that never left the wiki gets no reminder');

    // The turn users reported: ask the wiki, get nothing, go to the web.
    assert.equal(await inlineText(tool('wiki_search', { hits: [], coverage: 'none' }, { query: '调月梨音' })), '', 'a search is not material');
    const hint = await inlineText(tool('web_fetch', { results: [{ url: 'https://kivo.wiki/cards/tsukatsuki-rio' }] }, { url: 'https://kivo.wiki/cards/tsukatsuki-rio' }));
    assert.match(hint, /wiki_capture/, 'the hint names the one call that pays the debt');
    assert.ok(hint.length <= 160, `the inline hint must stay tiny, got ${hint.length} chars`);
    assert.ok(!/search again|再搜/i.test(hint), 'the hint must not invite a second search');

    decision = await preStep({ agent, turn: 1 }, async () => enter);
    assert.equal(decision.messages.length, 1, 'one reminder folded into the next step');
    const text = decision.messages[0].content[0].text;
    assert.match(text, /wiki_capture\(/, 'the reminder carries the capture template');
    assert.ok(!/search again|再搜/i.test(text), 'the reminder must not invite a second search');
    assert.equal(decision.messages[0].role, 'user');
    // Session format v4 (dsh 0.1.7+) refuses `kind: 'plugin'` on the append path.
    assert.equal(decision.messages[0].source.kind, 'plugin:dsh-llm-wiki', 'the reminder is producer-sourced, not a fake user turn');
    assert.equal(decision.messages[0].source.form, 'notice');
    assert.ok(!('plugin' in decision.messages[0].source), 'no retired `plugin` wrapper field');
    assert.equal(enter.messages.length, 0, 'the downstream batch is never mutated in place');

    // …and never a second time in the same turn
    decision = await preStep({ agent, turn: 1 }, async () => enter);
    assert.equal(decision.messages.length, 0, 'never twice in one turn');

    // a rejected step must not consume the reminder, and must pass through by identity
    const rejected = { kind: 'reject' };
    const afterReject = await preStep({ agent: { id: 'other' }, turn: 5 }, async () => rejected);
    assert.equal(afterReject, rejected, 'a rejected decision is returned untouched');

    // The wiki answering the question is what earns silence — not merely touching
    // it. This is the 0.4 defect the replay counts: a `wiki_search` that found
    // nothing used to suppress the reminder.
    const answered = { id: 'answered' };
    await preStep({ agent: answered, turn: 3 }, async () => enter);
    assert.equal(await inlineText(tool('wiki_search', { hits: [{ id: 'rio' }], coverage: 'high' })), '');
    assert.equal(await inlineText(tool('web_fetch', { results: [{ url: 'https://a.test' }] })), '', 'covered knowledge owes nothing');
    decision = await preStep({ agent: answered, turn: 3 }, async () => enter);
    assert.equal(decision.messages.length, 0, 'a turn the wiki covered earns silence');

    // A write pays the debt: the same turn that captures is not nagged again.
    const payer = { id: 'payer' };
    await preStep({ agent: payer, turn: 4 }, async () => enter);
    await inlineText(tool('wiki_search', { hits: [], coverage: 'none' }));
    await inlineText(tool('web_fetch', { results: [{ url: 'https://b.test' }] }));
    const captureExec = tool('wiki_capture', { captured: [{ kind: 'page', id: 'p' }], live: false });
    await inlineText(captureExec);
    decision = await preStep({ agent: payer, turn: 4 }, async () => enter);
    assert.equal(decision.messages.length, 0, 'paying the debt ends the nagging');

    // Observation never disturbs the step: a foreign decision comes back as built.
    const foreign = { kind: 'enter', messages: [], someFutureField: 'passthrough' };
    const carried = await preStep({ agent: { id: 'quiet' }, turn: 9 }, async () => foreign);
    assert.equal(carried.someFutureField, 'passthrough', 'unknown decision fields survive the fold');
  } finally {
    await rm(wiki.root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------- pass 4: nudge switched off
{
  const wiki = await boot({ approval: 'off', nudge: 'off' }, undefined);
  try {
    assert.equal(wiki.handlers.size, 0, 'nudge: off registers no listeners at all, not a short-circuiting one');
    assert.equal(wiki.registered.size, EIGHT.length, 'the tools are unaffected by the nudge switch');
  } finally {
    await rm(wiki.root, { recursive: true, force: true });
  }
}

// ------------------------------------------------ pass 5: one-call capture
{
  const wiki = await boot({}, 'allowed-once');
  try {
    const captured = await wiki.call('wiki_capture', {
      subject: 'Tsukatsuki Rio',
      gist: 'Blue Archive character card: a white hairband, a navy sailor collar, and calm eyes.',
      url: 'https://kivo.wiki/cards/tsukatsuki-rio',
      source_title: 'Kivo — Tsukatsuki Rio',
      tags: ['blue-archive', 'character'],
    });
    assert.equal(captured.live, false, 'the default gate stages the capture');
    assert.equal(captured.visible_to_search, true);
    assert.equal(captured.pending_total, 2, 'one source card and one page');
    assert.ok(captured.captured.some((item) => item.kind === 'page'), 'the call files a page, not just a link');
    assert.ok(JSON.stringify(captured).length <= 260, `the receipt must stay tiny, got ${JSON.stringify(captured).length} bytes`);

    // Same URL and same subject again: the card is reused and the pending
    // proposal is *extended*, not overwritten (overwriting would drop the first
    // gist the model gathered).
    const again = await wiki.call('wiki_capture', {
      subject: 'Tsukatsuki Rio',
      gist: 'Second pass over the same card: she wears a long navy coat.',
      url: 'https://kivo.wiki/cards/tsukatsuki-rio',
    });
    assert.equal(again.pending_total, 2, 'an extended proposal is still one page plus one card');
    assert.match(again.note, /appended to the pending proposal/);
    assert.equal(again.captured.filter((item) => item.kind === 'source')[0].id, captured.captured.filter((item) => item.kind === 'source')[0].id, 'a known URL is not re-carded');

    const search = await wiki.call('wiki_search', { query: 'Tsukatsuki Rio' });
    assert.equal(search.coverage, 'staged', 'the capture is visible but not yet knowledge');

    const promoted = await wiki.call('wiki_review', {});
    assert.equal(promoted.applied >= 1, true, 'approval makes the capture live');
    const live = await wiki.call('wiki_search', { query: 'Tsukatsuki Rio' });
    assert.equal(live.coverage, 'high');
    const page = await wiki.call('wiki_inspect', { id: live.hits[0].id });
    assert.equal(page.found, true);
    assert.ok(page.sources.length >= 1, 'the page keeps its provenance');
    assert.ok(page.page.body.includes('white hairband'), 'the first gist survives the second capture');
    assert.ok(page.page.body.includes('long navy coat'), 'the second gist is appended to it');
    assert.ok(page.page.body.includes('https://kivo.wiki/cards/tsukatsuki-rio'), 'the source link survives into the body');
  } finally {
    await rm(wiki.root, { recursive: true, force: true });
  }
}

console.log('dsh-llm-wiki smoke: OK — review loop, direct writes, link cards, capture debt, and one-call capture all work on the built artifact');
