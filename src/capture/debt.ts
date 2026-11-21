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
export type NoticeReason =
  | 'debt-first-material'
  | 'debt-before-answer'
  | 'no-debt'
  | 'already-written'
  | 'already-noticed'
  | 'refusal-latch'
  | 'write-refused'
  | 'nudge-off';

/** One notice to deliver, with the state that produced it. */
export interface DebtNotice {
  readonly tier: 'inline' | 'full';
  readonly reason: NoticeReason;
  /** The text the model reads. Budgets: inline ≤160 chars, full ≤320 chars. */
  readonly text: string;
  readonly debt: DebtSnapshot;
}

/** Tools that pay the debt (a capture, however it was spelled). */
export const WRITE_TOOL_NAMES: readonly string[] = ['wiki_source_save', 'wiki_mutate', 'wiki_capture', 'wiki_review'];

/** The wiki probe whose verdict decides whether the wiki covered the subject. */
export const SEARCH_TOOL_NAME = 'wiki_search';

/** Tools that mean "the knowledge came from outside the wiki". */
export const WEB_TOOL_NAMES: readonly string[] = ['web_search', 'web_fetch'];

/**
 * Tools that carry external material beyond the two web tools: MCP browser
 * servers (`mcp__chrome__*` and friends) and the harness HTTP fetch.
 *
 * `read` and `skill` are deliberately NOT here. Reading a file in the workspace
 * is not external knowledge, and counting it would put almost every coding turn
 * in debt — the noise would teach the model to ignore the reminder, which is the
 * v0.4 failure mode in a new costume.
 */
export function isMaterialTool(name: string): boolean {
  if (WEB_TOOL_NAMES.includes(name)) return true;
  if (name.startsWith('mcp__')) return true;
  return name === 'fetch_url';
}

/** Is this tool a write that pays the debt? */
export function isWriteTool(name: string): boolean {
  return WRITE_TOOL_NAMES.includes(name);
}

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
export function writeLanded(name: string, value: unknown, failed: boolean): boolean {
  if (failed) return false;
  if (value === null || typeof value !== 'object') return true;
  const record = value as Record<string, unknown>;
  const number = (key: string): number | undefined => (typeof record[key] === 'number' ? (record[key] as number) : undefined);

  if (name === 'wiki_capture') {
    const captured = record['captured'];
    if (Array.isArray(captured)) return captured.length > 0;
    if (record['live'] === false && record['visible_to_search'] === false) return false;
    return true;
  }

  if (name === 'wiki_review') {
    // `applied` / `discarded` / `promoted` count what changed; all zero means the
    // call only looked. Unknown shapes fall through to "paid".
    const changed = (number('applied') ?? 0) + (number('discarded') ?? 0) + (number('promoted') ?? 0);
    if (number('applied') !== undefined || number('discarded') !== undefined || number('promoted') !== undefined) return changed > 0;
    return true;
  }

  if (name === 'wiki_source_save') {
    // A card is either written live, staged, or already recorded (`deduplicated`).
    // The refusal shape has all three false.
    if (record['staged'] === false && record['deduplicated'] === false && record['staged_as'] === '') return false;
    return true;
  }

  if (name === 'wiki_mutate') {
    const rows = record['results'];
    if (Array.isArray(rows)) {
      return rows.some((row) => {
        const entry = (row ?? {}) as { status?: unknown; staged?: unknown; staged_as?: unknown };
        return entry.status === 'applied'
          || entry.staged === true
          || (typeof entry.staged_as === 'string' && entry.staged_as.length > 0);
      });
    }
    const applied = number('applied');
    return applied === undefined ? true : applied > 0;
  }

  return true;
}

/** Normalize a verdict string into the classes this module reasons about. */
export function normalizeCoverage(value: unknown): CoverageClass {
  const raw = typeof value === 'string' ? value.toLowerCase() : '';
  if (raw === 'high') return 'high';
  if (raw === 'partial') return 'partial';
  if (raw === 'none') return 'none';
  // `low`, and anything newer the router may grow (`staged`, `evidence`), all
  // mean "the wiki does not cover this well enough to stand alone".
  return 'low';
}

/** A URL-bearing object found anywhere inside a tool result. */
export interface FoundSource {
  readonly url: string;
  readonly title?: string;
  readonly snippet?: string;
}

function textOf(value: unknown, keys: readonly string[]): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  for (const key of keys) {
    const candidate = (value as Record<string, unknown>)[key];
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim();
  }
  return undefined;
}

/**
 * Collect `{url, title, snippet}` out of a tool result without assuming its
 * exact schema: any object carrying a string `url` counts, which covers
 * `web_search` (`{results:[{url,title,snippet}]}`), `web_fetch`
 * (`{url,title,content}`) and MCP browser tools alike. Depth-limited, cycle-safe.
 */
export function extractSources(value: unknown, limit = 12): FoundSource[] {
  const out: FoundSource[] = [];
  const seen = new Set<object>();
  const walk = (node: unknown, depth: number): void => {
    if (out.length >= limit || depth > 6) return;
    if (typeof node !== 'object' || node === null) return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    const url = textOf(node, ['url', 'link', 'href']);
    if (url !== undefined && /^https?:\/\//i.test(url)) {
      const title = textOf(node, ['title', 'name']);
      const snippet = textOf(node, ['snippet', 'description', 'summary', 'content', 'text']);
      out.push({ url, ...(title === undefined ? {} : { title }), ...(snippet === undefined ? {} : { snippet }) });
    }
    for (const child of Object.values(node as Record<string, unknown>)) walk(child, depth + 1);
  };
  walk(value, 0);
  return out;
}

/** Snippet cap so a `web_fetch` body never lands in the tracker verbatim. */
function clip(text: string | undefined, max: number): string | undefined {
  if (text === undefined) return undefined;
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length === 0) return undefined;
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Per-agent bookkeeping. */
interface AgentDebt {
  turn: number;
  queries: SearchObservation[];
  material: MaterialObservation[];
  wrote: boolean;
  inlineSent: boolean;
  fullSent: boolean;
  refusals: number;
}

export interface DebtTrackerOptions {
  /** After this many consecutive ignored reminders in a session, stay quiet. 0 disables the latch. */
  refusalLatch: number;
  /** Verbose logging (config `debug`). */
  debug?: boolean;
  logger?: { info?: (message: string, ...args: unknown[]) => void; warn?: (message: string, ...args: unknown[]) => void } | undefined;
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

function emptyDebt(): AgentDebt {
  return { turn: -1, queries: [], material: [], wrote: false, inlineSent: false, fullSent: false, refusals: 0 };
}

function agentIdOf(exec: unknown): string | undefined {
  if (typeof exec !== 'object' || exec === null) return undefined;
  const agent = (exec as { agent?: unknown }).agent;
  if (typeof agent !== 'object' || agent === null) return undefined;
  const id = (agent as { id?: unknown }).id;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

function toolNameOf(exec: unknown): string | undefined {
  if (typeof exec !== 'object' || exec === null) return undefined;
  const name = (exec as { name?: unknown }).name;
  return typeof name === 'string' && name.length > 0 ? name : undefined;
}

function argsOf(exec: unknown): Record<string, unknown> {
  if (typeof exec !== 'object' || exec === null) return {};
  for (const key of ['arguments', 'args', 'input'] as const) {
    const value = (exec as Record<string, unknown>)[key];
    if (typeof value === 'object' && value !== null) return value as Record<string, unknown>;
  }
  return {};
}

/** `tools/result` hands the value in its second argument; tolerate it being absent. */
function resultValueOf(result: unknown): unknown {
  if (typeof result !== 'object' || result === null) return result;
  const value = (result as { value?: unknown }).value;
  return value === undefined ? result : value;
}

function hasError(result: unknown): boolean {
  if (typeof result !== 'object' || result === null) return false;
  return (result as { error?: unknown }).error !== undefined;
}

/** Whether a turn owes the wiki a capture. */
export function owesCapture(debt: Pick<DebtSnapshot, 'queries' | 'material' | 'wrote'>): boolean {
  if (debt.wrote) return false;
  if (debt.material.length === 0) return false;
  if (debt.queries.length === 0) return true; // never asked the wiki: material is unvetted
  return debt.queries.some((query) => query.coverage !== 'high');
}

/** A short human label for "what this turn is about", for the notice text. */
export function subjectOf(debt: Pick<DebtSnapshot, 'queries' | 'material'>): string {
  const query = debt.queries[0]?.query;
  if (query !== undefined && query.trim().length > 0) return clip(query, 24) ?? 'this subject';
  const title = debt.material.find((item) => item.title !== undefined)?.title;
  if (title !== undefined) return clip(title, 24) ?? 'this subject';
  return 'this subject';
}

/**
 * The same-step hint, delivered on the tool result that created the debt.
 * Budget: ≤160 characters (asserted by `test/capture-debt.test.ts`). It must
 * never tell the model to search again — the v0.4 reminder said exactly that,
 * and the model discharged it with one more `wiki_search` (`"A quick
 * wiki_search is cheap and complies"`), then answered without writing anything.
 */
export function renderInlineNotice(debt: DebtSnapshot): string {
  const subject = subjectOf(debt);
  const coverage = debt.queries[0]?.coverage ?? 'not searched';
  return `[dsh-llm-wiki] capture debt: "${subject}" (wiki: ${coverage}), ${debt.material.length} source(s) read. File it before answering: wiki_capture({subject, gist, url}).`;
}

/**
 * Where a capture lands, in the words the reminder uses. `staged` is the default
 * policy, `approved` is `capturePolicy: "inline"`, `live` is a wiki with no gate
 * at all (`approval: "off"`). Saying "it stages for approval" in a wiki that asks
 * nobody would be a small lie the model pays for twice.
 */
export type CaptureLanding = 'staged' | 'approved' | 'live';

function landingPhrase(landing: CaptureLanding): string {
  if (landing === 'approved') return 'it asks once, then writes';
  if (landing === 'live') return 'it writes straight to the wiki';
  return 'it stages for approval';
}

/**
 * The fallback reminder folded into the step where the model composes its
 * answer. Budget: ≤320 characters (asserted by `test/capture-debt.test.ts`).
 */
export function renderFullNotice(debt: DebtSnapshot, landing: CaptureLanding = 'staged'): string {
  const subject = subjectOf(debt);
  const coverage = debt.queries[0]?.coverage ?? 'not searched';
  return [
    `[dsh-llm-wiki] capture debt: "${subject}" — wiki coverage ${coverage}, ${debt.material.length} external source(s) read, nothing written back.`,
    `File it in one call: wiki_capture({subject:"<topic>", gist:"<what you learned>", url:"<page you used>"}) — ${landingPhrase(landing)}. Nothing reusable? Ignore this and answer.`,
  ].join('\n');
}

export function createDebtTracker(options: DebtTrackerOptions): DebtTracker {
  const debts = new Map<string, AgentDebt>();
  const now = options.now ?? (() => Date.now());
  const maxQueries = options.maxQueries ?? 8;
  // Big enough that no realistic turn hits it: the journal's "what did THIS call
  // add" diff reads the tail of this list, so a cap that a 40-fetch turn could
  // reach would silently drop URLs from `coverage: "evidence"`. It bounds memory
  // and log size, not correctness — keep it well above a long research turn.
  const maxMaterial = options.maxMaterial ?? 200;
  const snippetChars = options.snippetChars ?? 200;
  let lastReason: NoticeReason | undefined;

  const log = (message: string, ...args: unknown[]): void => {
    try {
      options.logger?.info?.(`dsh-llm-wiki debt: ${message}`, ...args);
    } catch {
      // Logging must never break the step loop.
    }
  };

  function debtFor(agentId: string): AgentDebt {
    let debt = debts.get(agentId);
    if (debt === undefined) {
      debt = emptyDebt();
      debts.set(agentId, debt);
    }
    return debt;
  }

  function snapshotOf(debt: AgentDebt): DebtSnapshot {
    return {
      turn: debt.turn,
      queries: debt.queries,
      material: debt.material,
      wrote: debt.wrote,
      inlineSent: debt.inlineSent,
      fullSent: debt.fullSent,
      refusals: debt.refusals,
      owed: owesCapture(debt),
    };
  }

  const latched = (debt: AgentDebt): boolean => options.refusalLatch > 0 && debt.refusals >= options.refusalLatch;

  return {
    roll(agentId, turn) {
      const debt = debtFor(agentId);
      if (debt.turn === turn) return;
      // A turn that was reminded in full and still ended without a write is an
      // ignored reminder. That is the only signal we have for the latch, and it
      // is a visible one: the model chose to answer instead.
      const ignored = debt.turn >= 0 && debt.fullSent && !debt.wrote;
      const refusals = ignored ? debt.refusals + 1 : debt.refusals;
      if (ignored) log('previous turn ignored a full reminder (refusals=%d)', refusals);
      debt.turn = turn;
      debt.queries = [];
      debt.material = [];
      debt.wrote = false;
      debt.inlineSent = false;
      debt.fullSent = false;
      debt.refusals = refusals;
    },

    observe(exec, result, inlineEnabled) {
      lastReason = undefined;
      const name = toolNameOf(exec);
      const agentId = agentIdOf(exec);
      if (name === undefined || agentId === undefined) return { wrote: false, material: false, searched: false };
      const debt = debtFor(agentId);
      const value = resultValueOf(result);
      const failed = hasError(result);

      if (isWriteTool(name)) {
        // A review/promote pays the debt: the knowledge is now live (or parked
        // somewhere the user will see it). A refused write does not — see
        // {@link writeLanded} for why the tool name alone is not enough.
        if (!writeLanded(name, value, failed)) {
          lastReason = 'write-refused';
          log('write via %s wrote nothing (agent=%s turn=%d) — debt stands', name, agentId, debt.turn);
          return { wrote: false, material: false, searched: false };
        }
        debt.wrote = true;
        debt.queries = [];
        debt.material = [];
        debt.refusals = 0;
        log('write via %s pays the debt (agent=%s turn=%d)', name, agentId, debt.turn);
        return { wrote: true, material: false, searched: false };
      }

      if (name === SEARCH_TOOL_NAME) {
        if (failed) return { wrote: false, material: false, searched: false };
        const args = argsOf(exec);
        const query = typeof args['query'] === 'string' ? args['query'] : '';
        const coverage = normalizeCoverage((value as { coverage?: unknown } | undefined)?.coverage);
        const hits = (value as { hits?: unknown } | undefined)?.hits;
        const topId = Array.isArray(hits) && typeof (hits[0] as { id?: unknown } | undefined)?.id === 'string'
          ? ((hits[0] as { id: string }).id)
          : undefined;
        debt.queries.push({ query, coverage, ...(topId === undefined ? {} : { topId }), at: now() });
        if (debt.queries.length > maxQueries) debt.queries.shift();
        log('search "%s" → %s (agent=%s turn=%d)', query, coverage, agentId, debt.turn);
        return { wrote: false, material: false, searched: true };
      }

      if (!isMaterialTool(name) || failed) return { wrote: false, material: false, searched: false };

      const args = argsOf(exec);
      const found = extractSources(value, 8);
      const argumentUrl = typeof args['url'] === 'string' ? args['url'] : undefined;
      const records: MaterialObservation[] = found.length > 0
        ? found.map((source) => ({
          tool: name,
          url: source.url,
          ...(source.title === undefined ? {} : { title: clip(source.title, 120) ?? '' }),
          ...(clip(source.snippet, snippetChars) === undefined ? {} : { snippet: clip(source.snippet, snippetChars) as string }),
          at: now(),
        }))
        : argumentUrl === undefined
          ? [{ tool: name, at: now() }]
          : [{ tool: name, url: argumentUrl, ...(clip(textOf(value, ['title', 'name']), 120) === undefined ? {} : { title: clip(textOf(value, ['title', 'name']), 120) as string }), at: now() }];
      for (const record of records) {
        debt.material.push(record);
        if (debt.material.length > maxMaterial) debt.material.shift();
      }
      const snapshot = snapshotOf(debt);
      log('material via %s (+%d, total %d, owed=%s, agent=%s turn=%d)', name, records.length, debt.material.length, snapshot.owed, agentId, debt.turn);

      // Order matters for observability: a turn that already paid its debt says so
      // even when it also already used its inline budget.
      if (debt.wrote) {
        lastReason = 'already-written';
        return { wrote: false, material: true, searched: false };
      }
      if (!snapshot.owed) {
        lastReason = 'no-debt';
        return { wrote: false, material: true, searched: false };
      }
      if (!inlineEnabled || debt.inlineSent) return { wrote: false, material: true, searched: false };
      if (latched(debt)) {
        lastReason = 'refusal-latch';
        return { wrote: false, material: true, searched: false };
      }
      debt.inlineSent = true;
      lastReason = 'debt-first-material';
      return { wrote: false, material: true, searched: false, notice: { tier: 'inline', reason: 'debt-first-material', text: renderInlineNotice(snapshot), debt: snapshot } };
    },

    beforeAnswer(agentId, turn) {
      const debt = debtFor(agentId);
      if (debt.turn !== turn) {
        // The reminder arrives before the harness has necessarily called
        // `roll` for this turn; adopt the turn without discarding evidence.
        if (debt.turn < 0) debt.turn = turn;
        else if (turn >= 0) return undefined;
      }
      const snapshot = snapshotOf(debt);
      if (debt.wrote) {
        lastReason = 'already-written';
        return undefined;
      }
      if (!snapshot.owed) {
        lastReason = 'no-debt';
        return undefined;
      }
      if (debt.fullSent) {
        lastReason = 'already-noticed';
        return undefined;
      }
      if (latched(debt)) {
        lastReason = 'refusal-latch';
        return undefined;
      }
      debt.fullSent = true;
      lastReason = 'debt-before-answer';
      log('full reminder owed (agent=%s turn=%d material=%d queries=%d)', agentId, turn, debt.material.length, debt.queries.length);
      return { tier: 'full', reason: 'debt-before-answer', text: renderFullNotice(snapshot, options.landing ?? 'staged'), debt: snapshot };
    },

    snapshot(agentId) {
      const debt = debts.get(agentId);
      return debt === undefined ? undefined : snapshotOf(debt);
    },

    lastReason() {
      return lastReason;
    },
  };
}
