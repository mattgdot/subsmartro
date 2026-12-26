import 'dotenv/config';
import express from 'express';
import AdmZip from 'adm-zip';
import { createExtractorFromData } from 'node-unrar-js';
import { chooseBestSubtitle } from './gemini.js';

const PORT = Number(process.env.PORT) || 80;
const HOST = process.env.HOST || '127.0.0.1';

if (HOST === '0.0.0.0' && !process.env.PUBLIC_URL) {
    throw new Error('PUBLIC_URL must be set when HOST is 0.0.0.0');
}

const PUBLIC_URL = (process.env.PUBLIC_URL || `http://${HOST}:${PORT}`).replace(/\/+$/, '');
const { SUBSRO_API_KEY, OPENSUBS_API_KEY } = process.env;
if (!SUBSRO_API_KEY) throw new Error('SUBSRO_API_KEY is not set');
if (!OPENSUBS_API_KEY) throw new Error('OPENSUBS_API_KEY is not set');

const SUB_FILE = /\.(srt|vtt|sub|txt)$/i;
const CACHE_TTL = 60 * 60 * 1000;
const CACHE_MAX = 200;
const CONCURRENCY = 5;

const manifest = {
    id: 'community.SubSmart',
    version: '0.0.4',
    name: 'SubSmart RO',
    description: 'Toate subtitrarile in romana intr-un singur loc, ordonate dupa cat de bine se potrivesc.',
    catalogs: [],
    resources: ['subtitles'],
    types: ['movie', 'series'],
    idPrefixes: ['tt'],
    logo: 'https://drive.google.com/uc?export=download&id=1TSXuU1VnLw7nfuiboc_8NNx2YcsO3UOI',
};

// ---------- HTTP ----------

/** fetch with a timeout; throws on any non-2xx answer. */
async function request(url, options = {}) {
    const res = await fetch(url, { ...options, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`${res.status} from ${url}`);
    return res;
}

const subsRo = (path) =>
    request(`https://api.subs.ro/v1.0${path}`, { headers: { 'X-Subs-Api-Key': SUBSRO_API_KEY } });

const openSubs = (path, options = {}) =>
    request(`https://api.opensubtitles.com/api/v1${path}`, {
        ...options,
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'Api-Key': OPENSUBS_API_KEY,
            'User-Agent': 'SubSmartRO v0.0.4',
        },
    });

const toBuffer = async (res) => Buffer.from(await res.arrayBuffer());

// ---------- downloads (cached) ----------

const cache = new Map(); // key -> { promise, expires }

function cached(key, load) {
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) return hit.promise;

    const promise = load();
    promise.catch(() => cache.delete(key)); // never cache failures

    cache.delete(key);
    cache.set(key, { promise, expires: Date.now() + CACHE_TTL });
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    return promise;
}

const downloadSubsRo = (id) =>
    cached(`subsro:${id}`, async () => toBuffer(await subsRo(`/subtitle/${id}/download`)));

// Cached too, because OpenSubtitles limits the number of downloads.
const downloadOpenSubs = (id) =>
    cached(`opensubs:${id}`, async () => {
        const res = await openSubs('/download', {
            method: 'POST',
            body: JSON.stringify({ file_id: Number(id) }),
        });
        const { link } = await res.json();
        return toBuffer(await request(link));
    });

// ---------- files ----------

/** Returns [{ name, read() }] for ZIP or RAR, or null if it isn't an archive. */
async function openArchive(buffer) {
    const magic = buffer.toString('latin1', 0, 4);

    if (magic.startsWith('PK')) {
        return new AdmZip(buffer)
            .getEntries()
            .filter((e) => !e.isDirectory)
            .map((e) => ({ name: e.entryName, read: () => e.getData() }));
    }

    if (magic === 'Rar!') {
        const data = Uint8Array.from(buffer).buffer; // exact copy of the bytes
        const extractor = await createExtractorFromData({ data });
        return [...extractor.getFileList().fileHeaders]
            .filter((h) => !h.flags.directory)
            .map(({ name }) => ({
                name,
                read: () => {
                    // the generator must be fully consumed to release memory
                    const [file] = [...extractor.extract({ files: [name] }).files];
                    return file?.extraction && Buffer.from(file.extraction);
                },
            }));
    }

    return null;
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

// ---------- search ----------

const baseName = (path) => path.split(/[\\/]/).pop();

function isWantedSubtitle(path, season, episode) {
    const name = baseName(path);
    if (!SUB_FILE.test(name)) return false;
    if (!season || !episode) return true;
    // matches S01E02, s1e2, S01.E02 and 1x02
    const s = `0*${Number(season)}`;
    return new RegExp(`(?<![a-z0-9])(s${s}[ ._-]*e|${s}x)0*${Number(episode)}(?!\\d)`, 'i').test(name);
}

const track = (author, id, label, path) => ({
    id: `${author}; ID: ${id}`,
    label,
    lang: 'ron',
    url: `${PUBLIC_URL}/subdwl/${path}`,
});

async function tracksFromSubsRo(item, season, episode) {
    const entries = await openArchive(await downloadSubsRo(item.id));

    // Not an archive: the download is the subtitle itself.
    if (!entries) {
        return [track(item.translator, `${item.id}:0`, `subtitle-${item.id}.srt`, item.id)];
    }

    return entries
        .filter((e) => isWantedSubtitle(e.name, season, episode))
        .map((e, i) =>
            track(item.translator, `${item.id}:${i}`, baseName(e.name),
                `${item.id}?name=${encodeURIComponent(e.name)}`));
}

async function searchSubsRo(imdbId, season, episode) {
    const res = await subsRo(`/search/imdbid/${imdbId}?language=ro`);
    const { items } = await res.json();
    if (!Array.isArray(items)) return [];

    const results = [];
    for (let i = 0; i < items.length; i += CONCURRENCY) {
        const settled = await Promise.allSettled(
            items.slice(i, i + CONCURRENCY).map((item) => tracksFromSubsRo(item, season, episode)),
        );
        for (const r of settled) {
            // one broken archive shouldn't sink the whole list
            if (r.status === 'fulfilled') results.push(...r.value);
            else console.warn(r.reason.message);
        }
    }
    return results;
}

async function searchOpenSubs(imdbId, season, episode) {
    const id = Number(imdbId.slice(2)); // the API wants the number only
    // For series, Stremio sends the show's ID, which is the "parent" ID here.
    const query = season && episode
        ? { episode_number: episode, languages: 'ro', parent_imdb_id: id, season_number: season, type: 'episode' }
        : { imdb_id: id, languages: 'ro', type: 'movie' };

    const res = await openSubs(`/subtitles?${new URLSearchParams(query)}`);
    const { data } = await res.json();
    if (!Array.isArray(data)) return [];

    return data.flatMap(({ attributes: a }) => {
        const file = a.files?.[0];
        if (!file) return [];
        return [track(a.uploader?.name, file.file_id, a.release || file.file_name,
            `${file.file_id}?opens=true`)];
    });
}

async function searchSubtitles(filename, imdbId, season, episode) {
    const orEmpty = (err) => {
        console.warn(err.message);
        return [];
    };

    let results = await searchSubsRo(imdbId, season, episode).catch(orEmpty);
    if (!results.length) results = await searchOpenSubs(imdbId, season, episode).catch(orEmpty);
    if (!filename || results.length < 2) return results;

    try {
        const ranked = await chooseBestSubtitle(filename, results);
        const good = ranked.filter((r) => r.probability > 0.1).map((r) => r.sub);
        return good.length ? good : results; // never let the AI hide everything
    } catch (err) {
        console.warn('AI ranking failed:', err.message);
        return results;
    }
}

// ---------- server ----------

const app = express();
const route = (handler) => (req, res, next) => handler(req, res).catch(next);

app.use((req, res, next) => {
    res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' });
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
    const { id } = req.params;
    if (!/^\d+$/.test(id)) return res.status(400).send('Bad id');

    let bytes;
    if (req.query.opens) {
        bytes = await downloadOpenSubs(id);
    } else {
        const buffer = await downloadSubsRo(id);
        const entries = await openArchive(buffer);
        bytes = entries ? entries.find((e) => e.name === req.query.name)?.read() : buffer;
    }
    if (!bytes) return res.status(404).send('No subtitle found');

    res.type('text/plain; charset=utf-8').send(decodeSubtitle(bytes));
}));

app.use((err, req, res, next) => {
    console.error(`[${req.method} ${req.originalUrl}]`, err?.stack || err);
    res.status(500).json({ message: 'Oops! Something went wrong.' });
});

app.listen(PORT, HOST, () => console.log(`App listening at ${PUBLIC_URL}`));