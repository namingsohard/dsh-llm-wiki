// Is this plugin still compatible with a new harness release?
//
//   pnpm compat <newVersion> [--baseline <version>] [--no-fetch] [--keep]
//
// Four answers, oldest evidence first:
//
//   1. CLAIM     does `engines.dsh` in package.json admit <newVersion>?
//   2. GATE      the host's OWN compatibility code, sliced verbatim out of the
//                fetched dsh-app-boot bundle, run against the real manifest —
//                plus whether that code itself moved since the baseline.
//   3. DRIFT     which files of the packages this plugin reads actually moved,
//                with release noise (version fields, the embedded commit hash)
//                separated out, and every changed line shown.
//   4. SEAMS     the exact declaration text this plugin depends on, compared
//                byte-for-byte with the baseline (seams.mjs holds the table).
//                Plus the two halves a text comparison cannot express: what must
//                stay ABSENT (a web tool that concluded the turn would drop the
//                nudge), and the by-design state printed for the record only.
//
// A clean run says *nothing to do*: the range already covers the host, the host's
// own gate loads the plugin, and no declaration this plugin reads has changed.
// Packages that moved files anyway are listed as "worth a look" without failing
// the run — that is the difference between "the release moved code" and "the
// release moved something this plugin reads".
//
// Nothing here edits the repository. It only fetches tarballs and reads them.
//
// Exit codes: 0 nothing to do · 1 act on a finding · 2 could not run.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { satisfies } from 'semver';
import { ABSENCES, checkAbsences, compareSeams, differingLines, dirOf, lineDiff, observeSeams, SEAMS } from './seams.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
/** The gitignored scratch tree: fetched host artifacts live under here. */
const data = join(root, '.compat');
const KEEP = process.argv.includes('--keep');
const NO_FETCH = process.argv.includes('--no-fetch');
const NEW = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
const flagValue = (name) => {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : undefined;
};
if (!NEW) {
  console.error('usage: pnpm compat <newVersion> [--baseline <version>] [--no-fetch] [--keep]');
  process.exit(2);
}

const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
/** The version `engines.dsh` vouches for: the baseline to compare against from a clean checkout. */
const floor = typeof manifest.engines?.dsh === 'string' ? /^>=?\s*([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)/.exec(manifest.engines.dsh)?.[1] : undefined;
const BASELINE = flagValue('--baseline') ?? newestFetched(NEW) ?? floor;
if (!BASELINE) {
  console.error('nothing to compare against and no floor in engines.dsh to fall back on; pass --baseline <version>');
  process.exit(2);
}

/** Things that mean this plugin must change. */
const findings = [];
/** Things that moved but that this plugin does not read: listed, not blocking. */
const watch = [];
/** Holes in this audit itself, which is the one thing that must not go quiet. */
const warnings = [];

console.log(`# ${manifest.name}@${manifest.version} vs dsh ${NEW} (baseline ${BASELINE})`);

// ---- 1. the claim this plugin makes ------------------------------------------------
const range = manifest.engines?.dsh;
const gatedPeers = Object.entries(manifest.peerDependencies ?? {}).filter(
  ([name]) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'),
);
const admitted = range === undefined ? undefined : satisfies(NEW, range, { includePrerelease: true });
console.log(`\n## claim — engines.dsh: ${JSON.stringify(range ?? '(absent, the peers decide)')}`);
if (range === undefined) {
  for (const [name, peer] of gatedPeers) {
    const ok = satisfies(NEW, peer, { includePrerelease: true });
    console.log(`  peer ${name}: ${JSON.stringify(peer)} -> ${ok ? 'admits' : 'REFUSES'}`);
    if (!ok) findings.push(`no engines.dsh, and peer ${name} refuses dsh ${NEW}: declare a range or append the version`);
  }
} else {
  console.log(`  dsh ${NEW} ${admitted ? 'is admitted — the plugin loads without touching the manifest' : 'is NOT admitted — the host would skip the plugin'}`);
  if (!admitted) {
    findings.push(`engines.dsh ${JSON.stringify(range)} does not reach dsh ${NEW}: raise the floor in package.json, test/compat.test.ts, and the README, then re-run this script`);
  }
  for (const [name, peer] of gatedPeers) {
    if (peer !== range) {
      findings.push(`peer ${name} carries ${JSON.stringify(peer)} while the gate reads engines.dsh ${JSON.stringify(range)}: two copies of one claim, keep them identical`);
    }
  }
}

// ---- 0/3. the artifacts ------------------------------------------------------------
ensureTree(BASELINE);
ensureTree(NEW);
const haveBaseline = existsSync(dirOf(BASELINE, 'dsh-app-boot'));
const haveNew = existsSync(dirOf(NEW, 'dsh-app-boot'));
if (!haveNew) {
  console.error(`\ndsh-app-boot@${NEW} is not on disk and was not fetched — check the version and the network`);
  process.exit(2);
}

// ---- 2. the host's own verdict -----------------------------------------------------
console.log(`\n## gate — the compatibility code ${NEW} itself ships, run against the real manifest`);
try {
  const gate = await loadGate(NEW);
  const verdict = gate.evaluatePluginCompatibility(structuredClone(manifest), {}, NEW);
  console.log(`  dsh ${NEW} -> ${verdict === undefined ? 'LOADABLE' : `skipped: ${gate.pluginCompatibilityWarning(verdict)}`}`);
  if (verdict !== undefined && admitted === true) {
    findings.push(`the manifest claims dsh ${NEW} but the gate that host ships still skips it: the rule itself moved, re-read .compat/gate/gate-${NEW}.mjs`);
  } else if (verdict !== undefined) {
    findings.push(`the gate ${NEW} ships skips this manifest: ${Object.keys(verdict.requirements).join(', ')}`);
  }
  if (haveBaseline) {
    const control = gate.evaluatePluginCompatibility(structuredClone(manifest), {}, BASELINE);
    console.log(`  the same code against host version ${BASELINE} -> ${control === undefined ? 'LOADABLE' : `skipped: ${Object.keys(control.requirements).join(', ')}`}`);
    reportGateDrift(BASELINE, NEW);
  }
} catch (error) {
  console.log(`  could not run the shipped gate: ${error.message}`);
  findings.push(`the compatibility gate could not be sliced out of dsh-app-boot@${NEW}: the region may be renamed or restructured — read its bundle by hand`);
}

// ---- 3. code drift -----------------------------------------------------------------
console.log(`\n## drift — ${BASELINE} -> ${NEW} (code files only, package.json excluded)`);
if (!haveBaseline) {
  console.log(`  baseline ${BASELINE} is not on disk: skipping drift`);
  warnings.push(`no baseline tree for ${BASELINE}: drift and seams were not compared`);
} else {
  for (const pkg of packagesIn(dirOf(NEW, ''))) {
    const a = dirOf(BASELINE, pkg);
    const b = dirOf(NEW, pkg);
    if (!existsSync(a)) {
      console.log(`  ${pkg}: NEW PACKAGE`);
      findings.push(`the host ships a package ${pkg} that did not exist in ${BASELINE}: decide whether this plugin has a seam on it`);
      continue;
    }
    const files = walk(b).map((f) => relative(b, f)).filter((f) => f !== 'package.json');
    const removed = walk(a).map((f) => relative(a, f)).filter((f) => f !== 'package.json' && !files.includes(f));
    const real = [];
    let noise = 0;
    const detail = [];
    for (const f of files) {
      const before = join(a, f);
      if (!existsSync(before)) {
        real.push(f);
        detail.push(`      ADDED ${f}`);
        continue;
      }
      const after = join(b, f);
      if (sha(readFileSync(before)) === sha(readFileSync(after))) continue;
      const lines = differingLines(before, after);
      if (lines.length > 0 && lines.every(([, x, y]) => isReleaseNoise(x) && isReleaseNoise(y))) {
        noise += 1;
        continue;
      }
      real.push(f);
      const diff = lineDiff(before, after, 3);
      detail.push(`      CHANGED ${f} (${diff.count} differing lines)\n${diff.samples.join('\n')}`);
    }
    if (real.length === 0 && removed.length === 0) {
      console.log(`  ${pkg}: ${files.length} files, ${noise ? `release noise only (${noise}×)` : 'byte-identical'}`);
      continue;
    }
    console.log(`  ${pkg}: ${files.length} files, ${real.length} changed${noise ? `, ${noise} release noise` : ''}${removed.length ? `, ${removed.length} removed` : ''}`);
    console.log(detail.join('\n'));
    for (const f of removed) console.log(`      REMOVED ${f}`);
    watch.push(`${pkg}: ${real.length} file(s) moved${removed.length ? `, ${removed.length} removed` : ''} (${real.slice(0, 3).join(', ')}${real.length > 3 ? ', …' : ''}) — every declaration this plugin reads there still matches byte for byte`);
  }
}

// ---- 4. seams ----------------------------------------------------------------------
console.log(`\n## seams — ${SEAMS.length} declarations this plugin reads, ${BASELINE} vs ${NEW}`);
const rows = compareSeams(BASELINE, NEW);
const vanished = rows.filter((row) => row.before.length > 0 && row.after.length === 0);
const reworded = rows.filter((row) => row.before.length > 0 && row.after.length > 0 && !row.agree);
const unreadable = rows.filter((row) => row.before.length === 0 && row.after.length === 0);
const firstSeen = rows.filter((row) => row.before.length === 0 && row.after.length > 0);
for (const row of vanished) {
  console.log(`  GONE     ${row.label} (${row.pkg})`);
  for (const hit of row.before.slice(0, 2)) console.log(`      was: ${hit}`);
  findings.push(`seam "${row.label}" (${row.pkg}) no longer matches in dsh ${NEW}: the declaration this plugin reads is gone or renamed`);
}
for (const row of reworded) {
  console.log(`  DIFFERS  ${row.label} (${row.pkg})`);
  for (const hit of row.before.slice(0, 2)) console.log(`      - ${hit}`);
  for (const hit of row.after.slice(0, 2)) console.log(`      + ${hit}`);
  // The line moved is not always the thing that changed; this is what was compared.
  console.log(`      contract - ${row.beforeContract.split('\n').join('\n                 ').slice(0, 300)}`);
  console.log(`               + ${row.afterContract.split('\n').join('\n                 ').slice(0, 300)}`);
  findings.push(`seam "${row.label}" (${row.pkg}) reads differently in dsh ${NEW}: check what the plugin assumes about it`);
}
for (const row of unreadable) {
  console.log(`  NO MATCH ${row.label} (${row.pkg}) — not found in ${BASELINE} either, so this audit checked nothing here`);
  warnings.push(`seam "${row.label}" (${row.pkg}) matches neither host: fix the pattern in seams.mjs, it is silently unchecked`);
}
for (const row of firstSeen) {
  console.log(`  NEW      ${row.label} (${row.pkg}) — absent from the baseline tree`);
  warnings.push(`seam "${row.label}" (${row.pkg}) was not found in ${BASELINE}: the baseline tree may be incomplete`);
}
const checked = rows.length - unreadable.length;
console.log(`  ${checked - vanished.length - reworded.length}/${checked} declarations read at both ends still read identically`);

// ---- 4b. what has to stay absent --------------------------------------------------
console.log(`\n## absences — ${ABSENCES.length} thing(s) whose appearance would be the finding`);
for (const row of checkAbsences(BASELINE, NEW)) {
  const from = row.from.length;
  const to = row.to.length;
  console.log(`  ${to === 0 ? 'ABSENT  ' : 'PRESENT '} ${row.label} (${row.pkg})${from !== to ? `  [${BASELINE}: ${from}]` : ''}`);
  for (const hit of row.to.slice(0, 2)) console.log(`      ${hit.where}| ${hit.line}`);
  if (to > 0) findings.push(`"${row.label}" (${row.pkg}) is present in dsh ${NEW}: what this plugin assumes is absent there, re-read the seam in .compat/ and the assumption in the plugin`);
}

// ---- 4c. by-design state, printed but never judged --------------------------------
console.log(`\n## observed — seams that move by design (informational, never a finding here)`);
for (const row of observeSeams(NEW)) {
  console.log(`  ${row.hits.length === 0 ? 'absent  ' : 'present '} ${row.label} (${row.pkg})${row.hits.length ? ` ×${row.hits.length}` : ''}`);
  for (const hit of row.hits.slice(0, 2)) console.log(`      ${hit.where}| ${hit.match.slice(0, 120)}`);
}

// ---- verdict -----------------------------------------------------------------------
console.log(`\n## verdict`);
for (const warning of warnings) console.log(`  ! ${warning}`);
if (watch.length) {
  console.log(`  worth a look, not a finding:`);
  for (const item of watch) console.log(`    · ${item}`);
}
if (findings.length === 0) {
  console.log(`  dsh ${NEW}: admitted by the range, LOADABLE to its own gate, no seam moved — nothing to do.`);
  if (!KEEP) cleanUp(BASELINE, NEW);
  process.exit(0);
}
for (const finding of findings) console.log(`  - ${finding}`);
console.log(`\n  ${findings.length} finding(s): read them, then reflect the decision in package.json + test/compat.test.ts + the README.`);
if (!KEEP) cleanUp(BASELINE, NEW);
process.exit(1);

// --------------------------------------------------------------------------- helpers
/** Host versions already extracted under .compat/, newest first, excluding `newVersion`. */
function newestFetched(exclude) {
  const fetched = readdirSync(data)
    .filter((name) => /^\d+\.\d+\.\d+/.test(name) && name !== exclude && existsSync(dirOf(name, 'dsh-app-boot')));
  return fetched.sort((x, y) => (satisfies(x, `>${y}`, { includePrerelease: true }) ? -1 : 1))[0];
}

function packagesIn(dir) {
  return existsSync(dir) ? readdirSync(dir).filter((name) => statSync(join(dir, name)).isDirectory() && name !== 'tarballs') : [];
}

function walk(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

function sha(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/** A line whose only content is the release identity: the commit stamp, a version field. */
function isReleaseNoise(line) {
  const text = line.trim();
  return /^const commit = ["'][0-9a-f]+["'];?$/.test(text)
    || /^"version": "\d+\.\d+\.\d+[^"]*",?$/.test(text)
    || /^\/\*!?\s*\S+\/\S+@\d+\.\d+\.\d+/.test(text);
}

/** Extract the shipped gate region into an importable module and import it. */
async function loadGate(version) {
  const bundle = readFileSync(join(dirOf(version, 'dsh-app-boot'), 'lib', 'index.js'), 'utf8');
  const start = bundle.indexOf('//#region lib/types/plugin-compatibility.js');
  const end = bundle.indexOf('//#endregion', start);
  if (start < 0 || end < 0) throw new Error(`region lib/types/plugin-compatibility.js not found in dsh-app-boot@${version}`);
  const file = join(data, 'gate', `gate-${version.replace(/[^0-9a-z.]/gi, '-')}.mjs`);
  writeFileSync(file, `import semver from "semver";\n${bundle.slice(start, end)}\nexport { evaluatePluginCompatibility, pluginCompatibilityWarning, getDshRuntimeVersion };\n`, 'utf8');
  return import(pathToFileURL(file).href);
}

/** The gate region is itself a seam: compare its text between the two hosts. */
function reportGateDrift(from, to) {
  const region = (version) => {
    const bundle = readFileSync(join(dirOf(version, 'dsh-app-boot'), 'lib', 'index.js'), 'utf8');
    const start = bundle.indexOf('//#region lib/types/plugin-compatibility.js');
    const end = bundle.indexOf('//#endregion', start);
    return start < 0 || end < 0 ? undefined : bundle.slice(start, end);
  };
  const a = region(from);
  const b = region(to);
  if (a === undefined || b === undefined) {
    findings.push(`the compatibility gate region is missing from ${a === undefined ? from : to}: the host restructured plugin-compatibility`);
    return;
  }
  if (a === b) {
    console.log(`  gate source: byte-identical to ${from}`);
    return;
  }
  const before = join(data, 'gate', `region-${from}.txt`);
  const after = join(data, 'gate', `region-${to}.txt`);
  writeFileSync(before, a, 'utf8');
  writeFileSync(after, b, 'utf8');
  const diff = lineDiff(before, after, 6);
  console.log(`  gate source: CHANGED since ${from} (${diff.count} differing lines)`);
  for (const sample of diff.samples) console.log(sample);
  findings.push(`the host's compatibility gate changed between ${from} and ${to}: re-read the rule before trusting engines.dsh`);
}

/** Fetch what is missing, the way fetch.mjs does it. */
function ensureTree(version) {
  if (existsSync(dirOf(version, 'dsh-app-boot'))) return;
  if (NO_FETCH) {
    console.log(`  (no tree for ${version} and --no-fetch was given)`);
    return;
  }
  console.log(`\n(fetching the ${version} host artifacts)`);
  const run = spawnSync(process.execPath, [join(here, 'fetch.mjs'), version], { cwd: here, stdio: 'inherit' });
  if (run.status !== 0) findings.push(`fetching ${version} failed with exit ${run.status}`);
}

/** Tarballs and extracted trees are re-downloadable; keep them only with --keep. */
function cleanUp(...versions) {
  const freed = [];
  for (const version of versions) {
    const dir = join(data, version);
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
      freed.push(`${version}/`);
    }
  }
  const tarballs = join(data, 'tarballs');
  if (existsSync(tarballs)) {
    rmSync(tarballs, { recursive: true, force: true });
    freed.push('tarballs/');
  }
  console.log(`\n(cleaned .compat/${freed.join(' ')} — pass --keep to inspect it; the next run re-fetches)`);
}
