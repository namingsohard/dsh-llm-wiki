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

/** One seam = a package plus the exact declaration text the plugin relies on. */
export const SEAMS = [
  ['gate: prerelease-aware satisfies', 'dsh-app-boot', /semver\.satisfies\(runtimeVersion, range, \{ includePrerelease: true \}\)/],
  ['gate: which peer keys are gated', 'dsh-app-boot', /if \(name !== "@deepseek-ai\/dsh" && !name\.startsWith\("@deepseek-ai\/dsh-"\)\) continue;/],
  ['gate: engines.dsh precedence', 'dsh-app-boot', /if \(Object\.hasOwn\(engines, "dsh"\)\) \{/],
  ['gate: mismatch diagnostic', 'dsh-app-boot', /is incompatible with dsh/],
  ['session: format version', 'dsh-session', /export const SESSION_FORMAT_VERSION = \d+;/],
  ['session v4: producer kind rewrite', 'dsh-session-format-v3-to-v4', /return `plugin:\$\{plugin\}`;/],
  ['session v4: retired plugin wrapper refused', 'dsh-session-format-v3-to-v4', /requires a producer-owned source kind/],
  ['events: tools/result declaration', 'dsh-tools', /'tools\/result'\(this: Scoped<ToolRuntime>, exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>\): undefined;/],
  ['events: tools/execute still waterfall (unchanged)', 'dsh-tools', /'tools\/execute'\(this: Scoped<ToolRuntime>/],
  ['tool dsl: defineTool', 'dsh-tools', /export declare function defineTool/],
  ['tool dsl: concludesTurn marker', 'dsh-tools', /readonly concludesTurn\?: true;/],
  ['events: agent/pre-step declaration', 'dsh-agent', /'agent\/pre-step'\(this: Scoped<Agent>/],
  ['decision: enter branch fields', 'dsh-agent', /startsRequestSeries\?: true;/],
  ['events: subagent/start declaration', 'dsh-subagent', /'subagent\/start'\(this: Scoped<SubagentRuntime>, info: SubagentRunInfo\): void;/],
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
  ['web surface: WebRoute exact + register', 'dsh-host-webserver', /export type WebRouteKind = 'exact' \| 'prefix';|register\(route: WebRoute\): \(\) => void;/],
  ['trust fence: requestRejection shape', 'dsh-client-connection', /requestRejection\(request: ConnectionTrustRequest\): ConnectionRequestRejection;|export type ConnectionRequestRejection = 401 \| 403 \| undefined;/],
  ['client store: defineStore contract', 'dsh-client-store', /export type DefineStore = |export declare function defineStore/],
  ['client module id: ui-session', 'dsh-client-ui-session', /@deepseek-ai\/dsh-client-ui-session/],
];

/** The extracted tree of one host version, or undefined when it was never fetched. */
export const dirOf = (version, pkg) => join(data, version, pkg);

/** Every line in `dir` matching `pattern`, as `<relpath>:<line>| <text>` (empty when the tree is absent). */
export function findSeam(dir, pattern) {
  const hits = [];
  for (const file of walk(dir)) {
    const lines = readFileSync(file, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (pattern.test(line)) hits.push(`${relative(dir, file)}:${i + 1}| ${line.slice(0, 150)}`);
    }
  }
  return hits;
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
  const text = (hits) => hits.map((h) => h.split('| ')[1]).join('\n');
  return SEAMS.map(([label, pkg, pattern]) => {
    const before = findSeam(dirOf(fromVersion, pkg), pattern);
    const after = findSeam(dirOf(toVersion, pkg), pattern);
    return { label, pkg, before, after, agree: text(before) === text(after) };
  });
}

if (isMain) {
  const rows = SEAMS.map(([label, pkg, pattern]) => {
    const per = {};
    for (const version of versions) per[version] = findSeam(dirOf(version, pkg), pattern);
    const sets = versions.map((v) => per[v].map((h) => h.split('| ')[1]).join('\n'));
    return { label, pkg, per, agree: sets.every((s) => s === sets[0]) };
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

  console.log(`\n=== verdict ===`);
  const differ = rows.filter((r) => !r.agree);
  const missing = rows.filter((r) => versions.some((v) => r.per[v].length === 0));
  console.log(`${rows.length} seams checked over ${versions.join(', ')}`);
  console.log(`text differs: ${differ.length ? differ.map((r) => r.label).join(' | ') : 'none'}`);
  console.log(`not found somewhere: ${missing.length ? missing.map((r) => `${r.label}`).join(' | ') : 'none'}`);
}
