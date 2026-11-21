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
export declare const REPLAY_WIKI_TOOLS: readonly string[];
/** Tools whose result text carries external material. */
export declare const REPLAY_MATERIAL_TOOLS: readonly string[];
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
export declare function parseCoverage(text: string): string | undefined;
/** URLs mentioned in a rendered tool result (deduplicated, in order, trailing punctuation stripped). */
export declare function parseUrls(text: string, limit?: number): string[];
/** Is this call a source of external material? Mirrors `isMaterialTool` in `debt.ts`. */
export declare function isMaterialCall(name: string): boolean;
/**
 * Rebuild a `tools/result`-shaped payload from the rendered text, so the real
 * tracker can be fed from recorded sessions.
 */
export declare function fakeResult(call: ReplayCall): {
    value: unknown;
};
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
export declare function simulateTimeline(timeline: readonly ReplayTurn[], tracker: DebtTracker, options?: SimulateOptions): SimulatedTurn[];
/**
 * The slice of a capture nudge this module needs, so the replay can drive the
 * real hook without `capture/` importing `hooks/` (or the reverse).
 */
export interface NudgeLike {
    onPreStep(payload: unknown, downstream: unknown): unknown;
    onPostExecute(exec: unknown, result: unknown, downstream: unknown): unknown;
    snapshot(agentId: string): {
        owed?: boolean;
        wrote?: boolean;
        material?: readonly unknown[];
    } | undefined;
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
export declare function simulateThroughHook(timeline: readonly ReplayTurn[], nudge: NudgeLike, options?: SimulateOptions): SimulatedTurn[];
export declare function emptyTotals(): ReplayTotals;
/**
 * Fold one session's simulated turns into the corpus totals.
 *
 * `oldSilentDebt` is the number that justifies 0.5: debt-bearing turns the v0.4
 * rule would have said nothing about, because a `wiki_*` call was present.
 */
export declare function fold(totals: ReplayTotals, turns: readonly SimulatedTurn[]): ReplayTotals;
//# sourceMappingURL=replay-core.d.ts.map