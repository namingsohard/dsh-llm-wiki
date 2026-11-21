import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WikiStore } from '../src/storage/markdown-store.js';
import { queryTokens, searchWiki } from '../src/retrieval/grep-retriever.js';
import { routeQuery } from '../src/router/knowledge-router.js';
import type { WikiPage } from '../src/types.js';

/**
 * Cross-script recall and the two noise traps it used to hide behind.
 *
 * Measured on the live corpus before this change: a page about a character was
 * found by a query in the same script as its title and by nothing else — a
 * Chinese query met a Japanese page only at a shared 月 (score 1.6, `low`) and
 * an English one not at all (`none`). The page id, even when it spelled exactly
 * what the session typed, was never scored. `aliases:` + id scoring is what
 * makes one page reachable from four scripts at zero result-byte cost.
 */

const OPTIONS = { limit: 8, includeDeprecated: false, agingAfterDays: 90, staleAfterDays: 365 };

let root: string;
let store: WikiStore;

function page(overrides: Partial<WikiPage>): WikiPage {
  // Fresh on purpose: freshness multiplies every score (0.9 for `aging`), and
  // these tests are about field weights, not about age.
  const now = new Date().toISOString();
  return {
    id: 'p',
    kind: 'concept',
    title: 'T',
    status: 'active',
    revision: 1,
    created: now,
    updated: now,
    tags: [],
    links: [],
    sources: [],
    body: '',
    path: '',
    ...overrides,
  };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-wiki-alias-'));
  store = new WikiStore(root);
  await store.ensureInit();
  // Title and body are English only — the natural output of an English session.
  await store.writePage(page({
    id: 'tsukatsuki-rio',
    kind: 'entity',
    title: 'Tsukatsuki Rio',
    tags: ['character', 'blue-archive'],
    aliases: ['调月梨音', '調月リオン', 'Tsukatsuki Rio', '蔚蓝档案'],
    body: 'A student with long black hair, red eyes and a blue halo above her head.\n',
    path: join(root, 'entities', 'tsukatsuki-rio.md'),
  }));
  // A second page whose *id* is the only Latin spelling of its subject.
  await store.writePage(page({
    id: 'shirasagi-hina',
    kind: 'entity',
    title: '白鷺ヒナ',
    body: '同じゲームの生徒の一人。黒い髪に青い瞳、頭上には青いリング。\n',
    path: join(root, 'entities', 'shirasagi-hina.md'),
  }));
  // A page where the same word is a tag, to show the weight order: tags > id.
  await store.writePage(page({
    id: 'tagged-shrine',
    title: 'Tagged shrine note',
    tags: ['shirasagi'],
    body: 'A note classified by the same word.\n',
    path: join(root, 'concepts', 'tagged-shrine.md'),
  }));
  // Prose that happens to contain the cross-boundary CJK fragments.
  await store.writePage(page({
    id: 'cvars-note',
    title: 'Rendering note',
    body: '这里记录了在的东侧的渲染配置项。\n',
    path: join(root, 'concepts', 'cvars-note.md'),
  }));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const search = (query: string) => searchWiki(store, { query, ...OPTIONS });

describe('aliases make one page reachable from four scripts', () => {
  for (const query of ['调月梨音', '調月リオン', 'Tsukatsuki Rio', '蔚蓝档案']) {
    it(`finds the page from ${JSON.stringify(query)}`, async () => {
      const result = await search(query);
      expect(result.hits[0]?.id).toBe('tsukatsuki-rio');
      const decision = routeQuery(result.hits, query);
      expect(decision.coverage).not.toBe('none');
      // An alias is identity, like a tag: it counts as a strong (identity) term.
      expect(result.hits[0]?.match.strong).toBeGreaterThan(0);
      expect(result.hits[0]?.match.matched).toBe(result.hits[0]?.match.total);
    });
  }

  it('still matches a query that is only part of an alias', async () => {
    const result = await search('梨音');
    expect(result.hits[0]?.id).toBe('tsukatsuki-rio');
    expect(routeQuery(result.hits, '梨音').coverage).not.toBe('none');
  });
});

describe('the page id is scored, below tags', () => {
  it('matches a Latin query against a Latin id on a page titled in Japanese', async () => {
    const query = 'Shirasagi Hina';
    const result = await search(query);
    expect(result.hits[0]?.id).toBe('shirasagi-hina');
    const decision = routeQuery(result.hits, query);
    expect(decision.coverage).not.toBe('none');
    // 2 per term: the handle is worth less than a tag (3) or a title (4).
    expect(result.hits[0]?.score).toBe(4);
    expect(result.hits[0]?.match).toEqual({ matched: 2, total: 2, strong: 2 });
  });

  it('ranks a tag match above an id match for the same term', async () => {
    const result = await search('shirasagi');
    expect(result.hits.map((hit) => hit.id)).toEqual(['tagged-shrine', 'shirasagi-hina']);
    expect(result.hits[0]?.score).toBe(3);
    expect(result.hits[1]?.score).toBe(2);
  });
});

describe('cross-word CJK bigrams are not hits', () => {
  it('never builds a token out of function characters', () => {
    const tokens = queryTokens('不存在的东西');
    expect(tokens).toContain('东西');
    for (const junk of ['在的', '的东', '在', '的']) expect(tokens).not.toContain(junk);
  });

  it('does not turn `不存在的东西` into partial coverage', async () => {
    const query = '不存在的东西';
    const result = await search(query);
    const decision = routeQuery(result.hits, query);
    // Before: partial / 4.8, entirely from 在的 + 的东 matching unrelated prose.
    expect(decision.coverage).not.toBe('partial');
    expect(decision.coverage).not.toBe('high');
    expect((result.hits[0]?.score ?? 0) < 3).toBe(true);
    expect(result.hits[0]?.match.matched).toBeLessThan(1);
  });
});
