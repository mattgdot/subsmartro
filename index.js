import 'dotenv/config';
import express from 'express';
import AdmZip from 'adm-zip';
import { createExtractorFromData } from 'node-unrar-js';

const port = Number(process.env.PORT) || 7000;
const host = process.env.HOST || '127.0.0.1';
const publicUrl = process.env.PUBLIC_URL || `http://${host}:${port}`;
const apiKey = process.env.SUBSRO_API_KEY;
if (!apiKey) throw new Error('SUBSRO_API_KEY is not set');

const API = 'https://api.subs.ro/v1.0';
const SUB_EXTS = ['.srt', '.vtt', '.sub', '.txt']; // in order of preference
const CACHE_TTL = 60 * 60 * 1000;
const CACHE_MAX = 200;
const CONCURRENCY = 5;

const manifest = {
    id: 'community.SubSmart',
    version: '0.0.2',
    name: 'SubSmart RO',
    description: 'Toate subtitrarile in romana intr-un singur loc, ordonate dupa cat de bine se potrivesc.',
    catalogs: [],
    resources: ['subtitles'],
    types: ['movie', 'series'],
    idPrefixes: ['tt'],
    logo: 'https://drive.google.com/uc?export=download&id=1TSXuU1VnLw7nfuiboc_8NNx2YcsO3UOI'
};

// ---------- subs.ro ----------

function apiFetch(path) {
    return fetch(`${API}${path}`, {
        headers: { 'X-Subs-Api-Key': apiKey },
        signal: AbortSignal.timeout(10_000),
    });
}

const cache = new Map(); // id -> { promise, expires }

function download(id) {
    const hit = cache.get(id);
    if (hit && hit.expires > Date.now()) return hit.promise;

    const promise = apiFetch(`/subtitle/${id}/download`).then(async (res) => {
        if (!res.ok) throw new Error(`Download ${id} failed: ${res.status}`);
        return Buffer.from(await res.arrayBuffer());
    });
    promise.catch(() => cache.delete(id)); // never cache failures

    cache.delete(id);
    cache.set(id, { promise, expires: Date.now() + CACHE_TTL });
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    return promise;
}

// ---------- archives ----------

/** Returns [{ name, read() }] for ZIP or RAR, or null if it isn't an archive. */
async function openArchive(buffer) {
    const magic = buffer.subarray(0, 4).toString('latin1');

    if (magic.startsWith('PK')) {
        return new AdmZip(buffer)
            .getEntries()
            .filter((e) => !e.isDirectory)
            .map((e) => ({ name: e.entryName, read: () => e.getData() }));
    }

    if (magic === 'Rar!') {
        const data = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
        const extractor = await createExtractorFromData({ data });
        return [...extractor.getFileList().fileHeaders]
            .filter((h) => !h.flags.directory)
            .map((h) => ({
                name: h.name,
                read: () => {
                    // the generator must be fully consumed to release memory
                    const [file] = [...extractor.extract({ files: [h.name] }).files];
                    return file?.extraction ? Buffer.from(file.extraction) : null;
                },
            }));
    }

    return null;
}

const baseName = (path) => path.split(/[\\/]/).pop();

/** Matches S01E02, s1e2, S01.E02 and 1x02. */
function episodeRegex(season, episode) {
    const s = Number(season);
    const e = Number(episode);
    return new RegExp(`(?<![a-z0-9])(s0*${s}[ ._-]*e|0*${s}x)0*${e}(?!\\d)`, 'i');
}

function isWantedSubtitle(path, season, episode) {
    const name = baseName(path).toLowerCase();
    if (!SUB_EXTS.some((ext) => name.endsWith(ext))) return false;
    return !season || !episode || episodeRegex(season, episode).test(name);
}

function decodeSubtitle(bytes) {
    // TextDecoder strips the BOM by itself
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        return new TextDecoder('windows-1250').decode(bytes);
    }
}

// ---------- scoring ----------

// What decides sync is which cut and source a subtitle was timed for.
const SOURCES = {
    bluray: /\b(blu ?ray|bd ?rip|br ?rip|bd ?remux|remux)\b/,
    web: /\b(web ?dl|web ?rip|web|amzn|nf|dsnp|hmax|atvp)\b/,
    hdtv: /\b(hdtv|pdtv)\b/,
    dvd: /\b(dvd ?rip|dvd)\b/,
    cam: /\b(cam ?rip|hd ?cam|hd ?ts|telesync)\b/,
};
const EDITIONS = {
    extended: /\bextended\b/,
    unrated: /\bunrated\b/,
    directors: /\bdirector ?s ?cut\b/,
    imax: /\bimax\b/,
};
const RESOLUTIONS = {
    2160: /\b(2160p|4k|uhd)\b/,
    1080: /\b1080[pi]\b/,
    720: /\b720p\b/,
};

const normalize = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const detect = (text, table) => Object.keys(table).filter((k) => table[k].test(text));

/** For file names: skip the title, so "Madame Web" isn't read as a WEB release. */
function releasePart(text) {
    const marker = text.match(/.*\b(s\d+ ?e\d+|\d+x\d+|(19|20)\d\d)\b/);
    return marker ? text.slice(marker[0].length) : text;
}

function releaseGroup(filename) {
    const clean = filename
        .replace(/\.(mkv|mp4|avi|mov|m4v|ts)$/i, '')
        .replace(/(\s*\[[^\]]*\])+$/, ''); // trailing [rarbg], [eztv] etc.
    const group = clean.match(/-([a-z0-9]+)$/i)?.[1].toLowerCase();
    return group && !['dl', 'rip', 'ray'].includes(group) ? group : null;
}

function parseVideo(filename) {
    const text = releasePart(normalize(filename));
    return {
        group: releaseGroup(filename),
        source: detect(text, SOURCES),
        edition: detect(text, EDITIONS),
        resolution: detect(text, RESOLUTIONS),
    };
}

function scoreSubtitle(video, entryName, itemMeta) {
    const file = releasePart(normalize(entryName));
    const meta = normalize(itemMeta);
    // Trust the file name; fall back to the item metadata when it says nothing.
    const attr = (table) => {
        const fromFile = detect(file, table);
        return fromFile.length ? fromFile : detect(meta, table);
    };
    const overlaps = (a, b) => a.some((x) => b.includes(x));

    let score = 0;

    if (video.group) {
        const word = new RegExp(`\\b${video.group}\\b`);
        if (word.test(file)) score += 50;
        else if (word.test(meta)) score += 40;
    }

    const source = attr(SOURCES);
    if (video.source.length && source.length) {
        score += overlaps(video.source, source) ? 30 : -30;
    }

    const edition = attr(EDITIONS);
    if (video.edition.length || edition.length) {
        score += overlaps(video.edition, edition) ? 15 : -25;
    }

    if (overlaps(video.resolution, attr(RESOLUTIONS))) score += 5;

    return score;
}

// ---------- search ----------

const itemMetadata = (item) =>
    [item.title, item.name, item.release, item.releases, item.release_name,
        item.description, item.notes, item.tags]
        .flat()
        .filter((v) => typeof v === 'string')
        .join(' ');

async function tracksForItem(item, video, season, episode) {
    const entries = await openArchive(await download(item.id));
    // Not an archive: the download is the subtitle itself.
    const names = entries
        ? entries.map((e) => e.name).filter((n) => isWantedSubtitle(n, season, episode))
        : [null];
    const meta = itemMetadata(item);

    return names.map((name, idx) => {
        const label = name ? baseName(name) : `subtitle-${item.id}.srt`;
        const ext = SUB_EXTS.findIndex((x) => label.toLowerCase().endsWith(x));
        const score = scoreSubtitle(video, name ? label : '', meta)
        return {
            score: score,
            ext,
            track: {
                id: `${score}%; ${item.translator}; ID: ${item.id}:${idx}`,
                label,
                lang: 'ron',
                url: `${publicUrl}/subdwl/${item.id}${name ? `?name=${encodeURIComponent(name)}` : ''}`,
            },
        };
    });
}

async function searchSubtitles(filename, imdbId, season, episode) {
    const res = await apiFetch(`/search/imdbid/${imdbId}?language=ro`);
    if (!res.ok) {
        console.warn(`Search ${imdbId} failed: ${res.status}`);
        return [];
    }
    const { items } = await res.json();
    if (!Array.isArray(items)) return [];

    const video = parseVideo(filename);
    const results = [];

    for (let i = 0; i < items.length; i += CONCURRENCY) {
        const batch = items.slice(i, i + CONCURRENCY);
        const settled = await Promise.allSettled(
            batch.map((item) => tracksForItem(item, video, season, episode)),
        );
        for (const r of settled) {
            // one broken archive shouldn't sink the whole list
            if (r.status === 'fulfilled') results.push(...r.value);
            else console.warn(r.reason.message);
        }
    }

    console.log(results)

    return results.sort((a, b) => b.score - a.score || a.ext - b.ext).map((r) => r.track);
}

// ---------- server ----------
const app = express();
const route = (handler) => (req, res, next) => handler(req, res).catch(next);

app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    next();
});

app.get('/manifest.json', (req, res) => res.json(manifest));

app.get(['/subtitles/:type/:id/:extra.json', '/subtitles/:type/:id.json'], route(async (req, res) => {
    const [imdbId, season, episode] = req.params.id.split(':');
    if (!/^tt\d+$/.test(imdbId)) return res.json({ subtitles: [] });

    // Parse the still-encoded segment, so "&" inside a file name survives.
    const extra = req.params.extra ? req.path.split('/').pop().replace(/\.json$/, '') : '';
    const filename = new URLSearchParams(extra).get('filename') ?? '';

    res.json({ subtitles: await searchSubtitles(filename, imdbId, season, episode) });
}));

app.get('/subdwl/:id', route(async (req, res) => {
    if (!/^\d+$/.test(req.params.id)) return res.status(400).send('Bad id');

    const buffer = await download(req.params.id);
    const entries = await openArchive(buffer);
    const bytes = entries
        ? entries.find((e) => e.name === req.query.name)?.read()
        : buffer;
    if (!bytes) return res.status(404).send('No subtitle found');

    res.type('text/plain; charset=utf-8').send(decodeSubtitle(bytes));
}));

app.use((err, req, res, next) => {
    console.error(`[${req.method} ${req.originalUrl}]`, err?.stack || err);
    res.status(500).json({ message: 'Oops! Something went wrong.' });
});

app.listen(port, host, () => console.log(`App listening at ${publicUrl}`));