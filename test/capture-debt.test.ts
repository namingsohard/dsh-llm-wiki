import { describe, expect, it, vi } from 'vitest';
import {
  createDebtTracker,
  extractSources,
  isMaterialTool,
  normalizeCoverage,
  owesCapture,
  renderFullNotice,
  renderInlineNotice,
  subjectOf,
  writeLanded,
  type DebtSnapshot,
} from '../src/capture/debt.js';

/**
 * Capture debt is the 0.5 replacement for the usage-based trigger: v0.4 said
 * "a `wiki_*` call happened, so the wiki was involved", which made the one
 * behaviour the prompt commands (`wiki_search` first) also silence the only
 * enforcement the plugin has. Replaying 51 debt-bearing turns from the recorded
 * sessions showed the old rule would have stayed quiet on 21 of them.
 *
 * The rule under test: **a read never pays the debt, only a write does.**
 */

const AGENT = 'agent-1';

function exec(name: string, args: Record<string, unknown> = {}, agent = AGENT) {
  return { name, agent: { id: agent }, arguments: args };
}

function search(query = '调月梨音') {
  return exec('wiki_search', { query }, AGENT);
}

function searchResult(coverage: string) {
  return { value: { hits: [{ id: 'rio' }], coverage } };
}

function webResult(urls: string[]) {
  return { value: { results: urls.map((url) => ({ url, title: 'tsukatsuki rio', snippet: 'a card' })) } };
}

const EMPTY_DEBT: DebtSnapshot = {
  turn: 1,
  queries: [],
  material: [],
  wrote: false,
  inlineSent: false,
  fullSent: false,
  refusals: 0,
  owed: false,
};

describe('capture debt: what pays it', () => {
  it('a search that found nothing creates debt instead of clearing it', () => {
    const tracker = createDebtTracker({ refusalLatch: 0 });
    tracker.roll(AGENT, 1);
    tracker.observe(search(), searchResult('none'), true);
    const outcome = tracker.observe(exec('web_fetch', { url: 'https://kivo.wiki/x' }), webResult(['https://kivo.wiki/x']), true);
    expect(outcome.material).toBe(true);
    expect(outcome.notice?.tier).toBe('inline');
    expect(tracker.snapshot(AGENT)?.owed).toBe(true);
  });

  it('a `coverage: high` search answers the turn: no debt, no notice', () => {
    const tracker = createDebtTracker({ refusalLatch: 0 });
    tracker.roll(AGENT, 1);
    tracker.observe(search('high'), searchResult('high'), true);
    const outcome = tracker.observe(exec('web_fetch', { url: 'https://x.test' }), webResult(['https://x.test']), true);
    expect(outcome.notice).toBeUndefined();
    expect(tracker.snapshot(AGENT)?.owed).toBe(false);
    expect(tracker.lastReason()).toBe('no-debt');
  });

  it('material with no wiki probe at all is debt (the wiki was never asked)', () => {
    const tracker = createDebtTracker({ refusalLatch: 0 });
    tracker.roll(AGENT, 1);
    const outcome = tracker.observe(exec('web_search', { queries: ['rio'] }), webResult(['https://a.test']), true);
    expect(outcome.notice?.tier).toBe('inline');
  });

  it('a write pays the debt and later material is not nagged again in the same turn', () => {
    const tracker = createDebtTracker({ refusalLatch: 0 });
    tracker.roll(AGENT, 1);
    tracker.observe(search(), searchResult('none'), true);
    tracker.observe(exec('web_fetch', { url: 'https://a.test' }), webResult(['https://a.test']), true);
    const wrote = tracker.observe(exec('wiki_capture', { subject: 'rio', gist: 'x' }), { value: { captured: ['a'] } }, true);
    expect(wrote.wrote).toBe(true);
    expect(tracker.snapshot(AGENT)?.owed).toBe(false);
    const after = tracker.observe(exec('web_fetch', { url: 'https://b.test' }), webResult(['https://b.test']), true);
    expect(after.notice).toBeUndefined();
    expect(tracker.lastReason()).toBe('already-written');
  });

  it('wiki_review pays the debt: approving a proposal makes the knowledge live', () => {
    const tracker = createDebtTracker({ refusalLatch: 0 });
    tracker.roll(AGENT, 1);
    tracker.observe(search(), searchResult('none'), true);
    const outcome = tracker.observe(exec('wiki_review', { action: 'promote' }), { value: {} }, true);
    expect(outcome.wrote).toBe(true);
  });

  it('inspecting a page is a read: it neither creates nor clears debt', () => {
    const tracker = createDebtTracker({ refusalLatch: 0 });
    tracker.roll(AGENT, 1);
    tracker.observe(search(), searchResult('none'), true);
    tracker.observe(exec('web_fetch', { url: 'https://a.test' }), webResult(['https://a.test']), true);
    const inspect = tracker.observe(exec('wiki_inspect', { id: 'rio' }), { value: {} }, true);
    expect(inspect).toEqual({ wrote: false, material: false, searched: false });
    expect(tracker.snapshot(AGENT)?.owed).toBe(true);
  });

  // A tool *name* is not evidence that anything was written. Every receipt below
  // is a real shape the 0.5 tools return; paying on the name would teach the model
  // that naming a write tool is the same as capturing, which is the 0.4 bug in a
  // nicer costume.
  it('a capture that wrote nothing does not pay the debt', () => {
    const tracker = createDebtTracker({ refusalLatch: 0 });
    tracker.roll(AGENT, 1);
    tracker.observe(search(), searchResult('none'), true);
    tracker.observe(exec('web_fetch', { url: 'https://a.test' }), webResult(['https://a.test']), false);
    const refused = tracker.observe(exec('wiki_capture', { subject: 'rio', gist: 'a card' }), {
      value: { captured: [], pending_total: 0, live: false, visible_to_search: false, note: 'the write gate is closed, nothing was captured' },
    }, true);
    expect(refused.wrote).toBe(false);
    expect(tracker.lastReason()).toBe('write-refused');
    expect(tracker.snapshot(AGENT)?.owed).toBe(true);
    // …and the reminder still has a chance to land on the next material result.
    const next = tracker.observe(exec('web_fetch', { url: 'https://b.test' }), webResult(['https://b.test']), true);
    expect(next.notice?.tier).toBe('inline');
  });

  it('a capture that staged something does pay it', () => {
    const tracker = createDebtTracker({ refusalLatch: 0 });
    tracker.roll(AGENT, 1);
    tracker.observe(search(), searchResult('none'), true);
    tracker.observe(exec('web_fetch', { url: 'https://a.test' }), webResult(['https://a.test']), true);
    const paid = tracker.observe(exec('wiki_capture', { subject: 'rio', gist: 'a card', url: 'https://a.test' }), {
      value: { captured: ['p-1a2b3c4d'], pending_total: 1, live: false, visible_to_search: true, note: '' },
    }, true);
    expect(paid.wrote).toBe(true);
    expect(tracker.snapshot(AGENT)?.owed).toBe(false);
  });

  it('a read-only wiki_review does not pay the debt, a promote does', () => {
    const tracker = createDebtTracker({ refusalLatch: 0 });
    tracker.roll(AGENT, 1);
    tracker.observe(search(), searchResult('none'), true);
    tracker.observe(exec('web_fetch', { url: 'https://a.test' }), webResult(['https://a.test']), false);
    const listed = tracker.observe(exec('wiki_review', { action: 'list' }), {
      value: { pending_total: 1, pending: [], unknown_ids: [], promoted: 0, discarded: 0, applied: 0, rejected: 0, results: [] },
    }, true);
    expect(listed.wrote).toBe(false);
    expect(tracker.snapshot(AGENT)?.owed).toBe(true);
    const promoted = tracker.observe(exec('wiki_review', { action: 'promote', ids: ['p-1a2b3c4d'] }), {
      value: { pending_total: 0, pending: [], unknown_ids: [], promoted: 1, discarded: 0, applied: 1, rejected: 0, results: [] },
    }, true);
    expect(promoted.wrote).toBe(true);
  });

  it('a write that threw does not pay the debt', () => {
    const tracker = createDebtTracker({ refusalLatch: 0 });
    tracker.roll(AGENT, 1);
    tracker.observe(search(), searchResult('none'), true);
    tracker.observe(exec('web_fetch', { url: 'https://a.test' }), webResult(['https://a.test']), false);
    const failed = tracker.observe(exec('wiki_capture', { subject: 'rio', gist: 'a card' }), {
      isError: true,
      error: { code: 'EPERM', message: 'disk on fire' },
    }, true);
    expect(failed.wrote).toBe(false);
    expect(tracker.snapshot(AGENT)?.owed).toBe(true);
  });

  it('only the write ops that were actually applied count', () => {
    const rejected = { value: { results: [{ index: 0, op: 'create', id: 'rio', status: 'rejected', staged: false, staged_as: '', detail: 'no title' }], applied: 0, rejected: 1 } };
    const staged = { value: { results: [{ index: 0, op: 'create', id: 'rio', status: 'staged', staged: true, staged_as: 'p-1', detail: '' }], applied: 0, rejected: 0, staged: 1 } };
    const refusedSource = { value: { id: 'src-1', staged_as: '', staged: false, deduplicated: false, bytes: 40, note: 'approval denied' } };
    const dedupedSource = { value: { id: 'src-1', staged_as: '', staged: false, deduplicated: true, bytes: 40, note: 'already recorded' } };
    expect(writeLanded('wiki_mutate', rejected.value, false)).toBe(false);
    expect(writeLanded('wiki_mutate', staged.value, false)).toBe(true);
    expect(writeLanded('wiki_source_save', refusedSource.value, false)).toBe(false);
    expect(writeLanded('wiki_source_save', dedupedSource.value, false)).toBe(true);
  });
});

describe('capture debt: the reminder says where the capture lands', () => {
  it('names the real landing, not always "stages for approval"', () => {
    const debt: DebtSnapshot = { ...EMPTY_DEBT, owed: true, material: [{ tool: 'web_fetch', url: 'https://a.test', at: 0 }] };
    expect(renderFullNotice(debt, 'staged')).toContain('stages for approval');
    expect(renderFullNotice(debt, 'approved')).toContain('asks once');
    expect(renderFullNotice(debt, 'live')).toContain('writes straight to the wiki');
    // The budget holds in every wording.
    for (const landing of ['staged', 'approved', 'live'] as const) {
      expect(renderFullNotice(debt, landing).length).toBeLessThanOrEqual(320);
    }
  });
});

describe('capture debt: one inline hint, one fallback reminder per turn', () => {
  it('speaks inline on the first material result only', () => {
    const tracker = createDebtTracker({ refusalLatch: 0 });
    tracker.roll(AGENT, 1);
    tracker.observe(search(), searchResult('none'), true);
    const first = tracker.observe(exec('web_fetch', { url: 'https://a.test' }), webResult(['https://a.test']), true);
    const second = tracker.observe(exec('web_fetch', { url: 'https://b.test' }), webResult(['https://b.test']), true);
    expect(first.notice?.tier).toBe('inline');
    expect(second.notice).toBeUndefined();
    expect(tracker.snapshot(AGENT)?.material.length).toBe(2);
  });

  it('honours the inline switch: with it off the fallback carries the whole job', () => {
    const tracker = createDebtTracker({ refusalLatch: 0 });
    tracker.roll(AGENT, 1);
    tracker.observe(search(), searchResult('none'), false);
    const outcome = tracker.observe(exec('web_fetch', { url: 'https://a.test' }), webResult(['https://a.test']), false);
    expect(outcome.notice).toBeUndefined();
    expect(tracker.beforeAnswer(AGENT, 1)?.tier).toBe('full');
  });

  it('the fallback fires once, and a second ask in the same turn says already-noticed', () => {
    const tracker = createDebtTracker({ refusalLatch: 0 });
    tracker.roll(AGENT, 1);
    tracker.observe(search(), searchResult('none'), true);
    tracker.observe(exec('web_fetch', { url: 'https://a.test' }), webResult(['https://a.test']), true);
    expect(tracker.beforeAnswer(AGENT, 1)?.tier).toBe('full');
    expect(tracker.beforeAnswer(AGENT, 1)).toBeUndefined();
    expect(tracker.lastReason()).toBe('already-noticed');
  });

  it('a new turn resets the per-turn budget but keeps the evidence of the turn it belongs to', () => {
    const tracker = createDebtTracker({ refusalLatch: 0 });
    tracker.roll(AGENT, 1);
    tracker.observe(search(), searchResult('none'), true);
    tracker.observe(exec('web_fetch', { url: 'https://a.test' }), webResult(['https://a.test']), true);
    tracker.roll(AGENT, 2);
    const snapshot = tracker.snapshot(AGENT);
    expect(snapshot?.material).toEqual([]);
    expect(snapshot?.queries).toEqual([]);
    expect(snapshot?.owed).toBe(false);
  });

  it('tracks agents separately: a subagent debt does not pay the parent debt', () => {
    const tracker = createDebtTracker({ refusalLatch: 0 });
    tracker.roll(AGENT, 1);
    tracker.roll('child', 1);
    tracker.observe(exec('web_fetch', { url: 'https://a.test' }, 'child'), webResult(['https://a.test']), true);
    expect(tracker.snapshot('child')?.owed).toBe(true);
    expect(tracker.snapshot(AGENT)?.owed).toBe(false);
  });
});

describe('capture debt: the refusal latch', () => {
  it('counts an ignored full reminder as one refusal and goes quiet at the latch', () => {
    const tracker = createDebtTracker({ refusalLatch: 2 });
    const webTurn = (turn: number) => {
      tracker.roll(AGENT, turn);
      tracker.observe(search(), searchResult('none'), true);
      tracker.observe(exec('web_fetch', { url: `https://a${turn}.test` }), webResult([`https://a${turn}.test`]), true);
      return tracker.beforeAnswer(AGENT, turn);
    };
    expect(webTurn(1)?.tier).toBe('full');
    expect(tracker.snapshot(AGENT)?.refusals).toBe(0);
    expect(webTurn(2)?.tier).toBe('full'); // rolling into turn 2 counted turn 1 as ignored
    expect(tracker.snapshot(AGENT)?.refusals).toBe(1);
    expect(webTurn(3)).toBeUndefined();
    expect(tracker.lastReason()).toBe('refusal-latch');
    expect(tracker.snapshot(AGENT)?.refusals).toBe(2);
  });

  it('a write clears the refusal count: paying the debt is not a refusal', () => {
    const tracker = createDebtTracker({ refusalLatch: 1 });
    tracker.roll(AGENT, 1);
    tracker.observe(search(), searchResult('none'), true);
    tracker.observe(exec('web_fetch', { url: 'https://a.test' }), webResult(['https://a.test']), true);
    expect(tracker.beforeAnswer(AGENT, 1)?.tier).toBe('full');
    tracker.observe(exec('wiki_source_save', { title: 'rio' }), { value: {} }, true);
    tracker.roll(AGENT, 2);
    expect(tracker.snapshot(AGENT)?.refusals).toBe(0);
    expect(tracker.snapshot(AGENT)?.owed).toBe(false);
  });

  it('latch 0 disables the latch entirely', () => {
    const tracker = createDebtTracker({ refusalLatch: 0 });
    for (let turn = 1; turn <= 4; turn += 1) {
      tracker.roll(AGENT, turn);
      tracker.observe(search(), searchResult('none'), true);
      tracker.observe(exec('web_fetch', { url: 'https://a.test' }), webResult(['https://a.test']), true);
      expect(tracker.beforeAnswer(AGENT, turn)?.tier).toBe('full');
    }
  });
});

describe('capture debt: notice text', () => {
  it('keeps the inline hint within 160 characters even for a long CJK subject', () => {
    const text = renderInlineNotice({
      ...EMPTY_DEBT,
      owed: true,
      queries: [{ query: '调月梨音（Tsukatsuki Rio）蔚蓝档案角色卡视觉设定与立绘特征汇总', coverage: 'none', at: 0 }],
      material: [{ tool: 'web_fetch', url: 'https://kivo.wiki/cards/tsukatsuki-rio', at: 0 }],
    });
    expect(text.length).toBeLessThanOrEqual(160);
    expect(text).toContain('wiki_capture');
    expect(text).not.toMatch(/wiki_search|search again|再搜/i);
  });

  it('keeps the fallback reminder within 320 characters and names the capture call', () => {
    const text = renderFullNotice({
      ...EMPTY_DEBT,
      owed: true,
      queries: [{ query: '调月梨音（Tsukatsuki Rio）蔚蓝档案角色卡视觉设定与立绘特征汇总', coverage: 'none', at: 0 }],
      material: [
        { tool: 'web_fetch', url: 'https://kivo.wiki/cards/tsukatsuki-rio', title: 'Rio', at: 0 },
        { tool: 'web_search', url: 'https://bluearchive.fandom.com/wiki/Tsukatsuki_Rio', title: 'Rio', at: 0 },
      ],
    });
    expect(text.length).toBeLessThanOrEqual(320);
    expect(text).toContain('wiki_capture(');
    expect(text).toContain('stages for approval');
    expect(text).not.toMatch(/search again|再搜/i);
  });

  it('names the subject from the query, falling back to the first title', () => {
    expect(subjectOf({ queries: [{ query: 'rio', coverage: 'none', at: 0 }], material: [] })).toBe('rio');
    expect(subjectOf({ queries: [], material: [{ tool: 'web_fetch', title: 'Tsukatsuki Rio', at: 0 }] })).toBe('Tsukatsuki Rio');
    expect(subjectOf({ queries: [], material: [] })).toBe('this subject');
  });
});

describe('capture debt: classification helpers', () => {
  it('counts web tools and MCP browser tools as material, and workspace reads as neither', () => {
    expect(isMaterialTool('web_search')).toBe(true);
    expect(isMaterialTool('web_fetch')).toBe(true);
    expect(isMaterialTool('mcp__chrome__navigate')).toBe(true);
    expect(isMaterialTool('read')).toBe(false);
    expect(isMaterialTool('skill')).toBe(false);
    expect(isMaterialTool('wiki_search')).toBe(false);
  });

  it('treats unknown coverage verdicts as not-covered', () => {
    expect(normalizeCoverage('high')).toBe('high');
    expect(normalizeCoverage('partial')).toBe('partial');
    expect(normalizeCoverage('staged')).toBe('low');
    expect(normalizeCoverage('evidence')).toBe('low');
    expect(normalizeCoverage(undefined)).toBe('low');
  });

  it('owesCapture needs material, no write, and a probe that was not high', () => {
    const query = { query: 'q', coverage: 'high' as const, at: 0 };
    const material = [{ tool: 'web_fetch', url: 'https://a.test', at: 0 }];
    expect(owesCapture({ queries: [query], material, wrote: false })).toBe(false);
    expect(owesCapture({ queries: [{ ...query, coverage: 'low' as const }], material, wrote: false })).toBe(true);
    expect(owesCapture({ queries: [], material, wrote: false })).toBe(true);
    expect(owesCapture({ queries: [], material, wrote: true })).toBe(false);
    expect(owesCapture({ queries: [], material: [], wrote: false })).toBe(false);
  });

  it('extracts sources from any result shape carrying a URL, without assuming one schema', () => {
    const found = extractSources({
      results: [
        { url: 'https://a.test/1', title: 'One', snippet: 'first' },
        { url: 'https://b.test/2', content: 'second body' },
        { url: 'ftp://nope.test/x' },
        { title: 'no url here' },
      ],
    });
    expect(found.map((item) => item.url)).toEqual(['https://a.test/1', 'https://b.test/2']);
    expect(found[0]?.title).toBe('One');
    expect(found[1]?.snippet).toBe('second body');
  });

  it('never throws on a cyclic or absurd result value', () => {
    const cyclic: Record<string, unknown> = { url: 'https://a.test' };
    cyclic['self'] = cyclic;
    expect(extractSources(cyclic).length).toBe(1);
    expect(extractSources(null)).toEqual([]);
    expect(extractSources('nope')).toEqual([]);
  });

  it('clips snippets so a fetched page never lands in the tracker verbatim', () => {
    const tracker = createDebtTracker({ refusalLatch: 0, snippetChars: 40 });
    tracker.roll(AGENT, 1);
    tracker.observe(exec('web_fetch', { url: 'https://a.test' }), { value: { url: 'https://a.test', content: 'x'.repeat(500) } }, true);
    const material = tracker.snapshot(AGENT)?.material ?? [];
    expect(material[0]?.snippet?.length).toBeLessThanOrEqual(40);
  });
});

describe('capture debt: containment', () => {
  it('ignores payloads that carry no agent or no tool name', () => {
    const tracker = createDebtTracker({ refusalLatch: 0 });
    expect(tracker.observe(undefined, undefined, true)).toEqual({ wrote: false, material: false, searched: false });
    expect(tracker.observe({ name: 'web_fetch' }, webResult(['https://a.test']), true)).toEqual({ wrote: false, material: false, searched: false });
    expect(tracker.observe({ agent: { id: AGENT } }, webResult(['https://a.test']), true)).toEqual({ wrote: false, material: false, searched: false });
  });

  it('does not count a failed tool call as material', () => {
    const tracker = createDebtTracker({ refusalLatch: 0 });
    tracker.roll(AGENT, 1);
    const outcome = tracker.observe(exec('web_fetch', { url: 'https://a.test' }), { error: 'boom' }, true);
    expect(outcome.material).toBe(false);
    expect(tracker.snapshot(AGENT)?.owed).toBe(false);
  });

  it('logs decisions when a logger is supplied and survives a throwing logger', () => {
    const info = vi.fn();
    const tracker = createDebtTracker({ refusalLatch: 0, logger: { info } });
    tracker.roll(AGENT, 1);
    tracker.observe(search(), searchResult('none'), true);
    expect(info).toHaveBeenCalled();

    const broken = createDebtTracker({ refusalLatch: 0, logger: { info: () => { throw new Error('logger exploded'); } } });
    broken.roll(AGENT, 1);
    expect(() => broken.observe(search(), searchResult('none'), true)).not.toThrow();
  });
});
