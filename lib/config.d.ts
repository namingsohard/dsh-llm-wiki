import Schema from '@deepseek-ai/schemastery';
/**
 * Plugin configuration. The exported {@link Config} is the Schemastery schema
 * surfaced to DSH settings (`settings.yaml`, key `wiki`); {@link resolveConfig}
 * tolerates partial/absent input so the plugin also works in test harnesses
 * that call `apply()` without settings.
 *
 * @module dsh-llm-wiki/config
 */
/**
 * How a write reaches the live wiki.
 * - `staging`: proposed writes park in `staging/` (invisible to search and lint)
 *   until the user approves them through `wiki_review`. The default.
 * - `inline`: ask through the harness approval seam at call time.
 * - `off`: apply writes immediately (the v0.1 behaviour).
 */
export type WikiApprovalMode = 'staging' | 'inline' | 'off';
/**
 * The web-access nudge (see `hooks/wiki-nudge.ts`).
 * - `debt`: when a turn learned something outside the wiki (web/read/browser)
 *   while the wiki did not cover it, and nothing was written back, deliver one
 *   short hint on the tool result that caused it plus one fallback reminder
 *   before the model composes its answer — the turn is never extended. The
 *   default.
 * - `off`: register no listeners; the prompt is the only guidance.
 * The legacy spellings `next-step` and `turn-end` are accepted and normalized
 * to `debt` (0.5 renamed the mode when the trigger moved from "a wiki tool ran"
 * to "the turn owes the wiki a capture").
 */
export type WikiNudgeMode = 'debt' | 'next-step' | 'off';
/**
 * What a captured fact does by default (see the `wiki_capture` tool).
 * - `stage`: park it in `staging/` and let the user approve it. The default.
 * - `inline`: ask through the harness approval channel at call time.
 * - `off`: `wiki_capture` reports the write gate is closed and does nothing.
 * Independent of {@link WikiApprovalMode}, which governs the low-level
 * `wiki_mutate` / `wiki_source_save` tools.
 */
export type WikiCapturePolicy = 'stage' | 'inline' | 'off';
/**
 * How `wiki_capture` scores admission for the page it drafts.
 * - `implicit`: the capture is already an explicit, user-gated proposal, so the
 *   four admission scores are derived from the evidence (a URL + a gist) instead
 *   of being asked of the model. Removes the four self-graded fields that made
 *   `wiki_mutate create` the most expensive capture call in the harness.
 * - `scored`: keep the v0.4 behaviour and require explicit scores.
 */
export type WikiCaptureAdmission = 'implicit' | 'scored';
/**
 * How the write path treats a link whose target no page answers (a dangling
 * edge). See `docs/proposal-graph-maintenance.md` (G2).
 * - `warn`: apply the write and name the dangling edge in the result. The default.
 * - `strict`: refuse the write; ids created earlier in the same batch count as
 *   existing, so a batch may still introduce a cluster of linked pages.
 * - `off`: stay silent (the v0.2 behaviour).
 */
export type LinkTargetCheck = 'warn' | 'strict' | 'off';
/** Fully-resolved plugin configuration. */
export interface WikiConfig {
    /** Absolute-or-empty wiki root. Empty means "auto-resolve" (see {@link resolveWikiRoot}). */
    wikiRoot: string;
    /** Default `wiki_search` result count. */
    searchLimit: number;
    /** Whether `wiki_search` includes the Source Layer by default. */
    includeSourcesInSearch: boolean;
    /** Age after which a page is reported `aging`. */
    agingAfterDays: number;
    /** Age after which a page is reported `stale`. */
    staleAfterDays: number;
    /** CREATE admission: required mean of the four scores. */
    admissionMinAverage: number;
    /** CREATE admission: required floor on every individual score. */
    admissionMinIndividual: number;
    /** Hard cap on one wiki page file (bytes). */
    maxPageBytes: number;
    /** `wiki_inspect` body cap (bytes); excess is truncated with a flag. */
    maxInspectBytes: number;
    /** Whether the linter reports orphan pages. */
    lintOrphans: boolean;
    /** Whether mutations are appended to `logs/`. */
    mutationLog: boolean;
    /** Write gate: how a proposed write reaches the live wiki. */
    approval: WikiApprovalMode;
    /** Cap on one staged payload (bytes); oversized writes are refused at stage time. */
    maxStagedBytes: number;
    /** Reminder folded into the next step after a turn browsed the web without the wiki. */
    nudge: WikiNudgeMode;
    /** Also attach the short hint to the tool result that created the capture debt. */
    nudgeInline: boolean;
    /** Whether subagents that read external material are reminded too. */
    nudgeSubagents: boolean;
    /** After this many ignored reminders in one session, stay quiet for the rest of it. */
    refusalLatch: number;
    /** Default write gate for `wiki_capture`. */
    capturePolicy: WikiCapturePolicy;
    /** How `wiki_capture` scores admission. */
    captureAdmission: WikiCaptureAdmission;
    /** Let `wiki_search` report pages that are still parked in `staging/`. */
    searchStaged: boolean;
    /** Record every external acquisition (query, URL, title, short snippet) in `journal/`. */
    journal: boolean;
    /** Days of acquisition journal to keep. */
    journalMaxDays: number;
    /** Snippet cap per journal record (characters). */
    journalSnippetChars: number;
    /** Verbose decision logging for the nudge/debt machinery. */
    debug: boolean;
    /** How the write path handles a link target that no page answers. */
    linkTargetCheck: LinkTargetCheck;
    /** Nominate candidate links for a page being created or updated (never auto-written). */
    linkSuggest: boolean;
    /** Cap on nominated candidates per touched page. */
    linkSuggestLimit: number;
    /** A candidate must score at least this on the `wiki_search` scale to be nominated. */
    linkSuggestMinScore: number;
    /** Treat `sources:` refs as provenance edges in the derived graph. */
    sourceEdges: boolean;
    /** Derive edges from `[[page-id]]` mentions in bodies (opt-in: it changes lint output). */
    wikiLinkEdges: boolean;
    /** Let `wiki_search` surface one-hop graph neighbors of what it matched. */
    graphExpansion: boolean;
    /** Cap on graph-expanded neighbors appended to a `wiki_search` result. */
    graphExpansionLimit: number;
}
export declare const DEFAULT_CONFIG: WikiConfig;
/** Schemastery configuration for the `wiki` plugin consumer. */
export declare const Config: Schema<Schemastery.ObjectS<NoInfer<{
    wikiRoot: Schema<string, string, "defined">;
    searchLimit: Schema<number, number, "defined">;
    includeSourcesInSearch: Schema<boolean, boolean, "defined">;
    agingAfterDays: Schema<number, number, "defined">;
    staleAfterDays: Schema<number, number, "defined">;
    admissionMinAverage: Schema<number, number, "defined">;
    admissionMinIndividual: Schema<number, number, "defined">;
    maxPageBytes: Schema<number, number, "defined">;
    maxInspectBytes: Schema<number, number, "defined">;
    lintOrphans: Schema<boolean, boolean, "defined">;
    mutationLog: Schema<boolean, boolean, "defined">;
    approval: Schema<"staging" | "inline" | "off", "staging" | "inline" | "off", "defined">;
    maxStagedBytes: Schema<number, number, "defined">;
    nudge: Schema<"off" | "debt" | "next-step" | "turn-end", "off" | "debt" | "next-step" | "turn-end", "defined">;
    nudgeInline: Schema<boolean, boolean, "defined">;
    nudgeSubagents: Schema<boolean, boolean, "defined">;
    refusalLatch: Schema<number, number, "defined">;
    capturePolicy: Schema<"inline" | "off" | "stage", "inline" | "off" | "stage", "defined">;
    captureAdmission: Schema<"implicit" | "scored", "implicit" | "scored", "defined">;
    searchStaged: Schema<boolean, boolean, "defined">;
    journal: Schema<boolean, boolean, "defined">;
    journalMaxDays: Schema<number, number, "defined">;
    journalSnippetChars: Schema<number, number, "defined">;
    debug: Schema<boolean, boolean, "defined">;
    linkTargetCheck: Schema<"off" | "warn" | "strict", "off" | "warn" | "strict", "defined">;
    linkSuggest: Schema<boolean, boolean, "defined">;
    linkSuggestLimit: Schema<number, number, "defined">;
    linkSuggestMinScore: Schema<number, number, "defined">;
    sourceEdges: Schema<boolean, boolean, "defined">;
    wikiLinkEdges: Schema<boolean, boolean, "defined">;
    graphExpansion: Schema<boolean, boolean, "defined">;
    graphExpansionLimit: Schema<number, number, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    wikiRoot: Schema<string, string, "defined">;
    searchLimit: Schema<number, number, "defined">;
    includeSourcesInSearch: Schema<boolean, boolean, "defined">;
    agingAfterDays: Schema<number, number, "defined">;
    staleAfterDays: Schema<number, number, "defined">;
    admissionMinAverage: Schema<number, number, "defined">;
    admissionMinIndividual: Schema<number, number, "defined">;
    maxPageBytes: Schema<number, number, "defined">;
    maxInspectBytes: Schema<number, number, "defined">;
    lintOrphans: Schema<boolean, boolean, "defined">;
    mutationLog: Schema<boolean, boolean, "defined">;
    approval: Schema<"staging" | "inline" | "off", "staging" | "inline" | "off", "defined">;
    maxStagedBytes: Schema<number, number, "defined">;
    nudge: Schema<"off" | "debt" | "next-step" | "turn-end", "off" | "debt" | "next-step" | "turn-end", "defined">;
    nudgeInline: Schema<boolean, boolean, "defined">;
    nudgeSubagents: Schema<boolean, boolean, "defined">;
    refusalLatch: Schema<number, number, "defined">;
    capturePolicy: Schema<"inline" | "off" | "stage", "inline" | "off" | "stage", "defined">;
    captureAdmission: Schema<"implicit" | "scored", "implicit" | "scored", "defined">;
    searchStaged: Schema<boolean, boolean, "defined">;
    journal: Schema<boolean, boolean, "defined">;
    journalMaxDays: Schema<number, number, "defined">;
    journalSnippetChars: Schema<number, number, "defined">;
    debug: Schema<boolean, boolean, "defined">;
    linkTargetCheck: Schema<"off" | "warn" | "strict", "off" | "warn" | "strict", "defined">;
    linkSuggest: Schema<boolean, boolean, "defined">;
    linkSuggestLimit: Schema<number, number, "defined">;
    linkSuggestMinScore: Schema<number, number, "defined">;
    sourceEdges: Schema<boolean, boolean, "defined">;
    wikiLinkEdges: Schema<boolean, boolean, "defined">;
    graphExpansion: Schema<boolean, boolean, "defined">;
    graphExpansionLimit: Schema<number, number, "defined">;
}>>, "plain">;
/** Fill defaults and normalize inter-field constraints. */
export declare function resolveConfig(config?: Partial<WikiConfig> | undefined): WikiConfig;
/** Expand `~`, `~/`, `~\` against the OS home. */
export declare function expandHomePath(input: string): string;
/**
 * Resolve the wiki root. Precedence: `$DSH_WIKI_ROOT`, an explicit configured
 * path, then `$DSH_HOME/wiki`, then `~/.dsh/wiki` — mirroring how the harness
 * resolves its own home.
 */
export declare function resolveWikiRoot(config: Pick<WikiConfig, 'wikiRoot'>, env?: NodeJS.ProcessEnv): string;
//# sourceMappingURL=config.d.ts.map