import type { WikiConfig } from '../config.js';
import type { WikiStore } from '../storage/markdown-store.js';
import type { Mutator } from '../mutation/mutator.js';
import { type WikiPromptStats } from '../prompt.js';
import type { AcquisitionJournal } from '../capture/journal.js';
/**
 * The seven model-facing tools: retrieval (`wiki_search`, `wiki_inspect`), the
 * Source Layer (`wiki_source_save`), the Mutation Engine (`wiki_mutate`), the
 * Linter (`wiki_lint`), and the two on-demand halves of the write gate and the
 * progressive-disclosure prompt (`wiki_guide`, `wiki_review`). All paths
 * resolve inside the configured wiki root; ids are validated so no call can
 * escape it.
 *
 * The write gate (`wiki.approval`, default `staging`) sits in front of every
 * write: proposals land in `staging/` and reach the live wiki only after the
 * user approves them through `wiki_review`. `inline` keeps the same gate but
 * asks at call time; `off` restores the v0.1 direct-write behaviour.
 *
 * Parameter notes for the dsh-tools schema DSL: optional properties OMIT
 * `required` (only `required: true` exists), and every object node states
 * `additionalProperties` explicitly.
 *
 * @module dsh-llm-wiki/tools
 */
/** One answer from the harness approval seam; `allowed-once` is the only grant. */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';
/** The part of `@deepseek-ai/dsh-user-approval` this plugin uses. */
export interface ApprovalSeam {
    request(req: {
        agent: unknown;
        toolName: string;
        callId?: string;
        reason?: string;
        signal?: AbortSignal;
    }): Promise<ApprovalOutcome>;
}
/** Registration context: the tool runtime, the optional approval lookup, and a logger. */
export interface ToolsHost {
    tools: {
        register(tool: {
            name: string;
        }): unknown;
    };
    /**
     * Cordis' optional service lookup. The plugin reads the approval seam with
     * `ctx.get('approval', false)` instead of declaring it in `inject`, so a
     * headless deployment without `dsh-user-approval` still loads the plugin —
     * gated writes then simply fail closed and stay pending.
     */
    get?(name: string, strict?: boolean): unknown;
    logger?: {
        warn?: (message: string, ...args: unknown[]) => void;
        info?: (message: string, ...args: unknown[]) => void;
    } | undefined;
}
/** One proposal's fate, as both `wiki_review` and the browser pane report it. */
export interface ReviewRow {
    id: string;
    status: string;
    detail: string;
}
/** The outcome of applying or dropping a set of staged proposals. */
export interface ReviewOutcome {
    action: 'promote' | 'discard';
    /** Proposals this call wrote into the live wiki. */
    applied: number;
    /** Proposals that were tried and refused (each reason is in `results`). */
    rejected: number;
    /** Proposals removed from staging/ without being written. */
    discarded: number;
    /** Ids the caller named that are not pending. */
    unknown_ids: string[];
    /** What is left in staging/ afterwards. */
    pending_total: number;
    results: ReviewRow[];
}
/**
 * The human's side of the write gate, reachable without a model.
 *
 * This is the same code `wiki_review` runs after its approval step, exposed as a
 * plain function so the sidebar list can apply proposals: an authenticated click
 * in the pane *is* the approval the queue was waiting for, so no seam is asked.
 * Nothing is bypassed — sources are written first, mutations go through the same
 * `Mutator` (graph edges, backlinks and the journal included), and the queue
 * entry is dropped only after its proposal settled.
 */
export interface WikiToolsHandle {
    /** The live snapshot the prompt section reads. */
    stats: WikiPromptStats;
    /** Recompute page/pending counts after startup initialization or out-of-band edits. */
    refresh(): Promise<void>;
    /** Apply (`promote`) or drop (`discard`) staged proposals named by id, or all of them. */
    review(ids: string[] | undefined, action: 'promote' | 'discard'): Promise<ReviewOutcome>;
}
/**
 * Optional collaborators the 0.5 tool set reads. Kept as a bag so the tool
 * entry point stays stable while the capture layer grows.
 */
export interface WikiToolExtras {
    /** The acquisition journal (`src/capture/journal.ts`); absent when `config.journal` is off. */
    journal?: AcquisitionJournal;
}
export declare function registerWikiTools(ctx: ToolsHost, store: WikiStore, mutator: Mutator, config: WikiConfig, stats?: WikiPromptStats, extras?: WikiToolExtras): WikiToolsHandle;
//# sourceMappingURL=wiki-tools.d.ts.map