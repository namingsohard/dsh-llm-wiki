/**
 * Capture debt: the plugin's own record of "this turn learned something from
 * outside the wiki, the wiki did not cover it, and nothing has been written
 * back yet".
 *
 * Why this exists. v0.4 decided whether to remind the model from tool *usage*:
 * any `wiki_*` call marked the turn as "the wiki was involved", so the one
 * behaviour the resident prompt commands (`wiki_search` first) also disarmed the
 * only enforcement the plugin has. Replaying 71 web-bearing turns from the
 * recorded sessions showed every turn that searched the wiki before going to the
 * web received no reminder at all (23/23 silent), which is exactly the failure
 * users reported: search misses → web research → nothing persisted.
 *
 * The rule that replaces it: a *read* never clears debt, only a *write* does.
 * A `wiki_search` that returns `coverage: none` is the strongest evidence that
 * debt is being created, not evidence that it was paid.
 *
 * This module is deliberately pure: no Cordis, no filesystem, no clock of its
 * own (callers may inject `now`). That keeps the decision replayable — see
 * `scripts/replay.mjs`, which drives this tracker with recorded sessions.
 *
 * @module dsh-llm-wiki/capture/debt
 */
/** The coverage classes this module reasons about (anything else is treated as "not high"). */
export type CoverageClass = 'none' | 'low' | 'partial' | 'high';
/** One `wiki_search` the turn performed. */
export interface SearchObservation {
    readonly query: string;
    readonly coverage: CoverageClass;
    /** Id of the best hit, when there was one (used to name a page to update). */
    readonly topId?: string;
    readonly at: number;
}
/** One piece of external material the turn obtained. */
export interface MaterialObservation {
    readonly tool: string;
    readonly url?: string;
    readonly title?: string;
    readonly snippet?: string;
    readonly at: number;
}
/** A read-only view of one agent's debt, for tests, logs and renderers. */
export interface DebtSnapshot {
    readonly turn: number;
    readonly queries: readonly SearchObservation[];
    readonly material: readonly MaterialObservation[];
    readonly wrote: boolean;
    readonly inlineSent: boolean;
    readonly fullSent: boolean;
    readonly refusals: number;
    /** Whether this turn currently owes the wiki a capture. */
    readonly owed: boolean;
}
/** Why a notice was (not) produced. Machine-readable so logs and tests can assert on it. */
export type NoticeReason = 'debt-first-material' | 'debt-before-answer' | 'no-debt' | 'already-written' | 'already-noticed' | 'refusal-latch' | 'write-refused' | 'nudge-off';
/** One notice to deliver, with the state that produced it. */
export interface DebtNotice {
    readonly tier: 'inline' | 'full';
    readonly reason: NoticeReason;
    /** The text the model reads. Budgets: inline ≤160 chars, full ≤320 chars. */
    readonly text: string;
    readonly debt: DebtSnapshot;
}
/** Tools that pay the debt (a capture, however it was spelled). */
export declare const WRITE_TOOL_NAMES: readonly string[];
/** The wiki probe whose verdict decides whether the wiki covered the subject. */
export declare const SEARCH_TOOL_NAME = "wiki_search";
/** Tools that mean "the knowledge came from outside the wiki". */
export declare const WEB_TOOL_NAMES: readonly string[];
/**
 * Tools that carry external material beyond the two web tools: MCP browser
 * servers (`mcp__chrome__*` and friends) and the harness HTTP fetch.
 *
 * `read` and `skill` are deliberately NOT here. Reading a file in the workspace
 * is not external knowledge, and counting it would put almost every coding turn
 * in debt — the noise would teach the model to ignore the reminder, which is the
 * v0.4 failure mode in a new costume.
 */
export declare function isMaterialTool(name: string): boolean;
/** Is this tool a write that pays the debt? */
export declare function isWriteTool(name: string): boolean;
/**
 * Did that write actually land?
 *
 * A tool *name* is not evidence. Every one of these returns normally with
 * nothing written:
 *
 * - `wiki_capture` under `capturePolicy: "off"`, with `captureAdmission:
 *   "scored"` (it points at `wiki_mutate` instead), behind a denied approval, or
 *   when its `apply()` came back `applied: false` — receipt `{captured: []}`;
 * - `wiki_review action: "list"` — it is read-only by contract;
 * - `wiki_review` when approval is unavailable: nobody saw the proposals;
 * - `wiki_mutate` where every op was rejected, or `wiki_source_save` refused
 *   before review;
 * - any of them as an error result.
 *
 * Paying the debt for those would teach exactly the wrong lesson — that naming a
 * write tool is enough — which is the failure this module exists to fix. The
 * default is to trust the host: an unrecognised shape counts as paid, because a
 * false "not paid" nags the user and a false "paid" is what we had before.
 */
export declare function writeLanded(name: string, value: unknown, failed: boolean): boolean;
/** Normalize a verdict string into the classes this module reasons about. */
export declare function normalizeCoverage(value: unknown): CoverageClass;
/** A URL-bearing object found anywhere inside a tool result. */
export interface FoundSource {
    readonly url: string;
    readonly title?: string;
    readonly snippet?: string;
}
/**
 * Collect `{url, title, snippet}` out of a tool result without assuming its
 * exact schema: any object carrying a string `url` counts, which covers
 * `web_search` (`{results:[{url,title,snippet}]}`), `web_fetch`
 * (`{url,title,content}`) and MCP browser tools alike. Depth-limited, cycle-safe.
 */
export declare function extractSources(value: unknown, limit?: number): FoundSource[];
export interface DebtTrackerOptions {
    /** After this many consecutive ignored reminders in a session, stay quiet. 0 disables the latch. */
    refusalLatch: number;
    /** Verbose logging (config `debug`). */
    debug?: boolean;
    logger?: {
        info?: (message: string, ...args: unknown[]) => void;
        warn?: (message: string, ...args: unknown[]) => void;
    } | undefined;
    /** Injectable clock (tests, replay). */
    now?: () => number;
    maxQueries?: number;
    maxMaterial?: number;
    snippetChars?: number;
    /** Where a capture would land, for the reminder's wording (default `staged`). */
    landing?: CaptureLanding;
}
/** What `observe` saw, for the caller to act on. */
export interface ObserveOutcome {
    /** The tool was recognised as a write and paid the debt. */
    readonly wrote: boolean;
    /** A material tool contributed evidence. */
    readonly material: boolean;
    /** A search was recorded (with its verdict). */
    readonly searched: boolean;
    /** An inline notice is owed right now (caller decides whether to deliver it). */
    readonly notice?: DebtNotice;
}
export interface DebtTracker {
    /**
     * Roll the tracker to `turn` for one agent. A turn with an unanswered full
     * reminder counts as one refusal, which is what arms {@link DebtTrackerOptions.refusalLatch}.
     */
    roll(agentId: string, turn: number): void;
    /** Feed one `tools/result` payload. Returns what it meant and whether to speak now. */
    observe(exec: unknown, result: unknown, inlineEnabled: boolean): ObserveOutcome;
    /** Ask whether the reminder before the answer is owed. Claims it when it is. */
    beforeAnswer(agentId: string, turn: number): DebtNotice | undefined;
    /** Read-only view (tests, logs). */
    snapshot(agentId: string): DebtSnapshot | undefined;
    /** The outcome of the last {@link observe} call, for callers that log decisions. */
    lastReason(): NoticeReason | undefined;
}
/** Whether a turn owes the wiki a capture. */
export declare function owesCapture(debt: Pick<DebtSnapshot, 'queries' | 'material' | 'wrote'>): boolean;
/** A short human label for "what this turn is about", for the notice text. */
export declare function subjectOf(debt: Pick<DebtSnapshot, 'queries' | 'material'>): string;
/**
 * The same-step hint, delivered on the tool result that created the debt.
 * Budget: ≤160 characters (asserted by `test/capture-debt.test.ts`). It must
 * never tell the model to search again — the v0.4 reminder said exactly that,
 * and the model discharged it with one more `wiki_search` (`"A quick
 * wiki_search is cheap and complies"`), then answered without writing anything.
 */
export declare function renderInlineNotice(debt: DebtSnapshot): string;
/**
 * Where a capture lands, in the words the reminder uses. `staged` is the default
 * policy, `approved` is `capturePolicy: "inline"`, `live` is a wiki with no gate
 * at all (`approval: "off"`). Saying "it stages for approval" in a wiki that asks
 * nobody would be a small lie the model pays for twice.
 */
export type CaptureLanding = 'staged' | 'approved' | 'live';
/**
 * The fallback reminder folded into the step where the model composes its
 * answer. Budget: ≤320 characters (asserted by `test/capture-debt.test.ts`).
 */
export declare function renderFullNotice(debt: DebtSnapshot, landing?: CaptureLanding): string;
export declare function createDebtTracker(options: DebtTrackerOptions): DebtTracker;
//# sourceMappingURL=debt.d.ts.map