import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { LogEntry, MutationOp, PageKind } from '../types.js';
import { isValidPageId } from './id-slug.js';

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
  admission?: { average: number; minimum: number; accept: boolean };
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
  logger?: { warn?: (message: string, ...args: unknown[]) => void } | undefined;
}

/** A payload that could never be applied, as the reason shown to the caller. */
export type StageBlocker = string;

function shortKey(input: unknown): string {
  return createHash('sha1').update(JSON.stringify(input), 'utf8').digest('hex').slice(0, 8);
}

/** Deterministic entry id for a staged source proposal. */
export function stagedSourceId(url: string | undefined, title: string): string {
  return `src-${shortKey(url !== undefined && url.length > 0 ? url : `title:${title}`)}`;
}

/** Deterministic entry id for a staged mutation proposal. */
export function stagedMutationId(op: MutationOp): string {
  return `pg-${shortKey(`${op.op}:${op.id ?? op.title ?? ''}:${op.into_id ?? op.to_id ?? op.superseded_by ?? ''}`)}`;
}

const OPS = ['create', 'update', 'merge', 'link', 'deprecate'] as const;
const ADMISSION_KEYS = ['reusability', 'stability', 'novelty', 'abstraction'] as const;

/** A non-empty string, or false. */
function filled(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function idBlocker(raw: unknown, field: string): StageBlocker | undefined {
  if (!filled(raw)) return `${field} is required for this op`;
  if (!isValidPageId(raw)) return `${field} ${JSON.stringify(raw)} is not a valid page id (lowercase letters, digits, ".", "_", "-")`;
  return undefined;
}

/**
 * Everything apply-time would reject a proposal for, discovered before a human
 * is asked. Mirrors the checks in `mutation/mutator.ts` (`create`/`update`/…)
 * and in the promote path of `wiki_tools`; that duplication is the point — the
 * caller fails here, at the cheapest moment, instead of after approval.
 */
export function stageBlockers(input: Pick<StageInput, 'type' | 'payload'>): StageBlocker[] {
  const blockers: StageBlocker[] = [];
  const payload = input.payload;

  if (input.type === 'source') {
    const card = (typeof payload === 'object' && payload !== null ? payload : {}) as { title?: unknown; obtained?: unknown; url?: unknown };
    if (!filled(card.title)) blockers.push('a source card needs a non-empty title');
    if (!filled(card.obtained) || Number.isNaN(new Date(card.obtained).getTime())) {
      blockers.push('a source card needs an ISO-8601 `obtained` timestamp');
    }
    if (card.url !== undefined && card.url !== null && typeof card.url !== 'string') blockers.push('url must be a string');
    if (card.url !== undefined && card.url !== null && typeof card.url === 'string' && card.url.trim().length === 0) {
      blockers.push('url must be a real link or omitted entirely');
    }
    return blockers;
  }

  const op = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<string, unknown>;
  const kind = op['op'];
  if (typeof kind !== 'string' || !(OPS as readonly string[]).includes(kind)) {
    return [`payload must be a mutation op (one of ${OPS.join(', ')}), got ${JSON.stringify(kind)}`];
  }

  if (kind === 'create') {
    if (!filled(op['title'])) blockers.push('create needs a non-empty title');
    // The v0.4 defect this guards: `(empty body)` staged fine, the user approved
    // it, and promote then failed with "body is required" — proposal consumed.
    if (!filled(op['body'])) blockers.push('create needs a non-empty body: an empty page cannot be applied later, and it is too late to say so after approval');
    const scores = op['admission'];
    if (typeof scores !== 'object' || scores === null) {
      blockers.push('create needs admission scores {reusability, stability, novelty, abstraction}');
    } else {
      for (const key of ADMISSION_KEYS) {
        const value = (scores as Record<string, unknown>)[key];
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 3) {
          blockers.push(`admission.${key} must be an integer 0..3`);
        }
      }
    }
  } else {
    const missingId = idBlocker(op['id'], 'id');
    if (missingId !== undefined) blockers.push(missingId);
    if (kind === 'merge') {
      const target = idBlocker(op['into_id'], 'into_id');
      if (target !== undefined) blockers.push(target);
    }
    if (kind === 'link') {
      const target = idBlocker(op['to_id'], 'to_id');
      if (target !== undefined) blockers.push(target);
    }
    if (kind === 'deprecate' && op['superseded_by'] !== undefined) {
      const target = idBlocker(op['superseded_by'], 'superseded_by');
      if (target !== undefined) blockers.push(target);
    }
    if (op['body'] !== undefined && typeof op['body'] !== 'string') blockers.push('body must be a string');
  }

  const sources = op['sources'];
  if (sources !== undefined) {
    if (!Array.isArray(sources)) blockers.push('sources must be an array of source page ids');
    else for (const entry of sources) {
      const bad = idBlocker(entry, 'sources entry');
      if (bad !== undefined) blockers.push(bad);
    }
  }
  return blockers;
}

/**
 * Filesystem-backed staging queue. Writes are atomic (temp + rename) and the
 * queue is ordered by staging time, oldest first.
 */
export class StagingQueue {
  readonly dir: string;
  private readonly options: StagingQueueOptions;

  constructor(root: string, options: StagingQueueOptions = {}) {
    this.dir = join(root, 'staging');
    this.options = options;
  }

  async ensure(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  private path(id: string): string {
    return join(this.dir, `${id}.json`);
  }

  /** All pending entries, oldest first; unreadable files are skipped. */
  async list(): Promise<{ entries: StagedEntry[]; skipped: number }> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return { entries: [], skipped: 0 };
    }
    const entries: StagedEntry[] = [];
    let skipped = 0;
    for (const name of names.sort()) {
      if (!name.endsWith('.json')) continue;
      try {
        const raw = JSON.parse(await readFile(join(this.dir, name), 'utf8')) as StagedEntry;
        if (typeof raw.id === 'string' && typeof raw.pitch === 'string' && raw.payload !== undefined) entries.push(raw);
        else skipped++;
      } catch {
        skipped++;
      }
    }
    entries.sort((a, b) => a.staged_at.localeCompare(b.staged_at) || a.id.localeCompare(b.id));
    return { entries, skipped };
  }

  /** Read one entry by id. */
  async read(id: string): Promise<StagedEntry | undefined> {
    try {
      return JSON.parse(await readFile(this.path(id), 'utf8')) as StagedEntry;
    } catch {
      return undefined;
    }
  }

  /** Write (or replace) one entry atomically. */
  async put(input: StageInput): Promise<StagedEntry> {
    if (this.options.validate === true) {
      const blockers = stageBlockers(input);
      if (blockers.length > 0) {
        throw new Error(`refusing to stage a proposal that could not be applied: ${blockers.join('; ')}`);
      }
    }
    await this.ensure();
    const id = input.kind === 'source' && input.type === 'source'
      ? stagedSourceId((input.payload as { url?: string }).url, (input.payload as { title: string }).title)
      : stagedMutationId(input.payload as MutationOp);
    const entry: StagedEntry = {
      id,
      kind: input.kind,
      type: input.type,
      payload: input.payload,
      pitch: input.pitch,
      staged_at: input.stagedAt ?? new Date().toISOString(),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.admission !== undefined ? { admission: input.admission } : {}),
      ...(input.scores !== undefined ? { scores: input.scores } : {}),
    };
    const path = this.path(id);
    const tmp = `${path}.tmp-${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    await writeFile(tmp, `${JSON.stringify(entry, null, 2)}\n`, 'utf8');
    try {
      await rename(tmp, path);
    } catch (error) {
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
    await this.recordStage(entry);
    return entry;
  }

  /**
   * One audit line per staged proposal. `logs/` is the only place that shows the
   * whole turn once staging has been emptied — the queue file itself is deleted
   * on promote/discard, so without this the write path has no trail at all.
   * Never throws: a failed log line must not fail a proposal the model made.
   */
  private async recordStage(entry: StagedEntry): Promise<void> {
    if (this.options.log === undefined) return;
    try {
      await this.options.log({
        ts: entry.staged_at,
        op: 'stage',
        pages: [entry.id],
        result: `staged ${entry.type} ${entry.id} (${entry.kind})${entry.admission !== undefined ? ` · admission avg ${entry.admission.average}` : ''}`,
        note: entry.pitch,
      });
    } catch (error) {
      this.options.logger?.warn?.('dsh-llm-wiki: staging log line failed: %s', error instanceof Error ? error.message : String(error));
    }
  }

  /** Drop entries after a decision (or an explicit discard). Missing files are fine. */
  async drop(ids: readonly string[]): Promise<void> {
    await Promise.all(ids.map(async (id) => {
      await unlink(this.path(id)).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      });
    }));
  }
}
