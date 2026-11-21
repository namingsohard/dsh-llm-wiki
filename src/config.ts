import Schema from '@deepseek-ai/schemastery';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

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

export const DEFAULT_CONFIG: WikiConfig = {
  wikiRoot: '',
  searchLimit: 8,
  includeSourcesInSearch: false,
  agingAfterDays: 90,
  staleAfterDays: 365,
  admissionMinAverage: 1.75,
  admissionMinIndividual: 1,
  maxPageBytes: 64 * 1024,
  maxInspectBytes: 24 * 1024,
  lintOrphans: true,
  mutationLog: true,
  approval: 'staging',
  maxStagedBytes: 64 * 1024,
  nudge: 'debt',
  nudgeInline: true,
  nudgeSubagents: true,
  refusalLatch: 2,
  capturePolicy: 'stage',
  captureAdmission: 'implicit',
  searchStaged: true,
  journal: true,
  journalMaxDays: 90,
  journalSnippetChars: 200,
  debug: false,
  linkTargetCheck: 'warn',
  linkSuggest: true,
  linkSuggestLimit: 5,
  linkSuggestMinScore: 2,
  sourceEdges: true,
  wikiLinkEdges: false,
  graphExpansion: false,
  graphExpansionLimit: 3,
};

/** Schemastery configuration for the `wiki` plugin consumer. */
export const Config = Schema.object({
  wikiRoot: Schema.string()
    .default(DEFAULT_CONFIG.wikiRoot)
    .description('Wiki root directory. Empty means auto: $DSH_WIKI_ROOT, then $DSH_HOME/wiki, then ~/.dsh/wiki. `~` is expanded.'),
  searchLimit: Schema.number()
    .min(1)
    .max(50)
    .default(DEFAULT_CONFIG.searchLimit)
    .description('Default number of hits returned by wiki_search.'),
  includeSourcesInSearch: Schema.boolean()
    .default(DEFAULT_CONFIG.includeSourcesInSearch)
    .description('Whether wiki_search searches the Source Layer (source cards: titles and links) by default.'),
  agingAfterDays: Schema.number()
    .min(1)
    .max(3650)
    .default(DEFAULT_CONFIG.agingAfterDays)
    .description('Page age in days after which knowledge is reported as aging.'),
  staleAfterDays: Schema.number()
    .min(1)
    .max(3650)
    .default(DEFAULT_CONFIG.staleAfterDays)
    .description('Page age in days after which knowledge is reported as stale.'),
  admissionMinAverage: Schema.number()
    .min(0)
    .max(3)
    .default(DEFAULT_CONFIG.admissionMinAverage)
    .description('Mean admission score (reusability/stability/novelty/abstraction, each 0-3) a CREATE must reach.'),
  admissionMinIndividual: Schema.number()
    .min(0)
    .max(3)
    .default(DEFAULT_CONFIG.admissionMinIndividual)
    .description('Floor every individual admission score must reach for a CREATE.'),
  maxPageBytes: Schema.number()
    .min(1024)
    .max(1024 * 1024)
    .default(DEFAULT_CONFIG.maxPageBytes)
    .description('Hard size cap for one wiki page file, in bytes.'),
  maxInspectBytes: Schema.number()
    .min(1024)
    .max(1024 * 1024)
    .default(DEFAULT_CONFIG.maxInspectBytes)
    .description('Body cap for a single wiki_inspect response, in bytes.'),
  lintOrphans: Schema.boolean()
    .default(DEFAULT_CONFIG.lintOrphans)
    .description('Whether wiki_lint reports orphan pages (no inbound links).'),
  mutationLog: Schema.boolean()
    .default(DEFAULT_CONFIG.mutationLog)
    .description('Whether mutations are appended to the wiki logs/ journal.'),
  approval: Schema.union([Schema.const('staging'), Schema.const('inline'), Schema.const('off')])
    .default(DEFAULT_CONFIG.approval)
    .description('Write gate. staging (default): every write parks in <wiki>/staging/ (invisible to search and lint) until the user approves it through wiki_review; inline: the same gate, but the write itself prompts through the harness approval channel; off: apply writes immediately.'),
  maxStagedBytes: Schema.natural()
    .default(DEFAULT_CONFIG.maxStagedBytes)
    .description('Cap on one staged payload in bytes; oversized bodies are refused at stage time rather than truncated.'),
  nudge: Schema.union([Schema.const('debt'), Schema.const('next-step'), Schema.const('turn-end'), Schema.const('off')])
    .default(DEFAULT_CONFIG.nudge)
    .description('Capture-debt nudge. debt (default): when a turn learned something outside the wiki while the wiki did not cover it and nothing was written back, one short hint rides the tool result that caused it and one reminder is folded into the next step input (the turn is not extended). "next-step" and "turn-end" are accepted as legacy aliases. off: no listeners are registered.'),
  nudgeInline: Schema.boolean()
    .default(DEFAULT_CONFIG.nudgeInline)
    .description('Attach the short capture hint to the tool result that created the debt (same step, no extra step). Off: only the reminder before the answer is used.'),
  nudgeSubagents: Schema.boolean()
    .default(DEFAULT_CONFIG.nudgeSubagents)
    .description('Also track capture debt for subagents that read external material, instead of only the parent turn.'),
  refusalLatch: Schema.natural()
    .min(0)
    .max(20)
    .default(DEFAULT_CONFIG.refusalLatch)
    .description('After this many consecutive reminders in one session that the model ignored, the plugin stays quiet for the rest of that session. 0 disables the latch.'),
  capturePolicy: Schema.union([Schema.const('stage'), Schema.const('inline'), Schema.const('off')])
    .default(DEFAULT_CONFIG.capturePolicy)
    .description('What wiki_capture does by default: stage (default) parks the proposal in staging/ for the user to approve, inline asks through the harness approval channel, off refuses.'),
  captureAdmission: Schema.union([Schema.const('implicit'), Schema.const('scored')])
    .default(DEFAULT_CONFIG.captureAdmission)
    .description('How wiki_capture scores admission. implicit (default): derived from the evidence, because the capture is already a user-gated proposal. scored: require the four explicit scores like wiki_mutate create.'),
  searchStaged: Schema.boolean()
    .default(DEFAULT_CONFIG.searchStaged)
    .description('Let wiki_search report pages that are still parked in staging/ (coverage "staged", never counted as coverage). Off: staged work stays invisible until wiki_review promotes it.'),
  journal: Schema.boolean()
    .default(DEFAULT_CONFIG.journal)
    .description('Record every external acquisition (query, URL, title and a short snippet) in <wiki>/journal/. This is a receipt layer, never page text; wiki_search falls back to it as coverage "evidence".'),
  journalMaxDays: Schema.number()
    .min(1)
    .max(3650)
    .default(DEFAULT_CONFIG.journalMaxDays)
    .description('How many days of acquisition journal to keep.'),
  journalSnippetChars: Schema.number()
    .min(40)
    .max(2000)
    .default(DEFAULT_CONFIG.journalSnippetChars)
    .description('Snippet cap per journal record, in characters.'),
  debug: Schema.boolean()
    .default(DEFAULT_CONFIG.debug)
    .description('Log every capture-debt decision (fire or suppress, and why) for diagnosis.'),
  linkTargetCheck: Schema.union([Schema.const('warn'), Schema.const('strict'), Schema.const('off')])
    .default(DEFAULT_CONFIG.linkTargetCheck)
    .description('What a link to a page that does not exist does. warn (default): the write applies and names the dangling edge in the result; strict: the write is refused (ids created earlier in the same batch count as existing); off: silent.'),
  linkSuggest: Schema.boolean()
    .default(DEFAULT_CONFIG.linkSuggest)
    .description('Nominate candidate links for a page being created or updated, using the same scorer wiki_search uses. Suggestions only: the plugin never writes a link nobody asked for.'),
  linkSuggestLimit: Schema.natural()
    .default(DEFAULT_CONFIG.linkSuggestLimit)
    .description('How many candidate links to nominate per touched page.'),
  linkSuggestMinScore: Schema.number()
    .min(0)
    .default(DEFAULT_CONFIG.linkSuggestMinScore)
    .description('Minimum wiki_search-scale score for a nominated candidate link.'),
  sourceEdges: Schema.boolean()
    .default(DEFAULT_CONFIG.sourceEdges)
    .description('Treat "sources:" refs as provenance edges of the derived graph (powers backlinks from source cards and the unreferenced-source check).'),
  wikiLinkEdges: Schema.boolean()
    .default(DEFAULT_CONFIG.wikiLinkEdges)
    .description('Derive edges from [[page-id]] mentions in bodies. Off by default: it adds edges lint counts, so enabling it changes wiki_lint output on an existing wiki.'),
  graphExpansion: Schema.boolean()
    .default(DEFAULT_CONFIG.graphExpansion)
    .description('Let wiki_search append one-hop graph neighbors of its hits as `related`. Off by default: neighbors are context, never coverage.'),
  graphExpansionLimit: Schema.natural()
    .default(DEFAULT_CONFIG.graphExpansionLimit)
    .description('Cap on graph-expanded neighbors appended to a wiki_search result.'),
});

/** A hand-edited settings.yaml may name anything; only the two alternatives leave `warn`. */
function linkTargetCheckOf(config?: Partial<WikiConfig>): LinkTargetCheck {
  const raw = String(config?.linkTargetCheck ?? DEFAULT_CONFIG.linkTargetCheck);
  return raw === 'strict' || raw === 'off' ? (raw as LinkTargetCheck) : 'warn';
}

/** Same tolerance for the capture gate: only an explicit alternative leaves `stage`. */
function capturePolicyOf(config?: Partial<WikiConfig>): WikiCapturePolicy {
  const raw = String(config?.capturePolicy ?? DEFAULT_CONFIG.capturePolicy);
  return raw === 'inline' || raw === 'off' ? (raw as WikiCapturePolicy) : 'stage';
}

/** Fill defaults and normalize inter-field constraints. */
export function resolveConfig(config?: Partial<WikiConfig> | undefined): WikiConfig {  const merged: WikiConfig = {
    wikiRoot: config?.wikiRoot ?? DEFAULT_CONFIG.wikiRoot,
    searchLimit: config?.searchLimit ?? DEFAULT_CONFIG.searchLimit,
    includeSourcesInSearch: config?.includeSourcesInSearch ?? DEFAULT_CONFIG.includeSourcesInSearch,
    agingAfterDays: config?.agingAfterDays ?? DEFAULT_CONFIG.agingAfterDays,
    staleAfterDays: config?.staleAfterDays ?? DEFAULT_CONFIG.staleAfterDays,
    admissionMinAverage: config?.admissionMinAverage ?? DEFAULT_CONFIG.admissionMinAverage,
    admissionMinIndividual: config?.admissionMinIndividual ?? DEFAULT_CONFIG.admissionMinIndividual,
    maxPageBytes: config?.maxPageBytes ?? DEFAULT_CONFIG.maxPageBytes,
    maxInspectBytes: config?.maxInspectBytes ?? DEFAULT_CONFIG.maxInspectBytes,
    lintOrphans: config?.lintOrphans ?? DEFAULT_CONFIG.lintOrphans,
    mutationLog: config?.mutationLog ?? DEFAULT_CONFIG.mutationLog,
    approval: config?.approval ?? DEFAULT_CONFIG.approval,
    maxStagedBytes: config?.maxStagedBytes ?? DEFAULT_CONFIG.maxStagedBytes,
    // Absent, legacy (`next-step`/`turn-end`) and foreign values all normalize
    // to the one live mode; only an explicit `off` turns the hook off.
    nudge: String(config?.nudge ?? DEFAULT_CONFIG.nudge) === 'off' ? 'off' : 'debt',
    nudgeInline: config?.nudgeInline ?? DEFAULT_CONFIG.nudgeInline,
    nudgeSubagents: config?.nudgeSubagents ?? DEFAULT_CONFIG.nudgeSubagents,
    refusalLatch: config?.refusalLatch ?? DEFAULT_CONFIG.refusalLatch,
    capturePolicy: capturePolicyOf(config),
    captureAdmission: String(config?.captureAdmission ?? DEFAULT_CONFIG.captureAdmission) === 'scored' ? 'scored' : 'implicit',
    searchStaged: config?.searchStaged ?? DEFAULT_CONFIG.searchStaged,
    journal: config?.journal ?? DEFAULT_CONFIG.journal,
    journalMaxDays: config?.journalMaxDays ?? DEFAULT_CONFIG.journalMaxDays,
    journalSnippetChars: config?.journalSnippetChars ?? DEFAULT_CONFIG.journalSnippetChars,
    debug: config?.debug ?? DEFAULT_CONFIG.debug,
    linkTargetCheck: linkTargetCheckOf(config),
    linkSuggest: config?.linkSuggest ?? DEFAULT_CONFIG.linkSuggest,
    linkSuggestLimit: config?.linkSuggestLimit ?? DEFAULT_CONFIG.linkSuggestLimit,
    linkSuggestMinScore: config?.linkSuggestMinScore ?? DEFAULT_CONFIG.linkSuggestMinScore,
    sourceEdges: config?.sourceEdges ?? DEFAULT_CONFIG.sourceEdges,
    wikiLinkEdges: config?.wikiLinkEdges ?? DEFAULT_CONFIG.wikiLinkEdges,
    graphExpansion: config?.graphExpansion ?? DEFAULT_CONFIG.graphExpansion,
    graphExpansionLimit: config?.graphExpansionLimit ?? DEFAULT_CONFIG.graphExpansionLimit,
  };
  // A page cannot be stale before it is aging.
  if (merged.staleAfterDays < merged.agingAfterDays) merged.staleAfterDays = merged.agingAfterDays;
  // A hand-edited settings.yaml must not silently disable the write gate.
  if (merged.approval !== 'staging' && merged.approval !== 'inline' && merged.approval !== 'off') merged.approval = DEFAULT_CONFIG.approval;
  if (merged.maxStagedBytes < 1024) merged.maxStagedBytes = 1024;
  if (merged.refusalLatch < 0) merged.refusalLatch = 0;
  if (merged.refusalLatch > 20) merged.refusalLatch = 20;
  if (merged.journalMaxDays < 1) merged.journalMaxDays = 1;
  if (merged.journalSnippetChars < 40) merged.journalSnippetChars = 40;
  if (merged.journalSnippetChars > 2000) merged.journalSnippetChars = 2000;
  // Graph feedback stays useful at any corpus size, but never unbounded.
  if (merged.linkSuggestLimit < 1) merged.linkSuggestLimit = 1;
  if (merged.linkSuggestLimit > 20) merged.linkSuggestLimit = 20;
  if (merged.linkSuggestMinScore < 0) merged.linkSuggestMinScore = 0;
  if (merged.graphExpansionLimit > 20) merged.graphExpansionLimit = 20;
  return merged;
}

/** Expand `~`, `~/`, `~\` against the OS home. */
export function expandHomePath(input: string): string {
  if (input === '~') return homedir();
  if (input.startsWith('~/') || input.startsWith('~\\')) return join(homedir(), input.slice(2));
  return input;
}

/**
 * Resolve the wiki root. Precedence: `$DSH_WIKI_ROOT`, an explicit configured
 * path, then `$DSH_HOME/wiki`, then `~/.dsh/wiki` — mirroring how the harness
 * resolves its own home.
 */
export function resolveWikiRoot(config: Pick<WikiConfig, 'wikiRoot'>, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env['DSH_WIKI_ROOT'];
  if (fromEnv !== undefined && fromEnv.trim().length > 0) return resolve(expandHomePath(fromEnv.trim()));
  if (config.wikiRoot.trim().length > 0) return resolve(expandHomePath(config.wikiRoot.trim()));
  const dshHome = env['DSH_HOME'];
  const home = dshHome !== undefined && dshHome.trim().length > 0 ? expandHomePath(dshHome.trim()) : join(homedir(), '.dsh');
  return resolve(join(home, 'wiki'));
}
