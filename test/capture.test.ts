import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apply } from '../src/index.js';
import { AcquisitionJournal } from '../src/capture/journal.js';
import { StagingQueue } from '../src/storage/staging.js';

/**
 * `wiki_capture`: the one-call capture path, the staging visibility it depends
 * on, and the journal fallback that makes a missed capture recoverable.
 *
 * The harness is the same fake host `test/tools.test.ts` builds — a registered
 * tool map, an approval seam, and a logger — so these specs exercise the real
 * `apply()` wiring rather than a hand-assembled tool.
 */

interface RecordedTool {
  name: string;
  execute: (args: any, exec: any) => Promise<any>;
}

interface FakeCtx {
  tools: { register: (tool: RecordedTool) => () => void };
  systemPrompt: {
    section: (s: unknown) => () => void;
    context: (c: unknown) => () => void;
    getSectionOrder: (n: string) => number;
    getContextOrder: (n: string) => number;
  };
  get: (name: string) => unknown;
  logger: { warn: () => void; info: () => void };
  registered: Map<string, RecordedTool>;
}

function fakeCtx(seam?: { request: ReturnType<typeof vi.fn> }): FakeCtx {
  const registered = new Map<string, RecordedTool>();
  return {
    tools: { register: (tool) => (registered.set(tool.name, tool), () => undefined) },
    systemPrompt: { section: () => () => undefined, context: () => () => undefined, getSectionOrder: () => 2000, getContextOrder: () => 120 },
    get: (name: string) => (name === 'approval' ? seam : undefined),
    logger: { warn: () => undefined, info: () => undefined },
    registered,
  };
}

const exec = { signal: new AbortController().signal, agent: { id: 'agent-1' }, callId: 'call-1' } as never;

async function boot(config: Record<string, unknown> = {}, seam?: { request: ReturnType<typeof vi.fn> }) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-wiki-capture-'));
  const ctx = fakeCtx(seam);
  apply(ctx as never, { wikiRoot: root, ...config });
  await new Promise((resolve) => setTimeout(resolve, 50));
  return {
    root,
    ctx,
    staging: new StagingQueue(root),
    async call(name: string, args: unknown, e: unknown = exec) {
      return await ctx.registered.get(name)!.execute(args, e);
    },
  };
}

const URL_USED = 'https://example.org/rio';
const ARGS = { subject: 'Jun Tsukatsuki', gist: 'Rio is a virtual singer; her voice bank is licensed for non-commercial use.', url: URL_USED, source_title: 'Rio profile' };

let current: Awaited<ReturnType<typeof boot>> | undefined;

async function wiki(config: Record<string, unknown> = {}, seam?: { request: ReturnType<typeof vi.fn> }) {
  current = await boot(config, seam);
  return current;
}

afterEach(async () => {
  if (current !== undefined) await rm(current.root, { recursive: true, force: true });
  current = undefined;
});

const grant = () => ({ request: vi.fn(async () => 'allowed-once') });

describe('wiki_capture', () => {
  it('turns one call into a source card plus a page, both staged', async () => {
    const w = await wiki({ approval: 'staging' });
    const receipt = await w.call('wiki_capture', ARGS);

    expect(receipt.live).toBe(false);
    expect(receipt.visible_to_search).toBe(true);
    expect(receipt.pending_total).toBe(2);
    expect(receipt.captured.map((row: { kind: string }) => row.kind)).toEqual(['source', 'page']);
    expect(receipt.note).toContain('wiki_review');
    // The whole point: the receipt stays cheap enough to be worth making.
    expect(JSON.stringify(receipt).length).toBeLessThanOrEqual(220);

    const { entries } = await w.staging.list();
    const page = entries.find((entry) => entry.type === 'mutation')!;
    const card = entries.find((entry) => entry.type === 'source')!;
    const op = page.payload as { op: string; body: string; sources?: string[]; admission?: unknown };
    expect(op.op).toBe('create');
    expect(op.body).toContain('## Summary');
    expect(op.body).toContain('## Details\n\n(none)');
    expect(op.body).toContain('## Sources');
    expect(op.sources).toEqual([receipt.captured[0].id]);
    // Admission is derived from the evidence, not asked of the model.
    expect(op.admission).toEqual({ reusability: 2, stability: 2, novelty: 2, abstraction: 2 });
    // A card is provenance, never storage: title, url, retrieval time and nothing else.
    expect(Object.keys(card.payload as Record<string, unknown>).sort()).toEqual(['obtained', 'title', 'url']);
  });

  it('appends to a page instead of replacing it when page_id is given', async () => {
    const w = await wiki({ approval: 'off' });
    await w.call('wiki_capture', ARGS);
    const before = (await w.call('wiki_inspect', { id: 'jun-tsukatsuki' })).page.body as string;

    const appended = await w.call('wiki_capture', { subject: 'Jun Tsukatsuki', gist: 'Her second album shipped in 2025.', page_id: 'jun-tsukatsuki' });
    expect(appended.live).toBe(true);
    const after = (await w.call('wiki_inspect', { id: 'jun-tsukatsuki' })).page.body as string;
    expect(after.length).toBeGreaterThan(before.length);
    expect(after).toContain('Her second album shipped in 2025.');
    // One Summary heading: the addition lands inside the section, it does not start a new one.
    expect(after.split('## Summary')).toHaveLength(2);
  });

  it('reuses the source card for a url it has already recorded', async () => {
    const w = await wiki({ approval: 'staging' });
    const first = await w.call('wiki_capture', ARGS);
    const second = await w.call('wiki_capture', { ...ARGS, source_title: 'Rio profile (updated)' });
    expect(second.captured[0].id).toBe(first.captured[0].id);
    expect(second.pending_total).toBe(2);
    const cards = (await w.staging.list()).entries.filter((entry) => entry.type === 'source');
    expect(cards).toHaveLength(1);
  });

  it('costs a fraction of wiki_mutate on the model-facing schema', async () => {
    // Schema is cost: it is re-sent with every request and it is the price the
    // model pays to *consider* capturing. Measured on the registered tool, so the
    // numbers in the docs cannot drift away from the artifact.
    const w = await wiki({ approval: 'staging' });
    const spec = (name: string) => (w.ctx.registered.get(name) as unknown as { parameters: { required?: string[] } }).parameters;
    const bytes = (name: string) => JSON.stringify(spec(name)).length;
    expect(bytes('wiki_capture')).toBeLessThan(1000);
    expect(bytes('wiki_capture')).toBeLessThan(bytes('wiki_mutate') / 2);
    expect(spec('wiki_capture').required).toEqual(['subject', 'gist']);
    // The four self-graded scores stay off the cheap path on purpose.
    expect(JSON.stringify(spec('wiki_capture'))).not.toContain('reusability');
  });

  it('extends a pending proposal instead of overwriting the material already in it', async () => {
    // The queue keys its files by page id, so a second capture on the same subject
    // used to *replace* the first proposal and silently drop what the model had
    // already gathered. Two captures, one proposal, both gists.
    const w = await wiki({ approval: 'staging' });
    const first = await w.call('wiki_capture', ARGS);
    const second = await w.call('wiki_capture', { ...ARGS, gist: 'She also fronts the band Kagerou.' });

    expect(second.pending_total).toBe(2);
    expect(second.captured).toEqual(first.captured);
    expect(second.note).toContain('appended to the pending proposal');

    const pages = (await w.staging.list()).entries.filter((entry) => entry.type === 'mutation');
    expect(pages).toHaveLength(1);
    const body = (pages[0]!.payload as { body: string }).body;
    expect(body).toContain('voice bank is licensed for non-commercial use');
    expect(body).toContain('She also fronts the band Kagerou.');
    // Still one page: extending must not fork the template into two Summaries.
    expect(body.split('## Summary')).toHaveLength(2);
  });

  it('writes live when the policy is inline and the user grants once', async () => {
    const seam = grant();
    const w = await wiki({ approval: 'inline', capturePolicy: 'inline' }, seam);
    const receipt = await w.call('wiki_capture', ARGS);
    expect(seam.request).toHaveBeenCalledTimes(1);
    expect(receipt.live).toBe(true);
    expect(receipt.visible_to_search).toBe(true);
    expect((await w.staging.list()).entries).toHaveLength(0);
    expect((await w.call('wiki_inspect', { id: 'jun-tsukatsuki' })).page.sources).toHaveLength(1);
  });

  it('refuses without a trace once the policy is off', async () => {
    const w = await wiki({ approval: 'staging', capturePolicy: 'off' });
    const receipt = await w.call('wiki_capture', ARGS);
    expect(receipt.captured).toEqual([]);
    expect(receipt.live).toBe(false);
    expect(receipt.note).toContain('off');
    expect((await w.staging.list()).entries).toHaveLength(0);
  });

  it('keeps v0.4 behaviour when admission stays "scored": creates point back at wiki_mutate', async () => {
    const w = await wiki({ approval: 'staging', captureAdmission: 'scored' });
    const receipt = await w.call('wiki_capture', ARGS);
    expect(receipt.captured).toEqual([]);
    expect(receipt.note).toContain('wiki_mutate');
    expect((await w.staging.list()).entries).toHaveLength(0);
  });

  it('refuses a subject that cannot become a page id, and a source-card target', async () => {
    const w = await wiki({ approval: 'staging' });
    await w.call('wiki_source_save', { title: 'Card', url: 'https://example.com/c', obtained: '2026-01-02T00:00:00Z' });
    const { entries } = await w.staging.list();
    const cardId = entries[0]!.id;
    const onto = await w.call('wiki_capture', { subject: 'Anything', gist: 'A fact.', page_id: cardId });
    expect(onto.captured).toEqual([]);
    expect(onto.note).toContain('source card');
    const bad = await w.call('wiki_capture', { subject: 'x', gist: 'A fact.', page_id: 'Not A Slug' });
    expect(bad.captured).toEqual([]);
    expect(bad.note).toContain('not a valid wiki id');
  });
});

describe('wiki_search sees staging without counting it as coverage', () => {
  it('labels a matching proposal "staged" and ships the pending count', async () => {
    const w = await wiki({ approval: 'staging' });
    await w.call('wiki_capture', ARGS);
    const search = await w.call('wiki_search', { query: 'Jun Tsukatsuki' });
    expect(search.coverage).toBe('staged');
    expect(search.use_wiki).toBe(false);
    expect(search.need_web).toBe(true);
    expect(search.pending_total).toBe(2);
    expect(search.pending_note).toContain('wiki_review');
    expect(search.hits.some((hit: { staged?: boolean }) => hit.staged === true)).toBe(true);
  });

  it('says nothing extra when the wiki covers the question itself', async () => {
    const w = await wiki({ approval: 'off' });
    await w.call('wiki_capture', ARGS);
    await w.call('wiki_capture', { subject: 'Unrelated note', gist: 'Something else entirely, filed while staging was empty.' });
    const search = await w.call('wiki_search', { query: 'Jun Tsukatsuki' });
    expect(search.coverage).toBe('high');
    expect(search.hits.every((hit: { staged?: boolean }) => hit.staged !== true)).toBe(true);
    expect(search.pending_note).toBe('');
  });

  it('can be switched off, leaving the pre-0.5 behaviour intact', async () => {
    const w = await wiki({ approval: 'staging', searchStaged: false });
    await w.call('wiki_capture', ARGS);
    const search = await w.call('wiki_search', { query: 'Jun Tsukatsuki' });
    expect(search.coverage).not.toBe('staged');
    expect(search.hits).toHaveLength(0);
  });
});

describe('the acquisition journal as evidence', () => {
  async function record(w: Awaited<ReturnType<typeof boot>>) {
    const journal = new AcquisitionJournal({ root: w.root, maxDays: 7, snippetChars: 160 });
    await journal.append([{ ts: new Date().toISOString(), kind: 'web', url: 'https://example.net/kagura', title: 'Kagura docs', snippet: 'Kagura is the studio event scripting language.' }]);
  }

  it('offers what was fetched but never written up', async () => {
    const w = await wiki({ approval: 'staging' });
    await record(w);
    const search = await w.call('wiki_search', { query: 'Kagura scripting language' });
    expect(search.coverage).toBe('evidence');
    expect(search.evidence).toHaveLength(1);
    expect(search.evidence[0].url).toBe('https://example.net/kagura');
    expect(search.evidence[0].unconsumed).toBe(true);
    expect(search.next_step).toContain('wiki_capture');
  });

  it('stops offering a record once a capture files it', async () => {
    const w = await wiki({ approval: 'staging' });
    await record(w);
    await w.call('wiki_capture', { subject: 'Kagura scripting language', gist: 'Kagura is the studio in-house event scripting language.', url: 'https://example.net/kagura' });
    const search = await w.call('wiki_search', { query: 'Kagura scripting language' });
    expect(search.evidence).toEqual([]);
    expect(search.coverage).toBe('staged');
  });

  it('stays out of the way when the plugin has no journal', async () => {
    const w = await wiki({ approval: 'staging', journal: false });
    const search = await w.call('wiki_search', { query: 'Kagura scripting language' });
    expect(search.evidence).toEqual([]);
    expect(['none', 'low']).toContain(search.coverage);
  });
});

describe('staging refuses what it could not promote', () => {
  it('rejects a create with no body at enqueue, not after the user approves it', async () => {
    const w = await wiki({ approval: 'staging' });
    const out = await w.call('wiki_mutate', { operations: [{ op: 'create', title: 'Bodyless', admission: { reusability: 3, stability: 3, novelty: 3, abstraction: 3 } }] });
    expect(out.results[0].status).toBe('rejected');
    expect(out.results[0].detail).toContain('body');
    expect((await w.staging.list()).entries).toHaveLength(0);
  });

  it('records one audit line per proposal it accepts', async () => {
    const w = await wiki({ approval: 'staging' });
    await w.call('wiki_capture', ARGS);
    const names = await readdir(join(w.root, 'logs'));
    const text = (await Promise.all(names.map(async (name) => await readFile(join(w.root, 'logs', name), 'utf8')))).join('\n');
    expect(text.match(/"op":"stage"/g)).toHaveLength(2);
    expect(text).toContain('staged source');
    expect(text).toContain('staged mutation');
  });
});
