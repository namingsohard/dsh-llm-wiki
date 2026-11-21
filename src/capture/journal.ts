import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tokenize, queryTokens } from '../retrieval/grep-retriever.js';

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
  readonly logger?: { warn?: (message: string, ...args: unknown[]) => void } | undefined;
  /** Injectable clock (tests). */
  now?: () => Date;
  /** Hard cap on how many day files one scan opens. */
  maxFiles?: number;
  /** Hard cap on how many records one scan parses. */
  maxRecords?: number;
}

const DAY_MS = 86_400_000;

function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function flat(text: string | undefined, max: number): string | undefined {
  if (text === undefined) return undefined;
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) return undefined;
  return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed;
}

/** Encode one record, dropping empty fields and clipping the snippet. */
export function encodeJournalRecord(record: JournalRecord, snippetChars: number): JournalRecord {
  const clean: Record<string, unknown> = { ts: record.ts, kind: record.kind };
  for (const key of ['session', 'agent', 'turn', 'q', 'url', 'title', 'coverage', 'used'] as const) {
    const value = record[key];
    if (value !== undefined) clean[key] = value;
  }
  const snippet = flat(record.snippet, snippetChars);
  if (snippet !== undefined) clean['snippet'] = snippet;
  return clean as unknown as JournalRecord;
}

/** Parse one JSONL blob, skipping lines a crash or a hand edit broke. */
export function parseJournal(text: string): JournalRecord[] {
  const out: JournalRecord[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed !== 'object' || parsed === null) continue;
      const record = parsed as JournalRecord;
      if (record.kind !== 'query' && record.kind !== 'web') continue;
      if (typeof record.ts !== 'string') continue;
      out.push(record);
    } catch {
      // A half-written line must not hide the rest of the day.
    }
  }
  return out;
}

/**
 * The text a record offers to matching: query, title, url and snippet. The URL is
 * included because a re-search often names the domain, not the title.
 */
export function journalHaystack(record: JournalRecord): string {
  return [record.q, record.title, record.snippet, record.url].filter((part): part is string => typeof part === 'string').join(' ');
}

export class AcquisitionJournal {
  private readonly dir: string;
  private readonly options: AcquisitionJournalOptions;
  private readonly now: () => Date;

  constructor(options: AcquisitionJournalOptions) {
    this.options = options;
    this.dir = join(options.root, 'journal');
    this.now = options.now ?? (() => new Date());
  }

  /** Absolute path of the journal directory. */
  get directory(): string {
    return this.dir;
  }

  /** Path of the file one record written `at` would land in. */
  pathFor(at: Date): string {
    return join(this.dir, `${dayKey(at)}.jsonl`);
  }

  /** Append records to the file for the day they carry. Missing directories are created. */
  async append(records: readonly JournalRecord[]): Promise<number> {
    if (records.length === 0) return 0;
    const byDay = new Map<string, string[]>();
    for (const record of records) {
      const encoded = encodeJournalRecord(record, this.options.snippetChars);
      const day = dayKey(this.now());
      const line = JSON.stringify(encoded);
      const bucket = byDay.get(day);
      if (bucket === undefined) byDay.set(day, [line]);
      else bucket.push(line);
    }
    await mkdir(this.dir, { recursive: true });
    let written = 0;
    for (const [day, lines] of byDay) {
      await writeFile(join(this.dir, `${day}.jsonl`), `${lines.join('\n')}\n`, { encoding: 'utf8', flag: 'a' });
      written += lines.length;
    }
    return written;
  }

  /** Day files inside the retention window, newest first. */
  async days(days = this.options.maxDays): Promise<string[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return [];
    }
    const cutoff = dayKey(new Date(this.now().getTime() - Math.max(1, days) * DAY_MS));
    return names
      .filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
      .map((name) => name.slice(0, 10))
      .filter((day) => day >= cutoff)
      .sort()
      .reverse()
      .slice(0, this.options.maxFiles ?? 400);
  }

  /** Every record inside the window, newest day first. */
  async recent(days = this.options.maxDays): Promise<JournalRecord[]> {
    const out: JournalRecord[] = [];
    const cap = this.options.maxRecords ?? 20_000;
    for (const day of await this.days(days)) {
      let text: string;
      try {
        text = await readFile(join(this.dir, `${day}.jsonl`), 'utf8');
      } catch {
        continue;
      }
      out.push(...parseJournal(text).reverse());
      if (out.length >= cap) break;
    }
    return out.slice(0, cap);
  }

  /**
   * Score records against a query on the same token scale the wiki uses.
   * Returns at most `limit` hits, best first; `used` records are skipped because
   * they were already distilled into a page (the page is the better answer).
   */
  async search(query: string, limit = 3, days = this.options.maxDays): Promise<JournalHit[]> {
    const wanted = queryTokens(query);
    if (wanted.length === 0) return [];
    const wantedSet = new Set(wanted);
    const hits: JournalHit[] = [];
    for (const record of await this.recent(days)) {
      if (record.used === true) continue;
      const tokens = new Set(tokenize(journalHaystack(record)));
      let score = 0;
      for (const token of wantedSet) {
        if (tokens.has(token)) score += token.length > 1 ? 1 : 0.4;
      }
      if (score < 1) continue;
      hits.push({ record, score, day: record.ts.slice(0, 10) });
    }
    hits.sort((a, b) => b.score - a.score || b.record.ts.localeCompare(a.record.ts));
    return hits.slice(0, limit);
  }

  /**
   * Mark the records a capture just filed. Matching is by URL when one was given
   * (the precise key), otherwise by any record whose haystack contains the
   * subject. Returns how many records changed.
   */
  async markUsed(match: { url?: string; subject?: string }, days = this.options.maxDays): Promise<number> {
    const url = match.url;
    const subject = match.subject;
    const tokens = subject === undefined ? [] : queryTokens(subject);
    let changed = 0;
    for (const day of await this.days(days)) {
      const file = join(this.dir, `${day}.jsonl`);
      let text: string;
      try {
        text = await readFile(file, 'utf8');
      } catch {
        continue;
      }
      let touched = false;
      const nextLines = text.split('\n').map((line) => {
        const trimmed = line.trim();
        if (trimmed.length === 0) return line;
        let record: JournalRecord;
        try {
          record = JSON.parse(trimmed) as JournalRecord;
        } catch {
          return line;
        }
        if (record.used === true) return line;
        const byUrl = url !== undefined && record.url === url;
        const bySubject = !byUrl && tokens.length > 0 && (() => {
          const haystack = new Set(tokenize(journalHaystack(record)));
          return tokens.every((token) => haystack.has(token));
        })();
        if (!byUrl && !bySubject) return line;
        touched = true;
        changed += 1;
        return JSON.stringify({ ...record, used: true });
      });
      if (!touched) continue;
      const tmp = `${file}.tmp`;
      await writeFile(tmp, nextLines.join('\n'), 'utf8');
      await rename(tmp, file);
    }
    return changed;
  }

  /** Delete day files outside the retention window. Returns the number removed. */
  async prune(days = this.options.maxDays): Promise<number> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return 0;
    }
    const cutoff = dayKey(new Date(this.now().getTime() - Math.max(1, days) * DAY_MS));
    let removed = 0;
    for (const name of names) {
      if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue;
      if (name.slice(0, 10) >= cutoff) continue;
      try {
        await unlink(join(this.dir, name));
        removed += 1;
      } catch {
        // Another process may have removed it; not an error worth surfacing.
      }
    }
    if (removed > 0) {
      // A logger is an observer: it must never turn a successful prune into a throw.
      try {
        this.options.logger?.warn?.('dsh-llm-wiki: pruned %d journal day file(s) older than %d days', removed, days);
      } catch {
        // ignore
      }
    }
    return removed;
  }
}
