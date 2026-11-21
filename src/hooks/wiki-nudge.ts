import { randomUUID } from 'node:crypto';
import type { WikiConfig, WikiNudgeMode } from '../config.js';
import type { WikiPromptStats } from '../prompt.js';
import type { AcquisitionJournal, JournalRecord } from '../capture/journal.js';
import {
  SEARCH_TOOL_NAME,
  createDebtTracker,
  isMaterialTool,
  isWriteTool,
  type CaptureLanding,
  type DebtNotice,
  type DebtSnapshot,
  type DebtTracker,
  type MaterialObservation,
  type NoticeReason,
} from '../capture/debt.js';

/**
 * The capture-debt nudge: the enforcement behind the resident "wiki-first"
 * prompt.
 *
 * ## What changed in 0.5, and why
 *
 * v0.4 decided whether to speak from tool *usage*: any `wiki_*` call — the very
 * behaviour the resident prompt commands — marked the turn as "the wiki was
 * involved" and silenced the reminder. Replaying recorded sessions showed the
 * cost: of 23 turns that searched the wiki first, got `coverage: none` and then
 * researched the web, **23/23 received no reminder at all** — the one stance
 * that most needs a nudge was the only one that could not get one.
 *
 * 0.5 asks a different question: *does this turn owe the wiki a capture?* That
 * state lives in `capture/debt.ts` (a read never pays the debt, only a write
 * does; a `wiki_search` that returns `coverage: none` is evidence the debt is
 * being created, not evidence it was paid). This module is the transport: it
 * feeds the tracker from the tool-result seam, and delivers the tracker's two
 * notices. **All wording comes from `debt.ts`** — do not write copy here; the
 * v0.4 reminder told the model to "go search again", and the model discharged
 * it with one more `wiki_search` ("A quick wiki_search is cheap and complies")
 * and then answered without writing anything.
 *
 * ## The three seams
 *
 * 1. `tools/post-execute` — a waterfall around the settled dispatch result.
 *    We observe there (`exec.name` / `exec.agent` / `exec.arguments` and the
 *    result's `value`, which carries `wiki_search`'s `coverage` and the web
 *    tools' `url/title/snippet`) and fold the **inline** hint into the
 *    `additionalContexts` the harness hands the model alongside that very tool
 *    result. Same step: the hint arrives exactly when the model reads the
 *    material, and it costs no extra step.
 * 2. `tools/result` — an emit, used only as a *fallback observation* channel.
 *    Hosts that predate `tools/post-execute` still feed the tracker, so the
 *    fallback reminder below keeps working; they just lose the same-step hint.
 *    The two channels de-duplicate on `callId`, so a call is never counted
 *    twice.
 * 3. `agent/pre-step` — the **full** reminder, folded into the messages about to
 *    enter the next step, before the model composes its answer. `await next()`
 *    first, then append: the listeners behind us keep the power to veto or
 *    rewrite the step and they do not see our message.
 *
 * ## Why not the turn boundary (WIKI-NUDGE-1 — do not reintroduce)
 *
 * The v0.3 design listened on `agent/turn-stopping` and delivered with
 * `agent.steer()`. That fires *after* the answer has been generated and
 * appended, and the loop re-checks the next-step inbox before breaking, so the
 * steer necessarily bought one more step — which pushed bookkeeping prose
 * ("saved it to the wiki, awaiting your review") into the last screen and the
 * real answer off it. `agent.inject()` writes to the same `nextStep` inbox and
 * extends the turn the same way. `tools/post-execute` and `agent/pre-step` are
 * the only two seams that add context without extending the turn.
 *
 * ## Budgets and dedupe
 *
 * Per turn and per *session family* (a parent and its subagents share a
 * family): at most one inline hint and one full reminder. The tracker enforces
 * one of each per agent; {@link CaptureNudge} narrows that to the family so a
 * parent and the child it delegated to cannot both nag about the same research.
 * Subagents are tracked (they are usually the agent that actually read the
 * pages) unless `nudgeSubagents` is off.
 *
 * Host compatibility: `tools/result`, `agent/pre-step` and `subagent/start` are
 * declared identically from 0.1.5-rc.1 onwards; `tools/post-execute` is newer,
 * which is why it is registered defensively and has a fallback. Message
 * `source` is the one shape that changed — see {@link NUDGE_SOURCE_KIND}.
 *
 * @module dsh-llm-wiki/hooks/wiki-nudge
 */

const PLUGIN_NAME = 'dsh-llm-wiki';

/**
 * The message source this module publishes. Session format v4 (dsh 0.1.7+)
 * rejects the retired `{ kind: 'plugin' }` wrapper with "format v4 message
 * requires a producer-owned source kind", so the kind names the producer.
 */
export const NUDGE_SOURCE_KIND = `plugin:${PLUGIN_NAME}`;

/** Summary line the session UI shows for one notice. */
export const NUDGE_SUMMARY = 'wiki capture debt';

/** A message this module can fold into the model's input. */
export interface NudgeMessage {
  id: string;
  role: 'user';
  content: readonly { type: 'text'; text: string }[];
  source: { kind: string; form?: 'notice'; summary?: string };
}

/** The part of an `Agent` this module reads (`parentSessionId` is runtime-only). */
export interface NudgeAgent {
  id: string;
  parentSessionId?: string;
}

/** `agent/pre-step`'s decision, as far as this module touches it. */
export type EnterDecision =
  | { kind: 'reject' }
  | { kind: 'enter'; messages: NudgeMessage[]; startsRequestSeries?: true };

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

/**
 * Where a capture would actually land, so the reminder does not promise an
 * approval step in a wiki that has nobody to approve anything.
 */
function landingOf(base: NudgeSwitches): CaptureLanding {
  if (base.approval === 'off') return 'live';
  return base.capturePolicy === 'inline' ? 'approved' : 'staged';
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

const MAX_SEEN_CALLS = 512;
const MAX_JOURNAL_KEYS = 256;

/** The switches this hook actually resolved (the config-derived `landing` is not one of them). */
type ResolvedSwitches = Required<Pick<NudgeSwitches, 'nudge' | 'nudgeInline' | 'nudgeSubagents' | 'refusalLatch' | 'debug'>>;

/** Normalize the legacy mode spellings; `off` is the only mode this module refuses to run in. */
function switchesOf(input: WikiNudgeMode | NudgeSwitches): ResolvedSwitches {
  const base: NudgeSwitches = typeof input === 'string' ? { nudge: input } : input;
  const mode = base.nudge;
  return {
    nudge: mode === 'off' ? 'off' : 'debt',
    nudgeInline: base.nudgeInline ?? true,
    nudgeSubagents: base.nudgeSubagents ?? true,
    refusalLatch: base.refusalLatch ?? 2,
    debug: base.debug ?? false,
  };
}

function agentOf(value: unknown): NudgeAgent | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as { id?: unknown; parentSessionId?: unknown };
  if (typeof candidate.id !== 'string' || candidate.id.length === 0) return undefined;
  const parent = candidate.parentSessionId;
  return typeof parent === 'string' && parent.length > 0 && parent !== candidate.id
    ? { id: candidate.id, parentSessionId: parent }
    : { id: candidate.id };
}

function toolNameOf(exec: unknown): string | undefined {
  if (typeof exec !== 'object' || exec === null) return undefined;
  const name = (exec as { name?: unknown }).name;
  return typeof name === 'string' && name.length > 0 ? name : undefined;
}

function turnOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : -1;
}

function callKeyOf(exec: unknown): string | undefined {
  if (typeof exec !== 'object' || exec === null) return undefined;
  const record = exec as { callId?: unknown; rootCallId?: unknown };
  for (const candidate of [record.callId, record.rootCallId]) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return undefined;
}

/**
 * Re-feed a tool the tracker does not know by name but whose *definition* says
 * it is a web tool (a future search/fetch provider, an MCP server registered
 * under an unrelated name). The tracker's material set is name-based and
 * deliberately conservative, so the name is rewritten into the `mcp__` family,
 * which keeps the real name readable in the observation (`tool: 'mcp__<name>'`).
 */
function asMaterialExec(exec: unknown, name: string): unknown {
  if (typeof exec !== 'object' || exec === null) return exec;
  return { ...(exec as Record<string, unknown>), name: `mcp__${name}` };
}

function buildMessage(notice: DebtNotice): NudgeMessage {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: notice.text }],
    source: { kind: NUDGE_SOURCE_KIND, form: 'notice', summary: `${NUDGE_SUMMARY} (${notice.tier})` },
  };
}

/**
 * Build the transport around one `DebtTracker`.
 *
 * Every seam is wrapped: a throwing listener would be contained by the harness,
 * but a *silent* one is impossible to debug, so failures are logged through
 * `logger.warn` and the seam degrades to "pass the downstream decision
 * through" — never to a broken step loop.
 */
export function createCaptureNudge(options: CaptureNudgeOptions): CaptureNudge {
  const switches = switchesOf(options.config);
  const logger = options.logger;
  const journal = options.journal;
  const now = options.now ?? (() => Date.now());
  const maxCalls = options.maxCalls ?? MAX_SEEN_CALLS;

  const tracker = createDebtTracker({
    refusalLatch: switches.refusalLatch,
    debug: switches.debug,
    logger,
    now,
    landing: landingOf(typeof options.config === 'string' ? {} : options.config),
  });

  /** child session id → its direct creator (from `subagent/start` or the agent object). */
  const parentOf = new Map<string, string>();
  /** The last turn number this seam saw per agent, so a turn change can be rolled. */
  const lastTurn = new Map<string, number>();
  /** Per family (parent + children), what was already said this turn. */
  const familySaid = new Map<string, { turn: number; inline: boolean; full: boolean }>();
  /** Call ids already observed, so `post-execute` and `tools/result` never double-count. */
  const seenCalls = new Set<string>();
  const seenObjects = new WeakSet<object>();
  /** Journal keys already written (bounded: the journal is a receipt, not a log of logs). */
  const journaled = new Set<string>();
  /** Tool-definition classification cache (`web` card or not). */
  const webCards = new Map<string, boolean>();
  let warnedNoInlineSeam = false;

  const debug = (message: string, ...args: unknown[]): void => {
    if (!switches.debug) return;
    try {
      logger?.info?.(`${PLUGIN_NAME} nudge: ${message}`, ...args);
    } catch {
      // Logging must never break a step.
    }
  };

  const info = (message: string, ...args: unknown[]): void => {
    try {
      logger?.info?.(`${PLUGIN_NAME} nudge: ${message}`, ...args);
    } catch {
      // Same.
    }
  };

  const warn = (message: string, ...args: unknown[]): void => {
    try {
      logger?.warn?.(`${PLUGIN_NAME} nudge: ${message}`, ...args);
    } catch {
      // Same.
    }
  };

  /** Remember a parent link wherever one shows up (the seam may be absent). */
  function noteAgent(agent: NudgeAgent | undefined): string | undefined {
    if (agent === undefined) return undefined;
    if (agent.parentSessionId !== undefined) parentOf.set(agent.id, agent.parentSessionId);
    return agent.id;
  }

  function familyRoot(agentId: string): string {
    let current = agentId;
    const walked = new Set<string>([current]);
    for (;;) {
      const parent = parentOf.get(current);
      if (parent === undefined || walked.has(parent)) return current;
      walked.add(parent);
      current = parent;
    }
  }

  /**
   * Claim one notice tier for the agent's family this turn. The tracker already
   * guarantees one per *agent*; this narrows it to the family, so a parent and
   * the subagent it delegated to cannot both remind about the same research.
   */
  function claimFamilyTier(agentId: string, tier: 'inline' | 'full', turn: number): boolean {
    const root = familyRoot(agentId);
    const said = familySaid.get(root);
    if (said === undefined || said.turn !== turn) {
      familySaid.set(root, { turn, inline: tier === 'inline', full: tier === 'full' });
      return true;
    }
    if (said[tier]) return false;
    said[tier] = true;
    return true;
  }

  /** Should this call be counted at all as material, judged by the tool *definition*? */
  function rendersWeb(name: string): boolean {
    if (isMaterialTool(name)) return true;
    const cached = webCards.get(name);
    if (cached !== undefined) return cached;
    let verdict = false;
    try {
      const definition = options.resolveTool?.(name) as
        | {
          presentResult?: (args: unknown, result: { content: unknown[]; isError: boolean }) => { card?: unknown } | undefined;
          presentCall?: (args: unknown) => { card?: unknown } | undefined;
        }
        | undefined;
      const rendered = definition?.presentResult?.({}, { content: [], isError: false })?.card
        ?? definition?.presentCall?.({})?.card;
      verdict = rendered === 'web';
    } catch (error) {
      debug('tool classification failed for %s: %s', name, error instanceof Error ? error.message : String(error));
    }
    webCards.set(name, verdict);
    return verdict;
  }

  /** Is this a call whose outcome is worth a line in the log even when quiet? */
  function interesting(name: string): boolean {
    return isWriteTool(name) || name === SEARCH_TOOL_NAME || isMaterialTool(name) || name.startsWith('wiki_') || rendersWeb(name);
  }

  /** One call, seen once — whichever seam gets there first. */
  function firstSighting(exec: unknown): boolean {
    const key = callKeyOf(exec);
    if (key !== undefined) {
      if (seenCalls.has(key)) return false;
      seenCalls.add(key);
      if (seenCalls.size > maxCalls) {
        const oldest = seenCalls.values().next().value;
        if (oldest !== undefined) seenCalls.delete(oldest);
      }
      return true;
    }
    if (typeof exec !== 'object' || exec === null) return true;
    if (seenObjects.has(exec)) return false;
    seenObjects.add(exec);
    return true;
  }

  /** Record the URLs one call produced. Two at most: a receipt, not a corpus. */
  function recordJournal(agentId: string, material: readonly MaterialObservation[]): void {
    if (journal === undefined || material.length === 0) return;
    const snapshot = tracker.snapshot(agentId);
    const turn = snapshot?.turn ?? -1;
    const ts = new Date(now()).toISOString();
    const records: JournalRecord[] = [];
    // The first two sources are the ones the model actually saw first.
    for (const item of material.slice(0, 2)) {
      const key = `${item.url ?? ''}\u0000${item.title ?? ''}`;
      if (item.url === undefined || journaled.has(key)) continue;
      journaled.add(key);
      if (journaled.size > MAX_JOURNAL_KEYS) {
        const oldest = journaled.values().next().value;
        if (oldest !== undefined) journaled.delete(oldest);
      }
      records.push({
        ts,
        kind: 'web',
        agent: agentId,
        ...(turn < 0 ? {} : { turn }),
        ...(item.url === undefined ? {} : { url: item.url }),
        ...(item.title === undefined ? {} : { title: item.title }),
        ...(item.snippet === undefined ? {} : { snippet: item.snippet }),
      });
    }
    if (records.length === 0) return;
    try {
      void journal.append(records).catch((error: unknown) => {
        warn('journal append failed: %s', error instanceof Error ? error.message : String(error));
      });
    } catch (error) {
      warn('journal append threw: %s', error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * The one observation path. Returns the inline message to attach when this
   * call created debt and the family has not been told yet this turn.
   */
  function observe(exec: unknown, result: unknown, channel: 'post' | 'result'): NudgeMessage | undefined {
    if (!firstSighting(exec)) {
      debug('duplicate %s observation ignored (call %s)', channel, callKeyOf(exec) ?? 'unknown');
      return undefined;
    }
    const agent = agentOf((exec as { agent?: unknown } | undefined)?.agent);
    const agentId = noteAgent(agent);
    const name = toolNameOf(exec);
    if (agentId === undefined || name === undefined) {
      debug('ignored a tool result without a resolvable agent or name (channel %s)', channel);
      return undefined;
    }

    const known = isWriteTool(name) || name === SEARCH_TOOL_NAME || isMaterialTool(name);
    /** Recognised only by its definition: re-feed the tracker under the `mcp__` family. */
    const byDefinition = !known && rendersWeb(name);
    const submitted = byDefinition ? asMaterialExec(exec, name) : exec;

    if (channel === 'result' && (byDefinition || isMaterialTool(name))) {
      if (!warnedNoInlineSeam) {
        warnedNoInlineSeam = true;
        warn('this host has no usable tools/post-execute for %s: capture debt is still tracked, but the same-step hint is unavailable', name);
      }
    }

    const subagent = parentOf.has(agentId);
    // The tracker only claims its inline notice when inline delivery is possible;
    // an excluded subagent must not burn the family's one hint.
    const inlineEnabled = channel === 'post' && switches.nudgeInline && (!subagent || switches.nudgeSubagents);
    const seenBefore = tracker.snapshot(agentId)?.material.length ?? 0;
    const outcome = tracker.observe(submitted, result, inlineEnabled);
    const reason = tracker.lastReason();

    // `nudgeSubagents: false` must not mean "the child's research is free". Debt is
    // per agent, so an excluded child's call is mirrored onto its family root: the
    // child stays quiet (nobody is waiting on it) while the parent — the agent the
    // user is actually talking to — carries the debt and gets the reminder when its
    // own turn composes the answer. Inline stays disabled here for the same reason.
    if (subagent && !switches.nudgeSubagents) {
      const root = familyRoot(agentId);
      if (root !== agentId) {
        try {
          const mirrored = {
            name,
            arguments: (submitted as { arguments?: unknown } | undefined)?.arguments ?? {},
            agent: { id: root },
            callId: `mirror:${callKeyOf(exec) ?? `${agentId}:${name}`}`,
          };
          tracker.observe(mirrored, result, false);
          debug('mirrored %s from %s onto family root %s', name, agentId, root);
        } catch (error) {
          debug('mirror to family root failed: %s', error instanceof Error ? error.message : String(error));
        }
      }
    }

    // A receipt for the journal: the debt is what makes the material worth
    // recording, so this runs whenever the tracker counted a source. Only the
    // entries this very call added are filed (the tracker's list spans the turn).
    if (outcome.material) {
      const material = tracker.snapshot(agentId)?.material ?? [];
      recordJournal(agentId, material.length > seenBefore ? material.slice(seenBefore) : material);
    }

    if (outcome.notice === undefined) {
      if (interesting(name)) {
        const snapshot = tracker.snapshot(agentId);
        info(
          'quiet: %s (agent=%s turn=%d owed=%s wrote=%s material=%d queries=%d refusals=%d)',
          describeQuiet(reason, { subagent, material: outcome.material, channel }),
          agentId,
          snapshot?.turn ?? -1,
          String(snapshot?.owed ?? false),
          String(snapshot?.wrote ?? false),
          snapshot?.material.length ?? 0,
          snapshot?.queries.length ?? 0,
          snapshot?.refusals ?? 0,
        );
      }
      return undefined;
    }

    if (!claimFamilyTier(agentId, 'inline', outcome.notice.debt.turn)) {
      info('suppressed: inline (reason=family-duplicate agent=%s family=%s turn=%d)', agentId, familyRoot(agentId), outcome.notice.debt.turn);
      return undefined;
    }
    info(
      'fired: inline (agent=%s turn=%d material=%d queries=%d wrote=%s refusals=%d)',
      agentId,
      outcome.notice.debt.turn,
      outcome.notice.debt.material.length,
      outcome.notice.debt.queries.length,
      String(outcome.notice.debt.wrote),
      outcome.notice.debt.refusals,
    );
    if (switches.debug) {
      debug('inline debt detail: queries=%o material=%o', outcome.notice.debt.queries, outcome.notice.debt.material);
    }
    return buildMessage(outcome.notice);
  }

  function describeQuiet(
    reason: NoticeReason | undefined,
    context: { subagent: boolean; material: boolean; channel: 'post' | 'result' },
  ): string {
    if (context.subagent && !switches.nudgeSubagents) return 'subagent-off';
    if (reason !== undefined) return reason;
    if (!context.material) return 'no-material';
    return context.channel === 'result' ? 'no-inline-seam' : 'not-owed';
  }

  return {
    tracker,

    onSubagentStart(info_: unknown): void {
      try {
        if (info_ === null || typeof info_ !== 'object') return;
        const record = info_ as { id?: unknown; childId?: unknown; parentSessionId?: unknown };
        const child = [record.childId, record.id].find((value): value is string => typeof value === 'string' && value.length > 0);
        const parent = record.parentSessionId;
        if (child === undefined || typeof parent !== 'string' || parent.length === 0) return;
        parentOf.set(child, parent);
        debug('subagent %s belongs to %s', child, parent);
      } catch (error) {
        warn('subagent tracking failed: %s', error instanceof Error ? error.message : String(error));
      }
    },

    onToolResult(exec: unknown, result: unknown): void {
      try {
        observe(exec, result, 'result');
      } catch (error) {
        warn('tools/result observation failed: %s', error instanceof Error ? error.message : String(error));
      }
    },

    onPostExecute(exec: unknown, result: unknown, downstream: ToolDecision): ToolDecision {
      try {
        const message = observe(exec, result, 'post');
        if (message === undefined) return downstream;
        const existing = Array.isArray(downstream.additionalContexts) ? downstream.additionalContexts : [];
        // Spread the downstream decision and replace only that one field, so a
        // decision field newer than this plugin survives us.
        return { ...downstream, additionalContexts: [...existing, message] };
      } catch (error) {
        warn('tools/post-execute fold failed: %s', error instanceof Error ? error.message : String(error));
        return downstream;
      }
    },

    onPreStep(payload: unknown, downstream: EnterDecision | undefined): EnterDecision | undefined {
      try {
        const agent = agentOf((payload as { agent?: unknown } | undefined)?.agent);
        const agentId = noteAgent(agent);
        if (agentId === undefined) {
          debug('pre-step without a resolvable agent: nothing to fold');
          return downstream;
        }
        if (downstream === undefined || downstream.kind !== 'enter') {
          // A vetoed (or absent) step consumed nothing, so the debt stays owed
          // and the next step that does enter gets the reminder.
          return downstream;
        }
        const turn = turnOf((payload as { turn?: unknown } | undefined)?.turn);
        const previous = lastTurn.get(agentId);
        if (previous === undefined) {
          // First step we see for this agent: adopt the turn but keep whatever
          // was already observed (a tool result can arrive before us).
          lastTurn.set(agentId, turn);
        } else if (previous !== turn) {
          lastTurn.set(agentId, turn);
          tracker.roll(agentId, turn);
          debug('rolled agent %s to turn %d', agentId, turn);
        }
        if (parentOf.has(agentId) && !switches.nudgeSubagents) {
          // `nudgeSubagents: false` means the user hears from the agent they are
          // waiting on. The child's own calls were mirrored onto this family's
          // root while they happened (see `observe`), so the parent carries the
          // debt and is the one that speaks.
          info('suppressed: full (reason=subagent-off agent=%s turn=%d family=%s)', agentId, turn, familyRoot(agentId));
          return downstream;
        }
        const notice = tracker.beforeAnswer(agentId, turn);
        const reason = tracker.lastReason();
        if (notice === undefined) {
          const snapshot = tracker.snapshot(agentId);
          info(
            'quiet: full (reason=%s agent=%s turn=%d owed=%s wrote=%s material=%d queries=%d refusals=%d)',
            reason ?? 'no-debt',
            agentId,
            turn,
            String(snapshot?.owed ?? false),
            String(snapshot?.wrote ?? false),
            snapshot?.material.length ?? 0,
            snapshot?.queries.length ?? 0,
            snapshot?.refusals ?? 0,
          );
          return downstream;
        }
        if (!claimFamilyTier(agentId, 'full', turn)) {
          info('suppressed: full (reason=family-duplicate agent=%s family=%s turn=%d)', agentId, familyRoot(agentId), turn);
          return downstream;
        }
        info(
          'fired: full (agent=%s turn=%d material=%d queries=%d wrote=%s refusals=%d)',
          agentId,
          turn,
          notice.debt.material.length,
          notice.debt.queries.length,
          String(notice.debt.wrote),
          notice.debt.refusals,
        );
        if (switches.debug) {
          debug('stats=%o notice=%s', options.stats ?? {}, notice.text);
        }
        // Never mutate the downstream batch — the harness freezes what it publishes.
        const messages = [...(Array.isArray(downstream.messages) ? downstream.messages : []), buildMessage(notice)];
        return { ...downstream, messages };
      } catch (error) {
        warn('agent/pre-step fold failed: %s', error instanceof Error ? error.message : String(error));
        return downstream;
      }
    },

    snapshot(agentId: string): DebtSnapshot | undefined {
      return tracker.snapshot(agentId);
    },
  };
}

function asDisposer(result: (() => void) | void): () => void {
  return typeof result === 'function' ? result : () => undefined;
}

/** Register one seam defensively: a host that rejects it must not fail activation. */
function listen(host: NudgeHost, event: string, handler: (...args: any[]) => unknown, disposers: (() => void)[]): void {
  if (typeof host.on !== 'function') return;
  try {
    disposers.push(asDisposer(host.on(event, handler)));
  } catch (error) {
    host.logger?.warn?.(
      'dsh-llm-wiki nudge: this host rejected the %s seam (%s); continuing without it',
      event,
      error instanceof Error ? error.message : String(error),
    );
  }
}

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
export function registerNudgeHook(
  host: NudgeHost,
  config: WikiNudgeMode | WikiConfig,
  stats: WikiPromptStats,
  deps?: NudgeDeps,
): () => void {
  const switches = switchesOf(config);
  if (switches.nudge === 'off' || typeof host.on !== 'function') return () => undefined;

  const resolveTool = (name: string): unknown => {
    try {
      const tools = host.get?.('tools', false) as { get?: (toolName: string) => unknown } | undefined;
      return typeof tools?.get === 'function' ? tools.get(name) : undefined;
    } catch (error) {
      // A tool lookup must never be able to lose an observation.
      host.logger?.warn?.(
        'dsh-llm-wiki nudge: tool lookup for %s failed: %s',
        name,
        error instanceof Error ? error.message : String(error),
      );
      return undefined;
    }
  };

  const nudge = createCaptureNudge({
    // The full config, not `switches`: the tracker words the fallback reminder from
    // `capturePolicy` / `approval` (`landingOf`), and `switchesOf` deliberately drops
    // both — it answers "should this module run", not "where does a capture land".
    config,
    stats,
    logger: host.logger,
    ...(deps?.journal === undefined ? {} : { journal: deps.journal }),
    resolveTool,
  });

  const disposers: (() => void)[] = [];

  // `tools/post-execute` is the only seam that can hand the model a hint
  // *with the tool result that created the debt*. Delegate to the listeners
  // behind us first, then fold our context into whatever decision they produced
  // (see the module note on waterfall order).
  listen(host, 'tools/post-execute', async (exec: unknown, result: unknown, next: unknown) => {
    const downstream = typeof next === 'function'
      ? (await (next as (() => Promise<ToolDecision>))())
      : ({ kind: 'accept' } as ToolDecision);
    return nudge.onPostExecute(exec, result, downstream);
  }, disposers);

  // Pure observation, kept as the fallback for hosts without the seam above.
  // Both channels de-duplicate on the call id, so nothing is counted twice.
  listen(host, 'tools/result', (exec: unknown, result: unknown) => {
    nudge.onToolResult(exec, result);
  }, disposers);

  // Who a subagent belongs to, so a parent and its child never both nag.
  listen(host, 'subagent/start', (info: unknown) => {
    nudge.onSubagentStart(info);
  }, disposers);

  // The fallback reminder, folded into the step where the answer is composed.
  listen(host, 'agent/pre-step', async (payload: unknown, next: unknown) => {
    const downstream = typeof next === 'function'
      ? (await (next as (() => Promise<EnterDecision | undefined>))())
      : undefined;
    return nudge.onPreStep(payload, downstream);
  }, disposers);

  return () => {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // One disposer failing must not skip the rest.
      }
    }
  };
}
