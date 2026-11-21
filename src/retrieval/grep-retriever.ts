import type { MatchStats, PageKind, SearchHit, WikiPage } from '../types.js';
import type { WikiStore, ParseFailure } from '../storage/markdown-store.js';
import { freshnessOf, freshnessWeight } from './freshness.js';
import { coverageVerdict, effectiveHitLimit } from '../router/knowledge-router.js';
import type { GraphOptions } from '../graph/graph.js';
import { KNOWLEDGE_EDGE_KINDS, WikiGraph } from '../graph/graph.js';

/**
 * Phase-1 retriever: tokenized keyword matching over the Markdown corpus
 * (the blueprint's grep/find/read-file tier, kept dependency-free and
 * explainable). BM25/embedding retrieval can replace this module later
 * without touching tool contracts.
 *
 * Scoring: per query token — title 4, tags/aliases 3, id 2, body 1, each
 * scaled by the token's specificity; an exact phrase match in title or body
 * adds a bonus. Status and freshness modulate the score; merged pages are
 * never returned.
 *
 * A score alone says how *loudly* a page matched, not how much of the question
 * it answers, so every hit also reports {@link MatchStats}: how many query
 * terms the page matched, and how many of those landed in its title or tags.
 * The Knowledge Router gates its coverage buckets on those numbers.
 *
 * @module dsh-llm-wiki/retrieval/grep-retriever
 */

const ASCII_WORD = /[a-z0-9]+/g;
const CJK_RUN = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g;

/** Lowercase word tokens plus CJK unigram+bigram tokens. */
export function tokenize(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens: string[] = [];
  const words = lower.match(ASCII_WORD);
  if (words !== null) tokens.push(...words);
  const runs = lower.match(CJK_RUN);
  if (runs !== null) {
    for (const run of runs) {
      for (const char of run) tokens.push(char);
      for (let i = 0; i + 1 < run.length; i++) tokens.push(run.slice(i, i + 2));
    }
  }
  return tokens;
}

/** Unique tokens preserving first-seen order — query side. */
export function queryTokens(query: string): string[] {
  const all = [...new Set(tokenize(query))];
  const content = all.filter((token) => !STOPWORDS.has(token) && !isCjkFunctionToken(token));
  // A query of pure function words still has to match on something.
  return content.length > 0 ? content : all;
}

/**
 * Han/kana characters that carry grammar, not topic. The CJK analogue of
 * {@link STOPWORDS}, and the fix for the measured noise class: bigrams are cut
 * with a blind sliding window, so `不存在的东西` yields `在的` and `的东` —
 * cross-word fragments that then match unrelated prose and manufactured a
 * `partial 4.8` verdict from a page about something else entirely. Any token
 * (unigram or bigram) built from these characters is dropped on the query side,
 * which is page-independent and therefore cannot cost a genuine match in the
 * title, tags or body of a page that actually says the thing.
 *
 * Deliberately conservative: only particles, conjunctions, pronouns,
 * demonstratives and copulas. Content-looking characters that also appear in
 * function usages (`在` as "exist", `为` as "act as") are included because the
 * loss is one 0.4-weighted unigram on a query that still has its other terms.
 */
const CJK_FUNCTION_CHARS = new Set(
  [...'的了在是和与及或也就都而把被让给对这那些之其我你他她它们呢吗吧着又很太更已并且则于么啊'].map((ch) => ch),
);

/** True for a one- or two-character token built from function characters. */
function isCjkFunctionToken(token: string): boolean {
  if (token.length > 2) return false;
  for (const ch of token) if (CJK_FUNCTION_CHARS.has(ch)) return true;
  return false;
}

/**
 * English function words. They carry no topic, yet every one of them that a
 * page happens to contain adds to the score and to the coverage denominator —
 * "what is the best way to compact context" would otherwise look half-covered
 * by any page that uses the word "what". CJK needs no list here: a lone Han
 * character is already discounted by {@link tokenWeight}, and the bigram next
 * to it carries the meaning.
 */
const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'can', 'cannot', 'could', 'did', 'do',
  'does', 'for', 'from', 'get', 'got', 'had', 'has', 'have', 'he', 'her', 'him', 'his', 'how', 'i', 'if',
  'in', 'into', 'is', 'it', 'its', 'me', 'my', 'no', 'not', 'of', 'on', 'or', 'our', 'out', 'she', 'so',
  'some', 'such', 'than', 'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this', 'to',
  'up', 'us', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'who', 'why', 'will', 'with', 'you',
  'your',
]);

/**
 * How much a single query token is worth. Matching is substring matching, and a
 * one-character token is a substring of a great many unrelated words: 地 is in
 * 地球, 地图, 地理 and 土地 alike, and `g` is in "using" and "config". A Han
 * bigram or a real Latin word is specific enough to count in full. Weights stay
 * in [0, 1], which keeps the score thresholds and the coverage ratio on one scale.
 */
export function tokenWeight(token: string): number {
  return token.length === 1 ? 0.4 : 1;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

const SNIPPET_RADIUS = 90;

function buildSnippet(page: WikiPage, needle: string): string {
  const body = page.body.replace(/\s+/g, ' ').trim();
  const lower = body.toLowerCase();
  const at = needle.length > 0 ? lower.indexOf(needle.toLowerCase()) : -1;
  if (at < 0) return body.slice(0, SNIPPET_RADIUS * 2) + (body.length > SNIPPET_RADIUS * 2 ? '…' : '');
  const start = Math.max(0, at - SNIPPET_RADIUS);
  const end = Math.min(body.length, at + needle.length + SNIPPET_RADIUS);
  return `${start > 0 ? '…' : ''}${body.slice(start, end)}${end < body.length ? '…' : ''}`;
}

interface CachedCorpus {
  version: number;
  pages: WikiPage[];
  failures: ParseFailure[];
}

/**
 * Field weights. Title is what the author named the page; tags and aliases are
 * the same kind of authored identity, so they weigh the same; the id is a
 * weaker handle (a slugified title, sometimes an opaque `p-1a2b3c4d`), so it
 * sits below them; the body is where a term may merely be mentioned.
 */
const WEIGHT_TITLE = 4;
const WEIGHT_TAGS = 3;
const WEIGHT_ID = 2;
const WEIGHT_BODY = 1;

/** Score one page against a query; 0 means "not a hit". */
export function scorePage(page: WikiPage, query: string, qTokens: string[], agingAfterDays: number, staleAfterDays: number): { score: number; freshness: SearchHit['freshness']; snippet: string; match: MatchStats } | undefined {
  if (page.status === 'merged') return undefined;
  const freshness = freshnessOf(page, agingAfterDays, staleAfterDays);
  const titleLower = page.title.toLowerCase();
  // Tags and aliases are one field for scoring purposes: both are authored
  // identity, and `aliases` exists precisely so the other scripts and
  // romanizations of the same subject are matched like a tag.
  const tagLower = [...page.tags, ...(page.aliases ?? [])].map((tag) => tag.toLowerCase());
  const idLower = page.id.toLowerCase();
  const bodyLower = page.body.toLowerCase();
  const queryLower = query.trim().toLowerCase();

  let score = 0;
  // Weighted term accounting: `matched` is how much of the question this page
  // answers, `strong` how much of that came from the fields an author chooses
  // (title, tags/aliases, id) rather than happened to contain. A page can score
  // loudly on one incidental term; these two numbers are what says otherwise.
  let matched = 0;
  let strong = 0;
  let total = 0;
  let firstBodyToken = '';
  for (const token of qTokens) {
    const weight = tokenWeight(token);
    total += weight;
    if (titleLower.includes(token)) {
      score += WEIGHT_TITLE * weight;
      matched += weight;
      strong += weight;
    } else if (tagLower.some((tag) => tag.includes(token))) {
      score += WEIGHT_TAGS * weight;
      matched += weight;
      strong += weight;
    } else if (idLower.includes(token)) {
      // The handle, not the text: `tsukatsuki-rio` is a page id, and a session
      // that types the name in Latin script used to score nothing at all even
      // though the id spelled exactly what it typed.
      score += WEIGHT_ID * weight;
      matched += weight;
      strong += weight;
    } else if (bodyLower.includes(token)) {
      score += WEIGHT_BODY * weight;
      matched += weight;
      if (firstBodyToken.length === 0) firstBodyToken = token;
    }
  }
  if (score === 0) return undefined;

  // Phrase bonus: a literal query match is strong evidence of coverage.
  let phraseMatched = false;
  if (queryLower.length > 3 && titleLower.includes(queryLower)) {
    score += 6;
    phraseMatched = true;
  } else if (queryLower.length > 3 && bodyLower.includes(queryLower)) {
    score += 4;
    phraseMatched = true;
  }
  // The literal phrase is the whole question, matched: it settles the ratio.
  if (phraseMatched) {
    matched = total;
    if (titleLower.includes(queryLower)) strong = total;
  }

  score *= freshnessWeight(freshness);
  if (page.status === 'deprecated') score *= 0.5;

  const needle = queryLower.length > 3 && bodyLower.includes(queryLower) ? queryLower : firstBodyToken;
  return {
    score: round2(score),
    freshness,
    snippet: buildSnippet(page, needle),
    match: { matched: round2(matched), total: round2(total), strong: round2(strong) },
  };
}

export interface SearchOptions {
  query: string;
  kinds?: PageKind[];
  limit: number;
  includeDeprecated: boolean;
  agingAfterDays: number;
  staleAfterDays: number;
  /**
   * One-hop graph expansion (see `docs/proposal-graph-maintenance.md`, R7).
   * Absent means off; the router's coverage verdict is computed from `hits`
   * only, so a neighbor can never make the wiki look more covered than it is.
   */
  expand?: { limit: number; graph: GraphOptions };
}

/** A page reached through an edge instead of through the query. */
export interface RelatedHit {
  id: string;
  kind: PageKind;
  title: string;
  status: WikiPage['status'];
  /** Relevance to the query; 0 when the neighbor matches nothing of it. */
  score: number;
  snippet: string;
  /** Which hit(s) this page is one edge away from. */
  via: string[];
  /** Relation label of the first connecting edge, when labelled. */
  relation?: string;
}

export interface SearchResult {
  hits: SearchHit[];
  /** Graph neighbors of the hits, when expansion was asked for. Never counted as coverage. */
  related: RelatedHit[];
  scanned: number;
  failures: ParseFailure[];
}

/** Corpus cache per store instance, invalidated by `store.version`. */
const corpusCache = new WeakMap<WikiStore, CachedCorpus>();

/** How many hits the expansion walks out from — the frontier, not the corpus. */
const EXPANSION_FRONTIER = 8;

/**
 * One-hop neighbors of the hits, ranked by what relevance they have to the
 * query. Deterministic, and reported separately from the hits precisely because
 * "connected to an answer" is not "an answer".
 */
export function expandNeighbors(pages: readonly WikiPage[], hits: readonly SearchHit[], options: { query: string; qTokens: string[]; limit: number; graph: GraphOptions; agingAfterDays: number; staleAfterDays: number }): RelatedHit[] {
  if (options.limit <= 0 || hits.length === 0) return [];
  const graph = WikiGraph.fromPages(pages, options.graph);
  const direct = new Set(hits.map((hit) => hit.id));
  const reached = new Map<string, { via: string[]; relation?: string }>();
  for (const hit of hits.slice(0, EXPANSION_FRONTIER)) {
    for (const edge of [...graph.outgoing(hit.id, KNOWLEDGE_EDGE_KINDS), ...graph.incoming(hit.id, KNOWLEDGE_EDGE_KINDS)]) {
      const other = edge.to === hit.id ? edge.from : edge.to;
      if (direct.has(other)) continue;
      const seen = reached.get(other);
      if (seen === undefined) {
        const entry: { via: string[]; relation?: string } = { via: [hit.id] };
        if (edge.relation !== undefined) entry.relation = edge.relation;
        reached.set(other, entry);
      } else if (!seen.via.includes(hit.id)) {
        seen.via.push(hit.id);
      }
    }
  }
  const out: RelatedHit[] = [];
  for (const [id, reach] of reached) {
    const page = graph.get(id);
    if (page === undefined || page.kind === 'source' || page.status !== 'active') continue;
    const scored = scorePage(page, options.query, options.qTokens, options.agingAfterDays, options.staleAfterDays);
    const hit: RelatedHit = {
      id,
      kind: page.kind,
      title: page.title,
      status: page.status,
      score: scored?.score ?? 0,
      snippet: scored?.snippet ?? page.body.replace(/\s+/g, ' ').trim().slice(0, 160),
      via: reach.via.sort(),
    };
    if (reach.relation !== undefined) hit.relation = reach.relation;
    out.push(hit);
  }
  out.sort((a, b) => b.score - a.score || b.via.length - a.via.length || a.id.localeCompare(b.id));
  return out.slice(0, options.limit);
}

/** Run a ranked search over the wiki. */
export async function searchWiki(store: WikiStore, options: SearchOptions): Promise<SearchResult> {
  const kinds = options.kinds ?? ['concept', 'entity'];
  let cached = corpusCache.get(store);
  if (cached === undefined || cached.version !== store.version) {
    cached = (await store.listPages(['concept', 'entity', 'source'])) as CachedCorpus;
    corpusCache.set(store, cached);
  }
  const qTokens = queryTokens(options.query);
  if (qTokens.length === 0) return { hits: [], related: [], scanned: cached.pages.length, failures: cached.failures };

  const hits: SearchHit[] = [];
  for (const page of cached.pages) {
    if (!kinds.includes(page.kind)) continue;
    if (!options.includeDeprecated && page.status === 'deprecated') continue;
    const scored = scorePage(page, options.query, qTokens, options.agingAfterDays, options.staleAfterDays);
    if (scored === undefined) continue;
    hits.push({
      id: page.id,
      kind: page.kind,
      title: page.title,
      status: page.status,
      score: scored.score,
      match: scored.match,
      freshness: scored.freshness,
      snippet: scored.snippet,
      updated: page.updated,
    });
  }
  hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  // Cost control, decided where the hits still are: a `none` verdict says in
  // so many words that nothing here is worth reading, and handing over eight
  // page records anyway cost ~1411 of a 1519-token payload that was pure
  // waste. The caller's `limit` (config.searchLimit) is untouched — this only
  // caps what an empty-of-signal result actually ships.
  const coverage = coverageVerdict(hits, options.query);
  const top = hits.slice(0, effectiveHitLimit(options.limit, coverage));
  const related =
    options.expand === undefined
      ? []
      : expandNeighbors(cached.pages, top, {
          query: options.query,
          qTokens,
          limit: options.expand.limit,
          graph: options.expand.graph,
          agingAfterDays: options.agingAfterDays,
          staleAfterDays: options.staleAfterDays,
        });
  return { hits: top, related, scanned: cached.pages.length, failures: cached.failures };
}
