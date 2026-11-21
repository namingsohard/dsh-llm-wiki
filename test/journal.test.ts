import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AcquisitionJournal,
  encodeJournalRecord,
  journalHaystack,
  parseJournal,
  type JournalRecord,
} from '../src/capture/journal.js';

/**
 * The acquisition journal is the answer to "the wiki forgets that it already
 * looked this up". It is a receipt, not knowledge: it holds a query, a URL, a
 * title and a capped snippet — never page text — and it exists so a later turn
 * can be told "you gathered this before and never distilled it" instead of
 * re-crawling the same pages.
 */

let root: string;
let clock: Date;

function journal(overrides: Partial<ConstructorParameters<typeof AcquisitionJournal>[0]> = {}) {
  return new AcquisitionJournal({ root, maxDays: 90, snippetChars: 200, now: () => clock, ...overrides });
}

function web(url: string, extra: Partial<JournalRecord> = {}): JournalRecord {
  return { ts: clock.toISOString(), kind: 'web', url, title: 'Tsukatsuki Rio', snippet: 'a card', ...extra };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-wiki-journal-'));
  clock = new Date('2026-11-20T10:00:00.000Z');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('journal: encoding and parsing', () => {
  it('drops empty fields and clips the snippet', () => {
    const encoded = encodeJournalRecord({ ts: 't', kind: 'web', url: 'https://a.test', snippet: 'x'.repeat(50) }, 20);
    expect(encoded.url).toBe('https://a.test');
    expect(encoded.snippet?.length).toBeLessThanOrEqual(20);
    const blank = encodeJournalRecord({ ts: 't', kind: 'query', snippet: '   ' }, 20);
    expect(blank.snippet).toBeUndefined();
    expect(blank.used).toBeUndefined();
  });

  it('skips the lines a crash left half-written and keeps the rest', () => {
    const text = ['{"ts":"1","kind":"web","url":"https://a.test"}', '{"ts":"2","kind":', '', '{"ts":"3","kind":"bogus"}', '{"kind":"web"}'].join('\n');
    const records = parseJournal(text);
    expect(records.length).toBe(1);
    expect(records[0]?.url).toBe('https://a.test');
  });

  it('matches on query, title, snippet and url together', () => {
    const haystack = journalHaystack({ ts: 't', kind: 'web', q: '调月梨音', title: 'Tsukatsuki Rio', url: 'https://kivo.wiki/rio', snippet: 'blue archive' });
    for (const part of ['调月梨音', 'Tsukatsuki', 'kivo.wiki', 'archive']) expect(haystack).toContain(part);
  });
});

describe('journal: writing', () => {
  it('creates the directory and writes one file per day', async () => {
    const store = journal();
    expect(await store.append([web('https://a.test')])).toBe(1);
    const files = await readdir(store.directory);
    expect(files).toEqual(['2026-11-20.jsonl']);
    const text = await readFile(join(store.directory, '2026-11-20.jsonl'), 'utf8');
    expect(text.trim().split('\n').length).toBe(1);
  });

  it('appends across calls instead of rewriting the day', async () => {
    const store = journal();
    await store.append([web('https://a.test')]);
    await store.append([web('https://b.test')]);
    const text = await readFile(store.pathFor(clock), 'utf8');
    expect(text.trim().split('\n').length).toBe(2);
  });

  it('writes nothing for an empty batch', async () => {
    const store = journal();
    expect(await store.append([])).toBe(0);
    await expect(readdir(store.directory)).rejects.toThrow();
  });
});

describe('journal: searching', () => {
  it('finds a previously obtained page and reports the day it came from', async () => {
    const store = journal();
    await store.append([web('https://kivo.wiki/cards/tsukatsuki-rio', { q: '调月梨音' })]);
    const hits = await store.search('调月梨音 Rio');
    expect(hits.length).toBe(1);
    expect(hits[0]?.record.url).toBe('https://kivo.wiki/cards/tsukatsuki-rio');
    expect(hits[0]?.day).toBe('2026-11-20');
  });

  it('ranks the better match first and honours the limit', async () => {
    const store = journal();
    await store.append([
      web('https://a.test/1', { title: 'Rio', q: '调月梨音 Tsukatsuki Rio' }),
      web('https://a.test/2', { title: 'Rio', q: '调月梨音' }),
      web('https://a.test/3', { title: 'unrelated', q: 'dapo algorithm' }),
    ]);
    const hits = await store.search('调月梨音 Tsukatsuki Rio', 2);
    expect(hits.length).toBe(2);
    expect(hits[0]?.score).toBeGreaterThanOrEqual(hits[1]?.score ?? 0);
  });

  it('never returns a record a capture already filed', async () => {
    const store = journal();
    await store.append([web('https://kivo.wiki/rio', { q: '调月梨音' })]);
    expect(await store.markUsed({ url: 'https://kivo.wiki/rio' })).toBe(1);
    expect(await store.search('调月梨音')).toEqual([]);
    expect((await store.recent())[0]?.used).toBe(true);
  });

  it('returns nothing for an empty or stopword query and an absent directory', async () => {
    const store = journal();
    expect(await store.search('')).toEqual([]);
    expect(await store.search('   ')).toEqual([]);
    expect(await store.recent()).toEqual([]);
    expect(await store.days()).toEqual([]);
  });

  it('includes the URL in the haystack so a domain-only re-search still hits', async () => {
    const store = journal();
    await store.append([web('https://kivo.wiki/cards/tsukatsuki-rio', { title: 'card', snippet: 'visual' })]);
    expect((await store.search('kivo.wiki')).length).toBe(1);
  });
});

describe('journal: marking used', () => {
  it('marks by subject only when every subject token appears', async () => {
    const store = journal();
    await store.append([
      web('https://a.test/1', { q: '调月梨音 蔚蓝档案' }),
      web('https://a.test/2', { q: 'unrelated thing' }),
    ]);
    expect(await store.markUsed({ subject: '调月梨音 蔚蓝档案' })).toBe(1);
    const remaining = await store.recent();
    expect(remaining.filter((record) => record.used !== true).length).toBe(1);
  });

  it('is idempotent and reports 0 when nothing matches', async () => {
    const store = journal();
    await store.append([web('https://a.test/1')]);
    expect(await store.markUsed({ url: 'https://a.test/1' })).toBe(1);
    expect(await store.markUsed({ url: 'https://a.test/1' })).toBe(0);
    expect(await store.markUsed({ url: 'https://nope.test' })).toBe(0);
    expect(await store.markUsed({})).toBe(0);
  });

  it('leaves the file parseable after a rewrite', async () => {
    const store = journal();
    await store.append([web('https://a.test/1'), web('https://a.test/2')]);
    await store.markUsed({ url: 'https://a.test/1' });
    const text = await readFile(store.pathFor(clock), 'utf8');
    expect(parseJournal(text).length).toBe(2);
    expect(text.endsWith('\n')).toBe(true);
  });
});

describe('journal: retention', () => {
  it('only reads day files inside the window, newest first', async () => {
    const store = journal({ maxDays: 3 });
    clock = new Date('2026-11-20T10:00:00.000Z');
    await store.append([web('https://today.test')]);
    clock = new Date('2026-11-18T10:00:00.000Z');
    await store.append([web('https://two-days.test')]);
    clock = new Date('2026-10-01T10:00:00.000Z');
    await store.append([web('https://ancient.test')]);
    clock = new Date('2026-11-20T12:00:00.000Z');
    expect(await store.days()).toEqual(['2026-11-20', '2026-11-18']);
    expect((await store.recent()).length).toBe(2);
  });

  it('prunes what fell out of the window and keeps the rest', async () => {
    const store = journal({ maxDays: 3 });
    clock = new Date('2026-11-20T10:00:00.000Z');
    await store.append([web('https://today.test')]);
    clock = new Date('2026-10-01T10:00:00.000Z');
    await store.append([web('https://ancient.test')]);
    clock = new Date('2026-11-20T12:00:00.000Z');
    expect(await store.prune()).toBe(1);
    expect(await readdir(store.directory)).toEqual(['2026-11-20.jsonl']);
  });

  it('ignores files it did not write and survives a missing directory', async () => {
    const store = journal();
    await store.append([web('https://a.test')]);
    await writeFile(join(store.directory, 'notes.txt'), 'not a journal', 'utf8');
    expect(await store.days()).toEqual(['2026-11-20']);
    expect(await store.prune()).toBe(0);
    await rm(store.directory, { recursive: true, force: true });
    expect(await store.prune()).toBe(0);
  });

  it('survives a day file with a broken line without losing the good ones', async () => {
    const store = journal();
    await store.append([web('https://a.test')]);
    await writeFile(store.pathFor(clock), `${await readFile(store.pathFor(clock), 'utf8')}{broken\n`, 'utf8');
    const records = await store.recent();
    expect(records.length).toBe(1);
  });
});

describe('journal: containment', () => {
  it('survives a logger that throws: pruning is the work, logging is not', async () => {
    const warn = vi.fn(() => {
      throw new Error('logger exploded');
    });
    const store = journal({ maxDays: 1, logger: { warn } });
    clock = new Date('2026-11-20T10:00:00.000Z');
    await store.append([web('https://today.test')]);
    clock = new Date('2026-10-01T10:00:00.000Z');
    await store.append([web('https://ancient.test')]);
    clock = new Date('2026-11-20T12:00:00.000Z');
    await expect(store.prune()).resolves.toBe(1);
    expect(warn).toHaveBeenCalled();
  });
});
