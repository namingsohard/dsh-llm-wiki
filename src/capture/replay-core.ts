import type { DebtTracker } from './debt.js';

/**
 * The replay harness, minus the file reading: the pure half of `scripts/replay.mjs`.
 *
 * It exists so the claim behind 0.5 can be *measured*, not asserted. The 0.4
 * trigger fired on "the turn hit the web and never called a `wiki_*` tool", which
 * replay over the recorded sessions shows would have skipped 21 of 51
 * debt-bearing turns — including every turn that did what the prompt asks
 * (`wiki_search` first) and then went to the web because the wiki had nothing.
 *
 * Living in `src/` rather than in the script buys three things: the logic is
 * typechecked and unit-tested, the script only has to read and print, and the
 * replay drives the *same* functions the contract describes.
 *
 * What a replay can and cannot see: the transcript keeps the rendered
 * `tool/result` text the model read, not the structured tool value. So coverage
 * is parsed out of that text and material is counted from the URLs in it. This
 * measures the decision, not the payload.
 *
 * @module dsh-llm-wiki/capture/replay-core
 */

/** The wiki tools, as written in the transcript. */
export const REPLAY_WIKI_TOOLS: readonly string[] = [
  'wiki_search',
  'wiki_inspect',
  'wiki_source_save',
  'wiki_mutate',
  'wiki_capture',
  'wiki_review',
  'wiki_lint',
  'wiki_guide',
];

/** Tools whose result text carries external material. */
export const REPLAY_MATERIAL_TOOLS: readonly string[] = ['web_search', 'web_fetch', 'fetch_url'];

/** One tool call as rebuilt from the transcript. */
export interface ReplayCall {
  readonly name: string;
  readonly arguments?: Record<string, unknown>;
  /** The rendered result text the model read. */
  readonly result: string;
}

/** One step of one turn. */
export interface ReplayStep {
  readonly calls: readonly ReplayCall[];
}

/** One turn as rebuilt from the transcript. */
export interface ReplayTurn {
  readonly turn: number;
  readonly steps: readonly ReplayStep[];
}

/** The simulated outcome of one turn. */
export interface SimulatedTurn {
  readonly turn: number;
  /** The turn obtained material from outside the wiki. */
  readonly hasMaterial: boolean;
  /** The turn called at least one `wiki_*` tool (v0.4's only trigger). */
  readonly hasWikiTool: boolean;
  /** The turn owed a capture at some point, even if it later paid. */
  readonly owedAny: boolean;
  /** Still owed at the end of the turn. */
  readonly owed: boolean;
  readonly wrote: boolean;
  readonly inline: number;
  readonly full: number;
  readonly notices: number;
}

/** Corpus totals, one row of the headline table. */
export interface ReplayTotals {
  sessions: number;
  turns: number;
  materialTurns: number;
  debtTurns: number;
  wroteTurns: number;
  inline: number;
  full: number;
  silentDebt: number;
  oldSilentDebt: number;
  oldFired: number;
  latchedTurns: number;
}

/** Coverage verdict parsed out of a rendered `wiki_search` result. */
export function parseCoverage(text: string): string | undefined {
  const match = /"coverage"\s*:\s*"([a-z]+)"/i.exec(text);
  return match === null ? undefined : match[1];
}

/** URLs mentioned in a rendered tool result (deduplicated, in order, trailing punctuation stripped). */
export function parseUrls(text: string, limit = 8): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(/https?:\/\/[^\s"'<>\\)\]]+/g)) {
    const url = match[0].replace(/[.,;:]+$/, '');
    if (!out.includes(url)) out.push(url);
    if (out.length >= limit) break;
  }
  return out;
}

/** Is this call a source of external material? Mirrors `isMaterialTool` in `debt.ts`. */
export function isMaterialCall(name: string): boolean {
  return REPLAY_MATERIAL_TOOLS.includes(name) || name.startsWith('mcp__');
}

/**
 * Rebuild a `tools/result`-shaped payload from the rendered text, so the real
 * tracker can be fed from recorded sessions.
 */
export function fakeResult(call: ReplayCall): { value: unknown } {
  const urls = parseUrls(call.result);
  if (call.name === 'wiki_search') {
    const coverage = parseCoverage(call.result);
    return { value: { hits: [], ...(coverage === undefined ? {} : { coverage }) } };
  }
  if (urls.length > 0) return { value: { results: urls.map((url) => ({ url })) } };
  const argumentUrl = call.arguments?.['url'];
  if (typeof argumentUrl === 'string') return { value: { url: argumentUrl } };
  return { value: {} };
}

export interface SimulateOptions {
  readonly agent?: string;
  readonly inlineEnabled?: boolean;
}

/**
 * Drive one tracker over one rebuilt timeline.
 *
 * The harness emits `agent/pre-step` once per step, and the answer is composed
 * in the step after the last tool call — which is the step the fallback reminder
 * rides. Replay inserts one `beforeAnswer` at every step boundary plus one for
 * the answer step, so a turn is never credited with a reminder it could not have
 * received.
 */
export function simulateTimeline(
  timeline: readonly ReplayTurn[],
  tracker: DebtTracker,
  options: SimulateOptions = {},
): SimulatedTurn[] {
  const agent = options.agent ?? 'lead';
  const inlineEnabled = options.inlineEnabled ?? true;
  const turns: SimulatedTurn[] = [];
  for (const turn of timeline) {
    tracker.roll(agent, turn.turn);
    let inline = 0;
    let full = 0;
    let wrote = false;
    let hasWikiTool = false;
    let hasMaterial = false;
    let owedAny = false;
    if (tracker.beforeAnswer(agent, turn.turn) !== undefined) full += 1;
    for (const step of turn.steps) {
      for (const call of step.calls) {
        if (REPLAY_WIKI_TOOLS.includes(call.name)) hasWikiTool = true;
        if (isMaterialCall(call.name)) hasMaterial = true;
        const outcome = tracker.observe({ name: call.name, agent: { id: agent }, arguments: call.arguments ?? {} }, fakeResult(call), inlineEnabled);
        if (outcome.wrote) wrote = true;
        if (outcome.notice !== undefined) inline += 1;
      }
      if (tracker.snapshot(agent)?.owed === true) owedAny = true;
      if (tracker.beforeAnswer(agent, turn.turn) !== undefined) full += 1;
    }
    if (tracker.beforeAnswer(agent, turn.turn) !== undefined) full += 1; // the answer step
    const snapshot = tracker.snapshot(agent);
    turns.push({
      turn: turn.turn,
      hasMaterial,
      hasWikiTool,
      owedAny,
      owed: snapshot?.owed === true,
      wrote,
      inline,
      full,
      notices: inline + full,
    });
  }
  return turns;
}

/**
 * The slice of a capture nudge this module needs, so the replay can drive the
 * real hook without `capture/` importing `hooks/` (or the reverse).
 */
export interface NudgeLike {
  onPreStep(payload: unknown, downstream: unknown): unknown;
  onPostExecute(exec: unknown, result: unknown, downstream: unknown): unknown;
  snapshot(agentId: string): { owed?: boolean; wrote?: boolean; material?: readonly unknown[] } | undefined;
}

/** Message count on whatever `onPreStep` returned (0 when it declined to fold). */
function foldedMessages(decision: unknown): number {
  if (typeof decision !== 'object' || decision === null) return 0;
  const value = decision as { kind?: unknown; messages?: unknown };
  if (value.kind !== 'enter' || !Array.isArray(value.messages)) return 0;
  return value.messages.length;
}

/** Context count on whatever `onPostExecute` returned. */
function addedContexts(decision: unknown): number {
  if (typeof decision !== 'object' || decision === null) return 0;
  const contexts = (decision as { additionalContexts?: unknown }).additionalContexts;
  return Array.isArray(contexts) ? contexts.length : 0;
}

/**
 * Drive the *transport* over one rebuilt timeline: the same corpus and the same
 * harness ordering as {@link simulateTimeline}, but through the real nudge
 * (post-execute for the inline hint, pre-step for the full reminder) instead of
 * the tracker directly.
 *
 * Keeping it here rather than in a second script is the point: the rule replay
 * and the transport replay cannot drift apart, and both are unit-tested.
 */
export function simulateThroughHook(
  timeline: readonly ReplayTurn[],
  nudge: NudgeLike,
  options: SimulateOptions = {},
): SimulatedTurn[] {
  const agent = options.agent ?? 'lead';
  const turns: SimulatedTurn[] = [];
  let callSeq = 0;
  for (const turn of timeline) {
    const boundary = (): number =>
      foldedMessages(nudge.onPreStep({ agent: { id: agent }, turn: turn.turn }, { kind: 'enter', messages: [] }));
    let inline = 0;
    let full = boundary();
    let wrote = false;
    let hasWikiTool = false;
    let hasMaterial = false;
    let owedAny = false;
    for (const step of turn.steps) {
      for (const call of step.calls) {
        if (REPLAY_WIKI_TOOLS.includes(call.name)) hasWikiTool = true;
        if (isMaterialCall(call.name)) hasMaterial = true;
        callSeq += 1;
        const exec = {
          name: call.name,
          arguments: call.arguments ?? {},
          agent: { id: agent },
          callId: `replay-${callSeq.toString()}`,
        };
        inline += addedContexts(nudge.onPostExecute(exec, fakeResult(call), { kind: 'accept' }));
        const snapshot = nudge.snapshot(agent);
        if (snapshot?.wrote === true) wrote = true;
        if ((snapshot?.material?.length ?? 0) > 0) hasMaterial = true;
      }
      if (nudge.snapshot(agent)?.owed === true) owedAny = true;
      full += boundary();
    }
    full += boundary(); // the answer step
    turns.push({
      turn: turn.turn,
      hasMaterial,
      hasWikiTool,
      owedAny,
      owed: nudge.snapshot(agent)?.owed === true,
      wrote,
      inline,
      full,
      notices: inline + full,
    });
  }
  return turns;
}

export function emptyTotals(): ReplayTotals {  return {
    sessions: 0,
    turns: 0,
    materialTurns: 0,
    debtTurns: 0,
    wroteTurns: 0,
    inline: 0,
    full: 0,
    silentDebt: 0,
    oldSilentDebt: 0,
    oldFired: 0,
    latchedTurns: 0,
  };
}

/**
 * Fold one session's simulated turns into the corpus totals.
 *
 * `oldSilentDebt` is the number that justifies 0.5: debt-bearing turns the v0.4
 * rule would have said nothing about, because a `wiki_*` call was present.
 */
export function fold(totals: ReplayTotals, turns: readonly SimulatedTurn[]): ReplayTotals {
  for (const turn of turns) {
    totals.turns += 1;
    if (!turn.hasMaterial) continue;
    totals.materialTurns += 1;
    const silenced = !turn.wrote && turn.notices === 0;
    const oldSpoke = turn.hasMaterial && !turn.hasWikiTool;
    if (turn.owedAny && !turn.wrote) {
      totals.debtTurns += 1;
      if (silenced) totals.latchedTurns += 1;
      if (!oldSpoke) totals.oldSilentDebt += 1;
    }
    if (turn.wrote) totals.wroteTurns += 1;
    totals.inline += turn.inline;
    totals.full += turn.full;
    if (turn.owedAny && silenced) totals.silentDebt += 1;
    if (oldSpoke) totals.oldFired += 1;
  }
  return totals;
}
