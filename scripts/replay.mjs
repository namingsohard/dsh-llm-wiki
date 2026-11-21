/**
 * Replay recorded DSH sessions through the capture-debt tracker.
 *
 * Why. The 0.5 rewrite moved the reminder trigger from "a wiki tool ran" to
 * "this turn owes the wiki a capture". That is a claim about behaviour, so it
 * gets measured against the same corpus the audit used, not asserted.
 *
 * Two numbers matter:
 *   - `old rule would skip` — debt-bearing turns the v0.4 rule would have said
 *     nothing about, because they did search the wiki first. The audit found
 *     every one of those turns silent: exactly the failure users reported.
 *   - `silent debt turns` — the same count under the new rule. It must be 0
 *     (run with `--latch 0` to take the refusal latch out of the picture).
 *
 * The decision logic lives in `src/capture/replay-core.ts` and the tracker in
 * `src/capture/debt.ts`; this script only reads sessions and prints. It loads the
 * *built* modules, so it also proves the shipped artifact behaves like the
 * source. Run `pnpm build` first.
 *
 * Usage:
 *   node scripts/replay.mjs [--sessions <dir>] [--session <dir-or-file>]
 *        [--limit N] [--latch N] [--verbose] [--json] [--assert] [--hook]
 *
 * `--hook` swaps the driver: instead of feeding the tracker directly it runs the
 * real nudge (`createCaptureNudge`) through the same harness ordering, so the
 * numbers also prove the notices actually leave through the seams. Both drivers
 * share `simulateTimeline`/`simulateThroughHook` in `replay-core`, so the two
 * reports cannot drift.
 */
import { pathToFileURL } from 'node:url';
import { listSessionDirs, readSessionRecords, buildTimeline } from './session-read.mjs';
import {
  simulateTimeline,
  simulateThroughHook,
  fold,
  emptyTotals,
} from '../lib/capture/replay-core.js';

async function main() {
  const argv = process.argv.slice(2);
  const opt = (name, dflt) => {
    const at = argv.indexOf('--' + name);
    return at === -1 ? dflt : argv[at + 1];
  };
  const flag = (name) => argv.includes('--' + name);
  const explicitSession = opt('session', undefined);
  const root = opt('sessions', `${process.env.DSH_HOME ?? `${process.env.USERPROFILE}\\.dsh`}\\sessions`);
  const latch = Number(opt('latch', 2));
  const limit = Number(opt('limit', 0));

  let createDebtTracker;
  let createCaptureNudge;
  try {
    ({ createDebtTracker } = await import('../lib/capture/debt.js'));
    if (flag('hook')) ({ createCaptureNudge } = await import('../lib/hooks/wiki-nudge.js'));
  } catch (error) {
    console.error(`replay: cannot load the built modules (${error instanceof Error ? error.message : String(error)}).`);
    console.error('replay: run `pnpm build` (or `node node_modules/typescript/lib/tsc.js -p tsconfig.build.json`) first.');
    process.exit(2);
  }

  const dirs = explicitSession === undefined ? listSessionDirs(root) : [explicitSession];
  if (dirs.length === 0) {
    console.error(`replay: no sessions under ${root}`);
    process.exit(2);
  }

  const totals = emptyTotals();
  const rows = [];
  let scanned = 0;
  for (const dir of dirs) {
    if (limit > 0 && scanned >= limit) break;
    let records;
    try {
      ({ records } = readSessionRecords(dir));
    } catch {
      continue; // unreadable or empty session: not evidence either way
    }
    scanned += 1;
    const timeline = buildTimeline(records);
    if (timeline.length === 0) continue;
    const tracker = createDebtTracker({ refusalLatch: latch });
    const turns = flag('hook')
      ? simulateThroughHook(
        timeline,
        createCaptureNudge({
          config: { nudge: 'debt', nudgeInline: true, nudgeSubagents: true, refusalLatch: latch, debug: false },
          logger: { info() {}, warn() {} },
        }),
      )
      : simulateTimeline(timeline, tracker);
    fold(totals, turns);
    totals.sessions += 1;
    rows.push({
      id: dir.split(/[\\/]/).pop() ?? dir,
      turns: turns.length,
      material: turns.filter((turn) => turn.hasMaterial).length,
      debt: turns.filter((turn) => turn.owedAny && !turn.wrote).length,
      wrote: turns.filter((turn) => turn.wrote).length,
      inline: turns.reduce((sum, turn) => sum + turn.inline, 0),
      full: turns.reduce((sum, turn) => sum + turn.full, 0),
      silent: turns.filter((turn) => turn.owedAny && !turn.wrote && turn.notices === 0).length,
    });
  }

  if (flag('json')) {
    console.log(JSON.stringify({ totals, rows }, null, 2));
  } else {
    if (flag('verbose')) {
      for (const row of rows.filter((entry) => entry.material > 0)) {
        console.log(`${row.id}  turns=${row.turns} material=${row.material} debt=${row.debt} wrote=${row.wrote} inline=${row.inline} full=${row.full} silent=${row.silent}`);
      }
    }
    console.log('');
    console.log(`driver                ${flag('hook') ? 'real hook (post-execute + pre-step)' : 'debt tracker (rule only)'}`);
    console.log(`sessions scanned      ${totals.sessions} (of ${scanned})`);
    console.log(`turns                 ${totals.turns}`);
    console.log(`turns with material   ${totals.materialTurns}`);
    console.log(`capture debt turns    ${totals.debtTurns}`);
    console.log(`turns that wrote      ${totals.wroteTurns}`);
    console.log(`inline notices        ${totals.inline}`);
    console.log(`full reminders        ${totals.full}`);
    console.log(`silent debt turns     ${totals.silentDebt}   (new rule; must be 0 with --latch 0)`);
    console.log(`old rule would skip   ${totals.oldSilentDebt} of ${totals.debtTurns} debt turns (${totals.oldFired} turns fired at all)`);
    if (latch > 0) console.log(`refusal latch         ${latch} (silent turns may be latched)`);
  }

  if (flag('assert') && totals.silentDebt > 0 && latch === 0) {
    console.error(`replay: ${totals.silentDebt} turn(s) created capture debt without any reminder`);
    process.exit(1);
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
