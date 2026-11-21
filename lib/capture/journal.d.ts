/**
 * The acquisition journal: a zero-model-call receipt of everything the agent
 * looked up outside the wiki.
 *
 * Why it exists. v0.4's Source Layer stores a link and a retrieval time and
 * nothing else, so when the model declines to write a page (which the recorded
 * sessions show is the normal case) the turn leaves **no trace at all**: a later
 * session searches the same subject, gets `coverage: none`, and re-crawls the
 * same pages. The blueprint always intended a Source Layer holding what was
 * actually obtained; this layer restores that intent without breaking the rule
 * that the wiki never stores page text — a record is a query, a URL, a title and
 * a snippet capped at `journalSnippetChars`, never the body of a page.
 *
 * The journal is evidence, not knowledge: it never becomes a page, it is not
 * scored by the router as coverage, and `wiki_search` only consults it to answer
 * "have I researched this before and never distilled it?" (coverage `evidence`).
 *
 * Files are one JSONL per UTC day under `<wiki>/journal/`, append-only except for
 * the `used` flag, which `wiki_capture` sets once the material is filed.
 *
 * @module dsh-llm-wiki/capture/journal
 */
/** One receipt. Every field is optional except the timestamp and the kind. */
export interface JournalRecord {
    /** ISO-8601 timestamp. */
    readonly ts: string;
    /** `query` = a wiki/wiki-less search the turn performed; `web` = material obtained. */
    readonly kind: 'query' | 'web';
    readonly session?: string;
    readonly agent?: string;
    readonly turn?: number;
    /** The query text (kind `query`, and the query behind a web hit when known). */
    readonly q?: string;
    readonly url?: string;
    readonly title?: string;
    /** Capped snippet; never page text. */
    readonly snippet?: string;
    /** Coverage verdict of the search that produced this record. */
    readonly coverage?: string;
    /** True once a capture filed this material. */
    readonly used?: boolean;
}
/** A journal record plus its match score and the day it came from. */
export interface JournalHit {
    readonly record: JournalRecord;
    readonly score: number;
    readonly day: string;
}
export interface AcquisitionJournalOptions {
    /** Absolute wiki root. */
    readonly root: string;
    /** Days to keep (config `journalMaxDays`). */
    readonly maxDays: number;
    /** Snippet cap in characters (config `journalSnippetChars`). */
    readonly snippetChars: number;
    readonly logger?: {
        warn?: (message: string, ...args: unknown[]) => void;
    } | undefined;
    /** Injectable clock (tests). */
    now?: () => Date;
    /** Hard cap on how many day files one scan opens. */
    maxFiles?: number;
    /** Hard cap on how many records one scan parses. */
    maxRecords?: number;
}
/** Encode one record, dropping empty fields and clipping the snippet. */
export declare function encodeJournalRecord(record: JournalRecord, snippetChars: number): JournalRecord;
/** Parse one JSONL blob, skipping lines a crash or a hand edit broke. */
export declare function parseJournal(text: string): JournalRecord[];
/**
 * The text a record offers to matching: query, title, url and snippet. The URL is
 * included because a re-search often names the domain, not the title.
 */
export declare function journalHaystack(record: JournalRecord): string;
export declare class AcquisitionJournal {
    private readonly dir;
    private readonly options;
    private readonly now;
    constructor(options: AcquisitionJournalOptions);
    /** Absolute path of the journal directory. */
    get directory(): string;
    /** Path of the file one record written `at` would land in. */
    pathFor(at: Date): string;
    /** Append records to the file for the day they carry. Missing directories are created. */
    append(records: readonly JournalRecord[]): Promise<number>;
    /** Day files inside the retention window, newest first. */
    days(days?: number): Promise<string[]>;
    /** Every record inside the window, newest day first. */
    recent(days?: number): Promise<JournalRecord[]>;
    /**
     * Score records against a query on the same token scale the wiki uses.
     * Returns at most `limit` hits, best first; `used` records are skipped because
     * they were already distilled into a page (the page is the better answer).
     */
    search(query: string, limit?: number, days?: number): Promise<JournalHit[]>;
    /**
     * Mark the records a capture just filed. Matching is by URL when one was given
     * (the precise key), otherwise by any record whose haystack contains the
     * subject. Returns how many records changed.
     */
    markUsed(match: {
        url?: string;
        subject?: string;
    }, days?: number): Promise<number>;
    /** Delete day files outside the retention window. Returns the number removed. */
    prune(days?: number): Promise<number>;
}
//# sourceMappingURL=journal.d.ts.map