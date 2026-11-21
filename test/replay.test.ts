import { describe, expect, it } from 'vitest';
import {
  emptyTotals,
  fakeResult,
  fold,
  isMaterialCall,
  parseCoverage,
  parseUrls,
  simulateTimeline,
  simulateThroughHook,
  type ReplayTurn,
} from '../src/capture/replay-core.js';
import { createDebtTracker } from '../src/capture/debt.js';
import { createCaptureNudge } from '../src/hooks/wiki-nudge.js';

/**
 * The replay harness has one job: make the 0.5 claim measurable on the recorded
 * corpus. These tests pin the two halves of that job — reading a transcript
 * faithfully, and folding it into the numbers the plan cites.
 *
 * The scenario under test is the one users reported: `wiki_search` finds
 * nothing, the turn goes to the web, nothing is captured. v0.4 stayed silent on
 * it because a `wiki_*` tool had run; 0.5 must speak.
 */

function call(name: string, result: string, args: Record<string, unknown> = {}) {
  return { name, result, arguments: args };
}

const SEARCH_NONE = `{"hits":[],"coverage":"none","advice":"No hits worth reading."}`;
const SEARCH_HIGH = `{"hits":[{"id":"rio"}],"coverage":"high","advice":"Read this."}`;
const WEB = 'Results:\n1. Tsukatsuki Rio — https://kivo.wiki/cards/tsukatsuki-rio\n2. https://bluearchive.fandom.com/wiki/Tsukatsuki_Rio.';

function turn(number: number, ...steps: ReplayTurn['steps']): ReplayTurn {
  return { turn: number, steps };
}

describe('replay: reading a transcript', () => {
  it('parses the coverage verdict out of the rendered result text', () => {
    expect(parseCoverage(SEARCH_NONE)).toBe('none');
    expect(parseCoverage(SEARCH_HIGH)).toBe('high');
    expect(parseCoverage('no json here')).toBeUndefined();
  });

  it('harvests URLs in order, deduplicated, without trailing punctuation', () => {
    expect(parseUrls(WEB)).toEqual(['https://kivo.wiki/cards/tsukatsuki-rio', 'https://bluearchive.fandom.com/wiki/Tsukatsuki_Rio']);
    expect(parseUrls('see https://a.test/x, and https://a.test/x again')).toEqual(['https://a.test/x']);
    expect(parseUrls(WEB, 1).length).toBe(1);
    expect(parseUrls('nothing')).toEqual([]);
  });

  it('rebuilds a result payload the real tracker accepts', () => {
    expect(fakeResult(call('wiki_search', SEARCH_NONE))).toEqual({ value: { hits: [], coverage: 'none' } });
    const fetched = fakeResult(call('web_fetch', 'Title: Rio\nhttps://kivo.wiki/cards/rio'));
    expect((fetched.value as { results: { url: string }[] }).results[0]?.url).toBe('https://kivo.wiki/cards/rio');
    const failed = fakeResult(call('web_fetch', '', { url: 'https://a.test' }));
    expect(failed).toEqual({ value: { url: 'https://a.test' } });
  });

  it('counts MCP browser tools as material, like the tracker does', () => {
    expect(isMaterialCall('web_search')).toBe(true);
    expect(isMaterialCall('web_fetch')).toBe(true);
    expect(isMaterialCall('mcp__chrome__navigate')).toBe(true);
    expect(isMaterialCall('read')).toBe(false);
  });
});

describe('replay: the turn users reported', () => {
  const d1 = turn(1, { calls: [call('wiki_search', SEARCH_NONE)] }, { calls: [call('web_fetch', WEB, { url: 'https://kivo.wiki/cards/tsukatsuki-rio' })] });

  it('creates debt and speaks, inline first and again before the answer', () => {
    const tracker = createDebtTracker({ refusalLatch: 0 });
    const [simulated] = simulateTimeline([d1], tracker);
    expect(simulated?.owedAny).toBe(true);
    expect(simulated?.wrote).toBe(false);
    expect(simulated?.inline).toBe(1);
    expect(simulated?.full).toBe(1);
  });

  it('is the turn v0.4 stayed silent on, which is why the fold counts it', () => {
    const tracker = createDebtTracker({ refusalLatch: 0 });
    const totals = fold(emptyTotals(), simulateTimeline([d1], tracker));
    expect(totals.materialTurns).toBe(1);
    expect(totals.debtTurns).toBe(1);
    expect(totals.oldFired).toBe(0); // a wiki tool ran, so the old rule held its tongue
    expect(totals.oldSilentDebt).toBe(1);
    expect(totals.silentDebt).toBe(0); // the new rule does not
    expect(totals.inline).toBe(1);
    expect(totals.full).toBe(1);
  });

  it('still speaks when the inline tier is switched off', () => {
    const tracker = createDebtTracker({ refusalLatch: 0 });
    const totals = fold(emptyTotals(), simulateTimeline([d1], tracker, { inlineEnabled: false }));
    expect(totals.inline).toBe(0);
    expect(totals.full).toBe(1);
    expect(totals.silentDebt).toBe(0);
  });
});

describe('replay: driving the real hook instead of the bare rule', () => {
  // The two drivers must agree: `scripts/replay.mjs --hook` is only evidence if
  // it reports the same turns as the rule replay, through the real seams.
  const timeline: ReplayTurn[] = [
    turn(
      1,
      { calls: [call('wiki_search', SEARCH_NONE)] },
      { calls: [call('web_fetch', WEB)] },
      { calls: [] },
    ),
    turn(2, { calls: [call('wiki_search', SEARCH_HIGH)] }, { calls: [call('web_fetch', WEB)] }),
    turn(3, { calls: [call('read', 'file contents')] }),
  ];
  const nudge = () => createCaptureNudge({ config: { nudge: 'debt', nudgeInline: true, nudgeSubagents: true, refusalLatch: 0, debug: false } });

  it('reports the same per-turn notices as the tracker replay', () => {
    const byRule = simulateTimeline(timeline, createDebtTracker({ refusalLatch: 0 }));
    const byHook = simulateThroughHook(timeline, nudge());
    expect(byHook.map((row) => [row.turn, row.inline, row.full, row.wrote, row.hasMaterial, row.hasWikiTool]))
      .toEqual(byRule.map((row) => [row.turn, row.inline, row.full, row.wrote, row.hasMaterial, row.hasWikiTool]));
    // …and the reported turn really did get both tiers through the seams.
    expect(byHook[0]!.inline).toBe(1);
    expect(byHook[0]!.full).toBe(1);
    expect(byHook[1]!.notices).toBe(0);
    expect(byHook[2]!.notices).toBe(0);
  });

  it('folds to the same corpus totals as the tracker replay', () => {
    const ruleTotals = fold(emptyTotals(), simulateTimeline(timeline, createDebtTracker({ refusalLatch: 0 })));
    const hookTotals = fold(emptyTotals(), simulateThroughHook(timeline, nudge()));
    expect(hookTotals).toEqual(ruleTotals);
  });
});

describe('replay: folding a corpus', () => {
  it('credits a turn that paid its debt and counts it as a write', () => {
    const paying = turn(
      2,
      { calls: [call('wiki_search', SEARCH_NONE)] },
      { calls: [call('web_fetch', WEB)], },
      { calls: [call('wiki_capture', '{"captured":["rio"],"live":false}')] },
    );
    const totals = fold(emptyTotals(), simulateTimeline([paying], createDebtTracker({ refusalLatch: 0 })));
    expect(totals.wroteTurns).toBe(1);
    expect(totals.debtTurns).toBe(0);
    expect(totals.silentDebt).toBe(0);
  });

  it('does not flag a turn the wiki actually answered', () => {
    const answered = turn(1, { calls: [call('wiki_search', SEARCH_HIGH)] }, { calls: [call('web_fetch', WEB)] });
    const totals = fold(emptyTotals(), simulateTimeline([answered], createDebtTracker({ refusalLatch: 0 })));
    expect(totals.materialTurns).toBe(1);
    expect(totals.debtTurns).toBe(0);
    expect(totals.silentDebt).toBe(0);
    expect(totals.oldSilentDebt).toBe(0);
  });

  it('counts a turn with no wiki probe as one the old rule did fire on', () => {
    const noProbe = turn(1, { calls: [call('web_search', WEB)] });
    const totals = fold(emptyTotals(), simulateTimeline([noProbe], createDebtTracker({ refusalLatch: 0 })));
    expect(totals.debtTurns).toBe(1);
    expect(totals.oldFired).toBe(1);
    expect(totals.oldSilentDebt).toBe(0);
    expect(totals.silentDebt).toBe(0);
  });

  it('adds sessions up across folders', () => {
    const totals = emptyTotals();
    const tracker = createDebtTracker({ refusalLatch: 0 });
    fold(totals, simulateTimeline([turn(1, { calls: [call('web_search', WEB)] })], tracker));
    fold(totals, simulateTimeline([turn(1, { calls: [call('web_fetch', WEB)] })], createDebtTracker({ refusalLatch: 0 })));
    expect(totals.turns).toBe(2);
    expect(totals.debtTurns).toBe(2);
  });

  it('records latched turns separately from silent ones the rule cannot reach', () => {
    const tracker = createDebtTracker({ refusalLatch: 1 });
    const browse = (number: number) => turn(number, { calls: [call('wiki_search', SEARCH_NONE)] }, { calls: [call('web_fetch', WEB)] });
    const totals = fold(emptyTotals(), simulateTimeline([browse(1), browse(2)], tracker));
    // Turn 1 speaks; turn 2 is latched silence, and that is a counted outcome, not a bug.
    expect(totals.debtTurns).toBe(2);
    expect(totals.latchedTurns).toBe(1);
    expect(totals.oldSilentDebt).toBe(2);
  });
});
