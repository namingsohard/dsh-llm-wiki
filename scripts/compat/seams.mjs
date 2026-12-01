// Print the canonical declaration line(s) of every seam this plugin has on the
// host, for each extracted host version, and say whether the versions agree.
// Imported by check.mjs for SEAMS, so the report only runs as the main module.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
/** The gitignored scratch tree at the repo root, where fetch.mjs extracts host artifacts. */
const data = join(here, '..', '..', '.compat');
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
const versions = process.argv.slice(2).length ? process.argv.slice(2) : ['0.2.1-alpha.1', '0.2.1-rc.1', '0.2.1-rc.2'];

export function walk(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (/\.(js|ts)$/.test(full)) out.push(full);
  }
  return out;
}

/**
 * Files a seam may be read out of: the shipped artifact, not the sources.
 *
 * Up to 0.2.1 the published tarballs carried only `lib/`. From 0.2.2 they carry
 * the TypeScript sources next to it, so `src/plugin-compatibility.ts` restates
 * what `lib/index.js` already says — in single quotes instead of double. Reading
 * both halves a seam twice makes every seam look reworded, and the quoting
 * difference makes the comparison depend on which file was read first. The host
 * loads `lib/`; that is the half a seam lives in.
 */
function shippedFiles(dir) {
  return walk(dir).filter((file) => !/^src[\\/]/.test(relative(dir, file)));
}

/** One seam = a package plus the exact declaration text the plugin relies on. */
export const SEAMS = [
  ['gate: prerelease-aware satisfies', 'dsh-app-boot', /semver\.satisfies\(runtimeVersion, range, \{ includePrerelease: true \}\)/],
  ['gate: which peer keys are gated', 'dsh-app-boot', /if \(name !== "@deepseek-ai\/dsh" && !name\.startsWith\("@deepseek-ai\/dsh-"\)\) continue;/],
  ['gate: engines.dsh precedence', 'dsh-app-boot', /if \(Object\.hasOwn\(engines, "dsh"\)\) \{/],
  ['gate: mismatch diagnostic', 'dsh-app-boot', /is incompatible with dsh/],
  ['session: format version', 'dsh-session', /export const SESSION_FORMAT_VERSION = \d+;/],
  ['session v4: producer kind rewrite', 'dsh-session-format-v3-to-v4', /return `plugin:\$\{plugin\}`;/],
  ['session v4: retired plugin wrapper refused', 'dsh-session-format-v3-to-v4', /requires a producer-owned source kind/],
  // The receiver type was renamed `ToolRuntime` -> `ToolsService` in 0.2.2 and the
  // event block moved out of `lib/types/index.d.ts` into `lib/types/events.d.ts`.
  // Neither is a contract change for a listener: what matters is the event name,
  // the two parameters, and the return type — so those are the capture, and the
  // receiver calls (which move by design) are outside it.
  ['events: tools/result declaration', 'dsh-tools', /'tools\/result'\(this: Scoped<\w+>, (exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>\): undefined;)/],
  // The seam the inline notice rides: `tools/post-execute` is a waterfall whose
  // `PostToolDecision` may carry `additionalContexts`, which is how a hint lands
  // in the very tool result that created the capture debt (no extra step, no
  // extra turn). The receiver type moved `ToolRuntime` -> `ToolsService` in 0.2.2
  // (same as `tools/result`), so only the event name, the two parameters and the
  // decision/return types are pinned. Both matter: the waterfall shape is what
  // lets the plugin append instead of replace, and `additionalContexts` is what
  // makes the hint visible at all.
  ['events: tools/post-execute declaration', 'dsh-tools', /'tools\/post-execute'\(this: Scoped<\w+>, (exec: ToolExecution, result: Readonly<ToolExecutionResult>, next: \(\) => Promise<PostToolDecision>\): Promise<PostToolDecision>;)/],
  ['post-execute: PostToolDecision carries additionalContexts', 'dsh-tools', /additionalContexts\?: UserMessage\[\];/],
  ['events: tools/execute still waterfall (unchanged)', 'dsh-tools', /'tools\/execute'\(this: Scoped<\w+>, (exec: ToolDispatchExecution, next: \(\) => Promise<ToolExecutionResult>\): Promise<ToolExecutionResult>;)/],
  ['tool dsl: defineTool', 'dsh-tools', /export declare function defineTool/],
  ['tool dsl: concludesTurn marker', 'dsh-tools', /readonly concludesTurn\?: true;/],
  ['events: agent/pre-step declaration', 'dsh-agent', /'agent\/pre-step'\(this: Scoped<Agent>/],
  ['decision: enter branch fields', 'dsh-agent', /startsRequestSeries\?: true;/],
  ['events: subagent/start declaration', 'dsh-subagent', /'subagent\/start'\(this: Scoped<SubagentRuntime>, info: SubagentRunInfo\): void;/],
  // The web tools, because the nudge reads their results (`tools/result` gives it
  // `exec.arguments` and `result.value`): the names are what the watch keys off and
  // the argument object is what it quotes back to the model.
  ['web tool: web_search registration', 'dsh-tool-web', /name: "web_search",/],
  ['web tool: web_fetch registration', 'dsh-tool-web', /name: "web_fetch",/],
  ['web tool: web_search arguments { queries: string[] }', 'dsh-tool-web', /parameters: \{ queries: \{|\bqueries: string\[\];/],
  ['web tool: web_fetch arguments { url: string }', 'dsh-tool-web', /parameters: \{ url: \{|\burl: string;/],
  ['prompt: TOOL_WEB_SEARCH order anchor', 'dsh-system-prompt', /readonly TOOL_WEB_SEARCH: (\d+);/],
  ['prompt: SUBAGENT_DELEGATION context anchor', 'dsh-system-prompt', /readonly SUBAGENT_DELEGATION: (\d+);/],
  ['prompt: section/context API', 'dsh-system-prompt', /getSectionOrder\(name: PromptSectionOrderName\): number;|getContextOrder\(name: PromptContextOrderName\): number;|context\(context: PromptContext\): \(\) => void;/],
  ['prompt: interpolate opt-out', 'dsh-system-prompt', /readonly interpolate\?: boolean;/],
  ['approval: outcome vocabulary', 'dsh-user-approval', /export type ApprovalOutcome = .+;/],
  ['approval: request shape', 'dsh-user-approval', /request\(req: ApprovalRequest\): Promise<ApprovalOutcome>;/],
  ['client: dsh.client manifest fields', 'dsh-client-modules', /dsh\.client\.platform must be a string|dsh\.client\.inject/],
  ['client seat: right sidebar tabs service', 'dsh-client-ui-sidebar-right', /sidebarRightTabs/],
  ['client seat: tab definition shape', 'dsh-client-ui-sidebar-right', /register\(definition: SidebarRightTabDefinition\): \(\) => void;|readonly guide\?: readonly SidebarRightGuideEntry\[\];|readonly priority\?: SidebarRightTabPriority;/],
  ['client seat: pane tab slot', 'dsh-client-ui-sidebar-right', /sidebar\.right\.pane\.tab/],
  // 0.2.2 widened the parameter to `WebRoute | WebResourceRoute`; this plugin passes
  // a plain `WebRoute`, which both shapes accept, so the parameter is outside the
  // capture and only the dispose-function return type is pinned. The widened shape
  // itself is printed under OBSERVATIONS.
  ['web surface: WebRoute exact + register', 'dsh-host-webserver', /(export type WebRouteKind = 'exact' \| 'prefix';)|register\(route: WebRoute(?:\s*\|\s*\w+)*\)(: \(\) => void;)/],
  // 0.2.3 deleted `connection.requestRejection`: admission moved into the web
  // surface itself, which applies `WebRoute.auth` to the request and hands the
  // admitted Peer to the handler as its third argument. Both entries stay because
  // `engines.dsh` has no upper bound — a host either answers the request-time fence
  // (≤0.2.2) or hands us a peer (0.2.3+), and the plugin proves admission by
  // whichever of the two it finds.
  ['trust fence (≤0.2.2): requestRejection shape', 'dsh-client-connection', /requestRejection\(request: ConnectionTrustRequest\): ConnectionRequestRejection;|export type ConnectionRequestRejection = 401 \| 403 \| undefined;/],
  ['route admission (0.2.3+): admitted peer reaches the handler', 'dsh-host-webserver', /handler: \(req: IncomingMessage, res: ServerResponse, peer\?: PeerScope\)/],
  ['route admission (0.2.3+): PeerAdmission vocabulary', 'dsh-client-connection', /export type PeerAdmission =/],
  ['client store: defineStore contract', 'dsh-client-store', /export type DefineStore = |export declare function defineStore/],
  ['client module id: ui-session', 'dsh-client-ui-session', /@deepseek-ai\/dsh-client-ui-session/],
];

/**
 * Things that must **not** appear, where a match is the finding.
 *
 * `SEAMS` can only say "this text is still here". The nudge depends just as much on
 * something staying *absent*: `concludesTurn` on a web tool would end the turn the
 * moment the model searched, and a nudge that only fires at the next step would then
 * never run. A seam that cannot express absence would let that land silently.
 */
export const ABSENCES = [
  ['web tool: searching does not conclude the turn', 'dsh-tool-web', /concludesTurn/],
];

/**
 * The state of a seam that moves by design, printed so the report shows the truth
 * on the day it ran, and never a finding: the plugin does not read these.
 *
 * `when:` is how 0.2.2 gates the web tools per step — `web_search` is admitted to a
 * model step only while `ctx.web.searchReady(provider)` says yes, which is why a
 * missing web tool is not automatically a seam failure on that host. `tools/result`
 * prints its live receiver type so the 0.2.2 rename stays visible without failing.
 */
export const OBSERVATIONS = [
  ['web tool: per-step admission gate `when: ctx.web.searchReady(...)`', 'dsh-tool-web', /when: \(\{ modelSelection \}\) => ctx\.web\.(?:search|fetch)Ready\(/],
  ['web tool: per-call caps', 'dsh-tool-web', /const WEB_SEARCH_MAX_(?:RESULTS|QUERIES) = \d+;/],
  ['events: tools/result receiver type', 'dsh-tools', /'tools\/result'\(this: Scoped<(\w+)>/],
  ['web surface: WebRoute register parameter', 'dsh-host-webserver', /register\(route: ([^)]*)\): \(\) => void;/],
];

/** The extracted tree of one host version, or undefined when it was never fetched. */
export const dirOf = (version, pkg) => join(data, version, pkg);

/**
 * The text a pattern pins, line by line: `{ where, line, match }`.
 *
 * `match` is the matched substring, not the whole line, and that is what a seam is
 * compared by — or, when the pattern has capture groups, the joined groups: a seam
 * that names a part of the line is saying "the receiver type may move, this may not".
 * The line is only what a human reads in the report. Comparing whole lines breaks on
 * every host release that minifies a client bundle into one long line or swaps the
 * quoting: the seam is still there, byte for byte, but the line around it is not.
 * Comparing the matched text — and only the distinct matches — makes the comparison
 * about the declaration the plugin reads, which is the thing that actually has to hold.
 */
export function hitsOf(dir, pattern) {
  const hits = [];
  for (const file of shippedFiles(dir)) {
    const lines = readFileSync(file, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      const found = pattern.exec(line);
      if (found === null) continue;
      const groups = found.slice(1).filter((group) => group !== undefined);
      hits.push({
        where: `${relative(dir, file)}:${i + 1}`,
        line: line.slice(0, 150),
        match: groups.length > 0 ? groups.join(' | ') : found[0],
        text: found[0],
      });
    }
  }
  return hits;
}

/** How a set of hits reads for comparison: the distinct matched texts, in a stable order. */
export function signature(hits) {
  return [...new Set(hits.map((hit) => hit.match.trim()))].sort().join('\n');
}

/** Every line in `dir` matching `pattern`, as `<relpath>:<line>| <text>` (empty when the tree is absent). */
export function findSeam(dir, pattern) {
  return hitsOf(dir, pattern).map((hit) => `${hit.where}| ${hit.line}`);
}

/** The lines that moved between two files, as `[lineNumber, before, after]`. */
export function differingLines(before, after) {
  const ta = existsSync(before) ? readFileSync(before, 'utf8').split('\n') : [];
  const tb = existsSync(after) ? readFileSync(after, 'utf8').split('\n') : [];
  const moved = [];
  for (let i = 0; i < Math.max(ta.length, tb.length); i += 1) {
    const a = ta[i] ?? '';
    const b = tb[i] ?? '';
    if (a !== b) moved.push([i + 1, a, b]);
  }
  return moved;
}

/** The first `cap` moved lines of two files, rendered for a terminal. */
export function lineDiff(before, after, cap = 4) {
  const moved = differingLines(before, after);
  return {
    count: moved.length,
    samples: moved.slice(0, cap).map(([line, a, b]) => `      L${line}\n        - ${a.trim().slice(0, 140)}\n        + ${b.trim().slice(0, 140)}`),
  };
}

/** Every seam, compared between two extracted host versions. */
export function compareSeams(fromVersion, toVersion) {
  return SEAMS.map(([label, pkg, pattern]) => {
    const before = hitsOf(dirOf(fromVersion, pkg), pattern);
    const after = hitsOf(dirOf(toVersion, pkg), pattern);
    return {
      label,
      pkg,
      before: before.map((hit) => `${hit.where}| ${hit.line}`),
      after: after.map((hit) => `${hit.where}| ${hit.line}`),
      /** What was actually compared: the distinct contract text, one per line. */
      beforeContract: signature(before),
      afterContract: signature(after),
      agree: signature(before) === signature(after),
    };
  });
}

/** Things that must stay absent: any hit at either end is a finding for that host. */
export function checkAbsences(fromVersion, toVersion) {
  return ABSENCES.map(([label, pkg, pattern]) => ({
    label,
    pkg,
    from: hitsOf(dirOf(fromVersion, pkg), pattern),
    to: hitsOf(dirOf(toVersion, pkg), pattern),
  }));
}

/** The state of each by-design seam in one host version, for the report only. */
export function observeSeams(version) {
  return OBSERVATIONS.map(([label, pkg, pattern]) => ({ label, pkg, hits: hitsOf(dirOf(version, pkg), pattern) }));
}

if (isMain) {
  const rows = SEAMS.map(([label, pkg, pattern]) => {
    const per = {};
    const sigs = [];
    for (const version of versions) {
      const hits = hitsOf(dirOf(version, pkg), pattern);
      per[version] = hits.map((hit) => `${hit.where}| ${hit.line}`);
      sigs.push(signature(hits));
    }
    return { label, pkg, per, agree: sigs.every((s) => s === sigs[0]) };
  });

  for (const row of rows) {
    console.log(`\n[${row.agree ? 'AGREE' : 'DIFFER '}] ${row.label}  (${row.pkg})`);
    for (const version of versions) {
      const hits = row.per[version];
      console.log(`  ${version}: ${hits.length === 0 ? 'NOT FOUND' : ''}`);
      for (const h of hits.slice(0, 4)) console.log(`    ${h}`);
      if (hits.length > 4) console.log(`    … ${hits.length - 4} more`);
    }
  }

  console.log(`\n=== must stay absent ===`);
  for (const [label, pkg, pattern] of ABSENCES) {
    const hits = versions.flatMap((version) => hitsOf(dirOf(version, pkg), pattern).map((hit) => `${version} ${hit.where}| ${hit.line}`));
    console.log(`[${hits.length === 0 ? 'ABSENT  ' : 'PRESENT '}] ${label}  (${pkg})`);
    for (const hit of hits) console.log(`    ${hit}`);
  }

  console.log(`\n=== by design (informational, never a finding) ===`);
  for (const [label, pkg, pattern] of OBSERVATIONS) {
    console.log(`[OBSERVE ] ${label}  (${pkg})`);
    for (const version of versions) {
      const hits = hitsOf(dirOf(version, pkg), pattern);
      console.log(`  ${version}: ${hits.length === 0 ? 'absent' : ''}`);
      for (const hit of hits.slice(0, 3)) console.log(`    ${hit.where}| ${hit.match}`);
    }
  }

  console.log(`\n=== verdict ===`);
  const differ = rows.filter((r) => !r.agree);
  const missing = rows.filter((r) => versions.some((v) => r.per[v].length === 0));
  const present = ABSENCES.filter(([label, pkg, pattern]) => versions.some((v) => hitsOf(dirOf(v, pkg), pattern).length > 0));
  console.log(`${rows.length} seams checked over ${versions.join(', ')}`);
  console.log(`text differs: ${differ.length ? differ.map((r) => r.label).join(' | ') : 'none'}`);
  console.log(`not found somewhere: ${missing.length ? missing.map((r) => `${r.label}`).join(' | ') : 'none'}`);
  console.log(`forbidden text present: ${present.length ? present.map(([label]) => label).join(' | ') : 'none'}`);
}
