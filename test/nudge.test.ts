import { describe, expect, it, vi } from 'vitest';
import {
  NUDGE_SOURCE_KIND,
  createCaptureNudge,
  registerNudgeHook,
  type CaptureNudge,
  type EnterDecision,
  type NudgeMessage,
  type ToolDecision,
} from '../src/hooks/wiki-nudge.js';
import { renderFullNotice, renderInlineNotice, type DebtSnapshot } from '../src/capture/debt.js';
import type { WikiPromptStats } from '../src/prompt.js';

/**
 * The capture-debt nudge: the transport around `capture/debt.ts`.
 *
 * v0.4 flipped the trigger — any `wiki_*` call silenced the reminder, so the
 * one stance the resident prompt commands (`wiki_search` first, then the web)
 * could never be reminded. The regression that matters most is therefore
 * **D1**: a turn that searched the wiki, got `coverage: 'none'` and then read
 * the web MUST be reminded. These tests pin that, the two delivery tiers, their
 * one-per-turn budget, the subagent/family rules, the refusal latch, and the
 * degraded paths (no `tools/post-execute`, downstream veto, foreign decisions).
 */

const EMPTY: WikiPromptStats = { pages: 0, pending: 0 };

type EnterStep = Extract<EnterDecision, { kind: 'enter' }>;

const enter = (messages: NudgeMessage[] = []): EnterDecision => ({ kind: 'enter', messages });
const accept = (contexts: NudgeMessage[] = []): ToolDecision => ({ kind: 'accept', additionalContexts: contexts });

/** The messages a pre-step decision came back with (none when it vetoed). */
function messagesOf(decision: EnterDecision | undefined): NudgeMessage[] {
  return decision !== undefined && decision.kind === 'enter' ? decision.messages : [];
}

function textsOf(decision: EnterDecision | undefined): string[] {
  return messagesOf(decision).map((message) => message.content[0]?.text ?? '');
}

function textOf(decision: EnterDecision | undefined): string {
  return textsOf(decision)[0] ?? '';
}

function agent(id = 'agent-1', extra: Record<string, unknown> = {}) {
  return { id, ...extra };
}

const exec = (name: string, args: Record<string, unknown> = {}, agentRef: unknown = agent(), callId = `${name}-1`) => ({
  callId,
  name,
  arguments: args,
  agent: agentRef,
});

const value = (payload: unknown) => ({ isError: false, content: [], value: payload });

/** A `wiki_search` that missed: the strongest evidence that debt is being created. */
const searchMiss = () => value({ coverage: 'none', need_web: true, hits: [] });

const searchHit = () => value({ coverage: 'high', need_web: false, hits: [{ id: 'existing-page', score: 9 }] });

/** A fetched page: `url/title/content`, the shape `web_fetch` returns. */
const fetched = (url = 'https://example.com/rio', title = 'Tsukatsuki Rio') =>
  value({ url, title, content: 'A long page body that must never be stored verbatim.' });

function makeNudge(options: Partial<Parameters<typeof createCaptureNudge>[0]> = {}) {
  const logger = { info: vi.fn(), warn: vi.fn() };
  const nudge = createCaptureNudge({
    config: { nudge: 'debt', nudgeInline: true, nudgeSubagents: true, refusalLatch: 2, debug: false },
    stats: EMPTY,
    logger,
    ...options,
  });
  return { nudge, logger };
}

/** One `tools/post-execute` round trip, the way the harness drives the waterfall. */
function post(nudge: CaptureNudge, execPayload: unknown, result: unknown, downstream: ToolDecision = accept()): ToolDecision {
  return nudge.onPostExecute(execPayload, result, downstream);
}

function fired(logger: { info: ReturnType<typeof vi.fn> }, needle: string): boolean {
  return logger.info.mock.calls.some((call) => call.map((part) => String(part)).join(' ').includes(needle));
}

describe('capture debt: the D1 turn (searched the wiki, missed, went to the web)', () => {
  it('reminds a turn that got coverage: none and then read a page', () => {
    const { nudge } = makeNudge();
    const me = agent();
    nudge.onPreStep({ agent: me, turn: 1 }, enter());
    post(nudge, exec('wiki_search', { query: 'tsukatsuki rio' }, me), searchMiss());

    const withHint = post(nudge, exec('web_fetch', { url: 'https://example.com/rio' }, me), fetched());
    // The inline hint rides the very result that created the debt: same step, no extra step.
    expect(withHint.additionalContexts).toHaveLength(1);
    const inline = withHint.additionalContexts![0]!;
    expect(inline.role).toBe('user');
    expect(inline.source.kind).toBe(NUDGE_SOURCE_KIND);
    expect(inline.content[0]!.text).toContain('capture debt');
    expect(inline.content[0]!.text).toContain('wiki_capture');
    // The v0.4 escape hatch ("go search the wiki again") must be gone for good.
    expect(inline.content[0]!.text).not.toContain('wiki_search');

    // …and the fallback reminder lands on the step that composes the answer.
    const decision = nudge.onPreStep({ agent: me, turn: 1 }, enter());
    expect(decision?.kind).toBe('enter');
    const fullText = textOf(decision);
    expect(fullText).toContain('capture debt');
    expect(fullText).toContain('wiki_capture({');
    expect(fullText).not.toContain('wiki_search');
  });

  it('keeps the downstream decision object intact and appends rather than mutates', () => {
    const { nudge } = makeNudge();
    const me = agent();
    nudge.onPreStep({ agent: me, turn: 1 }, enter());
    post(nudge, exec('wiki_search', { query: 'q' }, me), searchMiss());
    post(nudge, exec('web_fetch', { url: 'https://example.com/a' }, me), fetched());

    const theirMessage: NudgeMessage = {
      id: 'theirs',
      role: 'user',
      content: [{ type: 'text', text: 'from another plugin' }],
      source: { kind: 'plugin:other-plugin', form: 'notice', summary: 'other' },
    };
    const theirs = Object.freeze([theirMessage]) as NudgeMessage[];
    const downstream = { kind: 'enter', messages: theirs, startsRequestSeries: true } as EnterDecision;
    const decision = nudge.onPreStep({ agent: me, turn: 1 }, downstream);
    expect(decision).not.toBe(downstream);
    expect((decision as EnterStep).startsRequestSeries).toBe(true);
    expect(messagesOf(decision)).toHaveLength(2);
    expect(messagesOf(decision)[0]).toBe(theirMessage);
    expect(theirs).toHaveLength(1); // the harness freezes what it publishes
  });

  it('carries an unknown downstream field through both folds', () => {
    const { nudge } = makeNudge();
    const me = agent();
    nudge.onPreStep({ agent: me, turn: 1 }, enter());
    post(nudge, exec('wiki_search', { query: 'q' }, me), searchMiss());
    const future = { kind: 'accept', additionalContexts: [], someFutureField: 42 } as unknown as ToolDecision;
    const postDecision = post(nudge, exec('web_fetch', { url: 'https://example.com/a' }, me), fetched(), future) as unknown as Record<string, unknown>;
    expect(postDecision['someFutureField']).toBe(42);
    expect(postDecision['additionalContexts']).toHaveLength(1);
  });
});

describe('capture debt: quiet turns stay quiet', () => {
  it('says nothing when the wiki covered the subject before the web call', () => {
    const { nudge, logger } = makeNudge();
    const me = agent();
    nudge.onPreStep({ agent: me, turn: 1 }, enter());
    post(nudge, exec('wiki_search', { query: 'existing page' }, me), searchHit());
    const withHint = post(
      nudge,
      exec('web_search', { queries: ['existing page'] }, me),
      value({ results: [{ url: 'https://example.com/x', title: 'X' }] }),
    );
    expect(withHint.additionalContexts ?? []).toHaveLength(0);
    expect(messagesOf(nudge.onPreStep({ agent: me, turn: 1 }, enter()))).toHaveLength(0);
    // The decision is logged, not swallowed: `quiet:` names why we stayed quiet.
    expect(fired(logger, 'quiet:')).toBe(true);
  });

  it('says nothing when the turn never obtained external material', () => {
    const { nudge } = makeNudge();
    const me = agent();
    nudge.onPreStep({ agent: me, turn: 1 }, enter());
    post(nudge, exec('read', { file_path: 'a.ts' }, me), value({ path: 'a.ts', lines: [] }));
    post(nudge, exec('wiki_inspect', { id: 'p' }, me), value({ id: 'p' }));
    expect(messagesOf(nudge.onPreStep({ agent: me, turn: 1 }, enter()))).toHaveLength(0);
  });

  it('says nothing once the turn wrote something back', () => {
    const { nudge } = makeNudge();
    const me = agent();
    nudge.onPreStep({ agent: me, turn: 1 }, enter());
    post(nudge, exec('wiki_search', { query: 'q' }, me), searchMiss());
    post(nudge, exec('web_fetch', { url: 'https://example.com/a' }, me), fetched());
    // A write pays the debt, however it was spelled.
    post(nudge, exec('wiki_capture', { subject: 'rio' }, me), value({ staged: true }), accept());
    expect(messagesOf(nudge.onPreStep({ agent: me, turn: 1 }, enter()))).toHaveLength(0);
    expect(nudge.snapshot('agent-1')?.wrote).toBe(true);
  });
});

describe('capture debt: one notice of each tier per turn', () => {
  it('never sends a second inline hint or a second full reminder in one turn', () => {
    const { nudge } = makeNudge();
    const me = agent();
    nudge.onPreStep({ agent: me, turn: 3 }, enter());
    post(nudge, exec('wiki_search', { query: 'q' }, me), searchMiss());
    const first = post(nudge, exec('web_fetch', { url: 'https://example.com/a' }, me), fetched());
    const second = post(
      nudge,
      exec('web_search', { queries: ['q'] }, me),
      value({ results: [{ url: 'https://example.com/b', title: 'B' }] }),
    );
    expect(first.additionalContexts).toHaveLength(1);
    expect(second.additionalContexts ?? []).toHaveLength(0);

    expect(messagesOf(nudge.onPreStep({ agent: me, turn: 3 }, enter()))).toHaveLength(1);
    expect(messagesOf(nudge.onPreStep({ agent: me, turn: 3 }, enter()))).toHaveLength(0);
    expect(messagesOf(nudge.onPreStep({ agent: me, turn: 3 }, enter()))).toHaveLength(0);
  });

  it('re-arms on the next turn', () => {
    const { nudge } = makeNudge();
    const me = agent();
    nudge.onPreStep({ agent: me, turn: 1 }, enter());
    post(nudge, exec('web_fetch', { url: 'https://example.com/a' }, me), fetched());
    expect(messagesOf(nudge.onPreStep({ agent: me, turn: 1 }, enter()))).toHaveLength(1);
    // Turn 2 with nothing read: silent, and the counters describe the new turn.
    nudge.onPreStep({ agent: me, turn: 2 }, enter());
    expect(messagesOf(nudge.onPreStep({ agent: me, turn: 2 }, enter()))).toHaveLength(0);
    expect(nudge.snapshot('agent-1')).toMatchObject({ turn: 2, owed: false });
  });

  it('does not let one agent’s burst spend another agent’s reminder', () => {
    const { nudge } = makeNudge();
    const main = agent('main');
    const other = agent('other');
    nudge.onPreStep({ agent: main, turn: 1 }, enter());
    nudge.onPreStep({ agent: other, turn: 1 }, enter());
    post(nudge, exec('web_fetch', { url: 'https://example.com/a' }, other), fetched('https://example.com/a'), accept());
    expect(messagesOf(nudge.onPreStep({ agent: main, turn: 1 }, enter()))).toHaveLength(0);
    expect(messagesOf(nudge.onPreStep({ agent: other, turn: 1 }, enter()))).toHaveLength(1);
  });
});

describe('capture debt: subagents', () => {
  it('reminds the subagent that actually read the pages', () => {
    const { nudge } = makeNudge();
    const child = agent('child-1');
    const parent = agent('parent-1');
    nudge.onSubagentStart({ id: 'child-1', parentSessionId: 'parent-1' });
    nudge.onPreStep({ agent: child, turn: 1 }, enter());
    post(nudge, exec('web_fetch', { url: 'https://example.com/a' }, child), fetched());
    const decision = nudge.onPreStep({ agent: child, turn: 1 }, enter());
    expect(messagesOf(decision)).toHaveLength(1);
    expect(textOf(decision)).toContain('capture debt');
    // The parent was not the one that read anything, so it is not nagged too.
    nudge.onPreStep({ agent: parent, turn: 1 }, enter());
    expect(messagesOf(nudge.onPreStep({ agent: parent, turn: 1 }, enter()))).toHaveLength(0);
  });

  it('stays quiet for subagents when nudgeSubagents is off, and hands the debt to the parent', () => {
    const { nudge } = makeNudge({ config: { nudge: 'debt', nudgeSubagents: false, refusalLatch: 2 } });
    const child = agent('child-2');
    const parent = agent('parent-2');
    nudge.onSubagentStart({ id: 'child-2', parentSessionId: 'parent-2' });
    nudge.onPreStep({ agent: child, turn: 1 }, enter());
    nudge.onPreStep({ agent: parent, turn: 1 }, enter());
    const withHint = post(nudge, exec('web_fetch', { url: 'https://example.com/a' }, child), fetched());
    expect(withHint.additionalContexts ?? []).toHaveLength(0);
    expect(messagesOf(nudge.onPreStep({ agent: child, turn: 1 }, enter()))).toHaveLength(0);
    // The child stays silent, but its research is not free: the parent — the agent
    // the user is actually waiting on — carries the debt and is the one that speaks.
    // Without this, delegated research in a teams harness is captured by nobody.
    const parentDecision = nudge.onPreStep({ agent: parent, turn: 1 }, enter());
    expect(messagesOf(parentDecision)).toHaveLength(1);
    expect(textOf(parentDecision)).toContain('capture debt');
    expect(textOf(parentDecision)).toContain('wiki_capture({');
  });

  it('never says the same tier twice across one family in one turn', () => {
    const { nudge } = makeNudge();
    const child = agent('child-3');
    const parent = agent('parent-3');
    nudge.onSubagentStart({ id: 'child-3', parentSessionId: 'parent-3' });
    nudge.onPreStep({ agent: parent, turn: 1 }, enter());
    nudge.onPreStep({ agent: child, turn: 1 }, enter());
    // Both read external material in the same turn.
    post(nudge, exec('web_fetch', { url: 'https://example.com/p' }, parent), fetched('https://example.com/p'));
    post(nudge, exec('web_fetch', { url: 'https://example.com/c' }, child), fetched('https://example.com/c'));
    const parentHint = messagesOf(nudge.onPreStep({ agent: parent, turn: 1 }, enter()));
    const childHint = messagesOf(nudge.onPreStep({ agent: child, turn: 1 }, enter()));
    // Exactly one full reminder for the family, not two.
    expect(parentHint.length + childHint.length).toBe(1);
  });
});

describe('capture debt: refusal latch', () => {
  it('goes quiet after consecutive ignored reminders', () => {
    const { nudge, logger } = makeNudge({ config: { nudge: 'debt', refusalLatch: 2 } });
    const me = agent();
    // Turn 1 and 2 are reminded in full and answered without a write.
    for (const turn of [1, 2]) {
      nudge.onPreStep({ agent: me, turn }, enter());
      post(nudge, exec('wiki_search', { query: 'rio' }, me, `search-${turn}`), searchMiss());
      post(nudge, exec('web_fetch', { url: `https://example.com/${turn}` }, me, `fetch-${turn}`), fetched(`https://example.com/${turn}`));
      expect(messagesOf(nudge.onPreStep({ agent: me, turn }, enter()))).toHaveLength(1);
    }
    expect(nudge.snapshot('agent-1')).toMatchObject({ turn: 2, refusals: 1 });
    // Turn 3 rolls the second ignored reminder in, and the latch closes.
    nudge.onPreStep({ agent: me, turn: 3 }, enter());
    expect(nudge.snapshot('agent-1')?.refusals).toBe(2);
    post(nudge, exec('wiki_search', { query: 'rio' }, me, 'search-3'), searchMiss());
    const hint = post(nudge, exec('web_fetch', { url: 'https://example.com/3' }, me, 'fetch-3'), fetched('https://example.com/3'));
    expect(hint.additionalContexts ?? []).toHaveLength(0);
    expect(messagesOf(nudge.onPreStep({ agent: me, turn: 3 }, enter()))).toHaveLength(0);
    expect(fired(logger, 'refusal-latch')).toBe(true);
  });

  it('is disabled by refusalLatch: 0', () => {
    const { nudge } = makeNudge({ config: { nudge: 'debt', refusalLatch: 0 } });
    const me = agent();
    for (const turn of [1, 2, 3]) {
      nudge.onPreStep({ agent: me, turn }, enter());
      post(nudge, exec('web_fetch', { url: `https://example.com/${turn}` }, me, `f-${turn}`), fetched());
      expect(messagesOf(nudge.onPreStep({ agent: me, turn }, enter()))).toHaveLength(1);
    }
  });
});

describe('capture debt: notice budgets come from debt.ts', () => {
  it('uses the tracker’s own renderers (no copy of the wording here)', () => {
    const { nudge } = makeNudge();
    const me = agent();
    nudge.onPreStep({ agent: me, turn: 1 }, enter());
    post(nudge, exec('wiki_search', { query: 'rio' }, me), searchMiss());
    const inlineDecision = post(nudge, exec('web_fetch', { url: 'https://example.com/a' }, me), fetched());
    const inlineText = inlineDecision.additionalContexts![0]!.content[0]!.text;
    const afterInline: DebtSnapshot = nudge.snapshot('agent-1')!;
    expect(inlineText).toBe(renderInlineNotice(afterInline));
    expect(inlineText.length).toBeLessThanOrEqual(160);

    const fullText = textOf(nudge.onPreStep({ agent: me, turn: 1 }, enter()));
    expect(fullText).toBe(renderFullNotice(nudge.snapshot('agent-1')!));
    expect(fullText.length).toBeLessThanOrEqual(320);
  });
});

describe('capture debt: tool classification by definition, not by hard-coded name', () => {
  it('counts a web-carded tool whose name this plugin has never seen', () => {
    const resolveTool = (name: string) =>
      name === 'deepseek_search' ? { presentResult: () => ({ card: 'web' }) } : undefined;
    const { nudge } = makeNudge({ resolveTool });
    const me = agent();
    nudge.onPreStep({ agent: me, turn: 1 }, enter());
    post(nudge, exec('deepseek_search', { queries: ['x'] }, me), value({ results: [{ url: 'https://example.com/x', title: 'X' }] }));
    // The observation keeps the real tool name even though the tracker's
    // material set is name-based.
    expect(nudge.snapshot('agent-1')?.material[0]?.tool).toContain('deepseek_search');
    expect(messagesOf(nudge.onPreStep({ agent: me, turn: 1 }, enter()))).toHaveLength(1);
  });

  it('counts MCP browser tools (the ones that actually read the page here)', () => {
    const { nudge } = makeNudge();
    const me = agent();
    nudge.onPreStep({ agent: me, turn: 1 }, enter());
    post(nudge, exec('mcp__chrome__navigate', { url: 'https://example.com/m' }, me), value({ url: 'https://example.com/m', title: 'M' }));
    expect(messagesOf(nudge.onPreStep({ agent: me, turn: 1 }, enter()))).toHaveLength(1);
  });

  it('never counts a workspace read as external material', () => {
    const { nudge } = makeNudge();
    const me = agent();
    nudge.onPreStep({ agent: me, turn: 1 }, enter());
    post(nudge, exec('read', { file_path: 'a.ts' }, me), value({ path: 'a.ts' }));
    expect(nudge.snapshot('agent-1')?.material).toHaveLength(0);
  });
});

describe('capture debt: degraded paths', () => {
  it('still tracks debt through tools/result when the host has no post-execute', () => {
    const { nudge, logger } = makeNudge();
    const me = agent();
    nudge.onPreStep({ agent: me, turn: 1 }, enter());
    nudge.onToolResult(exec('web_fetch', { url: 'https://example.com/a' }, me), fetched());
    // No inline channel on such a host — but the fallback reminder still comes.
    expect(messagesOf(nudge.onPreStep({ agent: me, turn: 1 }, enter()))).toHaveLength(1);
    expect(logger.warn.mock.calls.some((call) => call.map((part) => String(part)).join(' ').includes('no usable tools/post-execute'))).toBe(true);
  });

  it('counts a call once even when both seams see it', () => {
    const { nudge } = makeNudge();
    const me = agent();
    nudge.onPreStep({ agent: me, turn: 1 }, enter());
    const call = exec('web_fetch', { url: 'https://example.com/once' }, me, 'call-1');
    post(nudge, call, fetched('https://example.com/once'));
    nudge.onToolResult(call, fetched('https://example.com/once'));
    expect(nudge.snapshot('agent-1')?.material).toHaveLength(1);
  });

  it('passes a vetoed step through untouched and still owes the reminder', () => {
    const { nudge } = makeNudge();
    const me = agent();
    nudge.onPreStep({ agent: me, turn: 1 }, enter());
    post(nudge, exec('web_fetch', { url: 'https://example.com/a' }, me), fetched());
    const rejected: EnterDecision = { kind: 'reject' };
    expect(nudge.onPreStep({ agent: me, turn: 1 }, rejected)).toBe(rejected);
    expect(messagesOf(nudge.onPreStep({ agent: me, turn: 1 }, enter()))).toHaveLength(1);
  });

  it('degrades to silence on odd payloads, and never throws', () => {
    const { nudge } = makeNudge();
    const entered = enter();
    expect(nudge.onPreStep(undefined, entered)).toBe(entered);
    expect(nudge.onPreStep({}, entered)).toBe(entered);
    expect(nudge.onPreStep({ turn: 1 }, entered)).toBe(entered);
    expect(nudge.onPreStep({ agent: { id: 42 }, turn: 1 }, entered)).toBe(entered);
    expect(nudge.onPreStep({ agent: agent(), turn: 1 }, undefined)).toBeUndefined();
    expect(() => nudge.onToolResult(undefined, undefined)).not.toThrow();
    expect(() => nudge.onToolResult({ name: 'web_search' }, value({}))).not.toThrow();
    expect(() => nudge.onSubagentStart(undefined)).not.toThrow();
    expect(() => nudge.onSubagentStart('nonsense')).not.toThrow();
  });

  it('does not let a throwing tool definition lose the observation', () => {
    const resolveTool = () => ({
      presentResult: () => {
        throw new Error('boom');
      },
    });
    const { nudge } = makeNudge({ resolveTool });
    const me = agent();
    nudge.onPreStep({ agent: me, turn: 1 }, enter());
    post(nudge, exec('web_search', { queries: ['x'] }, me), value({ results: [{ url: 'https://example.com/x', title: 'X' }] }));
    // `web_search` is material by name, so the broken definition cannot matter.
    expect(messagesOf(nudge.onPreStep({ agent: me, turn: 1 }, enter()))).toHaveLength(1);
  });
});

describe('capture debt: journal receipts', () => {
  it('files up to two URLs per call, with the tracker’s clipped snippet', async () => {
    const append = vi.fn(async (_records: unknown) => 0);
    const journal = { append } as unknown as Parameters<typeof createCaptureNudge>[0]['journal'];
    const { nudge } = makeNudge({ journal });
    const me = agent();
    nudge.onPreStep({ agent: me, turn: 1 }, enter());
    post(nudge, exec('web_search', { queries: ['rio'] }, me), value({
      results: [
        { url: 'https://example.com/1', title: 'One', snippet: 'first' },
        { url: 'https://example.com/2', title: 'Two', snippet: 'second' },
        { url: 'https://example.com/3', title: 'Three', snippet: 'third' },
      ],
    }));
    expect(append).toHaveBeenCalledTimes(1);
    const records = append.mock.calls[0]![0] as unknown as { kind: string; url?: string; snippet?: string }[];
    expect(records.length).toBeLessThanOrEqual(2);
    expect(records[0]!.kind).toBe('web');
    expect(records[0]!.url).toBe('https://example.com/1');
    // The wiki never stores page text: the receipt carries the clipped snippet only.
    expect(records[0]!.snippet!.length).toBeLessThanOrEqual(200);
  });

  it('files every source of a long research turn, not just the first 24', () => {
    // The journal is what makes a later `wiki_search` answer `coverage: "evidence"`
    // instead of sending the model to re-crawl: a per-turn retention cap here would
    // silently amputate exactly the long turns where capture matters most.
    // The parameter is declared so `mock.calls[0]` is typed as a one-element
    // tuple: with a zero-arity `vi.fn`, `call[0]` does not typecheck even though
    // vitest runs it fine (esbuild strips types; `tsc -p tsconfig.json` does not).
    const append = vi.fn(async (_records: unknown[]) => undefined as void);
    const journal = { append } as unknown as Parameters<typeof createCaptureNudge>[0]['journal'];
    const { nudge } = makeNudge({ journal });
    const me = agent();
    nudge.onPreStep({ agent: me, turn: 1 }, enter());
    for (let index = 0; index < 40; index += 1) {
      post(nudge, exec('web_fetch', { url: `https://example.com/${index}` }, me, `call-${index}`), fetched(`https://example.com/${index}`));
    }
    const seen = new Set<string>();
    for (const call of append.mock.calls) {
      for (const record of call[0] as unknown as { url?: string }[]) {
        if (record.url !== undefined) seen.add(record.url);
      }
    }
    expect(seen.size).toBe(40);
  });
});

describe('capture debt: harness wiring', () => {
  function fakeHost(get?: (name: string, strict?: boolean) => unknown) {
    const handlers = new Map<string, (...args: any[]) => any>();
    return {
      handlers,
      on: vi.fn((name: string, handler: (...args: any[]) => any) => {
        handlers.set(name, handler);
        return () => undefined;
      }),
      get: vi.fn((name: string, strict?: boolean) => get?.(name, strict)),
      logger: { warn: vi.fn(), info: vi.fn() },
    };
  }

  const debtConfig = { nudge: 'debt', nudgeInline: true, nudgeSubagents: true, refusalLatch: 2, debug: false } as never;

  it('registers the observation seams and folds on top of the downstream decision', async () => {
    const host = fakeHost();
    registerNudgeHook(host, debtConfig, EMPTY);
    expect([...host.handlers.keys()].sort()).toEqual([
      'agent/pre-step',
      'subagent/start',
      'tools/post-execute',
      'tools/result',
    ]);

    // `tools/result` is an emit: pure observation, no decision to hand back.
    expect(host.handlers.get('tools/result')!({ name: 'wiki_search', agent: agent() }, searchMiss())).toBeUndefined();

    const me = agent();
    const entered: EnterStep = { kind: 'enter', messages: [] };
    await host.handlers.get('agent/pre-step')!({ agent: me, turn: 1 }, async () => entered);
    const downstream = accept();
    const postDecision = await host.handlers.get('tools/post-execute')!(
      exec('web_fetch', { url: 'https://example.com/a' }, me),
      fetched(),
      async () => downstream,
    );
    expect(postDecision.additionalContexts).toHaveLength(1);

    const decision = await host.handlers.get('agent/pre-step')!({ agent: me, turn: 1 }, async () => entered);
    expect(decision?.kind).toBe('enter');
    expect(decision).not.toBe(entered);
    expect(messagesOf(decision)).toHaveLength(1);
    expect(entered.messages).toHaveLength(0);
  });

  it('registers nothing at all when the nudge is off', () => {
    const host = fakeHost();
    const dispose = registerNudgeHook(host, 'off', EMPTY);
    expect(host.on).not.toHaveBeenCalled();
    expect(() => dispose()).not.toThrow();
  });

  // The wording is only honest if the *entry point* forwards the gate config: the
  // tracker cannot see `approval`/`capturePolicy` through `switchesOf`, so a test
  // that calls `renderFullNotice` directly proves the function, not the product.
  it('words the fallback reminder from the gate config the plugin actually has', async () => {
    const reminderThrough = async (config: Record<string, unknown>): Promise<string> => {
      const host = fakeHost();
      const merged = { nudge: 'debt', nudgeInline: true, nudgeSubagents: true, refusalLatch: 2, debug: false, ...config };
      registerNudgeHook(host, merged as never, EMPTY);
      const me = agent();
      await host.handlers.get('agent/pre-step')!({ agent: me, turn: 1 }, async () => enter());
      await host.handlers.get('tools/post-execute')!(
        exec('web_fetch', { url: 'https://example.com/a' }, me),
        fetched(),
        async () => accept(),
      );
      const decision = await host.handlers.get('agent/pre-step')!({ agent: me, turn: 1 }, async () => enter());
      return textOf(decision);
    };
    expect(await reminderThrough({ approval: 'staging' })).toContain('stages for approval');
    expect(await reminderThrough({ approval: 'inline', capturePolicy: 'inline' })).toContain('asks once');
    expect(await reminderThrough({ approval: 'off' })).toContain('writes straight to the wiki');
  });

  it('honours the legacy mode spellings as `debt`', () => {
    const host = fakeHost();
    registerNudgeHook(host, 'next-step', EMPTY);
    expect(host.on).toHaveBeenCalled();
  });

  it('keeps going when one seam is rejected', () => {
    const host = fakeHost();
    host.on.mockImplementation((name: string, handler: (...args: any[]) => any) => {
      if (name === 'tools/post-execute') throw new Error('unsupported');
      host.handlers.set(name, handler);
      return () => undefined;
    });
    expect(() => registerNudgeHook(host, debtConfig, EMPTY)).not.toThrow();
    expect(host.handlers.has('agent/pre-step')).toBe(true);
    expect(host.logger.warn).toHaveBeenCalled();
  });

  it('survives a failing disposer', () => {
    const host = fakeHost();
    host.on.mockImplementation((name: string, handler: (...args: any[]) => any) => {
      host.handlers.set(name, handler);
      if (name === 'tools/result') {
        return () => {
          throw new Error('nope');
        };
      }
      return () => undefined;
    });
    const dispose = registerNudgeHook(host, debtConfig, EMPTY);
    expect(() => dispose()).not.toThrow();
  });
});
