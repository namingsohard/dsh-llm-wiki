import { defineTool } from '@deepseek-ai/dsh-tools';
import type { MutationOp, WikiPage } from '../types.js';
import type { WikiConfig } from '../config.js';
import type { AcquisitionJournal } from '../capture/journal.js';
import type { WikiStore } from '../storage/markdown-store.js';
import type { StageInput, StagedEntry } from '../storage/staging.js';
import type { AppendOp } from '../mutation/mutator.js';
import { evaluateAdmission } from '../mutation/admission.js';
import { assertPageId, isValidPageId, slugifyTitle, sourceId } from '../storage/id-slug.js';
import { renderOpPitch, renderSourcePitch } from '../mutation/pitch.js';
import type { ApprovalOutcome, ToolsHost } from './wiki-tools.js';

/**
 * `wiki_capture`: the cheap capture call.
 *
 * Why it exists. The recorded sessions show the same failure over and over: the
 * model searches the wiki, gets `coverage: none`, goes to the web, and writes
 * nothing back. The step that was missing was never the *intention* — it was a
 * call the model was willing to make. v0.4's cheapest capture was
 * `wiki_mutate create`: seven required fields including four self-graded
 * admission scores, ~1.4 KB of arguments, and an honest `{2,1,2,1}` was refused
 * by the Admission Controller anyway. This tool collapses the whole write into
 * two required fields — a subject and a gist — and derives the rest from the
 * evidence that is already in the arguments:
 *
 * - the source card (id, title, retrieval time) from `url` / `source_title`;
 * - the page body from a fixed template (Summary / Details / Sources);
 * - the four admission scores from the evidence, when
 *   `wiki.captureAdmission` is `implicit` (the default);
 * - the page id from `subject` (or the caller's `page_id`, which appends
 *   instead of creating).
 *
 * Everything is deterministic: no model call on the write path, per the
 * plugin's oldest red line. The write gate is unchanged — `capturePolicy`
 * picks `staging` (default), `inline` (ask now) or `off` — and the receipt is
 * kept under 220 bytes because a capture that costs its own explanation will
 * not be made twice.
 *
 * @module dsh-llm-wiki/tools/wiki-capture
 */

/** The write path this tool drives, supplied by the tool layer that registers it. */
export interface CaptureServices {
  readonly store: WikiStore;
  readonly config: WikiConfig;
  /** The acquisition journal; absent when `wiki.journal` is off. Never assumed. */
  readonly journal: AcquisitionJournal | undefined;
  /** Ask the harness once; `allowed-once` is the only grant. */
  ask(toolName: string, reason: string, exec: unknown): Promise<ApprovalOutcome>;
  /**
   * Park one proposal. The queue is the validating one (it refuses a payload
   * that could not be applied); this call may throw, and the message is what
   * the caller sees.
   */
  stage(input: StageInput): Promise<StagedEntry>;
  /** Write a source card to the live Source Layer, deduplicating on id and URL. */
  saveSource(payload: { title: string; obtained: string; url?: string }): Promise<{ id: string; deduplicated: boolean; note: string }>;
  /** The pending source card already holding this URL, if one is waiting. */
  stagedCard(url: string): Promise<string | undefined>;
  /**
   * The pending *page* proposal for this id, if one is waiting. A page that is
   * not live yet still has material behind it: a second capture on the same
   * subject extends that proposal instead of overwriting it (the queue keys on
   * the page id, so a bare `put()` would replace the first gist).
   */
  stagedPage(pageId: string): Promise<{ title?: string; body?: string; tags: string[]; sources: string[] } | undefined>;
  /** Apply one operation to the live wiki. */
  apply(op: MutationOp): Promise<{ applied: boolean; detail: string }>;
  /** Recompute the runtime-context counters. Never throws. */
  refresh(): Promise<void>;
  /** Everything now waiting in `staging/`. */
  pending(): Promise<number>;
  /** Why a gated write did not land (the existing wording). */
  approvalNote(outcome: ApprovalOutcome): string;
}

/** The whole answer: deliberately five fields and no prose. */
export interface CaptureReceipt {
  captured: { kind: 'source' | 'page'; id: string }[];
  pending_total: number;
  live: boolean;
  visible_to_search: boolean;
  note: string;
}

/** Render the receipt as one compact line (pretty-printing would double it). */
function receiptText(value: unknown): { type: 'text'; text: string }[] {
  return [{ type: 'text', text: JSON.stringify(value) }];
}

/** `(none)` marks an empty template section, so the shape stays legible. */
const NONE = '(none)';

/**
 * Admission scores derived from the evidence, not asked of the model.
 *
 * The point of `implicit` admission is that a capture is already an explicit,
 * user-gated proposal: in `stage` mode a human reads the pitch before anything
 * lands, and in `inline` mode they are asked at call time. Making the model
 * grade its own material on four axes before that gate added cost and, in the
 * recorded sessions, produced refused averages. So the scores are the evidence:
 * material with a URL and a real gist is reusable, stable, novel enough to be
 * worth a page, and a summary rather than a log.
 *
 * `{2,2,2,2}` clears the default gate (average 1.75, floor 1). A gist with no
 * source behind it drops one dimension to the floor: still admissible by
 * default, no longer automatically so if the user raises the thresholds.
 */
function implicitScores(url: string | undefined, gist: string): { reusability: number; stability: number; novelty: number; abstraction: number } {
  const solid = url !== undefined && gist.trim().length >= 12;
  return solid
    ? { reusability: 2, stability: 2, novelty: 2, abstraction: 2 }
    : { reusability: 2, stability: 2, novelty: 2, abstraction: 1 };
}

/** One markdown link line for the Sources section, or `(none)`. */
function sourceLine(url: string | undefined, title: string, cardId: string | undefined): string {
  if (url === undefined) return NONE;
  const label = title.replaceAll(/[[\]]/g, '\\$&');
  return `- [${label}](${url})${cardId !== undefined ? ` — source card \`${cardId}\`` : ''}`;
}

/** The body a fresh capture writes: fixed template, empty sections say `(none)`. */
export function captureBody(input: { gist: string; url?: string; sourceTitle: string; cardId?: string; details?: string }): string {
  const details = input.details !== undefined && input.details.trim().length > 0 ? input.details.trim() : NONE;
  return [
    '## Summary',
    '',
    input.gist.trim(),
    '',
    '## Details',
    '',
    details,
    '',
    '## Sources',
    '',
    sourceLine(input.url, input.sourceTitle, input.cardId),
    '',
  ].join('\n');
}

/**
 * The block an appended capture adds to an existing page.
 *
 * A bullet, because it lands where `appendBlock` in the mutation engine puts it:
 * at the end of the body, after the existing sections, one line per capture. The
 * earlier design inserted inside `## Summary`; that needs re-reading and
 * re-serialising a page the model may have edited, and a bullet under the last
 * section is unambiguous about being new. Nothing already written is replaced.
 */
export function captureAppend(input: { gist: string; url?: string; sourceTitle: string }): string {
  const gist = input.gist.trim().replace(/\s*\n\s*/g, ' ');
  return input.url === undefined ? `- ${gist}` : `- ${gist} — [${input.sourceTitle.replaceAll(/[[\]]/g, '\\$&')}](${input.url})`;
}

/** Raised (and caught in the tool body) when the request itself is unusable. */
class CaptureRefused extends Error {}

function requireText(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) throw new CaptureRefused(`${field} must be a non-empty string`);
  return raw.trim();
}

/**
 * Register `wiki_capture`. Called from `registerWikiTools`, which is the single
 * place tools are registered and the only owner of the write-path closures.
 */
export function registerWikiCapture(ctx: ToolsHost, services: CaptureServices): void {
  const { store, config, journal } = services;

  /** A live or pending card for this URL, so the same link never makes two cards. */
  async function findCard(url: string): Promise<{ id: string; live: boolean } | undefined> {
    const { pages } = await store.listPages(['source']);
    const twin = pages.find((page) => page.url === url);
    if (twin !== undefined) return { id: twin.id, live: true };
    // A proposal is not live, but it is queued: capturing the same link twice
    // before review must fill one card, not two.
    const pendingId = await services.stagedCard(url);
    return pendingId === undefined ? undefined : { id: pendingId, live: false };
  }

  /** Mark the journal records this capture just filed. Best-effort by design. */
  async function markJournalUsed(subject: string, url: string | undefined): Promise<void> {
    if (journal === undefined) return;
    try {
      await journal.markUsed({ ...(url !== undefined ? { url } : {}), subject });
    } catch (error) {
      ctx.logger?.warn?.('dsh-llm-wiki: journal markUsed failed: %s', error instanceof Error ? error.message : String(error));
    }
  }

  ctx.tools.register(
    defineTool({
      name: 'wiki_capture',
      description:
        'The cheap way to write what you just learned into the wiki: one call, two required fields. Give the subject and a gist (plus the url you used) and this fills in the rest — source card, page body (Summary/Details/Sources), sources: link, admission verdict, page id — so no scores, no full body, no second call. With page_id (or a subject that already has a page) the gist is appended to that page instead of creating one; the same url never makes a second card. Write gate: wiki.capturePolicy "stage" (default) parks it in staging/ for the user to approve with wiki_review, "inline" asks now, "off" refuses. The receipt says whether it is live and whether wiki_search can see it yet.',
      parameters: {
        subject: { type: 'string', required: true, description: 'What the page is about, in the words a later search would use ("Tsukatsuki Rio", "调月莉音"). Becomes the title and derives the page id.' },
        gist: { type: 'string', required: true, description: 'The knowledge itself, 1-3 sentences. Becomes the page Summary — do not send the full page.' },
        url: { type: 'string', description: 'The link you actually used. Becomes a source card and is cited in the page sources.' },
        source_title: { type: 'string', description: 'Title of that material. Defaults to the subject.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags. Aliases are welcome here — another script or romanization of the subject, the name a later search will type.' },
        page_id: { type: 'string', description: 'Append to this existing page instead of creating one (the id wiki_search returned).' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            captured: {
              type: 'array',
              required: true,
              description: 'What this call produced: the source card and/or the page id, in that order.',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  kind: { type: 'string', required: true, description: 'source | page.' },
                  id: { type: 'string', required: true },
                },
              },
            },
            pending_total: { type: 'integer', required: true, description: 'Entries now waiting in staging/ (always 0 once nothing is gated).' },
            live: { type: 'boolean', required: true, description: 'True only when the write landed in the live wiki during this call.' },
            visible_to_search: { type: 'boolean', required: true, description: 'True when wiki_search can see this material now — as knowledge when live, as coverage "staged" while it waits.' },
            note: { type: 'string', required: true, description: 'What happens next in one line.' },
          },
        },
        render: (_args, value) => receiptText(value),
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        await store.ensureInit();
        exec.signal?.throwIfAborted();

        const refuse = async (note: string): Promise<CaptureReceipt> => ({
          captured: [],
          pending_total: await services.pending().catch(() => 0),
          live: false,
          visible_to_search: false,
          note,
        });

        if (config.capturePolicy === 'off') {
          return await refuse('wiki.capturePolicy is "off": the write gate is closed, nothing was captured — answer the user without filing this');
        }

        try {
          const subject = requireText(args.subject, 'subject');
          const gist = requireText(args.gist, 'gist');
          const url = typeof args.url === 'string' && args.url.trim().length > 0 ? args.url.trim() : undefined;
          const sourceTitle = typeof args.source_title === 'string' && args.source_title.trim().length > 0 ? args.source_title.trim() : subject;
          const tags = (args.tags ?? []).map((tag) => tag.trim()).filter((tag) => tag.length > 0);
          const obtainedDate = new Date();
          const obtained = obtainedDate.toISOString();

          // Which page, and is it a new one? `page_id` is the model's answer; the
          // subject slug is what a later wiki_search will look for, so both agree.
          const pageId = args.page_id !== undefined && args.page_id.trim().length > 0 ? args.page_id.trim() : slugifyTitle(subject);
          if (!isValidPageId(pageId)) {
            throw new CaptureRefused(`page id ${JSON.stringify(pageId)} is not a valid wiki id (lowercase letters, digits, ".", "_", "-"); pass page_id from wiki_search, or a subject that slugifies`);
          }
          assertPageId(pageId);
          // `src-` is the Source Layer's namespace: a card and a page must never
          // share an id, or a link to one silently resolves to the other.
          if (pageId.startsWith('src-')) {
            throw new CaptureRefused(`"${pageId}" is a source card id, not a knowledge page; capture the knowledge under a concept/entity id (the card is cited in sources automatically)`);
          }
          const existing: WikiPage | undefined = await store.read(pageId);
          if (existing !== undefined && existing.kind === 'source') {
            throw new CaptureRefused(`"${pageId}" is a source card, not a knowledge page; capture the knowledge under a concept/entity id and cite the card in sources`);
          }
          if (existing !== undefined && existing.status !== 'active') {
            throw new CaptureRefused(`"${pageId}" is ${existing.status}; capture onto the page that replaced it instead of appending to a stub`);
          }
          const appending = existing !== undefined;
          // Not live, but possibly already waiting in staging/: extend that
          // proposal instead of replacing it, or the material the first call
          // gathered disappears the moment the model captures the same subject
          // twice (the queue keys its files by page id).
          const stagedBefore = appending ? undefined : await services.stagedPage(pageId);
          const extending = stagedBefore !== undefined;

          // `scored` keeps v0.4's contract for creates — the four self-graded scores
          // are the model's job, so this tool points back at wiki_mutate. An append
          // needs no admission, so it stays available in both modes.
          if (!appending && config.captureAdmission === 'scored') {
            return await refuse('wiki.captureAdmission is "scored": creating a page still needs your four scores, so use wiki_mutate create — or switch to "implicit" to capture in one call');
          }

          // The source card: reuse the live card for this URL, or plan a new one.
          let cardId: string | undefined;
          let cardPlan: { title: string; obtained: string; url?: string } | undefined;
          let cardLive = false;
          if (url !== undefined) {
            const twin = await findCard(url);
            if (twin !== undefined) {
              cardId = twin.id;
              cardLive = twin.live;
            } else {
              cardId = sourceId(url, sourceTitle, obtainedDate);
              cardPlan = { title: sourceTitle, obtained, url };
            }
          }

          // Tags and source edges accumulate when a proposal is extended; a plain
          // create starts from what this call knew.
          const pageTags = [...new Set([...tags, ...(stagedBefore?.tags ?? [])])];
          const pageSources = [
            ...new Set([...(cardId !== undefined ? [cardId] : []), ...(stagedBefore?.sources ?? [])]),
          ];

          const op: AppendOp = appending
            ? {
              op: 'update',
              id: pageId,
              // Append, never replace: a page edited between staging and promotion
              // must keep those edits (see `AppendOp` in the mutation engine).
              append: true,
              body: captureAppend({ gist, ...(url !== undefined ? { url } : {}), sourceTitle }),
              ...(pageTags.length > 0 ? { tags: pageTags } : {}),
              ...(cardId !== undefined ? { sources: [cardId] } : {}),
            }
            : {
              op: 'create',
              kind: 'concept',
              id: pageId,
              title: subject,
              // Extending a pending proposal keeps its body: the first call's gist
              // is already material the user is being asked to approve.
              body: stagedBefore?.body !== undefined && stagedBefore.body.trim().length > 0
                ? `${stagedBefore.body.trimEnd()}\n\n${captureAppend({ gist, ...(url !== undefined ? { url } : {}), sourceTitle })}`
                : captureBody({ gist, ...(url !== undefined ? { url } : {}), sourceTitle, ...(cardId !== undefined ? { cardId } : {}) }),
              ...(pageTags.length > 0 ? { tags: pageTags } : {}),
              ...(pageSources.length > 0 ? { sources: pageSources } : {}),
              admission: implicitScores(url, gist),
            };

          // The Admission Controller still decides; a capture does not get to skip it.
          let admission: StagedEntry['admission'];
          if (op.op === 'create') {
            const verdict = evaluateAdmission(op.admission!, config);
            if (!verdict.accept) {
              return await refuse(`admission rejected this capture (${verdict.reasons.join('; ')}); nothing was staged — capture again with a url and a fuller gist`);
            }
            admission = { average: verdict.average, minimum: verdict.minimum, accept: verdict.accept };
          }

          const pitch = renderOpPitch(op);
          const reason = `captured via wiki_capture: ${gist.replace(/\s+/g, ' ').slice(0, 160)}`;

          // Two knobs, one gate. `approval` says whether a gate exists at all;
          // `capturePolicy` says what this tool does when one does. With
          // `approval: "off"` nothing is gated (every other tool writes straight
          // through), so "stage" has nothing to wait for and must write live —
          // otherwise this tool would be the one place a gate-less wiki still
          // parks proposals nobody will ever review.
          const mode: 'live' | 'ask' | 'stage' = config.approval === 'off' ? 'live' : config.capturePolicy === 'inline' ? 'ask' : 'stage';

          if (mode !== 'stage') {
            if (mode === 'ask') {
              const outcome = await services.ask('wiki_capture', pitch, exec);
              if (outcome !== 'allowed-once') {
                return await refuse(services.approvalNote(outcome));
              }
            }
            if (cardPlan !== undefined) await services.saveSource(cardPlan);
            const live = await services.apply(op);
            if (!live.applied) return await refuse(`the live write did not land: ${live.detail}`);
            await markJournalUsed(subject, url);
            await services.refresh();
            return {
              captured: [...(cardId !== undefined ? [{ kind: 'source' as const, id: cardId }] : []), { kind: 'page' as const, id: pageId }],
              pending_total: await services.pending(),
              live: true,
              visible_to_search: true,
              note: appending ? 'appended to the live page' : 'written to the live wiki',
            };
          }

          // Default policy: one proposal, parked. `put` refuses anything that could
          // not be applied later, so a body-less or unadmittable page never reaches
          // a human in the first place.
          if (cardPlan !== undefined) {
            await services.stage({
              kind: 'source',
              type: 'source',
              payload: cardPlan,
              pitch: renderSourcePitch(cardPlan.title, cardPlan.url),
              reason,
            });
          }
          await services.stage({
            kind: op.kind ?? 'concept',
            type: 'mutation',
            payload: op,
            pitch,
            reason,
            scores: op.admission !== undefined ? { ...op.admission } : undefined,
            admission,
          });
          await markJournalUsed(subject, url);
          await services.refresh();
          const pending = await services.pending();
          return {
            captured: [...(cardId !== undefined ? [{ kind: 'source' as const, id: cardId }] : []), { kind: 'page' as const, id: pageId }],
            pending_total: pending,
            live: false,
            // Staged material is reachable — as coverage "staged", never as knowledge —
            // only when wiki.searchStaged is on; otherwise it is invisible until review.
            visible_to_search: config.searchStaged,
            note: `staged: the user must approve it with wiki_review${extending ? ' · appended to the pending proposal' : ''}${cardLive ? ' · existing card reused' : ''}`,
          };
        } catch (error) {
          if (error instanceof CaptureRefused) return await refuse(error.message);
          throw error;
        }
      },
      presentCall: (args) => ({ card: 'generic', title: `Capture: ${args.subject}`, kind: 'edit' }),
    }),
  );
}
