/**
 * Session transcript reader for DSH session files (ESM, shared by the scripts
 * and the replay harness).
 *
 * DSH stores a session as a chain of concatenated zstd frames inside
 * `~/.dsh/sessions/<project>/<session>/session.v<format>.jsonl.zstd`. Node's
 * `zlib.zstdDecompressSync` decodes only the FIRST frame, so a naive read
 * returns just the `{"type":"session"}` header line and every transcript looks
 * empty (that trap cost an afternoon once — hence this file).
 *
 * A session directory may also hold `session.v3.jsonl.zstd` (a migration stub)
 * next to the real `session.v4.jsonl.zstd`; {@link resolveSessionFile} prefers
 * the newest format and, within it, the largest file.
 *
 * Record shapes used by the replay harness (`type` is the record kind):
 *   - `turn/start`   `{ turn }`
 *   - `step/start`   `{ turn, step }`
 *   - `tool/call`    `{ turn, step, callId, name, arguments }` (arguments is a JSON *string*)
 *   - `tool/result`  `{ turn, step, message: { content: [...], isError }, meta }`
 *   - `assistant/message` / `user/message` — conversation content
 *
 * The rendered `tool/result` text is what the model saw, not the structured
 * tool value, so replay parses verdicts and URLs out of it. That is a deliberate
 * limitation: replay measures the *decision*, not the payload.
 *
 * Usage:
 *   node scripts/session-read.mjs <dir-or-file> [--grep <regex>] [--tools]
 *        [--max-text N] [--limit N] [--json]
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';

const ZSTD_MAGIC = 0xfd2fb528;

/** Byte length of the zstd frame starting at `off`, or -1 when it is not a frame. */
export function frameLength(buf, off) {
  if (off + 4 > buf.length || buf.readUInt32LE(off) !== ZSTD_MAGIC) return -1;
  let p = off + 4;
  const fhd = buf[p++];
  const fcsFlag = (fhd >> 6) & 3;
  const single = (fhd >> 5) & 1;
  const checksum = (fhd >> 2) & 1;
  const dictFlag = fhd & 3;
  if (!single) p += 1; // window descriptor
  p += [0, 1, 2, 4][dictFlag];
  p += fcsFlag === 0 ? (single ? 1 : 0) : [0, 0, 2, 4, 8][fcsFlag];
  for (;;) {
    if (p + 3 > buf.length) return -1;
    const header = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16);
    p += 3;
    const last = header & 1;
    const type = (header >> 1) & 3;
    const size = header >>> 3;
    p += type === 1 ? 1 : size;
    if (last) break;
  }
  if (checksum) p += 4;
  return p - off;
}

/** Decode every zstd frame of a session file into UTF-8 text. */
export function decodeSessionFile(file) {
  const buf = fs.readFileSync(file);
  const parts = [];
  let off = 0;
  while (off < buf.length) {
    const len = frameLength(buf, off);
    if (len <= 0) break; // corrupt or trailing garbage: stop rather than emit half a record
    try {
      parts.push(zlib.zstdDecompressSync(buf.subarray(off, off + len)));
    } catch {
      // A frame we cannot decode must not abort the whole transcript.
    }
    off += len;
  }
  return Buffer.concat(parts).toString('utf8');
}

/** Resolve a session directory (or file) to the newest readable transcript file. */
export function resolveSessionFile(target) {
  const stat = fs.statSync(target);
  if (stat.isFile()) return target;
  const files = fs.readdirSync(target).filter((name) => /^session\.v\d+\.jsonl\.zstd$/.test(name));
  if (files.length === 0) throw new Error(`no session.v*.jsonl.zstd in ${target}`);
  const version = (name) => Number((name.match(/\.v(\d+)\./) ?? [0, 0])[1]);
  const newest = Math.max(...files.map(version));
  const sameFormat = files.filter((name) => version(name) === newest);
  sameFormat.sort((a, b) => fs.statSync(path.join(target, b)).size - fs.statSync(path.join(target, a)).size);
  return path.join(target, sameFormat[0]);
}

/** Parsed records of a session file (one JSON object per line). */
export function readSessionRecords(target) {
  const file = resolveSessionFile(target);
  const raw = decodeSessionFile(file);
  const records = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      // Keep going: one broken row must not hide the transcript.
    }
  }
  return { file, records };
}

/** Every session directory under a sessions root (`<root>/<project>/<session>`). */
export function listSessionDirs(root) {
  const out = [];
  let projects;
  try {
    projects = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    let sessions;
    try {
      sessions = fs.readdirSync(path.join(root, project.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      out.push(path.join(root, project.name, session.name));
    }
  }
  return out;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (block === null || typeof block !== 'object') return String(block);
        if (typeof block.text === 'string') return block.text;
        if (typeof block.content === 'string') return block.content;
        return JSON.stringify(block);
      })
      .join('\n');
  }
  if (content && typeof content === 'object') return JSON.stringify(content);
  return content === undefined || content === null ? '' : String(content);
}

/** Render one record into a readable block (used by the CLI). */
export function renderRecord(record, index, maxText) {
  const type = record.type ?? '?';
  const data = record.data ?? {};
  const name = data.name ?? data.message?.name ?? '';
  const head = `[${index}] ${type}${name ? ' tool=' + name : ''}`;
  const body = textOf(data.content ?? data.message?.content ?? record.content ?? '');
  const extras = [];
  for (const key of ['arguments', 'result', 'output', 'error', 'meta']) {
    if (data[key] === undefined) continue;
    const value = data[key];
    const rendered = typeof value === 'string' ? value : JSON.stringify(value);
    extras.push(`${key}=${rendered.length > maxText * 3 ? rendered.slice(0, maxText * 3) + `… [${rendered.length} chars]` : rendered}`);
  }
  const clipped = body.length > maxText ? body.slice(0, maxText) + `… [${body.length} chars]` : body;
  return { head, text: [head, clipped, ...extras].filter(Boolean).join('\n'), toolName: name };
}

/**
 * Rebuild the tool timeline of one transcript.
 *
 * Returns `{ turns: [{ turn, steps: [{ step, calls: [{ name, arguments, callId, result, isError }] }], wrote }] }`,
 * where `result` is the rendered text the model saw. Records are grouped by
 * `data.turn` / `data.step`; a call and its result are joined by `callId`.
 */
export function buildTimeline(records) {
  const results = new Map();
  for (const record of records) {
    if (record?.type !== 'tool/result') continue;
    const data = record.data ?? {};
    const callId = data.message?.toolCallId ?? data.toolCallId ?? data.message?.source?.callId;
    if (typeof callId !== 'string') continue;
    results.set(callId, {
      text: textOf(data.message?.content ?? ''),
      isError: data.message?.isError === true,
    });
  }

  const turns = new Map();
  for (const record of records) {
    if (record?.type !== 'tool/call') continue;
    const data = record.data ?? {};
    const turn = typeof data.turn === 'number' ? data.turn : 0;
    const step = typeof data.step === 'number' ? data.step : 0;
    let args = {};
    if (typeof data.arguments === 'string') {
      try {
        args = JSON.parse(data.arguments);
      } catch {
        args = {};
      }
    } else if (data.arguments && typeof data.arguments === 'object') {
      args = data.arguments;
    }
    if (!turns.has(turn)) turns.set(turn, new Map());
    const steps = turns.get(turn);
    if (!steps.has(step)) steps.set(step, []);
    const result = results.get(data.callId);
    steps.get(step).push({
      callId: data.callId,
      name: typeof data.name === 'string' ? data.name : '',
      arguments: args,
      result: result?.text ?? '',
      isError: result?.isError === true,
    });
  }

  return [...turns.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([turn, steps]) => ({
      turn,
      steps: [...steps.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([step, calls]) => ({ step, calls })),
    }));
}

function main() {
  const argv = process.argv.slice(2);
  const target = argv[0];
  if (!target) {
    console.error('usage: node scripts/session-read.mjs <dir-or-file> [--grep re] [--tools] [--max-text N] [--limit N] [--json]');
    process.exit(2);
  }
  const opt = (name, dflt) => {
    const at = argv.indexOf('--' + name);
    return at === -1 ? dflt : argv[at + 1];
  };
  const flag = (name) => argv.includes('--' + name);
  const maxText = Number(opt('max-text', 700));
  const limit = Number(opt('limit', 0));
  const grepSource = opt('grep', undefined);
  const grep = grepSource === undefined ? undefined : new RegExp(grepSource, 'i');
  const { file, records } = readSessionRecords(target);
  if (!flag('json')) console.error(`# ${file}\n# ${records.length} records`);

  let printed = 0;
  records.forEach((record, index) => {
    const rendered = renderRecord(record, index, maxText);
    if (flag('tools') && rendered.toolName === '' && !/tool/.test(record.type ?? '')) return;
    if (grep !== undefined && !grep.test(rendered.text)) return;
    if (flag('json')) console.log(JSON.stringify({ index, ...rendered }));
    else {
      console.log('---');
      console.log(rendered.text);
    }
    printed += 1;
    if (limit > 0 && printed >= limit) process.exit(0);
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main();
