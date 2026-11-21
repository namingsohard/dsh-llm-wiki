import type { WikiConfig, WikiNudgeMode } from '../config.js';
import type { WikiPromptStats } from '../prompt.js';
import type { AcquisitionJournal } from '../capture/journal.js';
import { type DebtSnapshot, type DebtTracker } from '../capture/debt.js';
/**
 * The message source this module publishes. Session format v4 (dsh 0.1.7+)
 * rejects the retired `{ kind: 'plugin' }` wrapper with "format v4 message
 * requires a producer-owned source kind", so the kind names the producer.
 */
export declare const NUDGE_SOURCE_KIND = "plugin:dsh-llm-wiki";
/** Summary line the session UI shows for one notice. */
export declare const NUDGE_SUMMARY = "wiki capture debt";
/** A message this module can fold into the model's input. */
export interface NudgeMessage {
    id: string;
    role: 'user';
    content: readonly {
        type: 'text';
        text: string;
    }[];
    source: {
        kind: string;
        form?: 'notice';
        summary?: string;
    };
}
/** The part of an `Agent` this module reads (`parentSessionId` is runtime-only). */
export interface NudgeAgent {
    id: string;
    parentSessionId?: string;
}
/** `agent/pre-step`'s decision, as far as this module touches it. */
export type EnterDecision = {
    kind: 'reject';
} | {
    kind: 'enter';
    messages: NudgeMessage[];
    startsRequestSeries?: true;
};
/** `tools/post-execute`'s decision, as far as this module touches it. */
export interface ToolDecision {
    readonly kind: string;
    readonly additionalContexts?: readonly NudgeMessage[];
}
/** The plugin-side surface the hook needs from the Cordis context. */
export interface NudgeHost {
    on?(event: string, handler: (...args: any[]) => unknown): (() => void) | void;
    get?(name: string, strict?: boolean): unknown;
    logger?: NudgeLogger | undefined;
}
export interface NudgeLogger {
    info?(message: string, ...args: unknown[]): void;
    warn?(message: string, ...args: unknown[]): void;
}
/** Optional collaborators the 0.5 hook reads (the journal is recorded here). */
export interface NudgeDeps {
    journal?: AcquisitionJournal;
}
/** The switches this module obeys, taken from the resolved plugin config. */
export interface NudgeSwitches {
    nudge?: WikiNudgeMode;
    nudgeInline?: boolean;
    nudgeSubagents?: boolean;
    refusalLatch?: number;
    debug?: boolean;
    /** Read only to word the reminder honestly (see `landingOf`). */
    capturePolicy?: 'stage' | 'inline' | 'off';
    approval?: 'staging' | 'inline' | 'off';
}
export interface CaptureNudgeOptions {
    /** Resolved plugin config (or just the mode, for a bare wiring). */
    config: WikiNudgeMode | NudgeSwitches;
    /** Live page/proposal counts, for the debug log only (the notices come from `debt.ts`). */
    stats?: WikiPromptStats;
    logger?: NudgeLogger | undefined;
    journal?: AcquisitionJournal | undefined;
    /** Look up a tool *definition*, so a web tool is recognised by what it renders. */
    resolveTool?: ((name: string) => unknown) | undefined;
    /** Injectable clock (tests). */
    now?: (() => number) | undefined;
    /** Bound on the call-id de-duplication set. */
    maxCalls?: number;
}
/** The transport object: one method per seam, plus a read-only view for tests. */
export interface CaptureNudge {
    /** `subagent/start`: learn who a child belongs to (family de-dupe). */
    onSubagentStart(info: unknown): void;
    /** `tools/result`: fallback observation (no inline channel on this host). */
    onToolResult(exec: unknown, result: unknown): void;
    /** `tools/post-execute`: observe, and attach the inline hint to this result. */
    onPostExecute(exec: unknown, result: unknown, downstream: ToolDecision): ToolDecision;
    /** `agent/pre-step`: fold the full reminder into the step that is about to enter. */
    onPreStep(payload: unknown, downstream: EnterDecision | undefined): EnterDecision | undefined;
    /** Read-only debt view (tests, logs). */
    snapshot(agentId: string): DebtSnapshot | undefined;
    /** The whole tracker, for tests that assert on its semantics. */
    readonly tracker: DebtTracker;
}
/**
 * Build the transport around one `DebtTracker`.
 *
 * Every seam is wrapped: a throwing listener would be contained by the harness,
 * but a *silent* one is impossible to debug, so failures are logged through
 * `logger.warn` and the seam degrades to "pass the downstream decision
 * through" — never to a broken step loop.
 */
export declare function createCaptureNudge(options: CaptureNudgeOptions): CaptureNudge;
/**
 * Wire the capture-debt nudge into the harness event seams. Returns a disposer.
 *
 * With `nudge: 'off'` no listener is registered at all, so a deployment that
 * does not want this behaviour pays nothing for it.
 *
 * `config` accepts either the resolved `WikiConfig` (0.5: the tracker needs the
 * latch size, the subagent switch, the inline switch and the debug flag) or a
 * bare {@link WikiNudgeMode} string, so the older call shape keeps working.
 */
export declare function registerNudgeHook(host: NudgeHost, config: WikiNudgeMode | WikiConfig, stats: WikiPromptStats, deps?: NudgeDeps): () => void;
//# sourceMappingURL=wiki-nudge.d.ts.map