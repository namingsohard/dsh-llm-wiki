/**
 * Domain types shared by the DSH-Wiki plugin modules.
 *
 * The wiki is a file-based semantic memory layer: a Source Layer of provenance
 * cards (title + link + retrieval time; the original text is never stored) and
 * a Wiki Layer of structured knowledge (concepts, entities, relations). Pages
 * are Markdown files with a constrained frontmatter.
 *
 * @module dsh-llm-wiki/types
 */
/** Page classes. `source` is the provenance layer; the others form the wiki layer. */
export type PageKind = 'concept' | 'entity' | 'source';
/** Lifecycle of a page. Merged pages remain as redirect stubs (history preservation). */
export type PageStatus = 'active' | 'deprecated' | 'merged';
/** Freshness bucket derived from the page's `updated` timestamp. */
export type Freshness = 'fresh' | 'aging' | 'stale';
/** A directed relation from one page to another, optionally labelled. */
export interface WikiLink {
    /** Target page id. */
    target: string;
    /** Optional human-readable relation label. */
    relation?: string;
}
/** Parsed frontmatter of a wiki page. */
export interface WikiPageMeta {
    /** Stable slug id, unique across the whole wiki. */
    id: string;
    kind: PageKind;
    title: string;
    status: PageStatus;
    /** Monotonic per-page revision, bumped on every applied mutation. */
    revision: number;
    /** ISO-8601 creation timestamp. */
    created: string;
    /** ISO-8601 last-mutation timestamp. */
    updated: string;
    tags: string[];
    /**
     * Other names the subject goes by: translated titles, other scripts
     * (`調月リオン`), romanizations (`Tsukatsuki Rio`), common abbreviations.
     * Scored exactly like a tag (weight 3, counted as `strong`), because that is
     * what they are — the same identity, spelled the way another session will
     * type it. A page whose title is Chinese is otherwise unreachable from a
     * Japanese or English query: no folding exists anywhere in the retriever.
     */
    aliases?: string[];
    links: WikiLink[];
    /** Source page ids this page is grounded in. */
    sources: string[];
    /** Origin URL for `source` pages. */
    url?: string;
    /** ISO-8601 retrieval timestamp for `source` pages. */
    obtained?: string;
    /** Id of the page that superseded this one (deprecated/merged pages). */
    supersededBy?: string;
}
/** A fully loaded page: frontmatter + Markdown body + on-disk location. */
export interface WikiPage extends WikiPageMeta {
    body: string;
    /** Absolute path of the backing file. */
    path: string;
}
/** One ranked hit from {@link grep-retriever}. */
export interface SearchHit {
    id: string;
    kind: PageKind;
    title: string;
    status: PageStatus;
    /** Relative relevance score; higher is better, always > 0 for returned hits. */
    score: number;
    /** How much of the query this page actually matched — the coverage evidence behind `score`. */
    match: MatchStats;
    freshness: Freshness;
    /** Text window around the strongest match. */
    snippet: string;
    updated: string;
}
/**
 * Weighted term accounting for one hit, as reported by the retriever.
 *
 * Weights are per query token and reflect specificity: a full Latin word or Han
 * bigram counts 1, a lone Han character 0.4 (it is a substring of many
 * unrelated words), a two-letter Latin token 0.6. Everything here is expressed
 * in those units, so `matched / total` is a coverage ratio in [0, 1] and
 * `strong >= 1` means at least one specific term hit the page's identity
 * fields: its title, one of its tags/aliases, or its id.
 */
export interface MatchStats {
    /** Weighted query terms this page matched, in any field. */
    matched: number;
    /** Weighted content-bearing query terms the query asked for. */
    total: number;
    /** Weighted subset of {@link MatchStats.matched} found in the identity fields (title, tags/aliases, id). */
    strong: number;
}
/**
 * How well the existing wiki covers a query; drives the Knowledge Router.
 *
 * `none | low | partial | high` are the four verdicts the router itself
 * computes. `staged` and `evidence` are *not* retrieval verdicts: they are
 * annotations the tool layer stamps onto a decision when it found something
 * that is not (yet) live knowledge — a proposal parked in `staging/`, or a
 * source recorded in the acquisition journal but never written up. They exist
 * so the model is told the truth ("we have this, but it is not readable yet")
 * instead of hearing `none` and re-fetching the same material.
 */
export type Coverage = 'none' | 'low' | 'partial' | 'high' | 'staged' | 'evidence';
/** Playbook topics served by `wiki_guide`. */
export type GuideTopic = 'router' | 'extraction' | 'mutation' | 'validation';
/** Router verdict returned alongside every `wiki_search`. */
export interface RouterDecision {
    coverage: Coverage;
    /** The wiki is a primary source for this answer (`high`) or worth judging first (`partial`). */
    useWiki: boolean;
    /** The wiki alone is not enough: something must come from outside. For `partial` that is only the gap. */
    needWeb: boolean;
    /** Guidance rendered for the model. `high`/`low`/`none` state a course of action; `partial` states the evidence and leaves the call to the agent. */
    advice: string;
    /** The single next call to make, spelled out. Progressive disclosure: the step travels with the verdict that makes it relevant. */
    nextStep: string;
    /** Which playbook detail fits this verdict (`wiki_guide` topic). */
    guideTopic: GuideTopic;
    /** Top hit, when any. */
    topHit?: SearchHit;
}
/** Admission scores for a candidate knowledge item, each 0..3. */
export interface AdmissionScores {
    reusability: number;
    stability: number;
    novelty: number;
    abstraction: number;
}
/** Verdict of the Admission Controller. */
export interface AdmissionVerdict {
    accept: boolean;
    average: number;
    minimum: number;
    reasons: string[];
}
/** One operation of the Mutation Engine (see {@link mutator}). */
export interface MutationOp {
    op: 'create' | 'update' | 'merge' | 'link' | 'deprecate';
    /** Target id (create: optional slug hint; update/link/deprecate: subject). */
    id?: string;
    kind?: 'concept' | 'entity';
    title?: string;
    body?: string;
    status?: PageStatus;
    tags?: string[];
    /** Link entries: `"target"` or `"target | relation"`. */
    links?: string[];
    sources?: string[];
    /** merge: destination id. */
    into_id?: string;
    /** link: destination id. */
    to_id?: string;
    /** link: relation label. */
    relation?: string;
    /** deprecate: why the page no longer holds. */
    reason?: string;
    /** deprecate: id of the replacement page. */
    superseded_by?: string;
    /** create: admission scores (required for CREATE). */
    admission?: AdmissionScores;
    /** Free-form note recorded in the mutation log. */
    note?: string;
}
/** Outcome of one applied operation. */
export interface MutationResult {
    index: number;
    op: MutationOp['op'];
    id: string;
    status: 'applied' | 'rejected' | 'noop' | 'error';
    detail?: string;
}
/** A line in `logs/YYYY-MM-DD.jsonl`. */
export interface LogEntry {
    ts: string;
    op: string;
    pages: string[];
    result: string;
    note?: string;
}
/** One finding from the Wiki Linter. */
export interface LintIssue {
    check: 'duplicate' | 'broken-link' | 'stale' | 'orphan' | 'deprecated-ref' | 'oversize' | 'unreferenced-source';
    level: 'info' | 'warn';
    page: string;
    message: string;
}
//# sourceMappingURL=types.d.ts.map