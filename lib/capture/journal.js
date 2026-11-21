import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tokenize, queryTokens } from '../retrieval/grep-retriever.js';
const DAY_MS = 86_400_000;
function dayKey(date) {
    return date.toISOString().slice(0, 10);
}
function flat(text, max) {
    if (text === undefined)
        return undefined;
    const collapsed = text.replace(/\s+/g, ' ').trim();
    if (collapsed.length === 0)
        return undefined;
    return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed;
}
/** Encode one record, dropping empty fields and clipping the snippet. */
export function encodeJournalRecord(record, snippetChars) {
    const clean = { ts: record.ts, kind: record.kind };
    for (const key of ['session', 'agent', 'turn', 'q', 'url', 'title', 'coverage', 'used']) {
        const value = record[key];
        if (value !== undefined)
            clean[key] = value;
    }
    const snippet = flat(record.snippet, snippetChars);
    if (snippet !== undefined)
        clean['snippet'] = snippet;
    return clean;
}
/** Parse one JSONL blob, skipping lines a crash or a hand edit broke. */
export function parseJournal(text) {
    const out = [];
    for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.length === 0)
            continue;
        try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed !== 'object' || parsed === null)
                continue;
            const record = parsed;
            if (record.kind !== 'query' && record.kind !== 'web')
                continue;
            if (typeof record.ts !== 'string')
                continue;
            out.push(record);
        }
        catch {
            // A half-written line must not hide the rest of the day.
        }
    }
    return out;
}
/**
 * The text a record offers to matching: query, title, url and snippet. The URL is
 * included because a re-search often names the domain, not the title.
 */
export function journalHaystack(record) {
    return [record.q, record.title, record.snippet, record.url].filter((part) => typeof part === 'string').join(' ');
}
export class AcquisitionJournal {
    dir;
    options;
    now;
    constructor(options) {
        this.options = options;
        this.dir = join(options.root, 'journal');
        this.now = options.now ?? (() => new Date());
    }
    /** Absolute path of the journal directory. */
    get directory() {
        return this.dir;
    }
    /** Path of the file one record written `at` would land in. */
    pathFor(at) {
        return join(this.dir, `${dayKey(at)}.jsonl`);
    }
    /** Append records to the file for the day they carry. Missing directories are created. */
    async append(records) {
        if (records.length === 0)
            return 0;
        const byDay = new Map();
        for (const record of records) {
            const encoded = encodeJournalRecord(record, this.options.snippetChars);
            const day = dayKey(this.now());
            const line = JSON.stringify(encoded);
            const bucket = byDay.get(day);
            if (bucket === undefined)
                byDay.set(day, [line]);
            else
                bucket.push(line);
        }
        await mkdir(this.dir, { recursive: true });
        let written = 0;
        for (const [day, lines] of byDay) {
            await writeFile(join(this.dir, `${day}.jsonl`), `${lines.join('\n')}\n`, { encoding: 'utf8', flag: 'a' });
            written += lines.length;
        }
        return written;
    }
    /** Day files inside the retention window, newest first. */
    async days(days = this.options.maxDays) {
        let names;
        try {
            names = await readdir(this.dir);
        }
        catch {
            return [];
        }
        const cutoff = dayKey(new Date(this.now().getTime() - Math.max(1, days) * DAY_MS));
        return names
            .filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
            .map((name) => name.slice(0, 10))
            .filter((day) => day >= cutoff)
            .sort()
            .reverse()
            .slice(0, this.options.maxFiles ?? 400);
    }
    /** Every record inside the window, newest day first. */
    async recent(days = this.options.maxDays) {
        const out = [];
        const cap = this.options.maxRecords ?? 20_000;
        for (const day of await this.days(days)) {
            let text;
            try {
                text = await readFile(join(this.dir, `${day}.jsonl`), 'utf8');
            }
            catch {
                continue;
            }
            out.push(...parseJournal(text).reverse());
            if (out.length >= cap)
                break;
        }
        return out.slice(0, cap);
    }
    /**
     * Score records against a query on the same token scale the wiki uses.
     * Returns at most `limit` hits, best first; `used` records are skipped because
     * they were already distilled into a page (the page is the better answer).
     */
    async search(query, limit = 3, days = this.options.maxDays) {
        const wanted = queryTokens(query);
        if (wanted.length === 0)
            return [];
        const wantedSet = new Set(wanted);
        const hits = [];
        for (const record of await this.recent(days)) {
            if (record.used === true)
                continue;
            const tokens = new Set(tokenize(journalHaystack(record)));
            let score = 0;
            for (const token of wantedSet) {
                if (tokens.has(token))
                    score += token.length > 1 ? 1 : 0.4;
            }
            if (score < 1)
                continue;
            hits.push({ record, score, day: record.ts.slice(0, 10) });
        }
        hits.sort((a, b) => b.score - a.score || b.record.ts.localeCompare(a.record.ts));
        return hits.slice(0, limit);
    }
    /**
     * Mark the records a capture just filed. Matching is by URL when one was given
     * (the precise key), otherwise by any record whose haystack contains the
     * subject. Returns how many records changed.
     */
    async markUsed(match, days = this.options.maxDays) {
        const url = match.url;
        const subject = match.subject;
        const tokens = subject === undefined ? [] : queryTokens(subject);
        let changed = 0;
        for (const day of await this.days(days)) {
            const file = join(this.dir, `${day}.jsonl`);
            let text;
            try {
                text = await readFile(file, 'utf8');
            }
            catch {
                continue;
            }
            let touched = false;
            const nextLines = text.split('\n').map((line) => {
                const trimmed = line.trim();
                if (trimmed.length === 0)
                    return line;
                let record;
                try {
                    record = JSON.parse(trimmed);
                }
                catch {
                    return line;
                }
                if (record.used === true)
                    return line;
                const byUrl = url !== undefined && record.url === url;
                const bySubject = !byUrl && tokens.length > 0 && (() => {
                    const haystack = new Set(tokenize(journalHaystack(record)));
                    return tokens.every((token) => haystack.has(token));
                })();
                if (!byUrl && !bySubject)
                    return line;
                touched = true;
                changed += 1;
                return JSON.stringify({ ...record, used: true });
            });
            if (!touched)
                continue;
            const tmp = `${file}.tmp`;
            await writeFile(tmp, nextLines.join('\n'), 'utf8');
            await rename(tmp, file);
        }
        return changed;
    }
    /** Delete day files outside the retention window. Returns the number removed. */
    async prune(days = this.options.maxDays) {
        let names;
        try {
            names = await readdir(this.dir);
        }
        catch {
            return 0;
        }
        const cutoff = dayKey(new Date(this.now().getTime() - Math.max(1, days) * DAY_MS));
        let removed = 0;
        for (const name of names) {
            if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
                continue;
            if (name.slice(0, 10) >= cutoff)
                continue;
            try {
                await unlink(join(this.dir, name));
                removed += 1;
            }
            catch {
                // Another process may have removed it; not an error worth surfacing.
            }
        }
        if (removed > 0) {
            // A logger is an observer: it must never turn a successful prune into a throw.
            try {
                this.options.logger?.warn?.('dsh-llm-wiki: pruned %d journal day file(s) older than %d days', removed, days);
            }
            catch {
                // ignore
            }
        }
        return removed;
    }
}
//# sourceMappingURL=journal.js.map