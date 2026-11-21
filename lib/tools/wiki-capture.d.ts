import type { MutationOp } from '../types.js';
import type { WikiConfig } from '../config.js';
import type { AcquisitionJournal } from '../capture/journal.js';
import type { WikiStore } from '../storage/markdown-store.js';
import type { StageInput, StagedEntry } from '../storage/staging.js';
import type { ApprovalOutcome, ToolsHost } from './wiki-tools.js';
/**
 * `wiki_capture`: the cheap capture call.
 *
 * Why it exists. The recorded sessions show the same failure over and over: the
 * model searches the wiki, gets `coverage: none`, goes to the web, and writes
 * nothing back. The step that was missing was never the *intention* — it was a
 * call the model was willing to make. v0.4's cheapest capture was
 * `wiki_mutate create`: seven required fields including four self-graded
 * admission scores, ~1.4 KB of arguments, and an honest `{2,1,2,1}` was refused
 * by the Admission Controller anyway. This tool collapses the whole write into
 * two required fields — a subject and a gist — and derives the rest from the
 * evidence that is already in the arguments:
 *
 * - the source card (id, title, retrieval time) from `url` / `source_title`;
 * - the page body from a fixed template (Summary / Details / Sources);
 * - the four admission scores from the evidence, when
 *   `wiki.captureAdmission` is `implicit` (the default);
 * - the page id from `subject` (or the caller's `page_id`, which appends
 *   instead of creating).
 *
 * Everything is deterministic: no model call on the write path, per the
 * plugin's oldest red line. The write gate is unchanged — `capturePolicy`
 * picks `staging` (default), `inline` (ask now) or `off` — and the receipt is
 * kept under 220 bytes because a capture that costs its own explanation will
 * not be made twice.
 *
 * @module dsh-llm-wiki/tools/wiki-capture
 */
/** The write path this tool drives, supplied by the tool layer that registers it. */
export interface CaptureServices {
    readonly store: WikiStore;
    readonly config: WikiConfig;
    /** The acquisition journal; absent when `wiki.journal` is off. Never assumed. */
    readonly journal: AcquisitionJournal | undefined;
    /** Ask the harness once; `allowed-once` is the only grant. */
    ask(toolName: string, reason: string, exec: unknown): Promise<ApprovalOutcome>;
    /**
     * Park one proposal. The queue is the validating one (it refuses a payload
     * that could not be applied); this call may throw, and the message is what
     * the caller sees.
     */
    stage(input: StageInput): Promise<StagedEntry>;
    /** Write a source card to the live Source Layer, deduplicating on id and URL. */
    saveSource(payload: {
        title: string;
        obtained: string;
        url?: string;
    }): Promise<{
        id: string;
        deduplicated: boolean;
        note: string;
    }>;
    /** The pending source card already holding this URL, if one is waiting. */
    stagedCard(url: string): Promise<string | undefined>;
    /**
     * The pending *page* proposal for this id, if one is waiting. A page that is
     * not live yet still has material behind it: a second capture on the same
     * subject extends that proposal instead of overwriting it (the queue keys on
     * the page id, so a bare `put()` would replace the first gist).
     */
    stagedPage(pageId: string): Promise<{
        title?: string;
        body?: string;
        tags: string[];
        sources: string[];
    } | undefined>;
    /** Apply one operation to the live wiki. */
    apply(op: MutationOp): Promise<{
        applied: boolean;
        detail: string;
    }>;
    /** Recompute the runtime-context counters. Never throws. */
    refresh(): Promise<void>;
    /** Everything now waiting in `staging/`. */
    pending(): Promise<number>;
    /** Why a gated write did not land (the existing wording). */
    approvalNote(outcome: ApprovalOutcome): string;
}
/** The whole answer: deliberately five fields and no prose. */
export interface CaptureReceipt {
    captured: {
        kind: 'source' | 'page';
        id: string;
    }[];
    pending_total: number;
    live: boolean;
    visible_to_search: boolean;
    note: string;
}
/** The body a fresh capture writes: fixed template, empty sections say `(none)`. */
export declare function captureBody(input: {
    gist: string;
    url?: string;
    sourceTitle: string;
    cardId?: string;
    details?: string;
}): string;
/**
 * The block an appended capture adds to an existing page.
 *
 * A bullet, because it lands where `appendBlock` in the mutation engine puts it:
 * at the end of the body, after the existing sections, one line per capture. The
 * earlier design inserted inside `## Summary`; that needs re-reading and
 * re-serialising a page the model may have edited, and a bullet under the last
 * section is unambiguous about being new. Nothing already written is replaced.
 */
export declare function captureAppend(input: {
    gist: string;
    url?: string;
    sourceTitle: string;
}): string;
/**
 * Register `wiki_capture`. Called from `registerWikiTools`, which is the single
 * place tools are registered and the only owner of the write-path closures.
 */
export declare function registerWikiCapture(ctx: ToolsHost, services: CaptureServices): void;
//# sourceMappingURL=wiki-capture.d.ts.map