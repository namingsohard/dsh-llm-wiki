import type { LogEntry, MutationOp, PageKind } from '../types.js';
/**
 * The write gate's holding area: `<wiki root>/staging/`.
 *
 * Every proposed write lands here as one JSON envelope before it can reach the
 * live layers, so an unapproved proposal never shows up in `wiki_search`,
 * `wiki_lint`, or `index.md`. The linter reads only the three kind
 * directories, which is what makes staging inert by construction.
 *
 * Entry ids are stable across sessions (`<kind>-<hash8>`), so re-proposing the
 * same source or the same mutation replaces its entry instead of piling up
 * duplicates.
 *
 * Two things the queue itself added in 0.5, both optional per construction site:
 * `validate` refuses a proposal that apply-time would reject (see
 * {@link stageBlockers}), and `log` writes one audit line per proposal so the
 * turn leaves a trace in `logs/` even after staging is emptied.
 *
 * @module dsh-llm-wiki/storage/staging
 */
/** What kind of write a staged entry holds. */
export type StageKind = 'source' | PageKind;
/** One proposed write waiting for the user's decision. */
export interface StagedEntry {
    /** Stable pending id, e.g. `src-1a2b3c4d` or `pg-9f8e7d6c`; what `wiki_review` keys on. */
    id: string;
    kind: StageKind;
    /** What this entry becomes: a source page or a mutation operation. */
    type: 'source' | 'mutation';
    /** The proposed write: `{ title, url, obtained, content }` or a {@link MutationOp}. */
    payload: unknown;
    /** One-paragraph pitch shown to the user. */
    pitch: string;
    /** Why the model thinks this belongs in the wiki (its own words). */
    reason?: string;
    /** Admission verdict computed at stage time; the controller still decides at promote time. */
    admission?: {
        average: number;
        minimum: number;
        accept: boolean;
    };
    /** The model's own admission scores, when it supplied any. */
    scores?: Record<string, number>;
    /** ISO-8601 staging timestamp. */
    staged_at: string;
}
export interface StageInput {
    kind: StageKind;
    type: StagedEntry['type'];
    payload: unknown;
    pitch: string;
    reason?: string;
    admission?: StagedEntry['admission'];
    scores?: Record<string, number>;
    stagedAt?: string;
}
/** Constructor options for {@link StagingQueue}. */
export interface StagingQueueOptions {
    /**
     * Refuse a proposal that could never be applied, at `put()` time.
     *
     * The write path turns this on. Without it the queue is a dumb container, and
     * v0.4's worst defect follows: a `create` with no body staged happily as
     * `(empty body)`, the user approved it, and *then* `promote` failed with
     * `body is required` — the proposal consumed, the material lost. Cheap to
     * catch before asking a human, so it is caught here.
     *
     * Off by default because not every entry in this directory comes from a model:
     * the read-only browser routes and tests stage synthetic rows on purpose, and
     * a display fixture is not a promise to apply anything.
     */
    validate?: boolean;
    /** Audit sink: one line per staged proposal, so `logs/` shows the whole turn. */
    log?: (entry: LogEntry) => Promise<void> | void;
    logger?: {
        warn?: (message: string, ...args: unknown[]) => void;
    } | undefined;
}
/** A payload that could never be applied, as the reason shown to the caller. */
export type StageBlocker = string;
/** Deterministic entry id for a staged source proposal. */
export declare function stagedSourceId(url: string | undefined, title: string): string;
/** Deterministic entry id for a staged mutation proposal. */
export declare function stagedMutationId(op: MutationOp): string;
/**
 * Everything apply-time would reject a proposal for, discovered before a human
 * is asked. Mirrors the checks in `mutation/mutator.ts` (`create`/`update`/…)
 * and in the promote path of `wiki_tools`; that duplication is the point — the
 * caller fails here, at the cheapest moment, instead of after approval.
 */
export declare function stageBlockers(input: Pick<StageInput, 'type' | 'payload'>): StageBlocker[];
/**
 * Filesystem-backed staging queue. Writes are atomic (temp + rename) and the
 * queue is ordered by staging time, oldest first.
 */
export declare class StagingQueue {
    readonly dir: string;
    private readonly options;
    constructor(root: string, options?: StagingQueueOptions);
    ensure(): Promise<void>;
    private path;
    /** All pending entries, oldest first; unreadable files are skipped. */
    list(): Promise<{
        entries: StagedEntry[];
        skipped: number;
    }>;
    /** Read one entry by id. */
    read(id: string): Promise<StagedEntry | undefined>;
    /** Write (or replace) one entry atomically. */
    put(input: StageInput): Promise<StagedEntry>;
    /**
     * One audit line per staged proposal. `logs/` is the only place that shows the
     * whole turn once staging has been emptied — the queue file itself is deleted
     * on promote/discard, so without this the write path has no trail at all.
     * Never throws: a failed log line must not fail a proposal the model made.
     */
    private recordStage;
    /** Drop entries after a decision (or an explicit discard). Missing files are fine. */
    drop(ids: readonly string[]): Promise<void>;
}
//# sourceMappingURL=staging.d.ts.map