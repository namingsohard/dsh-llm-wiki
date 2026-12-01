import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { satisfies } from 'semver';
import { describe, expect, it } from 'vitest';
import { COMPOSED_AGAINST_HOST } from '../src/host-compat.js';
import { NUDGE_SOURCE_KIND } from '../src/hooks/wiki-nudge.js';

/**
 * The host-compatibility contract.
 *
 * `dsh-app-boot` alone decides whether this bundle loads. From 0.2.1-rc.1 an own
 * `engines.dsh` range settles that decision by itself — `peerDependencies` are
 * then read by nobody but the installer — and the check is
 * `semver.satisfies(hostVersion, range, { includePrerelease: true })`. One miss
 * and the bundle is skipped with "Plugin dsh-llm-wiki@… is incompatible with
 * dsh …: requirements {…}" in the host log and the plugin row disabled, with
 * nothing else to explain why the tools never appeared. `package.json` is
 * load-bearing, not documentation.
 *
 * The claim is one range now, not a per-release roll call: `HOST_RANGE` says
 * "this host and everything after it", which is the bet that makes a new
 * harness release cost nothing by default. `.compat/check.mjs` is the other half
 * of that bet — it fetches a host artifact, runs the gate the host actually
 * shipped (sliced out of its bundle) against this manifest, and checks every
 * seam this plugin reads. The range stands until that says otherwise; editing
 * `HOST_RANGE` is a policy change, and this file is where it has to be argued.
 */

/**
 * The one range the manifest carries: a single lower bound on one exact version,
 * deliberately with no upper bound. Widening it past a host line that was never
 * checked is how a plugin ends up running on a host nobody composed against;
 * narrowing it is how the plugin skips on a host that was fine. Both are meant
 * to show up here as an edited constant plus a `.compat/check.mjs` run.
 */
const HOST_RANGE = '>=0.2.1-rc.2';

const EXACT_OPERAND = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
/** A bound that names no version: empty, or an `*` / `x` wildcard anywhere in it. */
const isUnbounded = (operand: string): boolean =>
  operand === '' || operand.split('.').some((part) => part === '*' || part === 'x' || part === 'X');
const TERM = /^(>=|<=|>|<|=|\^|~)?\s*(.*)$/;

/**
 * The host's own rule — `semver.satisfies(runtimeVersion, range, { includePrerelease: true })`
 * — for the range shapes this contract allows, with the two spellings the shipped
 * `unmetRequirements` treats as never matching: a blank range, and a `workspace:`
 * range, a package-manager spelling the gate only honours in `peerDependencies`.
 *
 * Three ways a range can go wrong, told apart on purpose:
 *
 * - a wildcard operand (`>=x`, `*`) makes the host load this plugin on **every**
 *   host there is: fail open, so it throws rather than returns anything;
 * - a caret, a tilde, or an `||` list is legal but its real extent is a product of
 *   semver's desugaring (`^0.2.1-rc.2` means `>=0.2.1-rc.2 <0.3.0-0`, while a
 *   hand-written `<0.3.0` lets every 0.3.0 prerelease in) — this helper refuses to
 *   guess it, and the pinned constant is what keeps it out of the manifest;
 * - something semver cannot parse at all (`not-a-range`) simply never matches:
 *   the host skips the plugin, which is fail-closed and honest.
 */
function admits(range: string, version: string): boolean {
  const trimmed = range.trim();
  if (trimmed === '' || /^workspace:[-*^~]/.test(trimmed)) return false;
  for (const term of trimmed.split(/\s+/)) {
    const [operator = '', operand = ''] = TERM.exec(term)?.slice(1) ?? [];
    if (isUnbounded(operand)) {
      throw new Error(`range ${JSON.stringify(range)} is unbounded: ${JSON.stringify(term)} claims hosts nobody has measured`);
    }
    if (operator === '^' || operator === '~' || trimmed.includes('||')) {
      throw new Error(`range ${JSON.stringify(range)} leans on semver desugaring, which this helper will not re-implement`);
    }
    if (!EXACT_OPERAND.test(operand)) return false;
  }
  return satisfies(version, trimmed, { includePrerelease: true });
}

/**
 * Host releases this plugin has actually been composed against, oldest first —
 * every `@deepseek-ai/dsh-*` package is versioned with the harness, so one list
 * covers the whole train. This is *evidence*, not the gate: the entries below
 * `HOST_RANGE`'s floor stay here as the record of what was measured, and the
 * suite asserts that they are now outside the claim on purpose.
 */
export const MEASURED_HOSTS: readonly string[] = [
  '0.1.5-rc.1',
  '0.1.5-rc.2',
  '0.1.5-rc.3',
  '0.1.6-alpha.1',
  '0.1.6-alpha.2',
  '0.1.7-alpha.1',
  '0.1.7-alpha.2',
  '0.1.7-rc.1',
  '0.1.7-rc.2',
  '0.2.0-rc.1',
  '0.2.0-rc.2',
  '0.2.1-alpha.1',
  '0.2.1-rc.1',
  '0.2.1-rc.2',
  // Measured 2026-11-22 by `pnpm compat 0.2.2-rc.5`: admitted by the range, LOADABLE
  // to the gate 0.2.2 itself ships (byte-identical to 0.2.1-rc.2's), and 32/32 seams
  // this plugin reads still identical. Nothing to do on the manifest side.
  '0.2.2-rc.5',
  // Measured 2026-12-xx on the installed Desktop host: the range still admits it and
  // the plugin still loads, but `connection.requestRejection` is gone — admission
  // moved to `WebRoute.auth` plus the Peer handed to every route handler. v0.5.0
  // called the removed method unguarded, the route threw, and `dsh-host-webserver`
  // answers a throwing handler with a bare 400 (the pane's `http/400`). 0.5.1 proves
  // admission by either seam.
  '0.2.3-alpha.2',
];

/**
 * Hosts that shipped and were measured but no longer load, because `HOST_RANGE`
 * starts at the current line. Listing them here keeps "we dropped the old lines"
 * a recorded decision instead of a silent side effect of the floor; restoring
 * one means widening `HOST_RANGE` back to `>=` its version.
 */
const DROPPED_HOSTS: readonly string[] = MEASURED_HOSTS.filter((host) => !admits(HOST_RANGE, host));

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  name: string;
  version: string;
  main: string;
  files: string[];
  engines: Record<string, string>;
  dependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
  dsh: { bundle: { patch: string }; client: { platform: string; inject: string[] } };
  exports: Record<string, unknown>;
};

/** The peers the host gate inspects when no `engines.dsh` speaks: `@deepseek-ai/dsh` and `@deepseek-ai/dsh-*`. */
const gatedPeers = Object.entries(manifest.peerDependencies).filter(
  ([name]) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'),
);

describe('host compatibility contract', () => {
  it('declares the peers the host gate reads', () => {
    expect(gatedPeers.map(([name]) => name).sort()).toEqual([
      '@deepseek-ai/dsh-system-prompt',
      '@deepseek-ai/dsh-tools',
    ]);
  });

  it('carries the claim in one engines.dsh range', () => {
    // From 0.2.1-rc.1 this field decides alone and peerDependencies are ignored,
    // so there is exactly one thing to keep honest. Pinned as a string: a range
    // that merely "looks reasonable" (`>=x`, `*`) admits every host there is.
    expect(manifest.engines.dsh).toBe(HOST_RANGE);
    expect(manifest.engines.dsh).toMatch(/^(?:>=|>)\s*[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/);
  });

  it('keeps the activation breadcrumb on the floor of the claim', () => {
    // src/host-compat.ts logs one line when it is running on a release other than
    // this one. That breadcrumb is only worth reading if the release it names is
    // the release the range vouches for, so the two are not allowed to drift.
    expect(COMPOSED_AGAINST_HOST).toBe(HOST_RANGE.replace(/^>=\s*/, ''));
  });

  it('installs the same range it claims to the gate', () => {
    // The gate no longer reads peers, but the installer does — and a stale peer
    // list is exactly the second copy of the truth that used to demand a
    // re-audit on every harness release.
    for (const [name, range] of gatedPeers) {
      expect(range, `${name} must mirror engines.dsh`).toBe(manifest.engines.dsh);
    }
  });

  it('is loadable on every host measured at or above the floor', () => {
    for (const host of MEASURED_HOSTS) {
      if (DROPPED_HOSTS.includes(host)) continue;
      expect(admits(HOST_RANGE, host), `${HOST_RANGE} must admit ${host}`).toBe(true);
    }
  });

  it('left the older measured hosts behind on purpose', () => {
    expect(DROPPED_HOSTS).toEqual([
      '0.1.5-rc.1',
      '0.1.5-rc.2',
      '0.1.5-rc.3',
      '0.1.6-alpha.1',
      '0.1.6-alpha.2',
      '0.1.7-alpha.1',
      '0.1.7-alpha.2',
      '0.1.7-rc.1',
      '0.1.7-rc.2',
      '0.2.0-rc.1',
      '0.2.0-rc.2',
      '0.2.1-alpha.1',
      '0.2.1-rc.1',
    ]);
  });

  it('refuses hosts older than the floor', () => {
    for (const older of ['0.1.4-rc.1', '0.1.8-alpha.1', '0.2.0-alpha.1', '0.2.0-rc.2', '0.2.1-alpha.5', '0.2.1-rc.1']) {
      expect(admits(HOST_RANGE, older), `${HOST_RANGE} must NOT claim ${older}`).toBe(false);
    }
  });

  it('carries no upper bound, which is the whole point', () => {
    // Deliberate, and asserted so it stays a decision: a host newer than anything
    // measured here loads. That is what makes a harness release cost nothing, and
    // what makes `.compat/check.mjs` the thing that has to run when a line ships.
    for (const newer of ['0.2.1-rc.3', '0.2.1', '0.2.2-alpha.1', '0.2.2', '0.3.0-alpha.1', '0.3.0', '1.0.0']) {
      expect(admits(HOST_RANGE, newer), `${HOST_RANGE} admits ${newer}`).toBe(true);
    }
  });

  it('treats the shapes the host never matches as never matching', () => {
    for (const unusable of ['', '   ', 'workspace:^', 'workspace:*', 'not-a-range']) {
      for (const host of ['0.2.1-rc.2', '0.3.0']) {
        expect(admits(unusable, host), `${JSON.stringify(unusable)} must not claim ${host}`).toBe(false);
      }
    }
  });

  it('keeps the shipped range free of unbounded spellings', () => {
    for (const open of ['>=x', '*', '>=', '>=0.2.x']) {
      expect(() => admits(open, '0.9.9'), `${open} would load on every host`).toThrow(/unbounded/);
    }
    // Legal ranges whose real extent is a desugaring result, not a reading.
    for (const desugared of ['^0.2.1-rc.2', '~0.2.1', '>=0.2.1-rc.2 || >=0.3.0']) {
      expect(() => admits(desugared, '0.9.9'), `${desugared} needs the host's own semver`).toThrow(/desugaring/);
    }
    expect(admits('not-a-range', '0.9.9')).toBe(false);
  });

  it('ships one schemastery line, matching what the newest supported host carries', () => {
    // Two copies of Schemastery in one tree declare the same global interface
    // and break declaration emit. The 0.1.7 host chain pinned ~3.18.4 and the
    // 0.2.1-rc.2 chain carries 3.18.5, which this range admits without pulling
    // a second copy into a profile that already has the host's own.
    expect(manifest.dependencies['@deepseek-ai/schemastery']).toBe('^3.18.4');
  });
});

describe('loader contract', () => {
  it('points dsh.bundle.patch at a real patch file', () => {
    expect(manifest.dsh.bundle.patch).toBe('./cordis.patch.yml');
    expect(existsSync(join(root, 'cordis.patch.yml'))).toBe(true);
  });

  it('declares the web client half the way dsh-client-modules reads it', () => {
    expect(manifest.dsh.client.platform).toBe('web');
    // Services the client plugin injects must exist on the host, or the client
    // composition fails at activation — these two are the sidebar seats.
    expect(manifest.dsh.client.inject).toEqual([
      '@deepseek-ai/dsh-client-ui-sidebar-right',
      '@deepseek-ai/dsh-client-ui-session',
    ]);
    expect(manifest.exports['./client']).toBe('./lib/client.js');
  });

  it('exposes the built entry DSH loads', () => {
    expect(manifest.main).toBe('./lib/index.js');
    expect(manifest.files).toContain('lib');
  });
});

describe('session message attribution', () => {
  it('uses a producer-owned source kind (session format v4, dsh 0.1.7+)', () => {
    expect(NUDGE_SOURCE_KIND).toBe('plugin:dsh-llm-wiki');
    expect(NUDGE_SOURCE_KIND).not.toBe('plugin');
  });

  it('leaves no retired `{ kind: \'plugin\' }` wrapper in the shipped code', () => {
    // v3→v4 migration rewrites the wrapper; writing it on a v4 host is a hard
    // rejection on the session append path. Comments are stripped first — the
    // docs are allowed to name the retired spelling they are warning about.
    const stripComments = (text: string): string => text.replaceAll(/\/\*[\s\S]*?\*\//g, '').replaceAll(/\/\/[^\n]*/g, '');
    for (const file of ['src/hooks/wiki-nudge.ts', 'client/wiki-client.js']) {
      expect(stripComments(readFileSync(join(root, file), 'utf8'))).not.toMatch(/kind:\s*'plugin'/);
    }
  });
});

/** One row of the audit's seam table: a label, the host package, and the pinned declaration. */
type SeamRow = readonly [label: string, pkg: string, pattern: RegExp];

/** The audit tables, read from the script itself so the two cannot disagree. */
async function seamTables(): Promise<{ SEAMS: SeamRow[]; ABSENCES: SeamRow[]; OBSERVATIONS: SeamRow[]; FETCHED: string }> {
  const url = new URL('../scripts/compat/seams.mjs', import.meta.url).href;
  const module = (await import(url)) as { SEAMS: SeamRow[]; ABSENCES: SeamRow[]; OBSERVATIONS: SeamRow[] };
  return { ...module, FETCHED: readFileSync(join(root, 'scripts', 'compat', 'fetch.mjs'), 'utf8') };
}

/**
 * The web-tool seam, which is the one the nudge hangs off.
 *
 * `src/hooks/wiki-nudge.ts` decides what to say from `tools/result` of a `web_search`
 * or `web_fetch` call: it needs the tool names, the argument object it quotes back to
 * the model, and — the part a text comparison cannot express — the absence of
 * `concludesTurn`. A web tool that ended the turn would make the nudge unreachable,
 * and nothing in the plugin would look broken.
 *
 * These assertions are cheap and offline: they read the audit's own tables, so a
 * release that moves a web tool cannot quietly drop its guard.
 */
describe('web tool seam', () => {
  it('pins both web tools by name and by argument shape', async () => {
    const { SEAMS } = await seamTables();
    const row = (label: string): SeamRow => {
      const found = SEAMS.find(([name]) => name === label);
      if (found === undefined) throw new Error(`seams.mjs has no guard named ${JSON.stringify(label)}`);
      return found;
    };
    for (const label of ['web tool: web_search registration', 'web tool: web_fetch registration']) {
      expect(row(label)[1]).toBe('dsh-tool-web');
    }
    // The shapes the nudge quotes back: `{ queries: string[] }` and `{ url: string }`.
    expect(row('web tool: web_search arguments { queries: string[] }')[2].test('parameters: { queries: {')).toBe(true);
    expect(row('web tool: web_fetch arguments { url: string }')[2].test('parameters: { url: {')).toBe(true);
  });

  it('requires the web tools NOT to conclude the turn', async () => {
    const { ABSENCES } = await seamTables();
    const guard = ABSENCES.find(([, pkg]) => pkg === 'dsh-tool-web');
    expect(guard, 'no absence guard on dsh-tool-web').toBeDefined();
    // The guard has to be able to see the marker it forbids, or it proves nothing.
    expect((guard as SeamRow)[2].test('concludesTurn: true,')).toBe(true);
  });

  it('records the per-step admission gate as by-design, never as a finding', async () => {
    const { SEAMS, OBSERVATIONS } = await seamTables();
    const sample = '}), { when: ({ modelSelection }) => ctx.web.searchReady(modelSelection.provider) });';
    const guarded = OBSERVATIONS.filter(([, pkg, pattern]) => pkg === 'dsh-tool-web' && pattern.test(sample));
    expect(guarded.length, 'the 0.2.2 `when:` admission gate is not observed anywhere').toBeGreaterThan(0);
    // …and that it is NOT one of the judged seams: 0.2.1 has no `when:` at all, so a
    // judged row would report a permanent "new seam" on every run against that line.
    expect(SEAMS.some(([, , pattern]) => pattern.test(sample))).toBe(false);
  });

  it('fetches the package the web guard reads', async () => {
    const { FETCHED } = await seamTables();
    expect(FETCHED).toContain("'@deepseek-ai/dsh-tool-web'");
  });
});

describe('seam table hygiene', () => {
  it('keeps the tools/result seam independent of the receiver type name', async () => {
    // 0.2.2 renamed the receiver `ToolRuntime` -> `ToolsService` and moved the event
    // block into `lib/types/events.d.ts`. A listener contract that breaks on a type
    // rename is not a contract; the seam compares the parameters, not the `this`.
    const { SEAMS } = await seamTables();
    const pattern = SEAMS.find(([label]) => label.startsWith('events: tools/result'))?.[2];
    expect(pattern).toBeDefined();
    for (const receiver of ['ToolRuntime', 'ToolsService']) {
      expect(
        (pattern as RegExp).test(`'tools/result'(this: Scoped<${receiver}>, exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): undefined;`),
        `the tools/result seam no longer reads a Scoped<${receiver}> host`,
      ).toBe(true);
    }
  });
});
