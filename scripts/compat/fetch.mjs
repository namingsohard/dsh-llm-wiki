// Host-compatibility audit helper: download the official npm tarballs of the
// harness packages this plugin has a seam on, and extract them into the repo's
// `.compat/` scratch directory (gitignored; safe to delete at any time).
// `check.mjs` calls this; it can also be run directly:
//
//   node scripts/compat/fetch.mjs <version> [<version>…]
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
/** The gitignored scratch tree at the repo root. */
const data = resolve(here, '..', '..', '.compat');
const root = join(data, 'tarballs');

const PACKAGES = [
  '@deepseek-ai/dsh-app-boot',
  '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-session-format-v3-to-v4',
  '@deepseek-ai/dsh-tools',
  // The web tools are a seam of this plugin's own: the nudge keys off web_search /
  // web_fetch results, so their names, argument shape and "the turn continues"
  // contract are read by src/hooks/wiki-nudge.ts.
  '@deepseek-ai/dsh-tool-web',
  '@deepseek-ai/dsh-agent',
  '@deepseek-ai/dsh-subagent',
  '@deepseek-ai/dsh-system-prompt',
  '@deepseek-ai/dsh-user-approval',
  '@deepseek-ai/dsh-host-webserver',
  '@deepseek-ai/dsh-client-connection',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-modules',
  '@deepseek-ai/dsh-client-ui-sidebar-right',
  '@deepseek-ai/dsh-client-ui-session',
];

const VERSIONS = process.argv.slice(2).length > 0 ? process.argv.slice(2) : ['0.2.1-rc.1', '0.2.1-rc.2'];

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} ${url}`);
  return await res.json();
}

async function fetchBuffer(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Extract one tarball into <out>; Windows ships bsdtar as tar.exe. */
function extract(tgz, out) {
  mkdirSync(out, { recursive: true });
  const run = spawnSync('tar.exe', ['-xzf', tgz, '--strip-components', '1', '-C', out], { stdio: 'inherit' });
  if (run.status !== 0) throw new Error(`tar failed for ${tgz}: exit ${run.status}`);
}

const queue = [];
for (const version of VERSIONS) {
  for (const pkg of PACKAGES) {
    queue.push({ pkg, version });
  }
}

const results = [];
let cursor = 0;
async function worker() {
  for (;;) {
    const job = queue.shift();
    if (job === undefined) return;
    const short = job.pkg.replace('@deepseek-ai/', '');
    const out = join(data, job.version, short);
    try {
      const meta = await fetchJson(`https://registry.npmjs.org/${job.pkg.replace('/', '%2F')}/${job.version}`);
      const tarball = meta.dist?.tarball;
      if (typeof tarball !== 'string') throw new Error('no dist.tarball');
      const buf = await fetchBuffer(tarball);
      mkdirSync(root, { recursive: true });
      const tgz = join(root, `${short}-${job.version}.tgz`);
      const { writeFileSync } = await import('node:fs');
      writeFileSync(tgz, buf);
      extract(tgz, out);
      const files = spawnSync('tar.exe', ['-tzf', tgz], { encoding: 'utf8' }).stdout ?? '';
      results.push({ pkg: job.pkg, version: job.version, bytes: buf.length, shipped: files.split('\n').filter(Boolean).length, out });
    } catch (error) {
      results.push({ pkg: job.pkg, version: job.version, error: String(error && error.message ? error.message : error) });
    }
  }
}
await Promise.all(Array.from({ length: 4 }, () => worker()));

for (const r of results) {
  console.log(r.error ? `FAIL ${r.pkg}@${r.version}: ${r.error}` : `OK   ${r.pkg}@${r.version} ${r.bytes}B ${r.shipped} files -> ${r.out}`);
}
