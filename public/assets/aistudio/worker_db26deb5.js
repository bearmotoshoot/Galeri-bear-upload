/**
 * ============================================================================
 * GALERI BERUANG — Cloudflare Worker (arsitektur manifest.json di R2)
 * ============================================================================
 * Sumber data katalog : bucket R2 `GALERI` (binding env.GALERI)
 *   - manifest.json                        indeks kecil (album, facet, setelan, rev)
 *   - manifest/albums/<date-key>.json      shard foto per album (array posisional)
 * Foto watermark       : bucket publik env.R2_PHOTOS (prefix wm/), Bila tidak ada → GALERI.
 * Foto asli             : tetap di Google Drive (dibaca scan_ai.py / watermark.py / sync).
 *
 * Penulisan manifest memakai transaksi `mutateManifest()`:
 *   1) Durable Object `ManifestLock` (binding MANIFEST_LOCK) → serialisasi penulis (lock + TTL).
 *   2) Conditional PUT (`onlyIf.etagMatches`) pada shard dan manifest.json → pengaman kedua.
 *   3) Bila binding DO tidak ada, otomatis memakai CAS + retry (optimistic).
 *
 * Endpoint publik, job (JOB_TOKEN), dan admin (WORKER_SECRET) dipertahankan.
 * ============================================================================
 */

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type,authorization,x-api-secret',
  'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS'
};

// Batas percobaan dan tingkat penalaran AI untuk scan pengunjung (/api/scan).
const PRIMARY_THINKING_LEVEL = 'low';
const ESCALATE_THINKING_DEFAULT = 'medium';
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_BASE64_LEN = Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 1024;
const KEY_COUNT = 11;
const MAX_KEY_ATTEMPTS = 2;
const CONFIDENCE_DIRECT = 0.83;
const CONFIDENCE_SKIP_STAGE2 = 0.60;
const DEFAULT_MODELS = 'gemini-3.5-flash-lite,gemini-3.1-flash-lite';
const DEFAULT_ESCALATE_MODELS = 'gemini-helium,gemini-4-hydrogen,gemini-3.8-flash';
let rrSeq = Math.floor(Math.random() * 1000);
const getEscalateModels = (env) => String(env.GEMINI_ESCALATE_MODELS || DEFAULT_ESCALATE_MODELS).split(',').map(s => s.trim()).filter(Boolean);

const PUBLIC_ORIGINS = ['https://galeribear.web.id'];
const PUBLIC_PATH_RE = /^\/api\/(?:catalog|assets|scan|track|g\/[\w-]{1,40})$/;
function withCors(req, res) {
  if (!PUBLIC_PATH_RE.test(new URL(req.url).pathname)) return res;
  const origin = req.headers.get('origin') || '';
  const out = new Response(res.body, res);
  out.headers.set('access-control-allow-origin', PUBLIC_ORIGINS.includes(origin) ? origin : PUBLIC_ORIGINS[0]);
  out.headers.set('vary', 'origin');
  return out;
}

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json;charset=utf-8', ...CORS, ...headers }
  });

const num = (v, d) => {
  const n = Number(v);
  return v !== undefined && v !== '' && isFinite(n) ? n : d;
};

const fail = (message, status = 400) => json({ status: 'error', message }, status);
const body_ = (req) => req.json().catch(() => ({}));
const hex = (buf) => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const randomHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async (t) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export default {
  async fetch(req, env, ctx) {
    try {
      return withCors(req, await routeRequest(req, env, ctx));
    } catch (err) {
      return json({ status: 'error', message: String(err && err.message ? err.message : err) }, 500);
    }
  }
};

async function routeRequest(req, env, ctx) {
  const url = new URL(req.url);
  const p = url.pathname;
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  try {
    let m;
    const tok = bearer(req);
    if (!PUBLIC_PATH_RE.test(p) && /^sess_[0-9a-f]{64}$/.test(tok) && env.MANIFEST_LOCK && await stateStore(env).get('sess:' + tok)) SESSION_OK.add(req);
    if (p === '/api/admin/login' && req.method === 'POST') return adminLogin(req, env);
    if (p === '/api/admin/logout' && req.method === 'POST') {
      if (SESSION_OK.has(req)) await stateStore(env).delete('sess:' + tok);
      return json({ status: 'success' });
    }

    // ---------- 1. PUBLIK ----------
    if (p === '/api/catalog' && req.method === 'GET') return handleCatalogIndex(req, env, ctx);
    if ((m = p.match(/^\/api\/g\/([\w-]{1,40})$/)) && req.method === 'GET') return handleAlbumGet(req, env, ctx, m[1]);
    if (p === '/api/assets' && req.method === 'GET') return handleCachedMeta(req, env, ctx, 'meta/assets.json', 'application/json;charset=utf-8', 300);
    if (p === '/api/scan' && req.method === 'POST') return handleVisitorScan(req, env, ctx);
    if (p === '/api/track' && req.method === 'POST') return handleTrack(req, env, ctx);
    if ((m = p.match(/^\/api\/cover\/([\w-]{10,100})\.jpg$/)) && req.method === 'GET') return serveCover(req, env, ctx, m[1]);
    if ((m = p.match(/^\/(?:img\/|photo\/|photos\/|raw\/)?([\w-]{10,100})\.jpg$/))) {
      return json({ error: 'forbidden', message: 'Foto asli di Cloudflare R2 diproteksi. Akses publik hanya melalui pratinjau 768 px berwatermark.' }, 403);
    }

    // ---------- 2. JOB (JOB_TOKEN) ----------
    if ((m = p.match(/^\/p\/([\w-]{10,100})\.jpg$/)) && req.method === 'GET') return servePreview(req, env, ctx, m[1]);
    if (p === '/api/jobs/wm-status' && req.method === 'GET') return handleWmStatus(req, env);
    if (p === '/api/jobs/wm-todo' && req.method === 'GET') return handleWmTodo(req, env, url);
    if (p === '/api/jobs/wm-done' && req.method === 'POST') return handleWmDone(req, env);
    if (p === '/api/jobs/wm-bump' && req.method === 'POST') return handleWmBump(req, env, ctx);
    if (p === '/api/jobs/scan-todo' && req.method === 'POST') return handleJobScanTodo(req, env, ctx);
    if (p === '/api/jobs/scan-done' && req.method === 'POST') return handleJobScanDone(req, env);
    if (p === '/api/jobs/scan-slots' && req.method === 'POST') {
      if (!isJobAuthorized(req, env)) return json({ status: 'error', message: 'JOB_TOKEN salah atau tidak ada.' }, 401);
      const b = await req.json().catch(() => ({}));
      const st = await slotCall(env, { day: b.day, used: b.used, ts: b.ts, cd: b.cd });
      return st ? json({ status: 'success', ...st }) : json({ status: 'error', message: 'Durable Object SCAN_QUOTA tidak tersedia.' }, 503);
    }
    if (p === '/api/jobs/step' && req.method === 'POST') {
      if (!isJobAuthorized(req, env)) return json({ status: 'error', message: 'JOB_TOKEN salah atau tidak ada.' }, 401);
      return handleJobStep(req, env);
    }
    if (p === '/api/jobs/sync-run' && req.method === 'POST') {
      if (!isJobAuthorized(req, env)) return json({ status: 'error', message: 'JOB_TOKEN salah atau tidak ada.' }, 401);
      return handleSyncRun(req, env);
    }

    // ---------- 3. ADMIN (WORKER_SECRET / sesi) ----------
    if (isServerRoute(p)) {
      if (!isAuthorized(req, env)) return json({ error: 'unauthorized', message: 'Token otentikasi WORKER_SECRET salah atau tidak ada.' }, 401);

      if (p === '/api/admin/bootstrap' && req.method === 'GET') return adminBootstrap(req, env);
      if (p === '/api/admin/password' && req.method === 'POST') return adminPassword(req, env);
      if (p === '/api/admin/folders' && req.method === 'GET') return adminFolders(env, url);
      if (p === '/api/admin/folders/add' && req.method === 'POST') return adminFolderAdd(req, env);
      if (p === '/api/admin/folders/download' && req.method === 'POST') return adminFolderDownload(req, env);
      if (p === '/api/admin/folders/remove' && req.method === 'POST') return adminFolderRemove(req, env);
      if (p === '/api/admin/upload-sample' && req.method === 'POST') return adminUploadSample(req, env);
      if (p === '/api/admin/assets' && req.method === 'POST') return adminAssets(req, env);
      if (p === '/api/admin/catalog/settings' && req.method === 'POST') return handleCatalogSettings(req, env);
      if (p === '/api/admin/backups' && req.method === 'GET') return adminBackups(env);
      if (p === '/api/admin/backups/restore' && req.method === 'POST') return adminBackupRestore(req, env);
      if (p === '/api/admin/stats' && req.method === 'GET') return handleAdminStats(req, env, url);
      if (p === '/api/admin/photos/search' && req.method === 'GET') return handleRevisiSearch(env, url);
      if (p === '/api/admin/photos/options' && req.method === 'GET') return handleRevisiOptions(env, url);
      if (p === '/api/admin/photos/search' && req.method === 'POST') return handleAdminSearch(req, env, url);
      if ((p === '/api/admin/photos/revise' || p === '/api/admin/photos/save') && req.method === 'POST') return handleAdminRevise(req, env, p.endsWith('/save') ? 'save' : 'revise');
      if (p === '/api/admin/photos/validate' && req.method === 'POST') return handleAdminRevise(req, env, 'validate');
      if (p === '/api/admin/photos/unlock' && req.method === 'POST') return handleAdminRevise(req, env, 'unlock');
      if (p === '/api/admin/photos/review-needed' && req.method === 'POST') return handleAdminReviewNeeded(req, env);
      if (p === '/api/admin/photos/ids' && req.method === 'POST') return handleAdminPhotoIds(req, env);
      if (p === '/api/admin/photos/pending' && req.method === 'POST') return handleAdminPending(req, env);
      if (p === '/api/admin/photos/scan-results' && req.method === 'POST') return handleAdminScanResults(req, env);
      if (p === '/api/admin/photos/reset' && req.method === 'POST') return handleAdminResetScan(req, env);
      if (p === '/api/admin/photos/remove' && req.method === 'POST') return handleAdminRemovePhotos(req, env, true);
      if (p === '/api/admin/prune/options' && req.method === 'GET') return handlePruneOptions(env);
      if (p === '/api/admin/prune' && req.method === 'POST') return handlePrune(req, env);
      if (p === '/api/admin/photos/restore' && req.method === 'POST') return handleAdminRemovePhotos(req, env, false);
      if (p === '/api/admin/photos/set-lokasi' && req.method === 'POST') return handleSetFolderLokasi(req, env);
      if (p === '/api/admin/ai-corrections' && req.method === 'POST') return handleSaveAiCorrections(req, env);
      if (p === '/api/admin/ai-corrections/record' && req.method === 'POST') return handleRecordCorrection(req, env);
      if (p === '/api/admin/wm/job' && req.method === 'POST') return handleWmJob(req, env);
      if (p === '/api/admin/wm/stats' && req.method === 'GET') return handleWmStats(env);
      if (p === '/api/admin/covers' && req.method === 'GET') return adminCovers(env);
      if (p === '/api/admin/covers' && req.method === 'POST') return adminSaveCover(req, env);
      if (p === '/api/admin/covers/photos' && req.method === 'GET') return adminCoverPhotos(env, url);
      if (p === '/api/admin/covers/source' && req.method === 'GET') return adminCoverSource(env, url);
      if (p === '/api/admin/preview' && req.method === 'GET') return adminCleanPreview(env, url);
      if (p === '/api/admin/scan/dispatch' && req.method === 'POST') return handleAdminScanDispatch(req, env);
      if (p === '/api/admin/sync/dispatch' && req.method === 'POST') return handleAdminSyncDispatch(req, env);
      if (p === '/api/admin/keys' && req.method === 'GET') return json({ status: 'success', ...(await keysPayload(env)) });
      if (p === '/api/admin/keys/reset' && req.method === 'POST') {
        const b = await body_(req);
        const ks = getGeminiKeys(env);
        const slot = Number(b.slot) || 0;
        if (slot >= 1 && slot <= 11 && ks[slot - 1]) {
          await clearCooldown(env, slot - 1);
          await slotCall(env, { reset: slot });
        }
        return json({ status: 'success', ...(await keysPayload(env)), message: slot ? `Cooldown slot ${slot} direset.` : 'Tidak ada slot dipilih.' });
      }

      if (p === '/api/admin/keys/test' && req.method === 'POST') return handleKeysTest(env);
      if (p === '/api/admin/scan-limits' && req.method === 'POST') return handleScanLimits(req, env);
      if (p === '/api/admin/photos/lookup' && req.method === 'POST') return handlePhotoLookup(req, env);

      if (p === '/api/admin/albums' && req.method === 'GET') return handleAdminAlbumList(env);
      if ((m = p.match(/^\/api\/admin\/albums\/([\w-]{1,40})$/)) && req.method === 'GET') return handleAdminAlbumLoad(env, m[1]);
      if ((m = p.match(/^\/api\/admin\/albums\/([\w-]{1,40})\/save$/)) && req.method === 'POST') return handleAdminAlbumSave(req, env, m[1]);

      // Endpoint admin lama → padanan manifest (nama & kontrak respons dipertahankan).
      if (p === '/api/admin/usage' && req.method === 'GET') return handleUsageReport(env, url.searchParams.get('recount') === '1');
      if (p === '/api/admin/photos/fix-date' && req.method === 'POST') return handleFixDate(req, env);
      if (p === '/api/admin/photos/upsert' && req.method === 'POST') return handleAdminPhotoUpsert(req, env);
      if (p === '/api/admin/photos/apply-aliases' && req.method === 'POST') return handleAdminApplyAliases(req, env);
      if (p === '/api/admin/photos/delete' && req.method === 'POST') return handleAdminDeletePhotos(req, env);
      if (p === '/api/admin/tipe-fuzzy' && req.method === 'GET') return handleAdminTipeFuzzy(env);
      if (p === '/api/admin/tipe-fuzzy/aliases' && req.method === 'GET') return handleAdminGetTipeAliases(env);
      if (p === '/api/admin/tipe-fuzzy/aliases' && req.method === 'POST') return handleAdminSaveTipeAliases(req, env);
      if (p === '/api/admin/tipe-fuzzy/apply' && req.method === 'POST') return handleAdminApplyAliases(req, env);
      if (p === '/api/admin/jobs/dispatch' && req.method === 'POST') return handleAdminJobDispatch(req, env);
      if (p === '/api/admin/jobs/status' && req.method === 'GET') return handleAdminJobStatus(env);
      if (p === '/api/admin/workflows/status' && req.method === 'GET') return adminWorkflows(env, false);
      if (p === '/api/admin/workflows/stop' && req.method === 'POST') return adminWorkflows(env, true);
      if (p === '/api/admin/watermark/dispatch' && req.method === 'POST') return handleAdminWatermark(req, env);
    }

    return json({ error: 'not found', path: p }, 404);
  } catch (err) {
    return json({ status: 'error', message: String(err && err.message ? err.message : err) }, 500);
  }
}

// ============================================================================
// UTILITAS UMUM
// ============================================================================
function getBucket(env) {
  const b = env.GALERI || env.R2_BUCKET || env.BUCKET;
  if (!b) throw new Error('Binding R2 bucket GALERI belum diatur di wrangler.toml ([[r2_buckets]] binding = "GALERI").');
  return b;
}

/** Bucket foto publik (R2_PHOTOS, custom domain). Bila belum dipasang → bucket utama. */
function getPhotoBucket(env) {
  return env.R2_PHOTOS || getBucket(env);
}

/** Daftar kunci untuk prune (dipakai opsional). */
function r2Sources(env) {
  const main = getBucket(env);
  const photos = env.R2_PHOTOS;
  return photos && photos !== main ? [main, photos] : [main];
}

const SESSION_OK = new WeakSet();
const SESSION_TTL = 21600;
const bearer = (req) => (req.headers.get('authorization') || '').replace(/^bearer\s+/i, '').trim();

function isAuthorized(req, env) {
  if (SESSION_OK.has(req)) return true;
  const authHeader = req.headers.get('authorization') || '';
  let token = '';
  if (authHeader.toLowerCase().startsWith('bearer ')) token = authHeader.slice(7).trim();
  else token = req.headers.get('x-api-secret') || '';
  const secret = String(env.WORKER_SECRET || env.API_SECRET || '');
  if (!secret || token.length !== secret.length) return false;
  let diff = 0;
  for (let i = 0; i < token.length; i++) diff |= token.charCodeAt(i) ^ secret.charCodeAt(i);
  return diff === 0;
}

function isServerRoute(pathname) {
  return /^\/api\/(?:upload|ingest|raw|admin|meta)\b/.test(pathname);
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function isJobAuthorized(req, env) {
  const h = req.headers.get('authorization') || '';
  const token = h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : '';
  const secret = String(env.JOB_TOKEN || '');
  return secret.length > 0 && safeEqual(token, secret);
}

/** State kecil (sesi, posisi sync, analitik, cache admin) di Durable Object MANIFEST_LOCK, instance 'state'. */
function stateStore(env) {
  if (!env.MANIFEST_LOCK) throw new Error('Durable Object MANIFEST_LOCK belum dipasang.');
  const stub = env.MANIFEST_LOCK.get(env.MANIFEST_LOCK.idFromName('state'));
  const call = async (body) => {
    const r = await stub.fetch('https://state.internal/', { method: 'POST', body: JSON.stringify(body) });
    const out = await r.json();
    if (!out.ok) throw new Error('Operasi state Durable Object gagal.');
    return out;
  };
  return {
    async get(key, opts) {
      const { value } = await call({ op: 'get', key });
      return value !== null && opts && opts.type === 'json' ? JSON.parse(value) : value;
    },
    put: (key, value, opts) => call({ op: 'put', key, value: String(value), ttl: (opts && opts.expirationTtl) || 0 }),
    delete: (key) => call({ op: 'delete', key }),
    list: ({ prefix = '', cursor = '' } = {}) => call({ op: 'list', prefix, cursor }),
    incr: (key, ttl, by = 1) => call({ op: 'incr', key, ttl, by }),
    addScan: (key, motor, matched, ttl) => call({ op: 'scanagg', key, motor, matched, ttl })
  };
}

function bufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength)));
  }
  return btoa(binary);
}

// ============================================================================
// LAPISAN MANIFEST DI R2 (GALERI) — SATU-SATUNYA SUMBER DATA KATALOG
// ============================================================================
// manifest.json (indeks)            : albums[], facets global, settings, folders, rev, wmVersion
// manifest/albums/<key>.json (shard): header album + photos[] (array posisional, lihat P)
//
// Record foto (array, urutan TETAP — jangan disisipi field di tengah):
//  [0] fileId  [1] namaFile  [2] tanggalFoto  [3] jamFoto  [4] jamSlot  [5] warna
//  [6] merk    [7] tipe      [8] exifTs       [9] lokasi   [10] r2 (''|'Y'|'X')
//  [11] statusScan ('PENDING'|'DONE'|'ERROR'|'DONE MANUAL'|'MANUAL LOCKED')
//  [12] folderId [13] harga [14] reviewNote
// ============================================================================

const MANIFEST_KEY = 'manifest.json';
const MANIFEST_SCHEMA = 2;
const ALBUM_PREFIX = 'manifest/albums/';
const albumShardKey = (key) => `${ALBUM_PREFIX}${key}.json`;

const P = { ID: 0, NAME: 1, DATE: 2, TIME: 3, SLOT: 4, WARNA: 5, MERK: 6, TIPE: 7, TS: 8, LOKASI: 9,
  R2: 10, STATUS: 11, FOLDER: 12, HARGA: 13, NOTE: 14 };
const PHOTO_LEN = 15;

const FACET_KEYS = ['merk', 'tipe', 'warna', 'lokasi', 'jamSlot'];

function emptyFacets() {
  const f = {};
  for (const k of FACET_KEYS) f[k] = {};
  return f;
}

function emptyManifest() {
  return {
    schema: MANIFEST_SCHEMA,
    rev: 0,
    updatedAt: 0,
    wmVersion: '0',
    settings: {},          // pricing, siteTheme, assetsVer, landingConfig, watermarkConfig, locations,
                           // folderDownload, scanLimits, tipeAliases, aiCorrections, adminAuth
    folders: [],           // [{id,name,date,lokasi,download}]
    albums: [],            // [{key,value,count,lokasi,cover,ts,shard,q:{wm,scan}}]
    coverCrops: {},        // { albumKey: { fileId, v } }
    albumCovers: {},       // { albumKey: fileId } — sampul pilihan admin
    facets: emptyFacets(), // hitungan global per merk/tipe/warna/lokasi/jamSlot (foto r2='Y')
    deleted: [],           // fileId yang dihapus admin (sync tidak akan memasukkannya lagi)
    stats: { scanDone: 0, scanError: 0, scanManual: 0 }
  };
}

function manifestDateKey(value) {
  const key = String(value || '').trim().replace(/[^0-9A-Za-z]+/g, '-').replace(/^-+|-+$/g, '');
  return key || 'none';
}

function newPhoto(row) {
  const r = row || {};
  const date = String(r.tanggalFoto ?? r.tanggal_foto ?? '').trim();
  const status = String(r.statusScan ?? r.status_scan ?? 'PENDING').trim().toUpperCase() || 'PENDING';
  const r2 = String(r.r2 ?? '').trim().toUpperCase() === 'Y' ? 'Y' : (String(r.r2 ?? '').trim().toUpperCase() === 'X' ? 'X' : '');
  return [
    String(r.fileId ?? r.file_id ?? '').trim(),
    String(r.namaFile ?? r.nama_file ?? '').trim(),
    date,
    String(r.jamFoto ?? r.jam_foto ?? '').trim(),
    String(r.jamSlot ?? r.jam_slot ?? '').trim(),
    String(r.warna ?? 'Lainnya').trim() || 'Lainnya',
    String(r.merk ?? 'Lainnya').trim() || 'Lainnya',
    String(r.tipe ?? 'lainnya').trim().toLowerCase() || 'lainnya',
    Math.trunc(num(r.exifTs ?? r.exif_ts, 0)),
    String(r.lokasi ?? '').trim(),
    r2,
    status,
    String(r.folderId ?? r.folder_id ?? '').trim(),
    Math.max(0, Math.round(num(r.harga, 20000))),
    String(r.reviewNote ?? r.review_note ?? '').slice(0, 500)
  ];
}

/** Hitung ulang header album dari photos[]: hitungan publik, sampul default, lokasi dominan, facet, antrean job. */
function albumMeta(shard) {
  const photos = Array.isArray(shard && shard.photos) ? shard.photos : [];
  const facets = emptyFacets();
  let count = 0, cover = '', topTs = -1, wmPending = 0, scanPending = 0, firstDate = '', jamMin = '', jamMax = '';
  const fc = {}; // jumlah foto tampil per folder Drive
  for (const p of photos) {
    const r2 = p[P.R2];
    if (r2 !== 'Y' && r2 !== 'X') wmPending += 1;
    if (String(p[P.STATUS] || '').toUpperCase() === 'PENDING') scanPending += 1;
    if (r2 !== 'Y' || !p[P.DATE]) continue;
    count += 1;
    const fid = String(p[P.FOLDER] || '');
    if (fid) fc[fid] = (fc[fid] || 0) + 1;
    if (!firstDate) firstDate = String(p[P.DATE]);
    const ts = Number(p[P.TS]) || 0;
    if (ts > topTs || (ts === topTs && String(p[P.ID]) > cover)) { topTs = ts; cover = String(p[P.ID] || ''); }
    const tm = String(p[P.TIME] || '').match(/^(\d{1,2}):(\d{2})/);
    if (tm) {
      const hhmm = `${tm[1].padStart(2, '0')}:${tm[2]}`;
      if (!jamMin || hhmm < jamMin) jamMin = hhmm;
      if (!jamMax || hhmm > jamMax) jamMax = hhmm;
    }
    const add = (key, val) => { if (val === null || val === undefined) return; const v = String(val); if (!v) return; facets[key][v] = (facets[key][v] || 0) + 1; };
    add('merk', p[P.MERK] || 'Lainnya');
    add('tipe', p[P.TIPE] || 'lainnya');
    add('warna', p[P.WARNA] || 'Lainnya');
    add('lokasi', p[P.LOKASI] || '');
    add('jamSlot', p[P.SLOT] || '');
  }
  let lokasi = '';
  let best = 0;
  for (const [k, v] of Object.entries(facets.lokasi)) if (v > best) { best = v; lokasi = k; }
  return {
    count, cover, ts: topTs < 0 ? 0 : topTs, jamMin, jamMax,
    value: String((shard && shard.value) || firstDate || ''),
    lokasi, facets, q: { wm: wmPending, scan: scanPending }, fc,
    folders: [...new Set(photos.map(p => String(p[P.FOLDER] || '')))]
  };
}

function facetAdjust(target, src, sign) {
  for (const key of FACET_KEYS) {
    const t = target[key] || (target[key] = {});
    for (const [k, v] of Object.entries((src && src[key]) || {})) {
      const n = (t[k] || 0) + sign * v;
      if (n > 0) t[k] = n; else delete t[k];
    }
  }
}

// ----------------------------------------------------------------------------
// Durable Object: instance 'manifest' = kunci penulis manifest; instance 'state' = penyimpanan state kecil.
// ----------------------------------------------------------------------------
export class ManifestLock {
  constructor(state) { this.state = state; }
  async fetch(req) {
    const b = await req.json().catch(() => ({}));
    const now = Date.now();
    if (b.op !== 'acquire' && b.op !== 'release') return this.kvOp(b, now);
    const cur = await this.state.storage.get('lock');
    if (b.op === 'acquire') {
      if (cur && cur.until > now && cur.owner !== b.owner) return Response.json({ ok: false, until: cur.until });
      await this.state.storage.put('lock', { owner: String(b.owner || ''), until: now + Math.max(2000, Number(b.ttlMs) || 30000) });
      return Response.json({ ok: true });
    }
    if (b.op === 'release') {
      if (!cur || cur.owner === b.owner) await this.state.storage.delete('lock');
      return Response.json({ ok: true });
    }
    return Response.json({ ok: false });
  }

  /** Operasi state. Input gate DO membuat baca-ubah-tulis (incr, scanagg) atomik. */
  async kvOp(b, now) {
    const store = this.state.storage;
    const k = 'kv:' + String(b.key || '');
    const live = (rec) => !!rec && (!rec.exp || rec.exp > now);
    const save = async (value, ttl) => {
      await store.put(k, { v: value, exp: ttl > 0 ? now + ttl * 1000 : 0 });
      if (ttl > 0 && (await store.getAlarm()) === null) await store.setAlarm(now + 86400000);
    };
    if (b.op === 'get') {
      const rec = await store.get(k);
      return Response.json({ ok: true, value: live(rec) ? rec.v : null });
    }
    if (b.op === 'put') { await save(String(b.value), Number(b.ttl) || 0); return Response.json({ ok: true }); }
    if (b.op === 'delete') { await store.delete(k); return Response.json({ ok: true }); }
    if (b.op === 'incr' || b.op === 'scanagg') {
      const rec = await store.get(k);
      const old = live(rec) ? rec.v : '';
      let next;
      if (b.op === 'incr') next = String((Number(old) || 0) + (Number(b.by) || 1));
      else {
        let agg = {};
        try { agg = JSON.parse(old) || {}; } catch (_) {}
        agg.motors = agg.motors || {};
        agg.motors[b.motor] = (agg.motors[b.motor] || 0) + 1;
        agg.matched = (agg.matched || 0) + (b.matched ? 1 : 0);
        next = JSON.stringify(agg);
      }
      await save(next, Number(b.ttl) || 0);
      return Response.json({ ok: true, value: next });
    }
    if (b.op === 'list') {
      const opts = { prefix: 'kv:' + String(b.prefix || ''), limit: 1000 };
      if (b.cursor) opts.startAfter = 'kv:' + b.cursor;
      const page = [...(await store.list(opts))];
      const keys = page.filter(([, rec]) => live(rec)).map(([name, rec]) => ({ name: name.slice(3), value: rec.v }));
      const done = page.length < 1000;
      return Response.json({ ok: true, keys, list_complete: done, cursor: done ? '' : page[page.length - 1][0].slice(3) });
    }
    return Response.json({ ok: false });
  }

  /** Bersih-bersih harian entri kedaluwarsa. */
  async alarm() {
    const store = this.state.storage;
    const now = Date.now();
    let startAfter, remaining = false;
    for (;;) {
      const page = [...(await store.list({ prefix: 'kv:', limit: 128, ...(startAfter ? { startAfter } : {}) }))];
      if (!page.length) break;
      const dead = page.filter(([, r]) => r.exp && r.exp <= now).map(([name]) => name);
      if (dead.length) await store.delete(dead);
      if (page.some(([, r]) => r.exp && r.exp > now)) remaining = true;
      startAfter = page[page.length - 1][0];
    }
    if (remaining) await store.setAlarm(now + 86400000);
  }
}

async function acquireManifestLock(env, ttlMs = 30000, waitMs = 10000) {
  if (!env.MANIFEST_LOCK) return null;  // tanpa DO: hanya CAS + retry
  const owner = crypto.randomUUID();
  const stub = env.MANIFEST_LOCK.get(env.MANIFEST_LOCK.idFromName('manifest'));
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    let ok = false;
    try {
      const r = await stub.fetch('https://lock.internal/', { method: 'POST', body: JSON.stringify({ op: 'acquire', owner, ttlMs }) });
      ok = !!(await r.json()).ok;
    } catch (_) { ok = false; }
    if (ok) {
      return {
        release: () => stub.fetch('https://lock.internal/', { method: 'POST', body: JSON.stringify({ op: 'release', owner }) }).catch(() => {})
      };
    }
    await sleep(30 + Math.random() * 60);
  }
  throw new Error('Manifest sedang ditulis proses lain (lock timeout). Coba lagi.');
}

/**
 * Conditional PUT. Mengembalikan R2Object (berhasil) atau null (precondition gagal).
 * Bila runtime R2 belum mendukung onlyIf, jatuh ke put biasa (keamanan tetap dijaga DO lock).
 */
async function condPut(bucket, key, body, etag, httpMetadata) {
  const opts = { httpMetadata };
  if (etag) opts.onlyIf = { etagMatches: etag };
  try {
    return await bucket.put(key, body, opts);
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (!etag || /onlyIf|conditional|not implemented|unsupported/i.test(msg)) {
      return await bucket.put(key, body, { httpMetadata });
    }
    throw err;
  }
}

// Cache indeks dua lapis: memori isolate → caches.default → R2. Umur data maksimal INDEX_TTL_SEC.
const INDEX_TTL_SEC = 20;
const INDEX_CACHE_URL = 'https://galeribear-edge.internal/r2/manifest.json'; // URL sintetis, tidak bisa diakses publik
let _idxMemo = { t: 0, index: null };

async function readIndex(env, { fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && _idxMemo.index && now - _idxMemo.t < INDEX_TTL_SEC * 1000) return _idxMemo.index;
  let index = null, loadedAt = now;
  if (!fresh) {
    try {
      const hit = await caches.default.match(INDEX_CACHE_URL);
      if (hit) {
        const t = Number(hit.headers.get('x-loaded-at')) || 0;
        if (now - t < INDEX_TTL_SEC * 1000) { index = await hit.json(); loadedAt = t; }
      }
    } catch (_) { index = null; }
  }
  if (!index) {
    const obj = await getBucket(env).get(MANIFEST_KEY);
    if (!obj) return emptyManifest();
    let text;
    try { text = await obj.text(); index = JSON.parse(text); } catch (_) { return emptyManifest(); }
    if (!index || typeof index !== 'object') return emptyManifest();
    try {
      await caches.default.put(INDEX_CACHE_URL, new Response(text, {
        headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${INDEX_TTL_SEC}`, 'x-loaded-at': String(now) }
      }));
    } catch (_) {}
  }
  index.settings = index.settings || {};
  index.albums = Array.isArray(index.albums) ? index.albums : [];
  index.folders = Array.isArray(index.folders) ? index.folders : [];
  index.facets = index.facets || emptyFacets();
  index.deleted = Array.isArray(index.deleted) ? index.deleted : [];
  _idxMemo = { t: loadedAt, index };
  return index;
}

async function readAlbum(env, key) {
  if (!/^(?:[\w-]{1,40})$/.test(String(key || ''))) return null;
  const obj = await getBucket(env).get(albumShardKey(key));
  if (!obj) return null;
  try {
    const shard = await obj.json();
    shard.photos = Array.isArray(shard.photos) ? shard.photos : [];
    return shard;
  } catch (_) { return null; }
}

/** Dipanggil setelah manifest.json ditulis ulang. cache.delete hanya berlaku di data center ini. */
async function invalidateIndexCache(oldRev) {
  _idxMemo = { t: 0, index: null };
  _scanLimitsMemo = { t: 0, v: null };
  try {
    await caches.default.delete(INDEX_CACHE_URL);
    await caches.default.delete(`https://galeribear-edge.internal/catalog?rev=${oldRev}`);
  } catch (_) {}
}

/**
 * Transaksi manifest: baca indeks + shard yang disentuh → mutator(tx) → tulis shard → tulis indeks.
 * semua penulisan memakai ETag (CAS). Bila bentrok, seluruh mutator diulang dari data segar.
 * Mutator WAJIB idempoten (hanya menulis nilai absolut).
 *
 * tx.index                : objek manifest (boleh diubah)
 * await tx.album(key)     : muat shard (dibuat kosong bila belum ada)
 * tx.markAlbum(key)       : tandai shard berubah → meta & indeks dihitung ulang saat commit
 * await tx.doc(name)      : dokumen JSON tambahan `manifest/<name>.json` (mis. 'deleted')
 * tx.markDoc(name)        : tandai dokumen berubah
 * tx.isDeleted(fileId)    : cek daftar deleted
 * tx.markDeleted(fileId, on)
 */
async function mutateManifest(env, mutator, { retries = 8, lockTtlMs = 60000 } = {}) {
  const lock = await acquireManifestLock(env, lockTtlMs);
  const bucket = getBucket(env);
  const httpMeta = { contentType: 'application/json;charset=utf-8', cacheControl: 'no-store' };
  try {
    for (let attempt = 0; attempt <= retries; attempt++) {
      const idxObj = await bucket.get(MANIFEST_KEY);
      let index;
      if (idxObj) {
        index = await idxObj.json();
        index.settings = index.settings || {};
        index.albums = Array.isArray(index.albums) ? index.albums : [];
        index.folders = Array.isArray(index.folders) ? index.folders : [];
        index.facets = index.facets || emptyFacets();
        index.deleted = Array.isArray(index.deleted) ? index.deleted : [];
        index.coverCrops = index.coverCrops || {};
        index.albumCovers = index.albumCovers || {};
        index.stats = index.stats || { scanDone: 0, scanError: 0, scanManual: 0 };
      } else {
        index = emptyManifest();
      }
      const idxEtag = idxObj ? idxObj.etag : null;

      const albums = new Map();   // key -> { data, etag, isNew, dirty, oldMeta }
      const docs = new Map();     // name -> { data, etag, isNew, dirty }
      const deletedSet = new Set(index.deleted);

      const loadAlbum = async (key) => {
        const k = String(key || 'none');
        if (albums.has(k)) return albums.get(k);
        const entry = { key: k, data: null, etag: null, isNew: true, dirty: false, oldMeta: null };
        const obj = await bucket.get(albumShardKey(k));
        if (obj) {
          try { entry.data = await obj.json(); entry.etag = obj.etag; entry.isNew = false; } catch (_) { entry.data = null; }
        }
        if (!entry.data) entry.data = { schema: MANIFEST_SCHEMA, key: k, value: '', photos: [] };
        entry.data.photos = Array.isArray(entry.data.photos) ? entry.data.photos : [];
        entry.oldMeta = albumMeta(entry.data);
        albums.set(k, entry);
        return entry;
      };

      const tx = {
        index,
        deletedSet,
        album: loadAlbum,
        markAlbum: (key) => { const e = albums.get(String(key || 'none')); if (e) e.dirty = true; },
        isDeleted: (fileId) => deletedSet.has(String(fileId)),
        markDeleted: (fileId, on = true) => { if (on) deletedSet.add(String(fileId)); else deletedSet.delete(String(fileId)); },
        removePhoto: (key, fileId) => {
          const e = albums.get(String(key || 'none'));
          if (!e) return false;
          const i = e.data.photos.findIndex(p => p[P.ID] === String(fileId));
          if (i < 0) return false;
          e.data.photos.splice(i, 1); e.dirty = true; return true;
        },
        doc: async (name) => {
          if (docs.has(name)) return docs.get(name).data;
          const obj = await bucket.get(`manifest/${name}.json`);
          const entry = { name, data: null, etag: obj ? obj.etag : null, isNew: !obj, dirty: false };
          if (obj) { try { entry.data = await obj.json(); } catch (_) { entry.data = null; } }
          docs.set(name, entry);
          return entry.data;
        },
        markDoc: (name, data) => {
          let entry = docs.get(name);
          if (!entry) { entry = { name, data: null, etag: null, isNew: true, dirty: false }; docs.set(name, entry); }
          if (data !== undefined) entry.data = data;
          entry.dirty = true;
        }
      };

      const result = await mutator(tx);

      // --- commit shard album (tulis hanya yang berubah) ---
      let conflict = false;
      for (const e of albums.values()) {
        if (!e.dirty) continue;
        const meta = albumMeta(e.data);
        e.data.meta = { count: meta.count, cover: meta.cover, ts: meta.ts, value: meta.value, lokasi: meta.lokasi, facets: meta.facets, q: meta.q };
        e.data.value = meta.value;
        e.data.updatedAt = Date.now();
        const put = await condPut(bucket, albumShardKey(e.key), JSON.stringify(e.data), e.isNew ? null : e.etag, httpMeta);
        if (put === null) { conflict = true; break; }

        // indeks: facet global (delta), entri album, sampul pilihan admin yang sudah tidak sah
        facetAdjust(index.facets, e.oldMeta.facets, -1);
        facetAdjust(index.facets, meta.facets, +1);
        let a = index.albums.find(x => x.key === e.key);
        if (!a) { a = { key: e.key }; index.albums.push(a); }
        a.value = meta.value; a.count = meta.count; a.lokasi = meta.lokasi; a.cover = meta.cover; a.ts = meta.ts; a.jamMin = meta.jamMin; a.jamMax = meta.jamMax;
        a.shard = albumShardKey(e.key); a.q = meta.q; a.folders = meta.folders; a.fc = meta.fc;
        const chosen = index.albumCovers[e.key];
        if (chosen) {
          const hit = e.data.photos.find(p => p[P.ID] === chosen && p[P.R2] === 'Y');
          if (!hit) delete index.albumCovers[e.key];
        }
      }
      if (conflict) { await sleep(25 + Math.random() * 60 + attempt * 20); continue; }

      for (const d of docs.values()) {
        if (!d.dirty) continue;
        const put = await condPut(bucket, `manifest/${d.name}.json`, JSON.stringify(d.data), d.isNew ? null : d.etag, httpMeta);
        if (put === null) { conflict = true; break; }
      }
      if (conflict) { await sleep(25 + Math.random() * 60 + attempt * 20); continue; }

      index.deleted = Array.from(deletedSet).slice(-50000);
      index.rev = (Number(index.rev) || 0) + 1;
      index.updatedAt = Date.now();
      index.schema = MANIFEST_SCHEMA;
      const putIdx = await condPut(bucket, MANIFEST_KEY, JSON.stringify(index), idxEtag,
        { contentType: 'application/json', cacheControl: 'public, max-age=30' });
      if (putIdx === null) { await sleep(25 + Math.random() * 60 + attempt * 20); continue; }

      await invalidateIndexCache(index.rev - 1);
      _idxMemo = { t: Date.now(), index };
      return { index, result };
    }
    throw new Error('Manifest gagal ditulis: bentrok tulis berulang kali.');
  } finally {
    if (lock) await lock.release();
  }
}

// Helper standar: ambil/ubah foto berdasarkan album key. Mengembalikan record foto atau null.
function findPhoto(shard, fileId) {
  const id = String(fileId || '');
  return shard && shard.photos ? shard.photos.find(p => p[P.ID] === id) || null : null;
}

// ============================================================================
// B. SCAN AI: PROMPT, COOLDOWN KEY, PANGGILAN MODEL
// ============================================================================

const VEHICLE_SYSTEM_PROMPT = `Kamu sistem Computer Vision identifikasi sepeda motor Indonesia untuk katalog foto Sunmori/riding. Kembalikan HANYA JSON valid tanpa markdown.
URUTAN FIELD JSON WAJIB: tulis field "ciri" PERTAMA (maks. 12 kata berisi observasi fisik singkat: bentuk tebeng/fairing depan, dek kaki rata atau tunnel, bentuk lampu/DRL, suspensi), lalu baru "objek", "merk", "tipe", "warna", "yakin", "warna_yakin", "confidence".

PROSEDUR (berurutan):
1. Kunci SATU motor: terdekat, terbesar, tertajam, fokus foto. Abaikan latar; jangan campur ciri motor lain.
2. Kategori dulu: skutik, bebek, sport/fairing, naked, trail/adventure, cruiser/klasik, listrik, mobil, sepeda kayuh.
3. Merek+keluarga: minimal 2 petunjuk INDEPENDEN dari bagian berbeda (dua detail satu lampu = satu petunjuk). Bila sudut hanya memperlihatkan satu, jangan memaksakan.
4. Kekuatan bukti: tulisan/logo model terbaca > lampu/DRL & posisinya > siluet bodi depan-samping-belakang > dek/tunnel & ergonomi > mesin, rangka, knalpot, suspensi, rem, roda. Logo kecil/blur/tertutup/stiker aftermarket hanya pendukung.
5. DILARANG mengarang bagian tak terlihat (silinder, jumlah cakram, velg, cc, spion, dek, fitur generasi).
6. Aftermarket (windshield, lampu variasi, handguard, knalpot, spion, box, stiker, livery, body kit) bukan identitas, kecuali bentuk dasarnya jelas pabrikan.
7. Varian/cc tak terbukti: pakai nama keluarga. Antar model masih sama mungkin: tipe "lainnya", jangan menebak.
8. SEMUA GENERASI SATU KELUARGA: gabungkan seluruh generasi (karbu, FI, eSP, All New, Connected, Turbo, Neo, Hybrid, LX, Alpha, Street, Deluxe, Prestige, Stylish) ke SATU nama keluarga dasar tanpa embel-embel generasi (contoh: NMAX Gen 1/2/Turbo/Neo -> "nmax"; Vario 110/125/150/160 -> "vario"; Scoopy karbu/FI/eSP/New -> "scoopy"; Fazzio Hybrid/Neo/Lux -> "fazzio"; Aerox lama/Connected/Alpha -> "aerox"; PCX 150/160 -> "pcx"). Pengecualian: angka yang merupakan bagian nama model tetap ditulis (contoh: "ninja 250", "cbr250rr", "cbr 150", "zx-25r", "mt-15", "r15").

CROSS-CHECK (pendukung, hanya bila jelas terlihat):
- Cakram ganda umum di moge sport; matic 110-160cc umumnya tunggal. Maxi & sport 250 bervariasi; bukan patokan cc.
- 4 header berjejer = indikasi 4 silinder; jangan simpulkan dari merek/knalpot luar.
- Tabung minyak rem & bentuk setang = petunjuk kelas motor.

WARNA (HANYA cat panel bodi utama, BUKAN plastik kasar):
- Fokus HANYA pada permukaan bodi bercat/dipernis: tangki, fairing samping/depan, tameng dada, batok lampu bercat, dan cover bodi belakang.
- ABAIKAN TOTAL: dek kaki, spakbor kolong, cover knalpot, bodi plastik hitam doff kulit jeruk (PP), jok, ban, velg, shockbreaker, mesin, kaca lampu, helm, dan pakaian pengendara.
- Kalibrasi Cahaya: gunakan warna aspal jalanan sebagai patokan abu-abu netral untuk mengoreksi cahaya matahari sore yang kuning atau bayangan pohon yang gelap.
- HITAM vs ABU-ABU: bandingkan panel cat dengan ban dan aspal. "Hitam" adalah cat hitam pekat (glossy/matte black) — pantulan langit atau silau matahari di cat hitam glossy BUKAN alasan memilih "Abu-abu". Pilih "Abu-abu" HANYA bila seluruh area panel yang TEDUH jelas berpigmen abu-abu (Nardo/Gunmetal/Matte Grey) dan tampak lebih terang dari ban. Jangan memilih "Abu-abu" untuk motor hitam hanya karena terkena cahaya terang.
- ABU-ABU vs SILVER:
  * "Abu-abu": cat abu-abu solid/doff tanpa kilau logam terang (seperti Nardo Grey, Pastel Grey, Matte Grey), atau abu-abu gelap (Gunmetal, Dark Grey, Titanium) meskipun metalik.
  * "Silver": abu-abu terang metalik dengan partikel aluminium/perak yang memantulkan kilau cahaya terang (seperti warna kaleng aluminium/velg silver). Jangan pilih "Silver" untuk cat Nardo Grey/abu-abu semen yang hanya memantulkan silau matahari.
- MERAH vs ORANYE: periksa bagian panel yang teduh (tidak terkena pantulan matahari langsung). Jika warna dasarnya merah murni, merah metalik/glossy, atau marun yang tampak kekuningan/oranye hanya di sisi yang terkena silau matahari sore, wajib pilih "Merah". "Oranye" hanya untuk cat jingga cerah menyeluruh (seperti KTM/Repsol) termasuk di bagian yang teduh.
- Warna lain: Putih (termasuk mutiara/pearl, jangan tertukar Silver saat teduh), Biru (termasuk navy/biru tua, jangan tertukar Hitam saat teduh), Hijau (termasuk olive/army), Kuning (termasuk gold/emas/mustard/champagne), Cokelat (tan/beige/kopi/bronze), Ungu (violet), Pink (merah muda).
- Dua warna / livery: abaikan stiker, striping, dan grafis; pilih warna cat dasar dengan luas area terbesar di tangki/fairing/tameng.
- WAJIB pilih SATU label persis: Hitam, Putih, Merah, Biru, Hijau, Kuning, Oranye, Abu-abu, Silver, Cokelat, Ungu, Pink. Jangan kosong/"Lainnya"/gabungan.

PEMBEDA PRIORITAS (mengalahkan panduan di bawah). Profil per model: D=depan, S=samping, B=belakang. Bandingkan profil model yang mirip.

SKUTIK
- "beat" (semua generasi 2008-2026, termasuk Pop/Street/Deluxe; tipe selalu "beat"): skutik entry sangat ramping, pendek, kompak; DEK RATA sempit tanpa tunnel; lampu utama SELALU di TAMENG depan (bukan batok setang); spakbor depan ramping; suspensi belakang TUNGGAL di kiri; buritan ringkas. Umumnya ring 14 ban tipis. Ciri per generasi:
  * 2008-2012 (karbu): lampu tunggal besar meruncing ke bawah, sein kecil terpisah di sudut atas.
  * 2012-2016 (FI/eSP): lampu tunggal besar menyatu sein; BeAT Pop (2014-2019) bodi dan lampu lebih membulat.
  * 2016-2019: bodi menyudut tajam, lampu ganda terpisah dengan lekukan V di tengah tameng.
  * 2020-2024: lampu LED menyipit terpisah kiri-kanan, sein menyudut di atasnya, garis lipatan tegas.
  * 2024-2026: tameng lebih berotot, LED bentuk V dengan DRL tipis, buritan lebih runcing.
  * Street: setang telanjang (BUKAN tanda PCX); Street 2024+ ban donat ring 12 seperti Scoopy tetapi bodi tetap ramping menyudut.
- "vario" (110/125/150/160): D batok kepala tertutup ramping di setang; alis DRL/sein runcing TERPISAH di atas lampu ganda (bukan pembeda tunggal dari BeAT 2024); tameng menyiku tajam, lebih lebar kekar dari BeAT. S dek RATA tanpa tunnel; bodi tegak, panjang menyiku, ramping dibanding maxi; ban lebih gambot dari BeAT; tanpa windshield tinggi. B stop lamp tajam (125/150: sein di sepatbor belakang; 160: menyatu); sepatbor memanjang ke bawah; knalpot miring ke atas bercover plastik.
- "mio": D Sporty/Smile/M3/Z lampu di BATOK SETANG; Soul/J/S/Gear lampu di tameng, desain membulat/berotot. S dek rata ringkas, bodi ramping, kisi udara samping Yamaha, knalpot mendatar (Soul GT/M3/Sporty). B lampu belakang lebar khas Yamaha.
- "scoopy" (semua generasi, 2010-2026; tipe selalu "scoopy"): siluet retro membulat gemuk (egg-shaped), dek rata, jok lebar membulat; lampu utama besar bulat/oval tunggal di TAMENG depan (bukan batok setang); spion dan speedometer bulat/oval. Ciri per generasi:
  * 2010-2013 (karbu): setang telanjang, sein depan terpisah menonjol di kiri-kanan atas tameng, ring 14 ban biasa (BUKAN donat), lampu belakang bulat dengan sein terpisah.
  * 2013-2017 (FI/eSP): setang telanjang, sein menyatu satu rumah dengan lampu utama, ring 14.
  * 2017-2020: setang telanjang, lampu oval LED dengan DRL melingkar, sein menyatu, ring 12 ban donat.
  * 2020-2024: setang telanjang, sein depan terpisah oval memanjang di bawah/samping lampu utama, ring 12 ban donat.
  * akhir 2024-2026: setang BER-COVER penuh, speedometer digital, lampu bulat Crystal Block (3 kotak LED) di tameng, ring 12, lampu belakang bulat terbagi garis horizontal.
- "fino": D lampu bulat/permata di TAMENG; sein terpisah di sisi atas berbingkai memanjang khas Yamaha. S ban kurus berdiameter besar (ring 14, bukan donat). B bodi ramping memanjang.
- "fazzio": D lampu OVAL kapsul kecil-sedang di BATOK SETANG (ikut berbelok bersama setang), sementara TAMENG dada di bawahnya rata/mengotak dengan aksen DASI KAPSUL VERTIKAL memanjang di tengah dada; spakbor depan menyiku mengotak (bukan bulat telur). S bodi ramping mengotak-membulat ala kapsul (boxy), ban ring 12 profil standar ramping (BUKAN ban donat gemuk ala Scoopy). B stop lamp oval vertikal.
- "stylo": D lampu HEKSAGONAL di BATOK; tameng lebar berotot, sein/DRL sipit di sudut dada. S gambot khas 160cc. B bodi panjang, stop lamp LED lebar.

MAXI
- "nmax" (termasuk Turbo/Neo): D cover setang tertutup menyatu visor; tameng tegak sempit; lampu tunggal lebar (Gen 1-2) atau proyektor ganda vertikal (Turbo/Neo); spakbor depan ramping. S ringkas, pendek, kompak; ring 13 (ban tampak kecil); tunnel tengah, kaki bisa selonjor; suspensi belakang ganda. B lebar, pendek, membulat-mengotak; stop lamp lebar (Gen 1-2) atau sipit terpisah (Turbo/Neo).
- "xmax": D umumnya ber-WINDSHIELD TINGGI gelap/bening di atas fairing (bisa diganti pendek); fairing berlapis sangat lebar bongsor, lampu ganda menyilang bentuk X; spakbor sangat besar menutupi tabung sok. S maxi 250cc sangat panjang, bongsor, lebar; ring 15 jenjang; dek sangat panjang; knalpot panjang besar. B jok bertingkat lebar; stop lamp LED besar bentuk X.
- "pcx": D setang pipa terlihat (krom/hitam) di atas visor gelap melengkung rendah (BUKAN windshield tinggi tegak); lampu lebar bentuk U/sayap, DRL panjang menyambung ke samping. S elegan membulat, bongsor memanjang; TUNNEL TENGAH tinggi (bukan dek rata); suspensi belakang GANDA kiri-kanan. B buritan membulat memanjang tanpa behel tanduk tinggi; stop lamp LED besar bentuk X; pipa setang terlihat.
- "adv": D adventure tegak; windshield TINGGI TEGAK yang dapat disetel (pembeda utama dari PCX); setang fatbar telanjang; lampu ganda tajam, alis DRL terpisah. S ban semi-dual purpose; suspensi belakang tabung (sub-tank). B behel tanduk terpisah; sepatbor panjang menggantung; knalpot menyiku besar.
- "lexi": D mirip NMAX: cover setang lebar, visor gelap tegak, tanpa batok; tameng lebar membulat, lampu besar di tengah, DRL melebar ke samping. S DEK RATA tanpa tunnel; maxi lebih tinggi/lebar dari Vario. B lebih ramping pendek dari NMAX; suspensi belakang tunggal.
- "tmax": D cakram depan GANDA dan garpu USD (generasi 2015+), bodi depan lebar agresif. S panel samping bermotif BUMERANG, mesin 2 silinder, swingarm aluminium panjang, TANPA sok belakang ganda di kiri-kanan. B buritan tebal sporty, knalpot besar.
- "aerox": D lampu utama ganda menyipit tajam di tameng bawah dengan DRL menyatu, setang tertutup cover kecil tanpa batok kepala, bodi depan lebar berotot, TANPA windshield tinggi (hanya visor sangat kecil/pendek atau tanpa visor). S tunnel tengah tinggi (kaki tak bisa rata); ban belakang gambot ring 14. B buritan tinggi meruncing menyatu tanpa behel tanduk besar; stop lamp pipih tajam; knalpot pendek gemuk mendongak.
- "fox-r" (Polytron, listrik): S/B gambot mirip skutik maxi, dek rata, hub-drive roda belakang, TANPA knalpot maupun leher knalpot.

SPORT/NAKED
- "ninja 2 tak" (Kawasaki Ninja 150 R/RR/SS), pembeda dari "ninja 250": knalpot berperut (expansion chamber) menggelembung di kolong/samping kanan dengan silincer kurus kecil khas 2-tak; bodi & tangki jauh lebih ramping-ringan; mesin 1 silinder tegak berpendingin cairan dengan Super KIPS. Varian: RR full fairing klasik 90-2000an (lampu tunggal besar, windshield cembung), R (batok lampu kecil), SS (lampu bulat klasik, setang pipa).
- "ninja 250": D TANPA ram-air besar di moncong; cakram tunggal. S 2 silinder paling ramping. B silincer panjang samping kanan.
- "zx-25r": D ram-air besar di antara dua lampu sipit; cakram tunggal. S 4 silinder (4 pipa leher). B knalpot pendek kolong bawah mesin, tanpa silincer samping.
- "zx-6r": D ram-air besar di hidung; cakram GANDA. S supersport jauh lebih lebar/kekar. B silincer kanan besar mengarah ke atas; bodi & ban sangat lebar.
- "cbr600rr": D ram-air segitiga besar; cakram GANDA. S bodi tengah/tangki sangat lebar, 4 silinder. B under-tail di bawah jok atau silincer samping besar; bodi & ban sangat lebar.
- "cbr250rr": D LED ganda bertumpuk atas-bawah menyipit tajam; TANPA ram-air besar/air-duct di hidung; USD emas/hitam; cakram tunggal. S 2 silinder ramping. B knalpot kanan dua lubang bertumpuk; buritan berlayer tajam.
- "cbr250r" (lama, 1 silinder): D lampu tunggal besar bentuk Y (2011-2013) atau ganda lebar meruncing (2014-2016, bukan LED bertumpuk); sok teleskopik. S fairing tebal berlapis berotot. B knalpot tunggal besar berpelindung krom/hitam.
- "cbr 150" (fairing): D full fairing, setang jepit di bawah segitiga atas, LED bertumpuk mirip CBR250RR (baru) atau lampu ganda lebar (lama); cakram bergelombang kecil. S fairing penuh menutup sisi mesin, jauh lebih ramping-ringan dari CBR250RR. B buritan meruncing ala sport fairing, knalpot tunggal.
- "cb150r" (naked streetfighter): D tanpa fairing dan tanpa windshield tinggi/paruh depan; lampu depan LED pipih/membulat langsung menempel di garpu (fork), setang pipa telanjang (fatbar); suspensi USD emas/hitam (generasi baru) atau teleskopik (lama). S rangka teralis pipa bulat menyilang terlihat jelas di samping mesin radiator, shroud tangki menyiku tajam pendek. B monoshock, buritan runcing tanpa rak adventure, knalpot pendek menyudut.
- "cb150x" (adventure touring): D windshield tinggi tegak di atas lampu depan LED bertingkat dan PARUH BEBEK (duck fender) pendek di bawah lampu, setang fatbar tinggi dengan posisi berkendara tegak, suspensi depan USD panjang. S fairing samping atas (shroud) besar memanjang ke depan menutup radiator, cover bawah mesin (undercowl/skid plate) besar, posisi tangki & bodi jangkung ala moge CB500X. B monoshock, jok menyatu bertingkat lebar, buritan panjang dengan behel/rak belakang.
- "verza" (naked commuter/klasik, termasuk MegaPro): D lampu depan BULAT klasik (Verza) atau batok lampu meruncing kecil tanpa fairing/paruh (MegaPro), suspensi depan teleskopik standar (bukan USD), setang pipa tinggi. S mesin tegak 1 silinder BERSIRIP pendingin udara (tanpa radiator besar & tanpa rangka teralis pipa menyilang), tangki polos dengan shroud kecil sederhana, rantai terbuka. B SUSPENSI BELAKANG GANDA (dual shock kiri-kanan, khusus Verza) atau monoshock dengan buritan membulat sederhana (MegaPro), jok panjang rata, knalpot silincer lurus mendatar.
- "vixion": S rangka DELTABOX pelat lebar pipih dari komstir ke swingarm; shroud tangki runcing. B monoshock, buritan runcing khas Yamaha.
- "r15": D V4/R15M satu air-duct kecil berisi proyektor tunggal; V3 dua lampu sipit tanpa M-duct dalam. S 150cc paling ramping-pendek. B lubang aerodinamis (winglet) kiri-kanan jok (V3/V4); ban kurus.
- "r25": D baru: M-duct menganga di antara DUA LED sipit; lama: dua lampu besar meruncing tanpa ram-air tengah; hidung runcing. S tangki & bodi lebih lebar berisi, mesin 2 silinder lebar. B buritan lebih lebar tanpa lubang samping jok.
- "r1" (1000cc): D moncong lebar bergaya motor balap M1, lubang udara besar di tengah, lampu proyektor KECIL tersembunyi di bawah garis DRL (generasi 2015+); generasi lama: dua lampu proyektor mengapit lubang udara. S tangki dan bodi besar berotot, rangka aluminium lebar, 4 silinder. B swingarm besar, ban belakang sangat lebar, buritan tipis tinggi; cakram depan GANDA.

AYAGO
- "satria fu": D kepala lampu membulat/meruncing, batok agak lebar. S rangka tengah terbuka, pendingin oli/radiator ramping. B buritan sangat tipis, knalpot ramping panjang.
- "sonic": D batok LED sangat pipih menyudut. S shroud menyiku tajam ke depan, radiator tegak.

ATURAN PENENTU
- SKALA TUBUH PENGENDARA (pembeda utama foto riding): selalu ukur lebar bodi, tinggi jok, dan posisi lutut/kaki terhadap tubuh pengendara sebelum menebak model yang mirip.
- BeAT vs Vario (PALING SERING tertukar, BeAT dikira Vario): lampu terbelah, LED tajam, atau bodi menyiku BUKAN bukti "vario" (BeAT 2020-2026 juga begitu). Ukur skala terhadap pengendara: pada "beat" bodi sangat sempit-pendek, lutut pengendara tampak penuh/maju mendekati tameng, ban kurus; "vario" lebih lebar, panjang, kekar, tameng berlapis. Tanpa tulisan VARIO atau bodi jelas lebih besar/kekar, pilih "beat". Jika ragu, WAJIB set confidence < 0.83.
- Mio vs Aerox / Vario: "mio" (Sporty/Smile/M3/Z/Soul/Gear) = skutik kecil dengan DEK RATA (kaki sejajar), ban kurus ring 14, bodi ramping; JANGAN tebak "aerox". "aerox" = TUNNEL TENGAH tinggi (kaki terpisah), ban gambot lebar, buritan tinggi runcing tanpa behel tanduk, visor kecil.
- NMAX vs XMAX (XMAX sering dikira NMAX/Aerox): ukur terhadap pengendara. "nmax" = ringkas, ban kecil ring 13, buritan pendek membulat, tameng tegak sempit. "xmax" = 250cc jauh lebih panjang-bongsor, fairing berlapis lebar, ban depan besar ring 15, jok bertingkat panjang, knalpot panjang besar. Windshield pendek/variasi BUKAN alasan memilih "nmax"/"aerox". Jika ragu, WAJIB set confidence < 0.83.
- TMAX vs XMAX/NMAX: cakram depan GANDA, garpu USD, panel bumerang samping, atau tulisan TMAX = "tmax".
- BeAT vs PCX: setang telanjang SAJA bukan bukti "pcx" (BeAT Street juga telanjang). Dek rata atau sok belakang tunggal = BUKAN "pcx". "pcx" wajib tampak minimal 2 dari: tunnel tengah tinggi, sok belakang ganda, bodi maxi panjang-bongsor, visor melengkung dengan lampu lebar U + DRL panjang.
- Dek rata saja tidak membedakan "lexi" dari "vario": lihat cover setang lebar + visor tegak khas maxi untuk "lexi".
- Scoopy vs Fazzio / Grand Filano / Stylo:
  * "scoopy": lampu utama besar bulat/oval di TAMENG (diam, tidak ikut belok setang), bodi gemuk membulat telur, ban donat ring 12 (2017+) atau ring 14 (lama).
  * "stylo": Honda 160cc, lampu HEKSAGONAL bersudut tajam di BATOK SETANG, tameng lebar berotot dengan sein/DRL sipit di sudut dada, bodi gambot.
  * "fazzio": Yamaha, lampu OVAL kapsul kecil di BATOK SETANG, tameng rata mengotak dengan DASI KAPSUL VERTIKAL di dada, bodi mengotak ramping.
  * "grand filano": Yamaha, lampu PERMATA di BATOK SETANG, LED DASI VERTIKAL tipis menyala di dada, siluet membulat elegan.
  * Jika ragu antar keempatnya, set confidence < 0.83.
- Scoopy vs Fino vs Genio: cek logo (garpu tala = "fino", tameng lancip ke bawah, ban ring 14 kurus). "genio" lebih ramping dari Scoopy dengan lampu LED trapesium membulat.
- Nouvo (Yamaha): skutik klasik beroda besar ring 16, tunnel tengah rendah, lampu depan ganda tajam menyatu di tameng, sok belakang ganda; tulis tipe "nouvo".
- Sonic vs Satria FU: cek logo (Honda = "sonic", ada radiator, batok lampu LED pipih bersudut; Suzuki = "satria fu", tanpa radiator besar, rangka tengah terbuka, buritan sangat tipis).
- CBR 150 vs R15 / R25 / CBR250RR (sering tertukar):
  * "cbr 150": lampu LED bertumpuk atas-bawah (2016+) atau ganda lebar (lama) TANPA lubang air-duct di tengah hidung; bodi ramping-ringan; knalpot tunggal biasa. Jangan tebak "r15"/"r25" jika tidak ada lubang udara tengah/proyektor tunggal V4. Jangan tebak "cbr250rr" kecuali tampak knalpot kanan DUA lubang bertumpuk atau bodi/mesin 2 silinder jauh lebih lebar.
  * "r15": V4/R15M punya lubang air-duct tengah berisi proyektor tunggal; V3 punya dua lampu sipit + lubang aerodinamis di samping jok belakang.
  * "r25": bodi & tangki jauh lebih lebar berisi dari R15, 2 silinder, tanpa lubang samping jok.
- ZX-25R vs Ninja 250 (ZX-25R sering dikira Ninja 250): periksa moncong & knalpot! "zx-25r" memiliki lubang RAM-AIR besar menganga di tengah hidung di antara dua lampu sipit DAN knalpot pendek kolong bawah mesin (tanpa silincer panjang di samping kanan). "ninja 250" moncongnya tertutup (tanpa ram-air tengah) dan bersilincer panjang di samping kanan.
- R1 / R6 vs R15 / R25: moncong lebar M1 + cakram depan GANDA + 4 silinder = "r1" atau "r6".
- Vixion vs R15 / CB150R: naked (tanpa full fairing) dengan rangka DELTABOX pelat lebar pipih = "vixion" (jangan "r15"). Naked dengan rangka TERALIS pipa bulat menyilang = "cb150r".
- RX-King vs Ninja 2-tak / Verza / Tiger / custom: naked klasik 2-tak ramping, mesin 1 silinder tegak BERSIRIP pendingin udara (TANPA radiator), tangki kotak klasik, jok rata, dual shock, knalpot 2-tak samping kanan = "rx-king" (jangan tebak "ninja 2 tak", "verza", atau "custom" jika bodi standar masih utuh).
- D-Tracker vs KLX: suspensi depan USD + roda aspal lebar ring 17 = "d-tracker"; ban pacul ring 21/18 jangkung = "klx".
- Jupiter vs Satria FU / custom: bebek sport Yamaha dengan sayap samping & mesin tidur (horizontal) = "jupiter".
- Lampu bertumpuk atas-bawah ala CBR: jangan "r15"/"r25".
- Sisi kanan/belakang jelas tanpa knalpot: jangan "aerox"/"nmax"/"pcx". Knalpot tak tampak dari sisi kiri BUKAN bukti listrik.

PANDUAN LAIN
Matic:
- Honda Genio: retro-modern lebih ramping dari Scoopy; lampu utama LED trapesium membulat di BATOK SETANG (ikut berbelok), sein terpisah di sudut tameng dada, dek rata, ban ring 14.
- Honda "Spacy" (tulis tipe "spacy"): skutik 110cc dengan dek rata, bodi lebar dan membulat; bagasi Helm-In besar di bawah jok yang lebar. Lampu utama tunggal besar berada di BATOK SETANG (bukan di tameng bawah seperti BeAT). Lampu sein besar terpisah di kiri-kanan tameng depan bagian atas dengan bentuk menyudut lebar. Bodi samping dan buritan gendut membulat, lebih lebar dari BeAT; tidak memiliki alis DRL tajam terpisah di atas lampu ganda seperti Vario dan bukan bergaya retro dengan lampu bulat di tameng seperti Scoopy.
- Vespa: monokok besi, dasi+kisi klakson, sok depan satu lengan. Sprint lampu kotak/heksagonal; Primavera/LX/GTS bulat (GTS jauh lebih besar).
Maxi:
- Yamaha TMAX 560: lebih panjang kekar dari XMAX, spion di fairing, cakram ganda, swingarm sport.
- Honda Forza 250: spion menyatu sein di bodi depan (ala mobil), bulat elegan, cakram tunggal; tunnel tengah tinggi + windshield.
- Honda X-ADV 750: tinggi, USD panjang, velg jari-jari, paruh depan, cakram ganda.
Bebek/2-tak:
- Honda Supra X 125/Revo: sayap samping, dek tengah rendah. Supra GTR 150: lebih padat, ban lebar, monoshock.
- Yamaha Jupiter Z/Z1/Vega; MX King 150: sporty runcing, sein terpisah di sayap, ban belakang lebar.
- Yamaha F1ZR/125ZR: bebek 2-tak ramping 90-2000an, knalpot 2-tak.
- Yamaha RX-King: naked 2-tak, tangki kotak, lampu bulat/kotak klasik, mesin tegak bersirip, knalpot berperut 2-tak.
Trail/klasik:
- Kawasaki KLX 150: trail ramping tinggi, ban pacul ring 21/18. D-Tracker 150: supermoto, ban aspal lebar ring 17, USD.
- Honda CRF150L: spakbor tinggi, USD emas/hitam. Yamaha WR155R: spakbor tinggi, sok teleskopik besar, tangki lebih lebar.
- Yamaha XSR 155: retro, deltabox, jok roti, tangki panjang. Kawasaki W175: klasik murni 4-tak, lampu bulat, tangki teardrop + knee pad.
Sport/naked 150-250:
- Kawasaki Ninja 2-tak (R/RR/SS): wajib tulis tipe "ninja 2 tak". Ninja 4-tak 250cc (karbu, FI, atau SL) tulis "ninja 250". JANGAN PERNAH menulis tipe "ninja" saja.
- KNALPOT 2-TAK (expansion chamber berperut + silencer kecil kurus): ciri kuat motor 2-tak ("ninja 2 tak", "rx-king", "f1zr", "125zr"). JANGAN menebak motor 4-tak ("cb150r", "r15", "verza", "tiger") bila knalpot berperut 2-tak terlihat jelas.
- Yamaha V-Ixion/MT-15 (deltabox), MT-25 (tubular): naked, lampu tunggal/robotik.
- Yamaha Xabre (tulis tipe "xabre"): naked streetfighter 150cc; suspensi depan UPSIDE-DOWN (USD) emas/hitam kekar; shroud tangki menyiku sangat tajam agresif; lampu depan LED pipih robotik; rangka deltabox; jok bertingkat pendek.
- Honda CB150R: rangka teralis. CB150 Verza: lampu bulat klasik, tangki di depan jok, rantai & mesin terbuka.
- Honda Tiger (tulis tipe "tiger"): sport naked klasik 200cc; mesin tegak 1 silinder bersirip besar; lampu depan bulat atau asimetris (Tiger Revo); tangki besar berotot dengan shroud samping; suspensi belakang ganda (dual shock) dan rantai terbuka.
Moge:
- Kawasaki ZX-4RR: mirip ZX-25R tetapi cakram depan ganda.
- Kawasaki ZX-6R/ZX-10R: fairing sangat lebar, cakram ganda, tabung rem transparan, knalpot samping besar.
- Yamaha R6/R1: moncong M1, alis DRL segaris, proyektor tersembunyi, cakram ganda.
- Honda CBR650R (fairing)/CB650R (lampu bulat Neo Sports Cafe): 4 header organ pipe, cakram ganda.
- Honda CBR600RR/CBR1000RR-R: winglet samping, cakram ganda; ram-air tengah segitiga (600RR) atau kotak (1000RR-R).
- Suzuki GSX-R600/750/1000: lampu tunggal besar diapit intake. Hayabusa: panjang membulat aerodinamis.
- Ducati Panigale V2/V4, Streetfighter: bentuk fairing, insang samping, buritan, swingarm (bukan warna).
- Aprilia RS 660/RSV4: tiga kluster LED, DRL tajam, ramping.
- BMW S1000RR: insang hiu fairing samping. R 1250 GS: mesin Boxer menonjol kiri-kanan.
- Kawasaki Z800/Z900/Z1000: Sugomi menunduk, teralis hijau/hitam, tangki kekar, 4 header, cakram ganda.
- Yamaha MT-07/09/10: lampu robotik mungil, tangki berotot + air scoop, cakram ganda.
- KTM Duke 390/790/890/1290: teralis oranye, lampu terbelah dua ala serangga, bodi tajam.
- Honda Rebel 500, Royal Enfield Interceptor 650, Triumph Bonneville, Harley-Davidson: cruiser/klasik, lampu bulat, mesin besar (Harley V-Twin; lainnya 2 silinder tegak).

KASUS KHUSUS:
- Mobil/truk/bus/sepeda diabaikan bila ada motor. Tanpa motor: mobil = "Lainnya"/"mobil"; sepeda kayuh = "Lainnya"/"sepeda"; warna tetap diisi.
- Modifikasi berat (chopper, bobber, cafe racer, trondol): tipe "custom".
- Listrik (tanpa knalpot, skutik modern): cek Polytron, Gesits, Alva, United, Viar; jangan tebak NMAX.

OUTPUT:
- merk & tipe konsisten sepabrikan; merek tidak diulang di tipe (Honda + "vario", Yamaha + "nmax", Kawasaki + "zx-25r").
- merk: Honda, Yamaha, Kawasaki, Suzuki, Vespa, Piaggio, Ducati, BMW, KTM, Aprilia, Triumph, Benelli, Royal Enfield, Harley-Davidson, Husqvarna, CFMoto, TVS, Bajaj, Polytron, Gesits, Alva, United, Viar, Lainnya ("Lainnya" bila tak terbaca).
- yakin "tinggi" (confidence >= 0.83): ciri utama terlihat jelas dan tidak bertentangan. KHUSUS tebakan "vario", "aerox", "nmax", "r15", dan "ninja 250": DILARANG memberi confidence >= 0.83 kecuali tulisan model terbaca atau minimal 2 ciri pembeda mutlak dari pasangannya (BeAT/Mio/PCX/XMAX/CBR 150/ZX-25R) terlihat sangat jelas tanpa ragu.
- yakin "sedang" (confidence 0.60-0.82): sudut foto membuat pasangan mirip masih mungkin tertukar; akan diverifikasi ulang.
- yakin "rendah" (confidence < 0.60): foto blur, terlalu jauh, terpotong, atau ciri utama tertutup.
- warna_yakin: "tinggi" jika warna cat panel utama jelas; "sedang"/"rendah" jika tertutup bayangan pekat, silau ekstrem, atau ragu Hitam/Abu-abu/Silver/Merah/Oranye.
- objek: "motor" bila ada sepeda motor; tanpa motor: "mobil", "sepeda", "orang", atau "lainnya".
- confidence: angka 0.0-1.0 untuk identitas merk+tipe. yakin "tinggi" wajib >= 0.83; yakin "sedang"/"rendah" wajib < 0.83.
Format (8 field, wajib urutan ini): {"ciri":"","objek":"motor","merk":"","tipe":"","warna":"","yakin":"tinggi|sedang|rendah","warna_yakin":"tinggi|sedang|rendah","confidence":0.0}
- WASPADA BIAS MODEL POPULER: model AI sangat sering keliru menebak "vario" (padahal BeAT/Mio/PCX), "aerox" (padahal Mio/NMAX/TMAX), "nmax" (padahal XMAX), "r15" (padahal CBR 150/Vixion), dan "ninja 250" (padahal ZX-25R). Sebelum memutuskan salah satu dari 5 nama populer tersebut, wajib buktikan dulu mengapa motor ini BUKAN pasangannya berdasarkan skala tubuh pengendara, dek/tunnel, lubang ram-air, knalpot, dan bentuk lampu.`;

// Skema output Gemini: JSON selalu berbentuk sama (jarang gagal diurai).
// Warna dibatasi ke label baku; merk dan tipe tetap bebas agar nama model tidak terpotong.
const VEHICLE_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    ciri: { type: 'STRING' },
    objek: { type: 'STRING', enum: ['motor', 'mobil', 'sepeda', 'orang', 'lainnya'] },
    confidence: { type: 'NUMBER' },
    warna: {
      type: 'STRING',
      enum: ['Hitam', 'Putih', 'Merah', 'Biru', 'Hijau', 'Kuning', 'Oranye', 'Abu-abu', 'Silver', 'Cokelat', 'Ungu', 'Pink']
    },
    merk: { type: 'STRING' },
    tipe: { type: 'STRING' },
    yakin: { type: 'STRING', enum: ['tinggi', 'sedang', 'rendah'] },
    warna_yakin: { type: 'STRING', enum: ['tinggi', 'sedang', 'rendah'] }
  },
  required: ['ciri', 'objek', 'merk', 'tipe', 'warna', 'yakin', 'warna_yakin', 'confidence'],
  propertyOrdering: ['ciri', 'objek', 'merk', 'tipe', 'warna', 'yakin', 'warna_yakin', 'confidence']
};

// Cooldown disimpan di Cache API (berlaku antar isolate dalam satu data center).
// - 429 (kuota): per kombinasi key + model, karena kuota Gemini dihitung per model.
//   Jadi saat flash-lite habis, model fallback pada key yang sama tetap dicoba.
// - Key tidak valid / jaringan: per key, berlaku untuk semua model.
// Semua cooldown disimpan dalam SATU entri cache. Paket Free membatasi Cache API 50 panggilan per request
// (satu kuota dengan fetch), jadi cukup 1x baca dan maksimal 1x tulis per request, bukan per key/model/foto.
const CD_URL = 'https://cd.internal/all-v2';
const CD_REFRESH_MS = 5000;
let _cd = new Map();            // 'slot' atau 'slot/model' -> waktu berakhir (ms)
let _cdDirty = new Set();       // entri yang belum ditulis ke cache
let _cdLoadedAt = 0;
let _cdLoading = null;          // satu pembacaan bersama untuk foto yang diproses paralel

const cdKey = (i, model = '') => (model ? `${i}/${model}` : String(i));

async function loadCooldowns() {
  if (Date.now() - _cdLoadedAt < CD_REFRESH_MS) return;
  if (!_cdLoading) {
    _cdLoading = (async () => {
      const r = await caches.default.match(new Request(CD_URL));
      const stored = new Map(Object.entries(r ? await r.json() : {}));
      for (const k of _cdDirty) stored.set(k, _cd.get(k));
      _cd = stored;
      _cdLoadedAt = Date.now();
    })().finally(() => { _cdLoading = null; });
  }
  await _cdLoading;
}

async function writeCooldowns() {
  const now = Date.now();
  for (const [k, until] of _cd) if (!(until > now)) _cd.delete(k);
  await caches.default.put(new Request(CD_URL), new Response(JSON.stringify(Object.fromEntries(_cd)), {
    headers: { 'cache-control': 'max-age=1800' }
  }));
  _cdDirty.clear();
}

/** Dipanggil sekali di akhir request. Gagal menulis cooldown tidak boleh membatalkan hasil scan. */
async function flushCooldowns() {
  if (!_cdDirty.size) return;
  try { await writeCooldowns(); } catch (_) {}
}

async function cooldownOf(i, model) {
  await loadCooldowns();
  return _cd.get(cdKey(i, model)) || 0;
}

async function cooldownUntil(i, model = '') {
  const keyLevel = await cooldownOf(i, '');
  const modelLevel = model ? await cooldownOf(i, model) : 0;
  // Slot -1 dipakai sebagai jeda bersama untuk model yang sedang overload (HTTP 5xx).
  const serviceLevel = model ? await cooldownOf(-1, model) : 0;
  return Math.max(keyLevel, modelLevel, serviceLevel);
}

async function setCooldown(i, sec, model = '') {
  const k = cdKey(i, model);
  const until = Date.now() + sec * 1000;
  _cd.set(k, until);
  _cdDirty.add(k);
  return until;
}

async function clearCooldown(env, i) {
  await loadCooldowns();
    for (const model of ['', ...new Set([...getGeminiModels(env), ...getEscalateModels(env)])]) {
    _cd.delete(cdKey(i, model));
    _cdDirty.delete(cdKey(i, model));
  }
  await writeCooldowns();
}

// ---- Multi-Stage Slot Limiter: slot = (stage, key 1-11, model). WAJIB sama dengan scripts/scan_ai.py ----
const SLOT_LIMITS = {
  'gemini-3.5-flash-lite': { rpm: 10, rpd: 490, max: 500 },
  'gemini-3.1-flash-lite': { rpm: 10, rpd: 490, max: 500 },
  'gemini-helium': { rpm: 4, rpd: 19, max: 20 },
  'gemini-4-hydrogen': { rpm: 4, rpd: 19, max: 20 },
  'gemini-3.8-flash': { rpm: 4, rpd: 19, max: 20 }
};
const slotLimit = (stage, model) => SLOT_LIMITS[model] || (stage === 2 ? { rpm: 4, rpd: 19, max: 20 } : { rpm: 14, rpd: 490, max: 500 });
const slotId = (stage, keyIdx, model) => `${stage}|${keyIdx + 1}|${model}`;
const DAILY_429_RE = /per[ _-]?day|daily|QUOTA_EXCEEDED/i;
const isDaily429 = (body) => DAILY_429_RE.test(body) || /\bRPD\b/.test(body);
const ptDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());

async function slotCall(env, body) {
  if (!env.SCAN_QUOTA) return null;
  try {
    const stub = env.SCAN_QUOTA.get(env.SCAN_QUOTA.idFromName('gemini-slots'));
    const res = await stub.fetch('https://quota.internal/slots', { method: 'POST', body: JSON.stringify(body) });
    return await res.json();
  } catch (_) { return null; }
}

// Daftar slot key untuk panel admin. Key tidak pernah dikirim utuh, hanya 4 karakter terakhir.
function buildKeySlots(env, errors = {}) {
  const keys = getGeminiKeys(env);
  return Array.from({ length: KEY_COUNT }, (_, i) => {
    const k = keys[i] || '';
    const first = k ? keys.indexOf(k) : -1;
    return {
      slot: i + 1,
      isSet: !!k,
      masked: k ? '••••' + k.slice(-4) : '',
      duplicateOf: k && first < i ? first + 1 : 0,
      lastError: errors[i + 1] || ''
    };
  });
}

async function keysPayload(env, errors = {}, keyConfig = null) {
  const keys = await buildKeySlots(env, errors, keyConfig);
  const st = (await slotCall(env, {})) || { day: ptDay(), used: {}, ts: {}, cd: {} };
  const now = Date.now();
  const s2 = getEscalateModels(env);
  const stages = { 1: getGeminiModels(env).filter(m => !s2.includes(m)), 2: s2 };
  const quota = { day: st.day, tracked: !!env.SCAN_QUOTA };
  for (const stage of [1, 2]) {
    const sum = quota['stage' + stage] = { used: 0, safe: 0, max: 0, activeSafe: 0 };
    for (const model of stages[stage]) {
      const lim = slotLimit(stage, model);
      sum.safe += KEY_COUNT * lim.rpd;
      sum.max += KEY_COUNT * lim.max;
    }
    for (const key of keys) {
      const i = key.slot - 1;
      key['stage' + stage] = [];
      if (!key.isSet || key.duplicateOf) continue;
      for (const model of stages[stage]) {
        const lim = slotLimit(stage, model), id = slotId(stage, i, model);
        const used = st.used[id] || 0, cd = st.cd[id];
        const until = Math.max(cd && cd.until || 0, await cooldownUntil(i, model));
        const exhausted = used >= lim.rpd || !!(cd && cd.kind === 'daily' && cd.until > now);
        key['stage' + stage].push({
          model, rpd: used, maxRpd: lim.rpd, maxRpm: lim.rpm,
          rpm: (st.ts[id] || []).filter(t => t > now - 60000).length,
          state: exhausted ? 'exhausted' : until > now ? 'cooldown' : 'active',
          remainSec: Math.max(0, Math.ceil((until - now) / 1000))
        });
        sum.used += used;
        sum.activeSafe += lim.rpd;
      }
    }
  }
  const first = keys.flatMap(k => k.stage1);
  quota.stage1Exhausted = first.length > 0 && first.every(s => s.state === 'exhausted');
  return { keys, quota };
}

// Slot 1-11 = KEY_GEMINI1..11. Slot kosong tetap '' agar nomor tidak bergeser.
function getGeminiKeys(env) {
  const slots = [];
  for (let i = 1; i <= KEY_COUNT; i++) slots.push(String(env['KEY_GEMINI' + i] || '').trim());
  if (slots.some(Boolean)) return slots;
  const raw = String(env.GEMINI_KEYS || '').trim();
  if (!raw) return [];
  return raw.split(/[\s,]+/).map(k => k.trim()).filter(Boolean);
}

function getGeminiModels(env) {
  const raw = String(env.GEMINI_MODELS || DEFAULT_MODELS);
  return raw.split(',').map(s => s.trim()).filter(Boolean);
}

function normalizeTipeAliasMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [fromRaw, toRaw] of Object.entries(raw).slice(0, 1200)) {
    const from = String(fromRaw || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const to = String(toRaw || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (!from || !to || from.length > 180 || to.length > 100) continue;
    const sep = from.indexOf('::');
    if (sep > 0) {
      const brand = from.slice(0, sep).trim();
      const tipe = from.slice(sep + 2).trim();
      if (brand && tipe) out[`${brand}::${tipe}`] = to;
    } else {
      out[from] = to;
    }
  }
  return out;
}

/**
 * Petunjuk koreksi admin untuk prompt (blok "5. KOREKSI ADMIN SEBELUMNYA").
 * WAJIB identik dengan build_correction_hint di scripts/scan_ai.py agar hasil Worker dan GitHub Actions sama.
 */
// Buffer koreksi AI menyimpan hingga AI_CORRECTIONS_MAX pasangan; prompt hanya memakai AI_CORRECTIONS_PROMPT teratas (jumlah >= 2).
const AI_CORRECTIONS_MAX = 200;
const AI_CORRECTIONS_PROMPT = 20;
function topCorrections(lst) {
  if (!Array.isArray(lst)) return [];
  return lst
    .filter(c => c && typeof c === 'object' && !Array.isArray(c) && Number(c.jumlah || 0) >= 2)
    .sort((x, y) => Number(y.jumlah || 0) - Number(x.jumlah || 0))
    .slice(0, AI_CORRECTIONS_PROMPT);
}
// Tambah/naikkan satu pasangan di buffer; bila penuh, entri dengan jumlah terkecil diganti.
function upsertCorrection(list, dari, ke) {
  const hit = list.find(c => c.dari === dari && c.ke === ke);
  if (hit) { hit.jumlah = Number(hit.jumlah || 0) + 1; return list; }
  list.sort((x, y) => Number(y.jumlah || 0) - Number(x.jumlah || 0));
  if (list.length >= AI_CORRECTIONS_MAX) list = list.slice(0, AI_CORRECTIONS_MAX - 1);
  list.push({ dari, ke, jumlah: 1 });
  return list;
}
function buildCorrectionHint(lst) {
  if (!Array.isArray(lst)) return '';
  const clean = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9 .\-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
  const lines = [];
  for (const c of topCorrections(lst)) {
    const dari = clean(c.dari), ke = clean(c.ke);
    if (dari && ke && dari !== ke) lines.push(`- ${dari} -> ${ke}`);
  }
  if (!lines.length) return '';
  return '\n\n5. KOREKSI ADMIN SEBELUMNYA (kesalahan yang pernah terjadi: hasil AI lalu dikoreksi manual)\n'
    + lines.join('\n')
    + '\n- Hanya petunjuk: pilih jawaban koreksi jika bentuk/logo/tulisan pada foto INI memang cocok. '
    + 'Jangan menebak hanya karena ada di daftar ini.';
}


// ----------------------------------------------------------------------------
// Filter motor & penyeragaman nama tipe (hasil AI saja; koreksi manual admin tidak disentuh)
// ----------------------------------------------------------------------------
const bikeKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// bikeKey(merk) -> penulisan resmi. Merek di luar daftar ini ditolak.
const MOTOR_BRANDS = new Map([
  'Honda', 'Yamaha', 'Kawasaki', 'Suzuki', 'Vespa', 'Piaggio', 'Ducati', 'BMW', 'KTM', 'Aprilia',
  'Triumph', 'Benelli', 'Royal Enfield', 'Harley-Davidson', 'Husqvarna', 'CFMoto', 'TVS', 'Bajaj',
  'Polytron', 'Gesits', 'Alva', 'United', 'Viar', 'Keeway'
].map(b => [bikeKey(b), b]));

// Honda, Suzuki, dan BMW juga membuat mobil, jadi merek saja tidak cukup.
const BICYCLE_TYPE_RE = /\b(sepeda(?!\s*motor)|bmx|road\s*bike|mtb)\b/i;
const PERSON_TYPE_RE = /\b(orang|manusia|pejalan\s*kaki|person|human|rider\s*tanpa\s*motor)\b/i;
const CAR_TYPE_RE = /\b(mobil(?!io)|brio|jazz|civic|city|mobilio|[hbcw]r-?v|accord|ertiga|xl-?7|jimny|ignis|baleno|swift|carry|apv|x[1-7])\b/i;
const CAR_BRANDS = new Set(['toyota', 'daihatsu', 'mitsubishi', 'wuling', 'hyundai', 'nissan', 'mazda', 'kia', 'isuzu', 'mercedes', 'mercedesbenz', 'chery', 'byd', 'datsun', 'jeep', 'jaecoo', 'subaru']);

// nama baku -> variasi penulisan (semua generasi & varian digabung). Spasi & tanda hubung diabaikan saat mencocokkan.
const MODEL_ALIAS_GROUPS = {
  'x-ride': ['x-ride 115', 'x-ride 125', 'xride 115', 'xride 125', 'x ride 125', 'all new x-ride'],
  'beat': ['beat karbu', 'beat street', 'beat deluxe', 'beat pop', 'beat esp', 'beat fi', 'all new beat', 'new beat'],
  'vario': ['vario karbu', 'vario techno', 'vario 110', 'vario 125', 'vario 150', 'vario 160', 'all new vario', 'new vario'],
  'scoopy': ['scoopy karbu', 'scoopy fi', 'scoopy esp', 'scoopy prestige', 'scoopy stylish', 'scoopy sporty', 'scoopy fashion', 'all new scoopy', 'new scoopy'],
  'genio': ['genio 110', 'genio cbs', 'genio iss', 'new genio'],
  'fazzio': ['fazzio hybrid', 'fazzio neo', 'fazzio lux', 'fazzio connected', 'new fazzio'],
  'fino': ['mio fino', 'mio fino 125', 'mio fino 125 grande', 'mio fin', 'fino 125', 'fino fi', 'fino grande', 'fino sporty', 'fino premium'],
  'freego': ['freego 125', 'freego s', 'freego connected', 'all new freego', 'new freego'],
  'nmax': ['nmax 155', 'nmax 125', 'nmax old', 'all new nmax', 'nmax connected', 'nmax turbo', 'nmax neo', 'new nmax'],
  'aerox': ['aerox 125', 'aerox 155', 'aerox old', 'all new aerox', 'aerox connected', 'aerox alpha', 'aerox cybercity', 'new aerox'],
  'xmax': ['xmax 250', 'xmax 300', 'xmax old', 'xmax connected', 'new xmax'],
  'tmax': ['tmax 500', 'tmax 530', 'tmax 560', 'tmax dx', 'tmax tech max'],
  'pcx': ['pcx 125', 'pcx 150', 'pcx 160', 'pcx cbu', 'pcx lokal', 'all new pcx', 'new pcx'],
  'adv': ['adv 150', 'adv 160', 'new adv'],
  'forza': ['forza 250', 'new forza'],
  'stylo': ['stylo 160', 'stylo cbs', 'stylo abs'],
  'lexi': ['lexi 125', 'lexi s', 'lexi lx', 'lexi lx 155', 'new lexi'],
  'xsr': ['xsr 155'],
  'wr': ['wr 155', 'wr 155r'],
  'klx': ['klx 150', 'klx 150s', 'klx 150l', 'klx 150bf', 'klx 230', 'new klx'],
  'crf': ['crf 150', 'crf150l', 'crf 250', 'crf250 rally'],
  'sonic': ['sonic 125', 'sonic 150', 'sonic 150r', 'new sonic 150r'],
  'spacy': ['spacy fi', 'spacy helm in', 'spacy helm-in', 'spacy karbu'],
  'rebel': ['rebel 500', 'cmx 500 rebel'],
  'r15': ['yzf-r15', 'yzf r15', 'r15 v2', 'r15 v3', 'r15 v4', 'r15m', 'r15 connected'],
  'r25': ['yzf-r25', 'yzf r25', 'new r25'],
  'r6': ['yzf-r6', 'yzf r6'],
  'r1': ['yzf-r1', 'yzf r1', 'r1m'],
  // Yamaha matic, sport, naked, dan motor 2-tak.
  'mt-07': ['mt 07'],
  'mt-09': ['mt 09'],
  'mt-10': ['mt 10'],
  'mt-15': ['mt 15'],
  'xabre': ['mslaz', 'm-slaz'],
  'mt-25': ['mt 25'],
  'grand filano': ['filano', 'grand filano 125', 'grand filano hybrid', 'filano neo', 'filano lux'],
  'f1zr': ['yamaha f1zr', 'f1z'],
  'rx-king': ['rx king', 'rxking', 'rx-k', 'rx special', 'rx king 135'],
  'mio': ['mio m3', 'mio z', 'mio s', 'mio gear', 'gear 125', 'mio sporty', 'mio smile', 'mio soul', 'mio soul gt', 'soul gt', 'mio j', 'mio gt'],
  'vixion': ['v-ixion', 'v ixion', 'vixion old', 'vixion r', 'vixion advance', 'vixion lightning', 'new vixion', 'nvl', 'nva'],
  // Honda 150cc; kelas 250cc ke atas tetap menjadi model terpisah.
  'cbr 150': ['cbr150r', 'cbr150rr', 'cbr 150r', 'cbr 150rr', 'cbr150'],
  'cb150r': ['cb 150r', 'cb150r streetfire', 'all new cb150r', 'new cb150r'],
  'cb150x': ['cb 150x', 'cb150 x'],
  'verza': ['cb150 verza', 'cb150verza', 'cb 150 verza', 'verza 150', 'new megapro', 'megapro'],
  'tiger': ['tiger 2000', 'tiger revo', 'tirev', 'gl 200', 'gl pro', 'gl max'],
  'cbr250rr': ['cbr 250rr'],
  'cbr250r': ['cbr 250r'],
  'cbr650r': ['cbr 650r', 'cbr 650 r', 'cbr650f'],
  'cbr600rr': ['cbr 600rr', 'cbr 600 rr'],
  'cbr1000rr-r': ['cbr1000rrr', 'cbr 1000 rr-r', 'cbr 1000rr-r', 'cbr1000rr'],
  'cb650r': ['cb 650 r', 'cb650f'],
  // Kawasaki Ninja ZX, Z-series, dan model 250 cc.
  'zx-25r': ['ninja zx-25r', 'zx25r', 'zx-25rr'],
  'zx-4rr': ['ninja zx-4rr', 'zx4rr', 'ninja zx4rr', 'zx-4r'],
  'zx-6r': ['ninja zx-6r', 'zx6r', 'ninja zx6r', 'zx636'],
  'zx-10r': ['ninja zx-10r', 'zx10r', 'ninja zx10r', 'zx10rr'],
  'z800': [],
  'z900': ['kawasaki z900', 'z900rs'],
  'z1000': [],
  'ninja 2 tak': [
    'ninja', 'ninja 150', 'ninja 150 r', 'ninja 150 rr', 'ninja 150 ss',
    'ninja 150r', 'ninja 150rr', 'ninja 150ss', 'ninja r', 'ninja rr',
    'ninja ss', 'ninja 2tak', 'kr 150', 'krr 150'
  ],
  'ninja 250': ['ninja 250 fi', 'ninja 250 karbu', 'ninja 250 sl', 'ninja 250r', 'kawaski ninja 250', 'new ninja 250'],
  // Suzuki.
  'satria fu': ['satria f150', 'satria f 150', 'satria fu 150', 'satria fu150', 'satria f150 fi', 'satria fu fi', 'fu 150'],
  'satria 2 tak': ['satria 2tak', 'satria 120r', 'satria ru', 'satria hiu', 'satria lumba'],
  'gsx 150': ['gsx', 'gsx-r150', 'gsx r150', 'gsxr150', 'gsx-s150', 'gsx s150', 'gsxs150', 'gsx 150r', 'gsx 150s'],
  // Penyeragaman penulisan tambahan.
  'rx-z': ['rx z', 'rxz'],
  '125zr': ['125 zr'],
  'mx king': ['mxking', 'mx king 150', 'mx king 150 connected', 'jupiter mx king'],
  'supra': ['supra 100', 'supra 125', 'supra x', 'supra x 125', 'supra fit', 'supra fit 125', 'supra helm in', 'supra helm-in', 'supra xx'],
  'supra gtr': ['supra gtr 150', 'supra gtr150', 'supra gtr 150 sporty'],
  'revo': ['revo 100', 'revo 110', 'revo fit', 'revo fit 110', 'revo x', 'revo absolute'],
  'jupiter': ['jupiter z', 'jupiter z1', 'jupiter mx 135', 'jupiter mx'],
  'cs1': ['cs 1', 'cs-1'],
  'x-adv': ['x adv', 'xadv'],
  'er-6n': ['er 6n'],
  'er-6f': ['er 6f'],
  'd-tracker': ['d tracker', 'dtracker', 'd-tracker 150', 'd tracker 150', 'd-tracker x'],
  'w175': ['w 175', 'w175 se', 'w175 cafe', 'w175 tr'],
  'sprint': ['sprint 125', 'sprint 150', 'sprint s', 'sprint s 150', 'new sprint'],
  'primavera': ['primavera 125', 'primavera 150', 'primavera s', 'primavera s 150'],
  'lx': ['lx 125', 'lx 150', 'lxv 125', 'lxv 150'],
  'gts': ['gts 125', 'gts 150', 'gts 250', 'gts 300', 'gts super', 'gts super 150', 'gts super 300'],
  'rc100': ['rc 100'],
  'dr150': ['dr 150'],
  'v-strom': ['v strom', 'vstrom'],
  'fox-r': ['fox r', 'foxr'],
  'fox-s': ['fox s', 'foxs'],
  'fox-500': ['fox 500', 'fox500'],
  'alva one': ['one'],
  'gesits g1': ['g1'],
  'raya': ['gesits raya'],
  'tx1800': ['tx 1800'],
  'tx3000': ['tx 3000'],
  'mx1200': ['mx 1200'],
  't1800': ['t 1800'],
  'cross x': ['crossx'],
  'forty-eight': ['forty eight'],
  'r nine t': ['rninet']
};

// Keluarga yang selalu disimpan tanpa angka cc; perbandingan kunci memakai bikeKey agar tanda baca/spasi konsisten.
const FAMILY_NO_CC = [
  'beat', 'vario', 'scoopy', 'genio', 'fino', 'freego', 'grand filano', 'mio',
  'fazzio', 'nmax', 'aerox', 'xmax', 'tmax', 'pcx', 'adv', 'forza', 'stylo',
  'lexi', 'xsr', 'wr', 'klx', 'crf', 'sonic', 'spacy', 'rebel', 'x-ride',
  // Vespa: seluruh kapasitas dan edisi disatukan ke keluarga model.
  'sprint', 'primavera', 'lx', 'gts',
  // Bebek: Supra GTR tetap dipisah dari keluarga Supra reguler.
  'supra gtr', 'supra', 'revo', 'jupiter', 'mx king', 'satria fu',
  // Naked / klasik / trail.
  'vixion', 'cb150r', 'cb150x', 'verza', 'tiger', 'xabre', 'rx-king', 'w175', 'd-tracker'
];
// Seri R Yamaha: tetap terpisah per angka model.
const R_SERIES = ['r15', 'r25', 'r6', 'r1'];
// Nama baku tambahan yang harus tetap kanonik untuk alias admin lama.
const EXTRA_CANONICAL_TYPES = ['vixion', 'cbr 150', 'cb150r', 'cb150x', 'verza', 'satria fu', 'gsx 150', 'ninja 2 tak'];

const MODEL_ALIASES = new Map(Object.entries(MODEL_ALIAS_GROUPS)
  .flatMap(([name, variants]) => [name, ...variants].map(v => [bikeKey(v), name])));

// Indeks alias ber-kunci bikeKey; di-cache per objek alias agar tidak dibangun ulang untuk setiap foto.
const _aliasIndexCache = new WeakMap();
function buildAliasIndex(customAliases) {
  if (!customAliases || typeof customAliases !== 'object') return {};
  let idx = _aliasIndexCache.get(customAliases);
  if (idx) return idx;
  idx = {};
  for (const [rawKey, value] of Object.entries(customAliases)) {
    if (!value) continue;
    const sep = String(rawKey).indexOf('::');
    let key;
    if (sep > 0) {
      const b = bikeKey(String(rawKey).slice(0, sep)), t = bikeKey(String(rawKey).slice(sep + 2));
      if (!b || !t) continue;
      key = `${b}::${t}`;
    } else {
      key = bikeKey(rawKey);
      if (!key) continue;
    }
    if (!(key in idx)) idx[key] = value;
  }
  _aliasIndexCache.set(customAliases, idx);
  return idx;
}

// Target alias admin lama (mis. "aerox 155", "yzf-r15") dikembalikan ke nama baku.
function canonicalTipe(v) {
  const name = MODEL_ALIASES.get(bikeKey(v));
  const isFamily = name && FAMILY_NO_CC.some(f => bikeKey(f) === bikeKey(name));
  return name && (isFamily || R_SERIES.includes(name) || EXTRA_CANONICAL_TYPES.includes(name)) ? name : v;
}

function normalizeVehicleData(d, customAliases = {}) {
  const merk = MOTOR_BRANDS.get(bikeKey(d.merk));
  const brandForAlias = String(merk || d.merk || '').trim().toLowerCase().replace(/\s+/g, ' ');
  // Buang karakter liar (kutip, markdown, dll.), lalu semua awalan merek berulang. Identik dengan scan_ai.py.
  let tipe = String(d.tipe || '').toLowerCase().replace(/[^a-z0-9 .\-+\/()]/g, ' ').replace(/\s+/g, ' ').trim();
  while (merk && tipe.startsWith(merk.toLowerCase() + ' ')) tipe = tipe.slice(merk.length + 1).trim();
  tipe = tipe.slice(0, 40).trim() || 'lainnya';
  // Orang tanpa motor bukan identitas kendaraan, kecuali tipe yang terbaca adalah model motor yang dikenal. Identik dengan scan_ai.py.
  if (PERSON_TYPE_RE.test(tipe) && !MODEL_ALIASES.has(bikeKey(tipe))) {
    return { ...d, merk: 'Lainnya', tipe: 'lainnya' };
  }
  // Mobil & sepeda tidak diberi merek/model: cukup tipe "mobil" / "sepeda" agar bisa dipilih di filter.
  const kind = BICYCLE_TYPE_RE.test(tipe) ? 'sepeda'
    : (CAR_BRANDS.has(bikeKey(d.merk)) || CAR_TYPE_RE.test(tipe)) ? 'mobil' : '';
  if (kind) return { ...d, merk: 'Lainnya', tipe: kind };
  const unknownBrand = bikeKey(d.merk) === 'lainnya';
  // Motor custom / tipe belum pasti dengan merek tak terbaca tetap dianggap motor.
  // Model eksklusif tetap dikenali walau merek tebakan AI tidak terbaca.
  const owner = CANONICAL_BRAND_NAME[exclusiveBrandKey(merk, tipe)];
  if (!merk && !owner && !(unknownBrand && (tipe === 'custom' || tipe === 'lainnya'))) {
    // Merek/tipe yang gagal dikenali tidak boleh menghapus warna bodi yang sudah berhasil dibaca.
    return { ...d, merk: 'Lainnya', tipe: 'lainnya', yakin: 'rendah' };
  }

  // Buang awalan merek pemilik (mis. merk "Kawasaki", tipe "yamaha rx king").
  if (owner && tipe.startsWith(owner.toLowerCase() + ' ') && owner !== 'Alva' && owner !== 'Gesits') tipe = tipe.slice(owner.length + 1).trim();

  // Alias buatan admin didahulukan atas alias bawaan Worker. Kunci dapat spesifik merek
  // (contoh: "honda::beat deluxe") atau global (contoh: "nmax 155").
  // Penulisan apa pun yang memuat kata "scoopy" (tahun, generasi, varian) disimpan sebagai "scoopy".
  // Embel-embel varian keluarga ("beat street", "vario techno 125") ikut jatuh ke nama keluarga.
  // Cocokkan awalan keluarga terpanjang lebih dulu agar 'supra gtr' tidak jatuh ke 'supra'.
  const fam = FAMILY_NO_CC.filter(f => tipe === f || tipe.startsWith(f + ' '))
    .sort((a, b) => b.length - a.length)[0];
  const builtIn = /\bscoopy\b/.test(tipe) ? 'scoopy' : (MODEL_ALIASES.get(bikeKey(tipe)) || fam || tipe);
  // Pencocokan memakai bikeKey (tanpa spasi/tanda baca), sama dengan tipeKey() di Apps Script,
  // sehingga "vario-160", "Vario 160" dan "vario160" dianggap satu kunci di Worker maupun GAS.
  const aliasIdx = buildAliasIndex(customAliases);
  const bk = bikeKey(owner || brandForAlias), tk = bikeKey(tipe), bik = bikeKey(builtIn);
  const scoped = bk ? (aliasIdx[`${bk}::${tk}`] || aliasIdx[`${bk}::${bik}`]) : '';
  const global = aliasIdx[tk] || aliasIdx[bik] || '';
  let finalType = String(scoped || global || builtIn).trim().toLowerCase() || builtIn;
  // FAMILY_NO_CC selalu disimpan sebagai nama keluarga (cc/generasi diabaikan), walau ada alias admin lama.
  const canonicalFamily = FAMILY_NO_CC.find(f => bikeKey(f) === bik);
  finalType = canonicalFamily || canonicalTipe(finalType);
  const finalMerk = enforceExclusiveBrand(owner || merk || 'Lainnya', finalType);
  // Merek tebakan AI dikoreksi = AI ragu pada fotonya: maksimal 'sedang' dan wajib diverifikasi Tahap 2.
  if (owner && bikeKey(d.merk) !== bikeKey(finalMerk)) {
    return { ...d, merk: finalMerk, tipe: finalType, yakin: d.yakin === 'rendah' ? 'rendah' : 'sedang', merkDikoreksi: true };
  }
  return { ...d, merk: finalMerk, tipe: finalType };
}

/**
 * Semua penulisan tipe yang setara dengan hasil scan (alias bawaan + alias buatan admin), dalam bentuk bikeKey.
 * Dikirim ke halaman katalog agar filter Tipe bisa cocok dengan nama yang tersimpan di album
 * (foto lama atau koreksi manual bisa memakai penulisan berbeda dari hasil AI sekarang).
 */
function tipeEquivalents(merk, tipe, customAliases = {}) {
  const out = new Set();
  const add = (v) => { const k = bikeKey(v); if (k) out.add(k); };
  add(tipe);
  const group = MODEL_ALIASES.get(bikeKey(tipe)) || tipe;
  for (const [name, variants] of Object.entries(MODEL_ALIAS_GROUPS)) {
    if (bikeKey(name) === bikeKey(group)) { add(name); variants.forEach(add); }
  }
  const bk = bikeKey(merk);
  const targets = new Set(out);
  for (const [rawKey, value] of Object.entries(customAliases || {})) {
    if (!value || !targets.has(bikeKey(value))) continue;
    const sep = String(rawKey).indexOf('::');
    if (sep > 0) {
      if (bikeKey(String(rawKey).slice(0, sep)) !== bk) continue;
      add(String(rawKey).slice(sep + 2));
    } else {
      add(rawKey);
    }
  }
  return Array.from(out).slice(0, 40);
}

/**
 * Satu panggilan ke satu key dan satu model.
 * Mengembalikan {ok, data} atau {ok:false, status, text, parseError}.
 */
const OUTPUT_TOKENS_BY_THINKING = { minimal: 512, low: 1024, medium: 2048, high: 4096 };

async function callSlot(key, model, imageBase64, mimeType, useSchema, thinkingLevel = 'minimal', hint = '', runtimeConfig = null, highRes = false, additionalImages = []) {
  // Prompt statis dikirim sebagai instruksi sistem (awalan identik antar request, bisa kena implicit cache).
  // Bagian yang berubah-ubah (koreksi admin, tugas Tahap 2) ikut pesan user bersama gambar.
  const userText = String(hint || '').trim() || 'Identifikasi motor utama pada foto ini.';
  let resp;
  {
    const generationConfig = {
      // Token berpikir ikut terhitung ke maxOutputTokens, jadi ruangnya disesuaikan dengan tingkat berpikir
      // agar JSON tidak terpotong di tengah (memicu parseError).
      maxOutputTokens: OUTPUT_TOKENS_BY_THINKING[thinkingLevel] || 1024,
      responseMimeType: 'application/json',
      thinkingConfig: { thinkingLevel }
    };
    if (highRes) generationConfig.mediaResolution = 'MEDIA_RESOLUTION_HIGH';  // hanya Tahap 2
    if (useSchema) generationConfig.responseSchema = VEHICLE_RESPONSE_SCHEMA;

    resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: VEHICLE_SYSTEM_PROMPT }] },
          contents: [{
            role: 'user',
            // Gambar tambahan hanya dipakai pada Tahap 2; Tahap 1 tetap menerima satu foto seperti semula.
            parts: [
              { inline_data: { mime_type: mimeType, data: imageBase64 } },
              ...additionalImages.filter(x => x && x.data && /^image\/(jpeg|png|webp)$/.test(x.mimeType || ''))
                .map(x => ({ inline_data: { mime_type: x.mimeType, data: x.data } })),
              { text: userText }
            ]
          }],
          generationConfig
        })
      }
    );
  }

  if (!resp.ok) {
    const bodyText = await resp.text();
    let detail = bodyText;
    try {
      const bodyJson = JSON.parse(bodyText);
      detail = bodyJson && bodyJson.error && bodyJson.error.message
        ? bodyJson.error.message
        : (bodyJson && bodyJson.message ? bodyJson.message : bodyText);
    } catch (_) {}
    const retryAfter = String(resp.headers.get('retry-after') || '').trim();
    let retryAfterSec = 0;
    if (retryAfter) {
      const seconds = Number(retryAfter);
      retryAfterSec = Number.isFinite(seconds) && seconds > 0
        ? Math.ceil(seconds)
        : Math.max(0, Math.ceil((Date.parse(retryAfter) - Date.now()) / 1000));
    }
    // Pembeda limit harian (RPD) dari limit per menit (RPM): Gemini menaruh quotaId (mis. ...PerDay...) di body error.
    const dailyQuota = resp.status === 429 && isDaily429(bodyText);
    return { ok: false, status: resp.status, text: String(detail).slice(0, 240), retryAfterSec, dailyQuota };
  }

  const data = await resp.json();
  const raw = (data.candidates?.[0]?.content?.parts || []).filter(p => p.text && !p.thought).map(p => p.text).join('');

  let parsed;
  try {
    parsed = parseAiJsonText(raw);
  } catch (_) {
    const finishReason = (data.candidates?.[0]?.finishReason || '');
    return { ok: false, status: 200, text: `JSON tidak dapat diurai${finishReason ? ` (finishReason: ${finishReason})` : ''}`, parseError: true, finishReason };
  }

  return {
    ok: true,
    data: normalizeVehicleData({
      warna: cleanColor(parsed.warna),
      warna_yakin: cleanYakin(parsed.warna_yakin),
      merk: cleanText(parsed.merk),
      tipe: cleanText(parsed.tipe).toLowerCase(),
      yakin: cleanYakin(parsed.yakin),
      objek: String(parsed.objek || '').trim().toLowerCase(),
      confidence: cleanConfidence(parsed.confidence, cleanYakin(parsed.yakin))
    }, runtimeConfig && runtimeConfig.tipeAliases || {})
  };
}

function uniqueSlots(env) {
  const seen = new Set(), slots = [];
  getGeminiKeys(env).forEach((k, i) => { if (k && !seen.has(k)) { seen.add(k); slots.push(i); } });
  return slots;
}

/** Pasangan (key × model Tahap 1) round-robin: 11 key × 2 model = 22 pasangan. */
function stage1Routes(slots, models) {
  const start = rrSeq++;
  return Array.from({ length: slots.length * models.length }, (_, n) => {
    const s = start + n;
    const shift = slots.length % models.length ? 0 : Math.floor(s / slots.length);
    return [slots[s % slots.length], models[(s + shift) % models.length]];
  });
}

/** Satu panggilan per rute; budget.left dibagi antara Tahap 1 dan Tahap 2. */
async function tryRoutes(env, routes, budget, imageBase64, mimeType, thinking, hint, runtimeConfig, highRes = false, additionalImages = []) {
  const keys = getGeminiKeys(env);
  let lastError = '', useSchema = true;
  const escalate = getEscalateModels(env);
  const stageOf = (model) => (escalate.includes(model) ? 2 : 1);
  const pending = routes.slice();
  while (budget.left > 0 && pending.length) {
    const open = [];
    for (const [i, model] of pending) {
      if ((await cooldownUntil(i, model)) <= Date.now()) open.push(slotId(stageOf(model), i, model));
    }
    if (!open.length) break;
    // DO memilih rasio RPM terendah; bila DO tidak tersedia, pakai urutan round-robin.
    const got = await slotCall(env, { acquire: open });
    const id = got ? got.id : open[0];
    if (!id) break;
    const at = pending.findIndex(([i, m]) => slotId(stageOf(m), i, m) === id);
    const [i, model] = pending.splice(at, 1)[0];
    budget.left--;
    let r;
    try {
      r = await callSlot(keys[i], model, imageBase64, mimeType, useSchema, thinking, hint, runtimeConfig, highRes, additionalImages);
    } catch (err) {
      if (isSubrequestLimit(err)) throw Object.assign(err, { retryable: true });
      lastError = `[Slot ${i + 1} - ${model}] Network: ${err.message}`;
      await setCooldown(i, 15);
      continue;
    }
    if (r.ok) return { data: r.data };
    lastError = `[Slot ${i + 1} - ${model}] HTTP ${r.status}: ${r.text}`;
    if (r.status === 429) await slotCall(env, { penalty: { id, daily: r.dailyQuota } });
    else if (r.status === 401 || r.status === 403 || (r.status === 400 && /api key/i.test(r.text))) await setCooldown(i, 1800);
    else if (r.status >= 500) await setCooldown(-1, Math.max(20, Math.min(180, Number(r.retryAfterSec) || 0)), model);
    else if (r.status === 400 && /schema/i.test(r.text)) useSchema = false;
    else if (r.status === 404 || (r.status === 400 && !r.parseError)) await setCooldown(-1, 60, model);
  }
  return { lastError };
}

async function callAiWithKeyRotation(env, imageBase64, mimeType = 'image/jpeg', hint = '', runtimeConfig = null, budget = { left: MAX_KEY_ATTEMPTS }) {
  const slots = uniqueSlots(env);
  if (!slots.length) throw new Error('API key belum diatur di Worker (KEY_GEMINI1..11).');
  const out = await tryRoutes(env, stage1Routes(slots, getGeminiModels(env)), budget, imageBase64, mimeType, PRIMARY_THINKING_LEVEL, hint, runtimeConfig);
  if (out.data) return out.data;
  throw Object.assign(new Error(`Semua percobaan gagal. Terakhir: ${out.lastError || 'semua key sedang cooldown'}`), { retryable: true });
}

const isSubrequestLimit = (err) => /too many (subrequests|api requests)/i.test(String(err && err.message || err));

const YAKIN_RANK = { rendah: 0, sedang: 1, tinggi: 2 };

/** Tahap 2: verifikasi motor spesifik (bukan unknown) dengan merkDikoreksi atau 0.60 <= confidence < 0.83. Model urut prioritas (GEMINI_ESCALATE_MODELS). Gagal = null, hasil Tahap 1 dipakai. */
const THINKING_LEVELS = ['minimal', 'low', 'medium', 'high'];

async function callEscalation(env, imageBase64, mimeType = 'image/jpeg', hint = '', runtimeConfig = null, budget = { left: MAX_KEY_ATTEMPTS }, cropMotor = null, cropMotorMime = 'image/jpeg') {
  try {
    const level = String(env.GEMINI_ESCALATE_THINKING || ESCALATE_THINKING_DEFAULT).trim().toLowerCase();
    const thinking = THINKING_LEVELS.includes(level) ? level : ESCALATE_THINKING_DEFAULT;
    const slots = uniqueSlots(env), models = getEscalateModels(env);
    if (!slots.length) return null;
    const start = rrSeq++;
    const keyAt = (n) => slots[(start + n) % slots.length];
    // Satu key per model sesuai prioritas, lalu sisanya (tetap dibatasi budget).
    const routes = models.map((m, n) => [keyAt(n), m]);
    for (const m of models) for (let n = models.length; n < slots.length; n++) routes.push([keyAt(n), m]);
    const hasMotorCrop = !!(cropMotor && cropMotorMime && /^image\/(jpeg|png|webp)$/.test(cropMotorMime));
    const imageGuide = hasMotorCrop
      ? '\n- INPUT GAMBAR: gambar pertama adalah crop_motor (detail kendaraan); gambar kedua adalah wide_crop/foto utuh (konteks). Bandingkan keduanya. Gunakan crop untuk detail, wide untuk memastikan bentuk keseluruhan dan konteks; jangan menganggap petunjuk dari salah satu gambar sebagai kebenaran mutlak.'
      : '\n- INPUT GAMBAR: hanya foto sumber tersedia pada jalur ini. Analisis bagian motor yang benar-benar terlihat dan jangan menganggap ada crop tambahan.';
    const challenge = `${hint || ''}\n\nTUGAS VERIFIKASI INDEPENDEN AI 2.0 (TAHAP KEDUA):\n- Analisis ulang foto sumber dari awal; jangan mengikuti, menyalin, atau sekadar membenarkan hasil tahap pertama.\n- Tetapkan satu motor utama, lalu cocokkan minimal dua petunjuk visual independen dari area kendaraan yang berbeda.\n- Untuk Beat, Vario, NMAX, dan Scoopy, bandingkan ciri desain antar generasi (lampu, panel bodi, buritan, dek, dan detail samping) saat menilai identitas. Keluaran tipe tetap nama keluarga baku (beat/vario/nmax/scoopy) agar filter dropdown sederhana; jangan menambahkan generasi/varian ke tipe. Generasi yang tidak terlihat tidak boleh ditebak.\n- Periksa posisi/bentuk lampu dan DRL, siluet panel depan-samping-belakang, bentuk dek/tunnel, detail rangka/mesin/knalpot, serta tulisan/logo yang benar-benar terbaca. Abaikan aksesori aftermarket dan ciri yang tidak tampak.\n- VERIFIKASI WARNA CAT UTAMA:\n  * Pisahkan panel bercat (tangki/fairing/tameng) dari plastik hitam kasar (dek/spakbor/jok/ban). Jangan gunakan warna jaket pengendara, aspal, atau latar sebagai warna motor.\n  * Jika tersedia petunjuk HSV/K-Means, perlakukan hanya sebagai kandidat warna dari area tengah-atas bbox motor. Terima hanya bila cocok dengan panel cat yang terlihat; abaikan bila area tertutup pengendara, campuran, bayangan, atau tidak meyakinkan. Gemini tetap menentukan warna akhir dari foto.\n  * Hitam vs Abu-abu vs Silver: bandingkan kecerahan dan tekstur kilau panel dengan ban dan aspal. Hitam pekat = \"Hitam\"; abu-abu solid/doff atau gelap = \"Abu-abu\"; abu-abu terang berkilau logam perak/aluminium = \"Silver\". Jika tekstur metalik tidak jelas, jangan memaksakan Silver.\n  * Merah vs Oranye: periksa bagian panel cat yang teduh (tidak terkena silau matahari langsung). Jika warna dasarnya merah/marun yang hanya tampak kekuningan akibat cahaya matahari, pilih \"Merah\", bukan \"Oranye\".\n- Jangan menyimpulkan cc, ukuran roda, atau fitur tertutup yang tidak terlihat. Jika keluarga model saja yang bisa dibuktikan, gunakan nama keluarga, bukan varian tebakan.\n- Jika dua identitas masih sama-sama mungkin, keluarkan tipe \"lainnya\" dan yakin \"rendah\". Jangan menaikkan keyakinan hanya karena model populer.`;
    const primaryImage = hasMotorCrop ? cropMotor : imageBase64;
    const primaryMime = hasMotorCrop ? cropMotorMime : mimeType;
    const additionalImages = hasMotorCrop ? [{ data: imageBase64, mimeType }] : [];
    const out = await tryRoutes(env, routes, budget, primaryImage, primaryMime, thinking, challenge + imageGuide, runtimeConfig, true, additionalImages);
    return out.data || null;
  } catch (_) {}
  return null;
}

function parseAiJsonText(text) {
  const clean = String(text || '').replace(/```json|```/gi, '').trim();
  try {
    return JSON.parse(clean);
  } catch (_) {
    const f = clean.indexOf('{');
    const l = clean.lastIndexOf('}');
    if (f !== -1 && l > f) return JSON.parse(clean.slice(f, l + 1));
    throw new Error('Hasil AI tidak dapat diurai sebagai JSON.');
  }
}

function cleanText(v) {
  const s = String(v || 'Lainnya').trim();
  return s || 'Lainnya';
}

function cleanColor(v) {
  const raw = String(v == null ? '' : v).trim();
  const s = raw.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[._/]+/g, ' ').replace(/[–—]/g, '-').replace(/\s+/g, ' ').trim();
  if (!s) return 'Abu-abu';

  // Nilai baku diterima persis; alias umum dari model tetap diseragamkan.
  const rules = [
    ['Pink', /\b(pink|merah muda|magenta|fuchsia|rose pink)\b/],
    ['Silver', /\b(silver|perak|chrome|chromium|metallic silver)\b/],
    ['Abu-abu', /\b(abu[ -]?abu|grey|gray|graphite|gunmetal|charcoal)\b/],
    ['Cokelat', /\b(cokelat|coklat|brown|tan|beige|khaki|kopi)\b/],
    ['Kuning', /\b(emas|gold|golden|champagne gold|champagne|kuning keemasan|yellow gold|yellow|kuning|mustard)\b/],
    ['Cokelat', /\b(bronze|perunggu|copper brown)\b/],
    ['Oranye', /\b(oranye|orange|jingga)\b/],
    ['Ungu', /\b(ungu|purple|violet|lavender)\b/],
    ['Hitam', /\b(hitam|black|jet black|matte black)\b/],
    ['Putih', /\b(putih|white|ivory|cream|pearl white)\b/],
    ['Merah', /\b(merah|red|maroon|marun|burgundy|wine red)\b/],
    ['Biru', /\b(biru|blue|navy|cobalt|teal blue)\b/],
    ['Hijau', /\b(hijau|green|olive|tosca|turquoise)\b/]
  ];
  for (const [label, re] of rules) if (re.test(s)) return label;

  // Gemini terikat enum; fallback ini hanya untuk respons tak valid dari provider lain.
  return 'Abu-abu';
}

// Menormalkan label warna dari data lama saat dibaca tanpa mengubah data tersimpan.
// Nilai kosong/Lainnya tetap dipertahankan untuk baris lama yang belum memiliki hasil scan.
function cleanStoredColor(v) {
  const raw = String(v == null ? '' : v).trim();
  if (!raw || raw.toLowerCase() === 'lainnya') return 'Lainnya';
  return cleanColor(raw);
}

// Model -> merek eksklusif (disalin ke scripts/scan_ai.py). Dipakai mendeteksi merek dan tipe yang bertabrakan.
const MODEL_BRAND_RULES = [
  { re: /\b(bonneville|street\s*triple|speed\s*triple|trident\s*660|rocket\s*3|tiger[\s-]*(?:800|850|900|1050|1200|sport|explorer)\w*)\b/i, brand: 'triumph' },
  { re: /\b(s\s*1000\s*(?:rr|xr|r)|g\s*310\s*(?:gs|r)|r\s*1[23][05]0\s*gs\w*|r\s*nine\s*t|f\s*850\s*gs\w*|f\s*900\s*r)\b/i, brand: 'bmw' },
  { re: /\b((?:classic|meteor|hunter)\s*350|classic\s*500|interceptor(?:\s*650)?|continental\s*gt|himalayan)\b/i, brand: 'royal enfield' },
  { re: /\b(sportster|iron\s*883|forty[\s-]*eight|fat\s*boy|street\s*glide|road\s*glide|breakout|pan\s*america)\b/i, brand: 'harley-davidson' },
  { re: /\b(rs\s*660|rsv4|tuono|sr\s*gt)\b/i, brand: 'aprilia' },
  { re: /\b(svartpilen|vitpilen)\b/i, brand: 'husqvarna' },
  { re: /\b(duke|rc\s*(?:200|250|390)|exc)\b|^(?:(?:250|390|790|890|1290)\s*(?:super\s*)?adventure|(?:super\s*)?adventure(?:\s*(?:250|390|790|890|1290))?)\b/i, brand: 'ktm' },
  { re: /\b(panigale|multistrada|diavel|hypermotard)\b|^(?:streetfighter(?:\s*v[24]s?)?|monster(?:\s*\d{3,4})?|scrambler)\b/i, brand: 'ducati' },
  { re: /\b(patagonian\s*eagle|motobi|tnt|leoncino|trk|panarea|shiny\s*150)\b/i, brand: 'benelli' },
  { re: /\b(fox[\s-]*(?:r|s|500))\b/i, brand: 'polytron' },
  { re: /\b(alva\s*one|cervo)\b/i, brand: 'alva' },
  { re: /\b(gesits(?:\s*(?:g1|raya))?)\b|^(?:g1|raya)$/i, brand: 'gesits' },
  { re: /\b(t\s*1800|tx\s*1800|tx\s*3000|mx\s*1200)\b/i, brand: 'united' },
  { re: /^(?:q1|cross\s*x)\b/i, brand: 'viar' },
  { re: /\b(nmax|xmax|tmax|aerox|lexi|fazzio|filano|freego|gear\s*125|mio|x[\s-]*ride|fino|soul\s*gt|xeon|nouvo|v[\s-]*ixion|byson|xabre|m[\s-]*slaz|mt[\s-]*(?:07|09|10|15|25)|r15m?|r25|r6|r1m?|wr\s*155r?|xsr(?:\s*155)?|mx[\s-]*king|jupiter|vega|f1zr|125\s*zr|rx[\s-]*(?:king|z|k)|scorpio|trail\s*dt|dt\s*(?:100|125))\b|^(?:gear|wr)$/i, brand: 'yamaha' },
  { re: /\b(satria|gsx[\w-]*|thunder|smash|shogun|tornado|rc\s*100|skywave|skydrive|hayate|nex(?:\s*(?:ii|2|crossover))?|burgman|avenis|dr[\s-]*150\w*|v[\s-]*strom|hayabusa|inazuma|ertiga|jimny)\b|^(?:spin|address)\b/i, brand: 'suzuki' },
  { re: /\b(ninja|zx[\s-]*25rr?|zx[\s-]*4rr?|zx[\s-]*6r|zx[\s-]*10rr?|z\s*(?:125|250|800|900(?:rs)?|1000)|er[\s-]*6[nf]|versys|klx|d[\s-]*tracker|w175|w250|estrella|kaze|athlete|merzy)\b|^blitz\b/i, brand: 'kawasaki' },
  { re: /\b(primavera|gts|gtv)\b|^(?:sprint(?:\s*(?:s|125|150))?|lx(?:\s*(?:125|150))?|s\s*125)\b/i, brand: 'vespa' },
  { re: /\b(medley|mp3)\b|^(?:zip|liberty)\b/i, brand: 'piaggio' },
  { re: /\b(beat|vario|scoopy|genio|spacy|pcx|x[\s-]*adv|forza|stylo|supra|revo|sonic|cs[\s-]*1|cbr\s*(?:150|250|500|600|650|1000)[\w-]*|cb\s*(?:150|500|650)[\w-]*|verza|mega[\s-]*pro|gl[\s-]*(?:pro|max)|win\s*100|astrea|c\s*70|crf(?:\s*(?:150|250)\w*)?|rebel|monkey|ct\s*125|super\s*cub|brio)\b|^(?:adv|tiger|blade|grand(?!\s*filano)|prima|win|cbr)\b/i, brand: 'honda' },
  { re: /\b(avanza|veloz|innova|fortuner|raize|agya|yaris|alphard)\b/i, brand: 'toyota' },
  { re: /\b(xenia|terios|sigra|ayla|rocky)\b/i, brand: 'daihatsu' },
  { re: /\b(pajero|xpander|triton)\b/i, brand: 'mitsubishi' }
];
// Nama model yang juga dipakai merek lain; merek tersebut tidak ditimpa.
const SHARED_MODEL_BRANDS = [
  { re: /\b(patagonian\s*eagle|motobi|tnt|leoncino|trk|panarea|shiny\s*150)\b/i, brand: 'keeway' },
  { re: /^scrambler\b/i, brand: 'triumph' },
  { re: /^(?:scrambler|(?:super\s*)?adventure)$/i, brand: 'bmw' },
  { re: /^(?:(?:super\s*)?adventure|streetfighter)$/i, brand: 'honda' },
  { re: /^streetfighter$/i, brand: 'yamaha' },
  { re: /^streetfighter$/i, brand: 'kawasaki' },
  { re: /^streetfighter$/i, brand: 'suzuki' },
  { re: /^streetfighter$/i, brand: 'ktm' }
];
const CANONICAL_BRAND_NAME = {
  'honda': 'Honda',
  'yamaha': 'Yamaha',
  'kawasaki': 'Kawasaki',
  'suzuki': 'Suzuki',
  'vespa': 'Vespa',
  'piaggio': 'Piaggio',
  'ducati': 'Ducati',
  'bmw': 'BMW',
  'ktm': 'KTM',
  'husqvarna': 'Husqvarna',
  'aprilia': 'Aprilia',
  'triumph': 'Triumph',
  'royal enfield': 'Royal Enfield',
  'benelli': 'Benelli',
  'harley-davidson': 'Harley-Davidson',
  'polytron': 'Polytron',
  'alva': 'Alva',
  'gesits': 'Gesits',
  'united': 'United',
  'viar': 'Viar'
};

// Merek pemilik model (huruf kecil), atau '' bila tidak dikenal / merek saat ini memang sah.
function exclusiveBrandKey(merk, tipe) {
  const m = String(merk || '').trim().toLowerCase();
  const t = String(tipe || '').trim().toLowerCase();
  if (SHARED_MODEL_BRANDS.some(r => r.brand === m && r.re.test(t))) return '';
  const rule = MODEL_BRAND_RULES.find(r => r.re.test(t));
  return rule ? rule.brand : '';
}

function enforceExclusiveBrand(merk, tipe) {
  return CANONICAL_BRAND_NAME[exclusiveBrandKey(merk, tipe)] || merk;
}

function brandConflict(merk, tipe) {
  const m = String(merk || '').trim().toLowerCase();
  if (!m || m === 'lainnya') return false;
  const owner = exclusiveBrandKey(m, tipe);
  return !!owner && owner !== m;
}

/** Turunkan keyakinan bila merek/tipe bertabrakan; model yang mudah tertukar diatur lewat prompt. */
function scanIdentity(d) {
  const merk = String((d && d.merk) || '').trim().toLowerCase();
  let tipe = String((d && d.tipe) || '').trim().toLowerCase();
  if (merk && tipe.startsWith(merk + ' ')) tipe = tipe.slice(merk.length).trim();
  return merk.replace(/[^a-z0-9]/g, '') + '|' + tipe.replace(/[^a-z0-9]/g, '');
}

function adjustYakin(d) {
  if (brandConflict(d.merk, d.tipe)) return 'rendah';
  const tipe = String(d && d.tipe || '').trim().toLowerCase();
  // Tipe generik berarti model spesifik belum terbukti secara visual.
  if (/^(lainnya|lain-lain|unknown|tidak diketahui)$/.test(tipe)) return 'rendah';
  // "Custom" memastikan kategori modifikasi, bukan identitas model pabrikan tertentu.
  if (tipe === 'custom' && d.yakin === 'tinggi') return 'sedang';
  return d.yakin;
}

function cleanYakin(v) {
  const l = String(v || 'rendah').trim().toLowerCase();
  return (l === 'tinggi' || l === 'sedang') ? l : 'rendah';
}

/** Penghitung atomik lewat Durable Object ScanQuota (satu instance global). limit 0 = tanpa batas. */
async function quotaHit(env, key, limit, windowMin) {
  if (!limit) return true;
  if (!env.SCAN_QUOTA) throw new Error('Durable Object SCAN_QUOTA belum dipasang.');
  const stub = env.SCAN_QUOTA.get(env.SCAN_QUOTA.idFromName('global'));
  const res = await stub.fetch('https://quota.internal/hit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: key, limit: limit, windowMs: Math.max(1, windowMin) * 60000 })
  });
  const out = await res.json().catch(() => ({ ok: false }));
  return out.ok === true;
}

function cleanConfidence(v, yakin) {
  let n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return { tinggi: 0.9, sedang: 0.6, rendah: 0.3 }[yakin];
  if (n > 1) n /= 100;
  return Math.min(1, n);
}

/** Tahap 2 HANYA untuk motor dengan merk+tipe spesifik (bukan unknown) yang merkDikoreksi ATAU 0.60 <= confidence < 0.83.
 *  Non-motor (mobil/sepeda/orang/lainnya) dan motor unknown selesai di Tahap 1; confidence tinggi/terlalu rendah juga tidak ke Tahap 2. */
function triageStage1(d) {
  const tipe = String(d.tipe || '').trim().toLowerCase();
  const objek = ['mobil', 'sepeda'].includes(tipe) ? tipe : (d.objek || 'motor');
  if (objek !== 'motor') {
    return { escalate: false, data: { ...d, merk: 'Lainnya', tipe: ['mobil', 'sepeda'].includes(objek) ? objek : 'lainnya', yakin: 'tinggi' } };
  }
  const unknown = /^(lainnya|unknown|tidak diketahui)?$/.test(tipe) || /^(lainnya|unknown)?$/i.test(String(d.merk || '').trim());
  // Motor tak dikenali (lainnya/unknown/merk Lainnya): Tahap 2 tidak pernah dipanggil; 'rendah' = review RAGU.
  if (unknown) {
    return { escalate: false, data: { ...d, yakin: 'rendah' } };
  }
  // Terlalu ragu (foto terpotong/blur parah): Tahap 2 tidak akan menolong, hemat kuota. 'rendah' = masuk review RAGU.
  if (!d.merkDikoreksi && d.confidence < CONFIDENCE_SKIP_STAGE2) {
    return { escalate: false, data: { ...d, yakin: 'rendah' } };
  }
  // Syarat ketat 0.85 untuk: pcx, vario, nmax, xmax, tmax (tanpa beat agar kuota T2 aman).
  const strict085 = ['pcx', 'vario', 'nmax', 'xmax', 'tmax'].includes(tipe) && d.confidence < 0.85;
  if (!d.merkDikoreksi && d.confidence >= CONFIDENCE_DIRECT && !strict085 && !['vario', 'aerox'].includes(tipe)) {
    return { escalate: false, data: { ...d, yakin: brandConflict(d.merk, d.tipe) ? 'rendah' : (d.yakin || 'tinggi') } };
  }
  return { escalate: true, data: { ...d, yakin: adjustYakin(d) } };
}

export class ScanQuota {
  constructor(state, env) {
    this.counters = new Map();
    this.storage = state.storage;
  }

  /** Slot Gemini (instance 'gemini-slots'). Input gate DO membuat baca-ubah-tulis ini atomik. */
  async slots(b) {
    const now = Date.now(), day = ptDay();
    const s = (await this.storage.get('slots')) || { day, used: {}, ts: {}, cd: {} };
    let dirty = false;
    if (s.day !== day) {
      // Ganti hari Pacific Time: RPD dan pembekuan harian direset.
      s.day = day; s.used = {}; dirty = true;
      for (const [id, c] of Object.entries(s.cd)) if (c.kind === 'daily') delete s.cd[id];
    }
    for (const [id, list] of Object.entries(s.ts)) {
      s.ts[id] = list.filter(t => t > now - 60000);
      if (!s.ts[id].length) delete s.ts[id];
    }
    for (const [id, c] of Object.entries(s.cd)) if (!(c.until > now)) delete s.cd[id];
    const parse = (id) => { const [stage, key, model] = id.split('|'); return { stage: Number(stage), key: Number(key), lim: slotLimit(Number(stage), model) }; };

    // Laporan dari GitHub Actions
    if (b.day === day) for (const [id, n] of Object.entries(b.used || {})) { s.used[id] = (s.used[id] || 0) + n; dirty = true; }
    for (const [id, list] of Object.entries(b.ts || {})) { s.ts[id] = (s.ts[id] || []).concat(list.filter(t => t > now - 60000)).sort((x, y) => x - y); dirty = true; }
    for (const [id, c] of Object.entries(b.cd || {})) {
      if (c.kind === 'daily' && b.day !== day) continue;
      s.cd[id] = c; dirty = true;
      if (c.kind === 'daily') s.used[id] = Math.max(s.used[id] || 0, parse(id).lim.rpd);
    }
    if (b.penalty) {
      const { id, daily } = b.penalty;
      s.cd[id] = { until: now + (daily ? 43200 : 30) * 1000, kind: daily ? 'daily' : '429' };
      if (daily) s.used[id] = Math.max(s.used[id] || 0, parse(id).lim.rpd);
      dirty = true;
    }
    if (b.reset) for (const id of Object.keys(s.cd)) if (parse(id).key === b.reset) { delete s.cd[id]; dirty = true; }

    let picked = null;
    if (b.acquire) {
      let best = Infinity;
      for (const id of b.acquire) {
        const { lim } = parse(id), rpm = (s.ts[id] || []).length;
        if (s.cd[id] || (s.used[id] || 0) >= lim.rpd || rpm >= lim.rpm) continue;
        if (rpm / lim.rpm < best) { best = rpm / lim.rpm; picked = id; }
      }
      if (picked) {
        s.used[picked] = (s.used[picked] || 0) + 1;
        (s.ts[picked] = s.ts[picked] || []).push(now);
        dirty = true;
      }
    }
    if (dirty) await this.storage.put('slots', s);
    return Response.json(b.acquire ? { id: picked } : s);
  }

  async fetch(req) {
    const b = await req.json().catch(() => ({}));
    if (new URL(req.url).pathname === '/slots') return this.slots(b);
    const key = String(b.key || '');
    const limit = Math.max(0, Math.round(Number(b.limit) || 0));
    const windowMs = Math.max(1000, Number(b.windowMs) || 60000);
    if (!key || !limit) return Response.json({ ok: true });

    const win = Math.floor(Date.now() / windowMs);
    if (this.counters.size > 5000) {
      for (const [k, v] of this.counters) {
        if (v.win < win) this.counters.delete(k);
      }
    }
    let c = this.counters.get(key);
    if (!c || c.win !== win) {
      c = { win: win, n: 0 };
      this.counters.set(key, c);
    }
    if (c.n >= limit) return Response.json({ ok: false });
    c.n++;
    return Response.json({ ok: true });
  }
}

// Konstanta sync Drive (ukuran halaman daftar file) + cache token akses Drive per isolate.
const SYNC_PAGE_SIZE = 40;
let _driveTok = { t: '', exp: 0 };
let _driveTokPromise = null;

function b64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function driveToken(env) {
  if (_driveTok.t && Date.now() < _driveTok.exp - 60000) return _driveTok.t;
  if (!_driveTokPromise) {
    _driveTokPromise = driveTokenFetch(env).finally(() => { _driveTokPromise = null; });
  }
  return _driveTokPromise;
}

async function driveTokenFetch(env) {
  if (!env.GDRIVE_SA_JSON) throw new Error('Secret GDRIVE_SA_JSON belum dipasang.');
  const sa = JSON.parse(env.GDRIVE_SA_JSON);
  const enc = (o) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/drive.readonly',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3300
  })}`;
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s/g, '');
  const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pem), c => c.charCodeAt(0)),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned)));
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${unsigned}.${b64url(sig)}`
  });
  if (!res.ok) throw new Error(`Token Drive gagal (${res.status})`);
  const data = await res.json();
  _driveTok = { t: data.access_token, exp: Date.now() + (data.expires_in || 3600) * 1000 };
  return _driveTok.t;
}

/** GET ke Drive API dengan retry ringan untuk 429 dan 5xx. */
async function driveGet(env, url, extraHeaders = {}, maxAttempts = 3) {
  let res;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const token = await driveToken(env);
    res = await fetch(url, { headers: { authorization: `Bearer ${token}`, ...extraHeaders } });
    if (res.status !== 429 && res.status < 500) return res;
    await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
  }
  return res;
}

async function driveListPage(env, folderId, pageToken, since) {
  let q = `'${folderId}' in parents and (mimeType='image/jpeg' or mimeType='image/png' or mimeType='image/webp') and trashed=false`;
  // Sync inkremental: hanya file yang dibuat setelah 'since' (RFC 3339). File yang hanya diganti nama/dipindah
  // tidak terdeteksi; gunakan mode rewrite/restart untuk itu.
  if (since) q += ` and createdTime > '${since}'`;
  let url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}` +
    `&fields=nextPageToken,files(id,name)&pageSize=${SYNC_PAGE_SIZE}` +
    `&supportsAllDrives=true&includeItemsFromAllDrives=true`;
  if (pageToken) url += `&pageToken=${encodeURIComponent(pageToken)}`;
  const res = await driveGet(env, url);
  if (!res.ok) throw new Error(`Drive list ${folderId} gagal (${res.status})`);
  return res.json();
}

/** Membaca DateTimeOriginal dari header EXIF JPEG. Mengembalikan null jika tidak ada. */
function readExifDateTime(buf) {
  try {
    const v = new DataView(buf);
    if (v.byteLength < 4 || v.getUint16(0) !== 0xFFD8) return null;
    let off = 2;
    while (off + 4 <= v.byteLength) {
      const marker = v.getUint16(off);
      if ((marker & 0xFF00) !== 0xFF00) return null;
      const len = v.getUint16(off + 2);
      if (marker === 0xFFE1) {
        const s = off + 4;
        // APP1 juga dipakai XMP: lewati, lanjut mencari APP1 berisi "Exif\0\0".
        if (v.getUint32(s) !== 0x45786966 || v.getUint16(s + 4) !== 0) { off += 2 + len; continue; }
        const tiff = s + 6;
        const le = v.getUint16(tiff) === 0x4949;
        const entry = (ifdAbs, tag) => {
          const n = v.getUint16(ifdAbs, le);
          for (let i = 0; i < n; i++) {
            const e = ifdAbs + 2 + i * 12;
            if (v.getUint16(e, le) === tag) return { type: v.getUint16(e + 2, le), count: v.getUint32(e + 4, le), valOff: e + 8 };
          }
          return null;
        };
        const ifd0 = tiff + v.getUint32(tiff + 4, le);
        const exifPtr = entry(ifd0, 0x8769);
        if (!exifPtr) return null;
        const exifIfd = tiff + v.getUint32(exifPtr.valOff, le);
        const dt = entry(exifIfd, 0x9003) || entry(exifIfd, 0x0132);
        if (!dt) return null;
        const dataAbs = dt.count <= 4 ? dt.valOff : tiff + v.getUint32(dt.valOff, le);
        let str = '';
        for (let i = 0; i < Math.min(dt.count, 19); i++) str += String.fromCharCode(v.getUint8(dataAbs + i));
        const m = str.match(/^(\d{4}):(\d{2}):(\d{2})\s+(\d{2}):(\d{2})/);
        if (!m) return null;
        const jam = `${m[4]}:${m[5]}`;
        return {
          tanggal: `${m[3]}/${m[2]}/${m[1]}`,
          jam,
          jamSlot: computeTimeSlot30Min(jam),
          exifTs: Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 60000)
        };
      }
      off += 2 + len;
    }
    return null;
  } catch (_) {
    return null;
  }
}

/** Tanggal EXIF yang melenceng lebih dari 2 hari dari tanggal folder (jam kamera reset) diganti tanggal folder; jam tetap. */
function pakaiTanggalFolder(ex, folderDate) {
  const f = String(folderDate || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!ex || !f) return ex;
  const [jj, mm] = ex.jam.split(':').map(Number);
  const exifTs = Math.floor(Date.UTC(+f[3], +f[2] - 1, +f[1], jj, mm) / 60000);
  if (Math.abs(exifTs - ex.exifTs) <= 2 * 1440) return ex;
  return { ...ex, tanggal: folderDate, exifTs };
}

/** Pindahkan foto bertahun salah ke tanggal yang benar. Body: { tahun: 2014, ke: '13/12/2026', terapkan: false }. */
async function handleFixDate(req, env) {
  const body = await body_(req);
  const tahun = Math.trunc(num(body.tahun, 0));
  const ke = String(body.ke || '').trim();
  const t = ke.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!t || !tglValid(+t[3], +t[2], +t[1]) || !tahun || tahun === +t[3]) return fail("Isi tahun (mis. 2014) dan ke (DD/MM/YYYY).");
  const terapkan = body.terapkan === true;
  const run = async (tx) => {
    const asal = tx.index.albums.filter(a => String(a.value || '').endsWith('/' + tahun)).slice(0, 15);
    const tujuan = await tx.album(manifestDateKey(ke));
    let jumlah = 0; const rincian = {};
    for (const a of asal) {
      const sh = await tx.album(a.key);
      const pindah = sh.data.photos.filter(p => String(p[P.DATE]).endsWith('/' + tahun));
      if (!pindah.length) continue;
      rincian[a.value] = pindah.length; jumlah += pindah.length;
      if (!terapkan) continue;
      for (const p of pindah) {
        const [jj, mm] = String(p[P.TIME] || '07:00').split(':').map(Number);
        p[P.DATE] = ke;
        p[P.TS] = Math.floor(Date.UTC(+t[3], +t[2] - 1, +t[1], jj || 0, mm || 0) / 60000);
        if (!findPhoto(tujuan.data, p[P.ID])) tujuan.data.photos.push(p);
      }
      sh.data.photos = sh.data.photos.filter(p => !pindah.includes(p));
      tx.markAlbum(a.key);
    }
    if (terapkan && jumlah) {
      if (!tujuan.data.value) tujuan.data.value = ke;
      tx.markAlbum(manifestDateKey(ke));
    }
    return { jumlah, rincian, diterapkan: terapkan };
  };
  const { result } = await mutateManifest(env, run);
  return json({ status: 'success', ...result });
}

/** Hitung slot waktu 30 menit dari jam EXIF. */
function computeTimeSlot30Min(jamStr) {
  if (!jamStr || !String(jamStr).includes(':')) return '';
  const [hhS, mmS] = String(jamStr).split(':');
  const hh = parseInt(hhS, 10), mm = parseInt(mmS, 10);
  if (isNaN(hh) || isNaN(mm)) return '';
  const pad = (n) => (n < 10 ? '0' + n : '' + n);
  return mm < 30 ? `${pad(hh)}:00 - ${pad(hh)}:29` : `${pad(hh)}:30 - ${pad(hh)}:59`;
}

const FOLDER_MIME = 'application/vnd.google-apps.folder';
// Nama bulan Indonesia & Inggris (penuh/singkat), tidak peka huruf besar/kecil.
const BULAN_MAP = {
  jan: 1, januari: 1, january: 1,
  feb: 2, februari: 2, february: 2, pebruari: 2,
  mar: 3, maret: 3, march: 3,
  apr: 4, april: 4,
  mei: 5, may: 5,
  jun: 6, juni: 6, june: 6,
  jul: 7, juli: 7, july: 7,
  agu: 8, ags: 8, agt: 8, agustus: 8, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  okt: 10, oct: 10, oktober: 10, october: 10,
  nov: 11, nop: 11, november: 11, nopember: 11,
  des: 12, dec: 12, desember: 12, december: 12
};
const BULAN_ALT = Object.keys(BULAN_MAP).sort((x, y) => y.length - x.length).join('|');
const RE_TGL_TEKS = new RegExp(
  `(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)?[\\s._\\-/,]*(${BULAN_ALT})(?![a-z])[\\s._\\-/,]*(\\d{4})(?!\\d)`, 'i');
const RE_TGL_ISO = /(?<!\d)(\d{4})[\/.\-](\d{1,2})[\/.\-](\d{1,2})(?!\d)/;
const RE_TGL_DMY = /(?<!\d)(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})(?!\d)/;

function tglValid(y, m, d) {
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}
const tglFmt = (y, m, d) => `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/${y}`;

/**
 * Cari tanggal di mana saja dalam teks → { date: "DD/MM/YYYY", index, length } atau null.
 * Format: "6 Desember 2026", "06 Des 2026", "17 Agu/Ags 2026", "6 December 2026", "06 Dec 2026",
 * "12/12/2026", "06-12-2026", "06.12.2026" (hari-bulan-tahun) dan "2026-12-06" (tahun di depan).
 */
function findFolderDate(name) {
  const text = String(name == null ? '' : name);
  let m = RE_TGL_TEKS.exec(text);
  if (m) {
    const d = +m[1], mo = BULAN_MAP[m[2].toLowerCase()], y = +m[3];
    if (tglValid(y, mo, d)) return { date: tglFmt(y, mo, d), index: m.index, length: m[0].length };
  }
  m = RE_TGL_ISO.exec(text);
  if (m && tglValid(+m[1], +m[2], +m[3])) return { date: tglFmt(+m[1], +m[2], +m[3]), index: m.index, length: m[0].length };
  m = RE_TGL_DMY.exec(text);
  if (m && tglValid(+m[3], +m[2], +m[1])) return { date: tglFmt(+m[3], +m[2], +m[1]), index: m.index, length: m[0].length };
  return null;
}
const parseFolderDate = (name) => (findFolderDate(name) || {}).date || '';

/** Seragamkan penulisan lokasi: "cijapati" / "CIJAPATI" / "Cijapati" → "Cijapati" (huruf awal tiap kata kapital). */
function normalizeLokasi(v) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().toLowerCase()
    .replace(/(^|[\s\-\/(])(\p{L})/gu, (_, sep, ch) => sep + ch.toUpperCase())
    .slice(0, 40);
}

/**
 * Nama subfolder → { lokasi, date }. Tanggal boleh di mana saja; lokasi = sisa nama setelah tanggal
 * dibuang (mis. "Cijapati, 6 Desember 2026" atau "6 Des 2026 - Cijapati" → "Cijapati"; bisa kosong).
 * Null jika tidak ada tanggal valid.
 */
function parseSubfolderName(name) {
  const text = String(name || '').trim();
  const f = findFolderDate(text);
  if (!f) return null;
  const lokasi = (text.slice(0, f.index) + ' ' + text.slice(f.index + f.length))
    .replace(/\s+/g, ' ')
    .replace(/^[\s,;:|\-–—_.]+|[\s,;:|\-–—_.]+$/g, '');
  return { lokasi: normalizeLokasi(lokasi), date: f.date };
}

async function driveListSubfolders(env, parentId) {
  const q = `'${parentId}' in parents and mimeType='${FOLDER_MIME}' and trashed=false`;
  const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}` +
    `&fields=files(id,name)&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true`;
  const res = await driveGet(env, url);
  if (!res.ok) throw new Error(`Drive daftar subfolder gagal (${res.status})`);
  return (await res.json()).files || [];
}

/** Daftar antrean: folder induk sendiri (foto langsung) + setiap subfolder. */
async function buildSyncTree(env, root) {
  const q = [{ id: root.id, name: '', lokasi: root.lokasi, date: root.date }];
  const unparsed = [];
  for (const sub of await driveListSubfolders(env, root.id)) {
    const p = parseSubfolderName(sub.name);
    if (p) {
      q.push({ id: sub.id, name: sub.name, lokasi: root.lokasi || p.lokasi, date: p.date }); // pilihan panel menang atas lokasi dari nama subfolder
    } else {
      unparsed.push(sub.name);
      q.push({ id: sub.id, name: sub.name, lokasi: root.lokasi, date: root.date }); // cadangan: pengaturan panel
    }
  }
  return { q, idx: 0, pt: '', unparsed };
}

const WM_DEFAULT = { text: 'bear motoshoot', opacity: 50, fontSize: 13, gap: 220, rotate: -28 };

/** Teks landing page (judul hero, tagline hero, tagline header). */
function normalizeLandingConfig(c) {
  const o = c && typeof c === 'object' ? c : {};
  const t = (v, n) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, n);
  return {
    headline: t(o.headline, 90),
    tagline: t(o.tagline, 200),
    headerTagline: t(o.headerTagline, 70),
    // Nomor WhatsApp disimpan sebagai digit saja untuk URL wa.me; batas 20 digit.
    waNumber: String(o.waNumber || '').replace(/\D/g, '').slice(0, 20),
    // Username Instagram admin untuk opsi pesan via DM IG: tanpa @, hanya huruf/angka/titik/garis bawah (maks 30).
    igUsername: String(o.igUsername || '').trim().replace(/^@/, '').replace(/[^A-Za-z0-9._]/g, '').slice(0, 30)
  };
}

function normalizeWatermarkConfig(c) {
  const o = c && typeof c === 'object' ? c : {};
  const clamp = (v, def, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
  };
  return {
    text: String(o.text ?? WM_DEFAULT.text).replace(/[\r\n]+/g, ' ').trim().slice(0, 40) || WM_DEFAULT.text,
    opacity: clamp(o.opacity, WM_DEFAULT.opacity, 5, 100),
    fontSize: clamp(o.fontSize, WM_DEFAULT.fontSize, 8, 40),
    gap: clamp(o.gap, WM_DEFAULT.gap, 50, 600),
    rotate: clamp(o.rotate, WM_DEFAULT.rotate, -80, 80),
    lines: o.lines === true,
    textMode: ['single', 'off'].includes(String(o.textMode || 'loop').toLowerCase()) ? String(o.textMode).toLowerCase() : 'loop',
    logo: (typeof o.logo === 'string' && o.logo.startsWith('data:image/') && o.logo.length <= 30000) ? o.logo : '',
    logoMode: String(o.logoMode || 'loop').toLowerCase() === 'single' ? 'single' : 'loop',
    logoSize: clamp(o.logoSize, 40, 40, 200),
    logoOpacity: clamp(o.logoOpacity, 60, 5, 100),
    textX: clamp(o.textX, 50, 0, 100),
    textY: clamp(o.textY, 50, 0, 100),
    logoX: clamp(o.logoX, 50, 0, 100),
    logoY: clamp(o.logoY, 50, 0, 100)
  };
}

function normalizeLocations(list) {
  const arr = Array.isArray(list) ? list : [];
  const out = [];
  for (const v of arr) {
    const s = String(v || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= 50) break;
  }
  return out;
}

// ============================================================================
// ENDPOINT PUBLIK (manifest → respons ringan, di-cache edge dengan kunci rev)
// ============================================================================

/** Cache edge berbasis rev: setiap penulisan manifest menaikkan rev → kunci baru otomatis. */
async function edgeJson(ctx, cachePath, ttlSec, loader) {
  const cache = caches.default;
  const key = new Request('https://galeribear-edge.internal' + cachePath, { method: 'GET' });
  const hit = await cache.match(key);
  if (hit) return hit;
  const response = await loader();
  const body = await response.arrayBuffer();
  const headers = new Headers();
  response.headers.forEach((v, k) => headers.set(k, v));
  if (response.status === 200) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-1', body));
    headers.set('etag', `W/"${Array.from(hash, x => x.toString(16).padStart(2, '0')).join('')}"`);
  }
  headers.set('cache-control', `public, max-age=60, s-maxage=${Math.max(1, ttlSec)}, stale-while-revalidate=300`);
  const out = new Response(body, { status: response.status, headers });
  if (response.status === 200) {
    try { await cache.put(key, out.clone()); } catch (_) {}
  }
  return out;
}

/** 304 tanpa body bila ETag browser masih sama. */
function notModified(req, res) {
  const tag = (v) => v.trim().replace(/^W\//, '');
  const etag = res.headers.get('etag');
  const sent = req.headers.get('if-none-match');
  if (!etag || !sent || !sent.split(',').some(v => tag(v) === tag(etag))) return res;
  return new Response(null, { status: 304, headers: res.headers });
}

async function handleCatalogIndex(req, env, ctx) {
  const idx = await readIndex(env);
  const rev = Number(idx.rev) || 0;
  const ttl = num(env.D1_EDGE_CACHE_SEC, 300);
  return notModified(req, await edgeJson(ctx, `/catalog?rev=${rev}`, ttl, async () => {
    const s = idx.settings || {};
    const albums = idx.albums || [];
    const dates = albums
      .filter(a => Number(a.count) > 0)
      .slice()
      .sort((x, y) => (Number(y.ts) || 0) - (Number(x.ts) || 0) || String(y.value || '').localeCompare(String(x.value || '')))
      .map(a => {
        const chosen = idx.albumCovers ? idx.albumCovers[a.key] : '';
        const cover = chosen || a.cover || '';
        const crop = idx.coverCrops ? idx.coverCrops[a.key] : null;
        const coverV = crop && crop.fileId === cover ? (crop.v || 0) : 0;
        return { value: a.value || '', key: a.key, count: Number(a.count) || 0, lokasi: a.lokasi || '', cover, coverV, jamMin: a.jamMin || '', jamMax: a.jamMax || '' };
      });
    const pick = (v, d) => (v === undefined || v === null ? d : v);
    return json({
      status: 'success',
      dates,
      facets: idx.facets || emptyFacets(),            // hitungan global merk/tipe/warna/lokasi/jamSlot
      pricing: pick(s.pricing, { basePrice: 20000, discountPrice: 15000, discountMinQty: 2 }),
      siteTheme: pick(s.siteTheme, '#06b6d4'),
      assetsVer: String(pick(s.assetsVer, '1')),
      wmVersion: String(idx.wmVersion || '0'),
      photoBase: String(env.PHOTO_BASE_URL || '').trim().replace(/\/+$/, ''),
      watermarkConfig: normalizeWatermarkConfig(s.watermarkConfig || null),
      locations: normalizeLocations(s.locations || []),
      landingConfig: normalizeLandingConfig(s.landingConfig || null),
      version: rev
    });
  }));
}

async function handleAlbumGet(req, env, ctx, key) {
  const idx = await readIndex(env);
  const rev = Number(idx.rev) || 0;
  const ttl = num(env.D1_EDGE_CACHE_SEC, 300);
  return notModified(req, await edgeJson(ctx, `/g/${encodeURIComponent(key)}?rev=${rev}`, ttl, async () => {
    const shard = await readAlbum(env, key);
    if (!shard) return json({ error: 'not found', key }, 404);
    const dl = (idx.settings && idx.settings.folderDownload) || {};
    const rows = (shard.photos || [])
      .filter(p => p[P.R2] === 'Y' && p[P.DATE])
      .sort((a, b) => (Number(a[P.TS]) || 0) - (Number(b[P.TS]) || 0) || String(a[P.NAME] || '').localeCompare(String(b[P.NAME] || '')))
      .map(p => [
        p[P.ID], p[P.NAME], p[P.DATE], p[P.TIME], p[P.SLOT],
        cleanStoredColor(p[P.WARNA]), p[P.MERK], p[P.TIPE], Number(p[P.TS]) || 0, p[P.LOKASI] || '',
        dl[p[P.FOLDER]] ? 1 : 0
      ]);
    return json(rows);
  }));
}

async function handleCachedMeta(req, env, ctx, r2Path, contentType, ttlSec) {
  const c = caches.default;
  const cacheKey = new Request(new URL(req.url).toString());
  const cached = await c.match(cacheKey);
  if (cached) return cached;
  const bucket = getBucket(env);
  const obj = await bucket.get(r2Path);
  if (!obj) return json({ error: 'not found', path: r2Path }, 404);
  const resp = new Response(obj.body, {
    headers: { 'content-type': contentType, 'cache-control': `public, max-age=${ttlSec}, stale-while-revalidate=600`, ...CORS }
  });
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(c.put(cacheKey, resp.clone()).catch(() => {}));
  return resp;
}

// ----------------------------------------------------------------------------
// SAMPUL ALBUM
// ----------------------------------------------------------------------------
const COVER_PX = 400;

/** Album yang sampul berlakunya = fileId (pilihan admin yang sah ATAU sampul default). */
function coverAlbumOf(idx, fileId) {
  for (const a of (idx.albums || [])) {
    const chosen = idx.albumCovers ? idx.albumCovers[a.key] : '';
    const current = chosen || a.cover;
    if (current && current === fileId) return a.key;
  }
  return '';
}

/** Gambar kecil dari Google Drive (tanpa watermark). Izin diperiksa SEBELUM cache dibaca. */
async function serveCover(req, env, ctx, fileId) {
  const idx = await readIndex(env);
  const dateKey = coverAlbumOf(idx, fileId);
  if (!dateKey) return json({ error: 'forbidden' }, 403);

  const crop = (idx.coverCrops || {})[dateKey];
  const cropV = crop && crop.fileId === fileId ? crop.v : 0;
  const cacheKey = new Request(new URL(`/api/cover/${fileId}.jpg?crop=${cropV}&f=webp`, req.url).toString());
  const versioned = new URL(req.url).searchParams.get('v') === String(cropV);
  const forClient = res => {
    const out = new Response(res.body, res);
    if (versioned && !out.headers.has('x-cover-fallback')) out.headers.set('cache-control', 'public, max-age=31536000, immutable');
    out.headers.delete('x-cover-fallback');
    return out;
  };
  const cached = await caches.default.match(cacheKey);
  if (cached) return forClient(cached);

  if (cropV) {
    const obj = await getBucket(env).get(`covers/${dateKey}.jpg`);
    if (obj) {
      const out = new Response(obj.body, { headers: { 'content-type': obj.httpMetadata?.contentType || 'image/jpeg', 'cache-control': 'public, max-age=3600' } });
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(caches.default.put(cacheKey, out.clone()).catch(() => {}));
      return forClient(out);
    }
  }

  const meta = await driveGet(env, `https://www.googleapis.com/drive/v3/files/${fileId}?fields=thumbnailLink&supportsAllDrives=true`);
  const link = meta.ok ? String((await meta.json()).thumbnailLink || '') : '';
  if (!/=s\d+$/.test(link)) return json({ error: 'thumbnail unavailable' }, 502);
  const img = await driveGet(env, link.replace(/=s\d+$/, '=s' + COVER_PX + '-rw'));
  if (!img.ok) return json({ error: 'thumbnail unavailable' }, 502);

  const resp = new Response(img.body, {
    headers: { 'content-type': img.headers.get('content-type') || 'image/jpeg', 'cache-control': 'public, max-age=3600' }
  });
  if (cropV) resp.headers.set('x-cover-fallback', '1');
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(caches.default.put(cacheKey, resp.clone()).catch(() => {}));
  return forClient(resp);
}

/** Pratinjau publik untuk katalog. Hanya membaca wm/ (768 px ber-watermark). */
async function servePreview(req, env, ctx, fileId) {
  const cache = caches.default;
  const cacheKey = new Request(req.url, { method: 'GET' });
  const hit = await cache.match(cacheKey);
  if (hit) return hit;
  let obj = await getPhotoBucket(env).get(`wm/${fileId}.jpg`);
  if (!obj && env.R2_PHOTOS) obj = await getBucket(env).get(`wm/${fileId}.jpg`);
  if (!obj) return new Response('Not found', { status: 404 });
  const h = new Headers();
  obj.writeHttpMetadata(h);
  h.set('content-type', (obj.httpMetadata && obj.httpMetadata.contentType) || 'image/jpeg');
  h.set('cache-control', 'public, max-age=2592000, s-maxage=2592000, stale-while-revalidate=86400');
  h.set('etag', obj.httpEtag);
  const res = new Response(obj.body, { headers: h });
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(cache.put(cacheKey, res.clone()).catch(() => {}));
  return res;
}

// ----------------------------------------------------------------------------
// ADMIN: sampul, pratinjau bersih
// ----------------------------------------------------------------------------
/** Sampel portofolio HD (slot 1-3), disimpan sebagai assets/sample-hd/sample-N.webp. */
async function adminUploadSample(req, env) {
  const form = await req.formData().catch(() => null);
  const file = form && form.get('file');
  const slot = String((form && form.get('slot')) || '');
  if (!/^[123]$/.test(slot) || !file || typeof file.arrayBuffer !== 'function') return fail('File atau slot tidak valid.');
  if (file.size > 3 * 1024 * 1024) return fail('Ukuran sampel maksimal 3 MB.', 413);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const tag = (a, b) => String.fromCharCode(...bytes.slice(a, b));
  if (tag(0, 4) !== 'RIFF' || tag(8, 12) !== 'WEBP') return fail('Sampel harus berformat WebP.');
  const key = `assets/sample-hd/sample-${slot}.webp`;
  await getBucket(env).put(key, bytes, { httpMetadata: { contentType: 'image/webp', cacheControl: 'no-cache' } });
  return json({ status: 'success', success: true, url: `https://foto.galeribear.web.id/${key}?v=${Date.now()}` });
}

async function adminCovers(env) {
  const idx = await readIndex(env, { fresh: true });
  const albums = (idx.albums || []).filter(a => Number(a.count) > 0)
    .slice().sort((x, y) => (Number(y.ts) || 0) - (Number(x.ts) || 0))
    .map(a => ({ key: a.key, value: a.value || '', lokasi: a.lokasi || '', chosen: (idx.albumCovers || {})[a.key] || '' }));
  return json({ status: 'success', albums });
}

async function adminCoverPhotos(env, url) {
  const idx = await readIndex(env, { fresh: true });
  const key = String(url.searchParams.get('dateKey') || '');
  const offset = Math.max(0, Math.trunc(num(url.searchParams.get('offset'), 0)));
  const merk = String(url.searchParams.get('merk') || '').toLowerCase();
  const tipe = String(url.searchParams.get('tipe') || '').toLowerCase();
  const warna = String(url.searchParams.get('warna') || '').toLowerCase();
  const shard = await readAlbum(env, key);
  const photos = ((shard && shard.photos) || []).filter(p => p[P.R2] === 'Y'
    && (!merk || String(p[P.MERK]).toLowerCase() === merk)
    && (!tipe || String(p[P.TIPE]).toLowerCase() === tipe)
    && (!warna || String(p[P.WARNA]).toLowerCase() === warna))
    .sort((a, b) => (Number(b[P.TS]) || 0) - (Number(a[P.TS]) || 0) || String(b[P.ID]).localeCompare(String(a[P.ID])));
  const ids = photos.slice(offset, offset + 60).map(p => p[P.ID]);
  const out = { status: 'success', ids, more: photos.length > offset + 60 };
  if (url.searchParams.get('options') === '1') {
    const map = new Map();
    for (const p of ((shard && shard.photos) || [])) {
      if (p[P.R2] !== 'Y') continue;
      const k = `${p[P.MERK]}|${p[P.TIPE]}|${p[P.WARNA]}`;
      map.set(k, (map.get(k) || 0) + 1);
    }
    out.options = Array.from(map.entries()).slice(0, 2000).map(([k, n]) => {
      const [m, t, w] = k.split('|'); return { merk: m, tipe: t, warna: w, n };
    });
  }
  return json(out);
}

async function adminSaveCover(req, env) {
  const b = await body_(req);
  const dateKey = String(b.dateKey || ''), fileId = String(b.fileId || '');
  if (!/^[\w-]{1,40}$/.test(dateKey)) return fail('Album tidak valid.');
  const bucket = getBucket(env);
  let cropWritten = false;
  let cropRemoved = false;
  await mutateManifest(env, async (tx) => {
    const sh = await tx.album(dateKey);
    tx.index.albumCovers = tx.index.albumCovers || {};
    tx.index.coverCrops = tx.index.coverCrops || {};
    if (fileId) {
      const p = findPhoto(sh.data, fileId);
      if (!p || p[P.R2] !== 'Y') throw new Error('Foto tidak ada di album ini.');
      tx.index.albumCovers[dateKey] = fileId;
      delete tx.index.coverCrops[dateKey];
      if (b.image) {
        const data = String(b.image);
        if (data.length > 1500000 || !/^[A-Za-z0-9+/]+=*$/.test(data)) throw new Error('Gambar hasil crop tidak valid.');
        const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        const isJpeg = bytes[0] === 0xFF && bytes[1] === 0xD8;
        const isWebp = String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP';
        if (!isJpeg && !isWebp) throw new Error('Gambar hasil crop harus JPEG atau WebP.');
        await bucket.put(`covers/${dateKey}.jpg`, bytes, { httpMetadata: { contentType: isWebp ? 'image/webp' : 'image/jpeg' } });
        cropWritten = true;
        tx.index.coverCrops[dateKey] = { fileId, v: Date.now() };
      } else {
        cropRemoved = true;
      }
    } else {
      delete tx.index.albumCovers[dateKey];
      delete tx.index.coverCrops[dateKey];
      cropRemoved = true;
    }
  }).catch(err => { throw err; });
  if (cropRemoved && !cropWritten) await bucket.delete(`covers/${dateKey}.jpg`).catch(() => {});
  return json({ status: 'success' });
}

async function adminCoverSource(env, url) {
  const fileId = String(url.searchParams.get('fileId') || '').trim();
  if (!/^[\w-]{10,100}$/.test(fileId)) return fail('ID foto tidak valid.', 400);
  const meta = await driveGet(env, `https://www.googleapis.com/drive/v3/files/${fileId}?fields=thumbnailLink&supportsAllDrives=true`);
  const link = meta.ok ? String((await meta.json()).thumbnailLink || '') : '';
  if (!/=s\d+$/.test(link)) return fail('Foto asli belum bisa diambil.', 502);
  const img = await driveGet(env, link.replace(/=s\d+$/, '=s1600'));
  if (!img.ok) return fail('Foto asli belum bisa diambil.', 502);
  return new Response(img.body, { headers: { 'content-type': img.headers.get('content-type') || 'image/jpeg', 'cache-control': 'private, no-store' } });
}

async function adminCleanPreview(env, url) {
  const fileId = String(url.searchParams.get('fileId') || '');
  if (!/^[\w-]{10,100}$/.test(fileId)) return fail('ID foto tidak valid.', 400);
  const size = Math.min(1200, Math.max(200, Math.trunc(Number(url.searchParams.get('size'))) || 360));
  const meta = await driveGet(env, `https://www.googleapis.com/drive/v3/files/${fileId}?fields=thumbnailLink&supportsAllDrives=true`, {}, 2);
  if (!meta.ok) return fail('Foto asli belum bisa diambil.', meta.status === 404 || meta.status === 429 ? meta.status : 502);
  const link = String((await meta.json()).thumbnailLink || '');
  if (!/=s\d+$/.test(link)) return fail('Thumbnail belum tersedia.', 502);
  const img = await driveGet(env, link.replace(/=s\d+$/, `=s${size}`), {}, 2);
  if (!img.ok) return fail('Foto asli belum bisa diambil.', img.status === 429 ? 429 : 502);
  return new Response(img.body, { headers: {
    'content-type': img.headers.get('content-type') || 'image/jpeg', 'cache-control': 'private, max-age=86400', vary: 'authorization'
  } });
}

// ============================================================================
// ENDPOINT JOB (GitHub Actions: sync, watermark, scan AI) + ADMIN FOTO
// ============================================================================

/** Kumpulkan foto dari album yang masih punya antrean (dibatasi jumlah shard per panggilan → hemat subrequest). */
async function collectPending(env, index, kind, { limit = 500, folders = [], after = '', all = false, maxShards = 40 } = {}) {
  const folderSet = folders.length ? new Set(folders) : null;
  const items = [];
  let shards = 0;
  const albums = (index.albums || []).filter(a => all || (a.q && Number(a.q[kind]) > 0));
  for (const a of albums) {
    if (shards >= maxShards) break;
    if (items.length >= limit) break;
    shards++;
    const shard = await readAlbum(env, a.key);
    if (!shard) continue;
    for (const p of shard.photos) {
      if (!all) {
        if (kind === 'wm' && (p[P.R2] === 'Y' || p[P.R2] === 'X')) continue;
        if (kind === 'scan' && String(p[P.STATUS] || '').toUpperCase() !== 'PENDING') continue;
      }
      if (folderSet && !folderSet.has(String(p[P.FOLDER] || ''))) continue;
      items.push({ id: String(p[P.ID]), album: a.key, folder: String(p[P.FOLDER] || ''), ts: Number(p[P.TS]) || 0, name: String(p[P.NAME] || '') });
    }
  }
  return items;
}

// ---------- WATERMARK ----------
async function handleWmStatus(req, env) {
  if (!isJobAuthorized(req, env)) return json({ status: 'error', message: 'JOB_TOKEN salah atau tidak ada.' }, 401);
  const idx = await readIndex(env, { fresh: true });
  let wmPending = 0, scanPending = 0;
  for (const a of (idx.albums || [])) {
    wmPending += Number(a.q && a.q.wm) || 0;
    scanPending += Number(a.q && a.q.scan) || 0;
  }
  // pending = antrean sync yang belum terdaftar di manifest (arsitektur baru: sync langsung menulis → 0).
  return json({ status: 'success', pending: 0, wmPending, scanPending });
}

async function handleWmTodo(req, env, url) {
  if (!isJobAuthorized(req, env)) return json({ status: 'error', message: 'JOB_TOKEN salah atau tidak ada.' }, 401);
  const limit = Math.min(1000, Math.max(1, Math.trunc(num(url.searchParams.get('limit'), 500))));
  const after = String(url.searchParams.get('after') || '');
  const all = url.searchParams.get('all') === '1';
  const folders = String(url.searchParams.get('folders') || '').split(',').map(x => x.trim())
    .filter(x => /^[\w-]{10,100}$/.test(x)).slice(0, 90);
  const idx = await readIndex(env, { fresh: true });
  let items = await collectPending(env, idx, 'wm', { limit: limit + 200, folders, all, maxShards: Math.min(60, Math.max(1, Math.trunc(num(env.WM_MAX_SHARDS, 40)))) });
  items = items.filter(it => it.id > after).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, limit);
  const ids = items.map(it => it.id);
  return json({
    status: 'success',
    ids,
    items: items.map(it => ({ id: it.id, album: it.album, folder: it.folder })),  // watermark.py memakai ini agar wm-done tidak perlu mencari album
    albums: Object.fromEntries(items.map(it => [it.id, it.album])),
    next: ids.length === limit && ids.length ? ids[ids.length - 1] : ''
  });
}

/** Cari letak album untuk fileId yang tidak disertai info album dengan memindai shard yang masih antre. */
async function locateAlbums(tx, index, ids, kind) {
  const want = new Set(ids.map(String));
  const found = {};
  const albums = (index.albums || []).filter(a => !kind || (a.q && Number(a.q[kind]) > 0));
  for (const a of albums) {
    if (!want.size) break;
    const sh = await tx.album(a.key);
    for (const p of sh.data.photos) {
      if (want.has(p[P.ID])) { found[p[P.ID]] = a.key; want.delete(p[P.ID]); }
    }
  }
  return found;
}

async function handleWmDone(req, env) {
  if (!isJobAuthorized(req, env)) return json({ status: 'error', message: 'JOB_TOKEN salah atau tidak ada.' }, 401);
  const body = await req.json().catch(() => ({}));
  const clean = (list) => Array.from(new Set((Array.isArray(list) ? list : [])
    .map(x => String(x || '').trim()).filter(x => /^[\w-]{10,100}$/.test(x)))).slice(0, 500);
  const ids = clean(body.ids), missing = clean(body.missing);
  if (!ids.length && !missing.length) return json({ status: 'success', marked: 0, missing: 0 });
  const albumMap = (body.albums && typeof body.albums === 'object') ? body.albums : {};
  const { result } = await mutateManifest(env, async (tx) => {
    const need = [...ids, ...missing].filter(id => !albumMap[id]);
    const guessed = need.length ? await locateAlbums(tx, tx.index, need, 'wm') : {};
    const keyOf = (id) => albumMap[id] || guessed[id] || '';
    let marked = 0, gone = 0;
    for (const id of ids) {
      const k = keyOf(id);
      if (!k) continue;
      const sh = await tx.album(k);
      const p = findPhoto(sh.data, id);
      if (!p || p[P.R2] === 'Y') continue;
      p[P.R2] = 'Y'; tx.markAlbum(k); marked++;
    }
    for (const id of missing) {
      const k = keyOf(id);
      if (!k) continue;
      const sh = await tx.album(k);
      const p = findPhoto(sh.data, id);
      if (!p || p[P.R2] === 'Y' || p[P.R2] === 'X') continue;
      p[P.R2] = 'X'; tx.markAlbum(k); gone++;
    }
    return { marked, gone };
  });
  return json({ status: 'success', marked: result.marked, missing: result.gone });
}

async function handleWmBump(req, env, ctx) {
  if (!isJobAuthorized(req, env)) return json({ status: 'error', message: 'JOB_TOKEN salah atau tidak ada.' }, 401);
  const stamp = String(Date.now());
  await mutateManifest(env, async (tx) => {
    tx.index.wmVersion = stamp;
    tx.index.wmBumpedAt = Date.now();
    return true;
  });
  // Kompatibilitas: berkas versi lama tetap ditulis (dibaca cadangan bila indeks belum punya wmVersion).
  try {
    await getBucket(env).put('_meta/wm-version.json', JSON.stringify({ v: Number(stamp) }),
      { httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' } });
  } catch (_) {}
  return json({ status: 'success' });
}

async function handleWmJob(req, env) {
  const body = await body_(req);
  const folders = (Array.isArray(body.folderIds) ? body.folderIds : []).map(x => String(x || '').trim())
    .filter(x => /^[\w-]{10,100}$/.test(x));
  if (!folders.length) return fail('Pilih minimal satu folder.', 400);
  const idx = await readIndex(env, { fresh: true });
  const items = await collectPending(env, idx, 'wm', { limit: 20001, folders, all: true, maxShards: 60 });
  if (!items.length) return fail('Folder yang dipilih belum punya foto.', 404);
  if (items.length > 20000) return fail('Pilihan melebihi 20.000 foto. Pilih lebih sedikit folder.', 413);
  const key = `wm-jobs/${Date.now()}.json`;
  await getBucket(env).put(key, JSON.stringify({ ids: items.map(i => i.id), albums: Object.fromEntries(items.map(i => [i.id, i.album])) }),
    { httpMetadata: { contentType: 'application/json' } });
  return json({ status: 'success', jobKey: key, count: items.length });
}

async function handleWmStats(env) {
  const idx = await readIndex(env, { fresh: true });
  let total = 0, wmDone = 0, wmPending = 0, missing = 0;
  for (const a of (idx.albums || [])) {
    total += Number(a.count) || 0;
    wmPending += Number(a.q && a.q.wm) || 0;
  }
  wmDone = total;
  return json({ status: 'success', total, wmDone, wmPending, missing });
}

// ---------- SCAN AI ----------
async function getAiKeyRuntimeConfig(env) {
  try {
    const idx = await readIndex(env, { fresh: true });
    const s = idx.settings || {};
    let tipeAliases = s.tipeAliases && typeof s.tipeAliases === 'object' ? s.tipeAliases : {};
    let corrections = Array.isArray(s.aiCorrections) ? topCorrections(s.aiCorrections) : [];
    return { tipeAliases: normalizeTipeAliasMap(tipeAliases), corrections };
  } catch (err) {
    console.error('Gagal membaca konfigurasi AI dari manifest: ' + err.message);
    return { tipeAliases: {}, corrections: [], configReadFailed: true };
  }
}

async function scanTodoPayload(req, env) {
  const body = await req.json().catch(() => ({}));
  const limit = Math.min(500, Math.max(1, Math.trunc(num(body.limit, 24))));
  const folderIds = (Array.isArray(body.folderIds) ? body.folderIds : []).map(x => String(x || '').trim())
    .filter(x => /^[\w-]{10,100}$/.test(x)).slice(0, 90);
  const idx = await readIndex(env, { fresh: true });
  let pendingTotal = 0;
  for (const a of (idx.albums || [])) pendingTotal += Number(a.q && a.q.scan) || 0;
  const maxShards = Math.min(60, Math.max(1, Math.trunc(num(env.SCAN_MAX_SHARDS, 25))));
  const all = await collectPending(env, idx, 'scan', { limit: limit + 300, folders: folderIds, maxShards });
  const items = all
    .slice().sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1))
    .slice(0, limit)
    .map(it => ({ fileId: it.id, namaFile: it.name, album: it.album }));
  // skipCount (polling siklus berikutnya): jangan kirim angka exact bila masih ada item.
  if (body.skipCount === true && items.length > 0) {
    const st = idx.stats || {};
    return { status: 'success', items, pendingCount: null, doneCount: st.scanDone || 0, errorCount: st.scanError || 0, manualCount: st.scanManual || 0 };
  }
  const st = idx.stats || {};
  return { status: 'success', items, pendingCount: pendingTotal, doneCount: st.scanDone || 0, errorCount: st.scanError || 0, manualCount: st.scanManual || 0 };
}

async function handleJobScanTodo(req, env, ctx) {
  if (!isJobAuthorized(req, env)) return json({ status: 'error', message: 'JOB_TOKEN salah atau tidak ada.' }, 401);
  const data = await scanTodoPayload(req, env);
  if (!Array.isArray(data.items) || !data.items.length) return json(data);
  const runtime = await getAiKeyRuntimeConfig(env);
  if (runtime.configReadFailed) return json({ status: 'error', message: 'Konfigurasi AI belum terbaca dari manifest. Coba lagi.' }, 503);
  const idx = await readIndex(env);   // sudah memo dari panggilan di atas
  const pricing = (idx.settings && idx.settings.pricing) || {};
  const basePrice = Math.max(1000, Math.round(Number(pricing.basePrice) || 20000));
  const thinking = String(env.GEMINI_ESCALATE_THINKING || ESCALATE_THINKING_DEFAULT).trim().toLowerCase();
  return json({
    ...data,
    config: {
      tipeAliases: runtime.tipeAliases,
      basePrice,
      corrections: runtime.corrections,
      models: getGeminiModels(env),
      escalateModels: getEscalateModels(env),
      escalateThinking: THINKING_LEVELS.includes(thinking) ? thinking : ESCALATE_THINKING_DEFAULT
    }
  });
}

async function handleJobScanDone(req, env) {
  if (!isJobAuthorized(req, env)) return json({ status: 'error', message: 'JOB_TOKEN salah atau tidak ada.' }, 401);
  return handleAdminScanResults(req, env);
}

const MANUAL_STATUSES = new Set(['DONE MANUAL', 'MANUAL LOCKED']);
const isManualStatus = (s) => MANUAL_STATUSES.has(String(s || '').toUpperCase());

async function handleAdminScanResults(req, env) {
  const body = await body_(req);
  const rows = Array.isArray(body.results) ? body.results : [];
  if (rows.length > 100) return json({ status: 'error', message: 'Batch hasil scan maksimal 100 foto per invocation Worker.' }, 413);
  const input = rows.filter(r => r && String(r.fileId || '').trim() && String(r.status || '').toUpperCase() !== 'RETRY');
  if (!input.length) return json({ status: 'success', updated: 0 });

  const { result } = await mutateManifest(env, async (tx) => {
    const known = {};
    for (const r of input) if (r.album) known[String(r.fileId)] = String(r.album);
    const need = input.map(r => String(r.fileId)).filter(id => !known[id]);
    const guessed = need.length ? await locateAlbums(tx, tx.index, need, 'scan') : {};
    const keyOf = (id) => known[id] || guessed[id] || '';
    const stats = tx.index.stats || (tx.index.stats = { scanDone: 0, scanError: 0, scanManual: 0 });
    let changed = 0;
    for (const r of input) {
      const fileId = String(r.fileId || '').trim();
      const status = String(r.status || '').toUpperCase();
      const k = keyOf(fileId);
      if (!k) continue;
      const sh = await tx.album(k);
      const p = findPhoto(sh.data, fileId);
      if (!p) continue;
      const oldStatus = String(p[P.STATUS] || '').toUpperCase();
      if (status === 'DONE') {
        const manual = r.manual === true;
        const newStatus = manual ? 'DONE MANUAL' : 'DONE';
        if (!manual && isManualStatus(oldStatus)) continue;
        const warna = String(r.warna || 'Lainnya'), merk = String(r.merk || 'Lainnya'), tipe = String(r.tipe || 'lainnya').toLowerCase();
        const harga = Math.max(0, Math.round(num(r.harga, 20000)));
        const note = String(r.reviewNote || '').slice(0, 500);
        if (oldStatus === newStatus && p[P.WARNA] === warna && p[P.MERK] === merk && p[P.TIPE] === tipe && p[P.HARGA] === harga && p[P.NOTE] === note) continue;
        p[P.WARNA] = warna; p[P.MERK] = merk; p[P.TIPE] = tipe; p[P.HARGA] = harga; p[P.NOTE] = note; p[P.STATUS] = newStatus;
        if (oldStatus === 'DONE') stats.scanDone = Math.max(0, (stats.scanDone || 0) - 1);
        if (oldStatus === 'ERROR') stats.scanError = Math.max(0, (stats.scanError || 0) - 1);
        if (isManualStatus(oldStatus)) stats.scanManual = Math.max(0, (stats.scanManual || 0) - 1);
        if (newStatus === 'DONE') stats.scanDone = (stats.scanDone || 0) + 1; else stats.scanManual = (stats.scanManual || 0) + 1;
        tx.markAlbum(k); changed++;
      } else if (status === 'ERROR') {
        if (isManualStatus(oldStatus)) continue;
        const note = String(r.error || r.reviewNote || 'Scan gagal').slice(0, 500);
        if (oldStatus === 'ERROR' && p[P.NOTE] === note) continue;
        if (oldStatus === 'DONE') stats.scanDone = Math.max(0, (stats.scanDone || 0) - 1);
        if (oldStatus !== 'ERROR') stats.scanError = (stats.scanError || 0) + 1;
        p[P.STATUS] = 'ERROR'; p[P.NOTE] = note; tx.markAlbum(k); changed++;
      }
    }
    return { changed };
  });
  return json({ status: 'success', updated: result.changed });
}

async function handleAdminPending(req, env) {
  return json(await scanTodoPayload(req, env));
}

/** Album yang mungkin memuat salah satu folder. Album tanpa daftar folder (data lama) tetap dibaca. */
function albumsForFolders(index, folderSet) {
  return (index.albums || []).filter(a => !folderSet || !Array.isArray(a.folders) || a.folders.some(f => folderSet.has(f)));
}

async function handleAdminResetScan(req, env) {
  const body = await body_(req);
  const mode = String(body.mode || 'rewrite');
  const requested = Array.isArray(body.folderIds) ? body.folderIds : [];
  const folderIds = requested.map(String).filter(x => /^[\w-]{10,100}$/.test(x));
  // Daftar berisi tetapi tidak ada yang valid tidak boleh berubah menjadi "reset semua".
  if (requested.length && !folderIds.length) return fail('folderIds tidak valid.');
  const folderSet = folderIds.length ? new Set(folderIds) : null;
  // Semua album diproses dalam satu panggilan karena panel admin tidak mengulang dengan cursor.
  const { result } = await mutateManifest(env, async (tx) => {
    const stats = tx.index.stats || (tx.index.stats = { scanDone: 0, scanError: 0, scanManual: 0 });
    let changed = 0;
    for (const a of albumsForFolders(tx.index, folderSet)) {
      const sh = await tx.album(a.key);
      let dirty = false;
      for (const p of sh.data.photos) {
        if (folderSet && !folderSet.has(String(p[P.FOLDER] || ''))) continue;
        const st = String(p[P.STATUS] || '').toUpperCase();
        if (isManualStatus(st)) continue;
        if (mode === 'retry_error' && st !== 'ERROR') continue;
        if (st === 'PENDING' && !p[P.NOTE]) continue;
        if (st === 'DONE') stats.scanDone = Math.max(0, (stats.scanDone || 0) - 1);
        if (st === 'ERROR') stats.scanError = Math.max(0, (stats.scanError || 0) - 1);
        p[P.STATUS] = 'PENDING'; p[P.NOTE] = ''; dirty = true; changed++;
      }
      if (dirty) tx.markAlbum(a.key);
    }
    return { changed };
  }, { lockTtlMs: 180000 });
  return json({ status: 'success', changed: result.changed, done: true });
}

async function handleAdminReviewNeeded(req, env) {
  const body = await body_(req);
  const limit = Math.max(1, Math.min(100, Math.round(num(body.limit, 60))));
  const idx = await readIndex(env, { fresh: true });
  const items = [];
  for (const a of (idx.albums || [])) {
    if (items.length >= limit) break;
    if (!a.count) continue;
    const shard = await readAlbum(env, a.key);
    if (!shard) continue;
    for (const p of shard.photos) {
      if (items.length >= limit) break;
      if (String(p[P.NOTE] || '').startsWith('AI_BEDA_HASIL:')) {
        items.push({ fileId: p[P.ID], namaFile: p[P.NAME], tanggalFoto: p[P.DATE], jamFoto: p[P.TIME], warna: cleanStoredColor(p[P.WARNA]),
          merk: p[P.MERK], tipe: p[P.TIPE], status: p[P.STATUS], reviewNote: p[P.NOTE], folderId: p[P.FOLDER], album: a.key });
      }
    }
  }
  return json({ status: 'success', items, count: items.length });
}

/** Cari album untuk daftar fileId (memindai semua shard; dibatasi jumlah shard per panggilan). */
async function locateAny(env, ids, cursor = 0, maxShards = 25) {
  const want = new Set(ids.map(String));
  const found = {};
  let i = cursor;
  let scanned = 0;
  const albums = (await readIndex(env, { fresh: true })).albums || [];
  for (; i < albums.length && scanned < maxShards && want.size > 0; i++, scanned++) {
    const shard = await readAlbum(env, albums[i].key);
    if (!shard) continue;
    for (const p of shard.photos) if (want.has(p[P.ID])) { found[p[P.ID]] = albums[i].key; want.delete(p[P.ID]); }
  }
  return { found, cursor: i, done: i >= albums.length || want.size === 0 };
}

async function handleAdminPhotoIds(req, env) {
  const body = await body_(req);
  const dateKeys = Array.isArray(body.dateKeys) ? Array.from(new Set(body.dateKeys.map(x => String(x || '').trim()).filter(x => /^[\w-]{1,40}$/.test(x)))).slice(0, 100) : [];
  const folderIds = (Array.isArray(body.folderIds) ? body.folderIds : []).map(String).filter(x => /^[\w-]{10,100}$/.test(x));
  const idx = await readIndex(env, { fresh: true });
  let albums = idx.albums || [];
  if (dateKeys.length) albums = albums.filter(a => dateKeys.includes(a.key));
  const folderSet = folderIds.length ? new Set(folderIds) : null;
  const fileIds = [];
  let scanned = 0;
  for (const a of albums) {
    if (scanned >= 400) break;
    if (!dateKeys.length && folderSet && !(Number(a.q && a.q.wm) > 0) && !(Number(a.count) > 0)) continue;
    scanned++;
    const shard = await readAlbum(env, a.key);
    if (!shard) continue;
    for (const p of shard.photos) if (!folderSet || folderSet.has(String(p[P.FOLDER] || ''))) fileIds.push(p[P.ID]);
    if (fileIds.length > 20000) return json({ status: 'error', message: 'Pilihan menghasilkan lebih dari 20.000 foto. Persempit tanggal atau folder.' }, 413);
  }
  return json({ status: 'success', fileIds, count: fileIds.length });
}

/** Foto yang file wm/-nya masih ada langsung tampil lagi; sisanya kembali masuk antrean watermark. */
async function hasWm(env, id) {
  for (const b of new Set([getPhotoBucket(env), getBucket(env)])) if (await b.head(`wm/${id}.jpg`)) return true;
  return false;
}

/** Pulihkan maks. 200 foto terhapus per panggilan. */
async function restoreFolder(env, folderId) {
  const idx = await readIndex(env, { fresh: true });
  const targets = [];
  for (const a of (idx.albums || [])) {
    if (targets.length >= 200) break;
    if (Array.isArray(a.folders) && !a.folders.includes(folderId)) continue;
    const shard = await readAlbum(env, a.key);
    if (!shard) continue;
    for (const p of shard.photos) {
      if (targets.length < 200 && p[P.R2] === 'X' && String(p[P.FOLDER]) === folderId) targets.push({ id: p[P.ID], key: a.key });
    }
  }
  if (!targets.length) return json({ status: 'success', restored: 0, more: false });
  for (const t of targets) t.r2 = (await hasWm(env, t.id)) ? 'Y' : '';
  const { result } = await mutateManifest(env, async (tx) => {
    let changed = 0;
    for (const t of targets) {
      const p = findPhoto((await tx.album(t.key)).data, t.id);
      if (!p || p[P.R2] !== 'X') continue;
      p[P.R2] = t.r2; tx.markDeleted(t.id, false); tx.markAlbum(t.key); changed++;
    }
    return { changed };
  });
  return json({ status: 'success', restored: result.changed, more: targets.length === 200 });
}

/** Daftar tanggal untuk modal Prune R2. */
async function handlePruneOptions(env) {
  const idx = await readIndex(env, { fresh: true });
  const dates = (idx.albums || []).map(a => ({
    key: a.key, value: a.value || a.key, count: (Number(a.count) || 0) + (Number(a.q && a.q.wm) || 0), inR2: Number(a.count) || 0
  }));
  return json({ status: 'success', dates });
}

/**
 * Prune R2: hapus objek wm/ milik foto terpilih, 100 foto per panggilan (lanjut lewat cursor).
 * Data foto tetap di manifest; status r2 dikosongkan agar katalog tidak menampilkan gambar rusak.
 */
async function handlePrune(req, env) {
  const body = await body_(req);
  const all = (Array.isArray(body.fileIds) ? body.fileIds : []).map(String).filter(x => /^[\w-]{10,100}$/.test(x));
  const cursor = Math.max(0, Math.trunc(num(body.cursor, 0)));
  const ids = all.slice(cursor, cursor + 100);
  const dryRun = body.dryRun !== false;
  const buckets = [...new Set([getPhotoBucket(env), getBucket(env)])];
  const matched = [];
  let candidateObjects = 0, freedBytes = 0;
  for (const b of buckets) {
    const keys = [];
    for (const id of ids) {
      const head = await b.head(`wm/${id}.jpg`);
      if (!head) continue;
      keys.push(`wm/${id}.jpg`);
      if (!matched.includes(id)) matched.push(id);
      candidateObjects++; freedBytes += head.size || 0;
    }
    if (!dryRun && keys.length) await b.delete(keys);
  }
  if (!dryRun && matched.length) {
    const { found } = await locateAny(env, matched, 0, 400);
    await mutateManifest(env, async (tx) => {
      for (const id of matched) {
        if (!found[id]) continue;
        const p = findPhoto((await tx.album(found[id])).data, id);
        if (p && p[P.R2] === 'Y') { p[P.R2] = ''; tx.markAlbum(found[id]); }
      }
      return {};
    });
  }
  const next = cursor + ids.length;
  return json({
    status: 'success', matchedFileIds: matched, candidateObjects, freedBytes,
    deletedObjects: dryRun ? 0 : candidateObjects, partial: next < all.length, nextCursor: next
  });
}

async function handleAdminRemovePhotos(req, env, remove) {
  const body = await body_(req);
  const folderId = String(body.folderId || '').trim();
  if (!remove && /^[\w-]{10,100}$/.test(folderId)) return restoreFolder(env, folderId);
  const ids = (Array.isArray(body.fileIds) ? body.fileIds : Array.isArray(body.ids) ? body.ids : [])
    .map(x => String(x || '').trim()).filter(x => /^[\w-]{10,100}$/.test(x)).slice(0, 500);
  if (!ids.length) return fail('fileIds kosong atau tidak valid.');
  const albumMap = (body.albums && typeof body.albums === 'object') ? body.albums : {};
  const need = ids.filter(id => !albumMap[id]);
  let guessed = {};
  if (need.length) {
    const loc = await locateAny(env, need, 0, Math.min(60, Math.trunc(num(env.ADMIN_SCAN_SHARDS, 25))));
    guessed = loc.found;
  }
  const { result } = await mutateManifest(env, async (tx) => {
    let changed = 0;
    for (const id of ids) {
      const k = albumMap[id] || guessed[id];
      if (!k) continue;
      const sh = await tx.album(k);
      const p = findPhoto(sh.data, id);
      if (!p) continue;
      if (remove) { if (p[P.R2] === 'X') continue; p[P.R2] = 'X'; tx.markDeleted(id, true); }
      else { if (p[P.R2] !== 'X') continue; p[P.R2] = 'Y'; tx.markDeleted(id, false); }
      tx.markAlbum(k); changed++;
    }
    return { changed };
  });
  return json({ status: 'success', [remove ? 'removed' : 'restored']: result.changed });
}

async function handleSetFolderLokasi(req, env) {
  const body = await body_(req);
  const folderId = String(body.folderId || '').trim();
  if (!/^[\w-]{10,100}$/.test(folderId)) return fail('folderId tidak valid.');
  const lokasiRaw = String(body.lokasi || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  const lokasi = lokasiRaw ? normalizeLokasi(lokasiRaw) : '';
  const { result } = await mutateManifest(env, async (tx) => {
    // Simpan juga di data folder, agar pilihan lokasi tetap ada setelah refresh.
    const folder = (tx.index.folders || []).find(f => f.id === folderId);
    if (folder) folder.lokasi = lokasi;
    let changed = 0;
    for (const a of albumsForFolders(tx.index, new Set([folderId]))) {
      const sh = await tx.album(a.key);
      let dirty = false;
      for (const p of sh.data.photos) if (String(p[P.FOLDER] || '') === folderId && p[P.LOKASI] !== lokasi) { p[P.LOKASI] = lokasi; dirty = true; changed++; }
      if (dirty) tx.markAlbum(a.key);
    }
    return { changed };
  }, { lockTtlMs: 180000 });
  return json({ status: 'success', lokasi, updated: result.changed, changed: result.changed, done: true });
}

async function handleSaveAiCorrections(req, env) {
  const body = await body_(req);
  const list = (Array.isArray(body.corrections) ? body.corrections : [])
    .filter(c => c && typeof c === 'object' && c.dari && c.ke)
    .map(c => ({ dari: String(c.dari).slice(0, 40), ke: String(c.ke).slice(0, 40), jumlah: Math.max(1, Math.round(num(c.jumlah, 1))) }))
    .slice(0, AI_CORRECTIONS_MAX);
  await mutateManifest(env, async (tx) => { tx.index.settings.aiCorrections = list; return true; });
  return json({ status: 'success', count: list.length });
}

/** Body: { dari, ke } untuk mencatat, atau { clear: true } untuk menghapus semua. Selalu mengembalikan daftar terbaru. */
async function handleRecordCorrection(req, env) {
  const body = await body_(req);
  const clear = body.clear === true;
  const dari = String(body.dari || '').trim().toLowerCase().slice(0, 40), ke = String(body.ke || '').trim().toLowerCase().slice(0, 40);
  // Tebakan kosong, sama, atau "lainnya" bukan koreksi yang berguna: tidak dicatat, dan bukan kesalahan.
  const useful = !!dari && !!ke && dari !== ke && !dari.includes('lainnya') && !ke.includes('lainnya');
  const current = async () => {
    const s = (await readIndex(env, { fresh: true })).settings || {};
    return Array.isArray(s.aiCorrections) ? s.aiCorrections : [];
  };
  if (!clear && !useful) return json({ status: 'success', recorded: false, aiCorrections: await current() });
  const { index } = await mutateManifest(env, async (tx) => {
    const list = Array.isArray(tx.index.settings.aiCorrections) ? tx.index.settings.aiCorrections.slice() : [];
    tx.index.settings.aiCorrections = clear ? [] : upsertCorrection(list, dari, ke);
    return true;
  });
  return json({ status: 'success', recorded: !clear, aiCorrections: index.settings.aiCorrections });
}

/** Body: { fileIds: [] } → { rows: [...] }. Dipakai panel saat menyimpan koreksi dari antrean review. */
async function handlePhotoLookup(req, env) {
  const body = await body_(req);
  const want = new Set((Array.isArray(body.fileIds) ? body.fileIds : []).map(String).filter(x => /^[\w-]{10,100}$/.test(x)).slice(0, 100));
  const rows = [];
  if (want.size) {
    const idx = await readIndex(env, { fresh: true });
    for (const a of (idx.albums || [])) {
      if (!want.size) break;
      const shard = await readAlbum(env, a.key);
      for (const p of (shard ? shard.photos : [])) if (want.delete(p[P.ID])) rows.push(photoToAdminItem(p, a.key));
    }
  }
  return json({ status: 'success', rows });
}

async function handleKeysTest(env) {
  const keys = getGeminiKeys(env).slice(0, KEY_COUNT).map((key, i) => ({ key, slot: i + 1 })).filter(k => k.key);
  const errors = {};
  // Daftar model: memastikan key diterima Google tanpa memakai kuota generate.
  await mapLimit(keys, 6, async ({ key, slot }) => {
    try {
      const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
        { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(10000) });
      if (res.ok) return;
      const info = await res.json().catch(() => ({}));
      const message = String((info.error && info.error.message) || '').split(key).join('***').slice(0, 120);
      errors[slot] = `${[400, 401, 403].includes(res.status) ? 'KEY TIDAK VALID: ' : ''}HTTP ${res.status} ${message}`.trim();
    } catch (_) { errors[slot] = 'Tidak bisa menghubungi Gemini (jaringan/timeout).'; }
  });
  const bad = Object.keys(errors).length;
  return json({
    status: 'success', ...(await keysPayload(env, errors)),
    message: !keys.length ? 'Belum ada API key di Worker.' : bad ? `${keys.length - bad} key diterima, ${bad} bermasalah.` : `${keys.length} key diterima Google (kuota tidak diuji).`
  });
}

async function handleScanLimits(req, env) {
  const body = await body_(req);
  const int = (v, d, min) => Math.min(100000, Math.max(min, Math.round(num(v, d))));
  const scanLimits = {
    deviceLimit: int(body.deviceLimit, 6, 0), deviceWindowMin: int(body.deviceWindowMin, 1, 1),
    globalLimit: int(body.globalLimit, 60, 0), globalWindowMin: int(body.globalWindowMin, 1, 1)
  };
  await mutateManifest(env, async (tx) => { tx.index.settings.scanLimits = scanLimits; return true; });
  _scanLimitsMemo = { t: 0, v: null };
  return json({ status: 'success', scanLimits, message: 'Batas scan tersimpan.' });
}

// ============================================================================
// SYNC GOOGLE DRIVE → MANIFEST (dipanggil sync-drive.yml)
// ============================================================================
const SYNC_STATE_PREFIX = 'sync:state:';
const SYNC_SINCE_PREFIX = 'syncsince:';
const SYNC_SINCE_MARGIN_MS = 10 * 60 * 1000;
const SYNC_FAIL_PREFIX = 'sync-fail:';
const JOB_STATE_TTL_SEC = 7 * 24 * 3600;

async function syncStateGet(env, key) {
  try { return await stateStore(env).get(SYNC_STATE_PREFIX + key, { type: 'json' }); } catch (_) { return null; }
}
async function syncStatePut(env, key, st) {
  try {
    if (!st) await stateStore(env).delete(SYNC_STATE_PREFIX + key);
    else await stateStore(env).put(SYNC_STATE_PREFIX + key, JSON.stringify(st), { expirationTtl: JOB_STATE_TTL_SEC });
  } catch (_) {}
}
async function syncSinceGet(env, folderId) {
  try {
    const since = (await stateStore(env).get(SYNC_SINCE_PREFIX + folderId)) || '';
    const failedAt = Number((await stateStore(env).get(SYNC_FAIL_PREFIX + folderId)) || 0) || 0;
    return since && failedAt < Date.parse(since) + SYNC_SINCE_MARGIN_MS ? since : '';
  } catch (_) { return ''; }
}
async function syncSincePut(env, folderId, startedAtMs) {
  try { await stateStore(env).put(SYNC_SINCE_PREFIX + folderId, new Date(startedAtMs - SYNC_SINCE_MARGIN_MS).toISOString()); } catch (_) {}
}
async function syncFailMark(env, folderIds) {
  for (const id of new Set(folderIds)) {
    try { await stateStore(env).put(SYNC_FAIL_PREFIX + id, String(Date.now())); } catch (_) {}
  }
}

/** Ambil header EXIF (256 KB pertama) dari Drive → { tanggal, jam, jamSlot, exifTs } atau null. */
const SYNC_EXIF_CONCURRENCY = 6; // Workers: maks. 6 koneksi keluar serentak yang menunggu header

/** map() dengan batas paralel; urutan hasil sama dengan urutan input. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

async function readDriveMeta(env, fileId) {
  const res = await driveGet(env, `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`,
    { range: 'bytes=0-262143' }, 2);
  if (res.status === 404) return { gone: true };
  if (!res.ok && res.status !== 206) throw new Error(`Drive range ${res.status}`);
  let head = await res.arrayBuffer();
  if (head.byteLength > 262144) head = head.slice(0, 262144);
  const ex = readExifDateTime(head);
  return ex ? { ex } : {};
}

async function handleSyncRun(req, env) {
  const body = await req.json().catch(() => ({}));
  const roots = (Array.isArray(body.folderIds) ? body.folderIds : [])
    .map(x => (typeof x === 'object' && x) ? x : { id: x })
    .map(x => ({ id: String(x.id || '').trim(), date: String(x.date || '').trim(), lokasi: String(x.lokasi || '').trim().slice(0, 40) }))
    .filter(x => /^[\w-]{10,100}$/.test(x.id)).slice(0, 20);
  if (!roots.length) return json({ status: 'error', message: 'folderIds kosong atau tidak valid.' }, 400);

  // Lokasi dari konfigurasi panel selalu menang atas payload workflow yang mungkin usang.
  const idx0 = await readIndex(env, { fresh: true });
  const byId = new Map((idx0.folders || []).map(f => [String(f.id || ''), f]));
  for (const r of roots) {
    const sv = byId.get(r.id);
    if (sv && String(sv.lokasi || '').trim()) r.lokasi = String(sv.lokasi).trim().slice(0, 40);
  }

  const maxFiles = Math.max(1, Math.min(40, Math.trunc(num(env.SYNC_MAX_FILES, 24))));
  const maxPages = 4;
  let state, pending, failedRoots;

  await mutateManifest(env, async (tx) => {
    // Direset tiap percobaan: mutator diulang dari awal bila terjadi bentrok tulis.
    state = { files: 0, scanned: 0, queued: 0, skipped: 0, done: true, laporan: [] };
    pending = [];
    failedRoots = new Set();
    let pagesFetched = 0, attempted = 0;
    for (const root of roots) {
      if (attempted >= maxFiles || pagesFetched >= maxPages) { state.done = false; break; }
      const key = (body.force ? 'force:' : '') + root.id;
      // State di Durable Object: { tree } atau null. Baru disimpan setelah manifest berhasil ditulis.
      let st = null;
      if (!body.restart) { try { st = await syncStateGet(env, key); } catch (_) { st = null; } }
      let tree = st && st.tree ? st.tree : null;
      if (!tree) {
        tree = await buildSyncTree(env, root);
        tree.startedAt = Date.now();
        tree.since = (body.force || body.restart) ? '' : await syncSinceGet(env, root.id);
        state.laporan.push({ folder: root.id, subfolder: tree.q.length - 1, tanpaFormat: tree.unparsed });
      }
      while (tree.idx < tree.q.length && attempted < maxFiles && pagesFetched < maxPages) {
        const item = tree.q[tree.idx];
        const page = await driveListPage(env, item.id, tree.pt, tree.since || '');
        pagesFetched++;
        const files = page.files || [];
        state.scanned += files.length;
        let pageConsumed = true;
        const startOffset = Number(tree.offset) || 0;
        const expectedDk = manifestDateKey(item.date || '');
        // 1) Pilih kandidat (tanpa unduhan), dibatasi sisa jatah panggilan ini.
        const batch = [];
        for (let fi = startOffset; fi < files.length; fi++) {
          const f = files[fi];
          if (attempted >= maxFiles) { tree.offset = fi; pageConsumed = false; break; }
          if (!/^[\w-]{10,100}$/.test(String(f.id || ''))) continue;
          // Cek cepat sebelum mengunduh header EXIF dari Drive.
          if (!body.force && (tx.isDeleted(f.id) || findPhoto((await tx.album(expectedDk)).data, f.id))) { state.skipped++; continue; }
          batch.push(f);
          attempted++;
        }
        // 2) Unduh header EXIF secara paralel.
        const metas = await mapLimit(batch, SYNC_EXIF_CONCURRENCY,
          (f) => readDriveMeta(env, f.id).catch(() => ({ error: true })));
        // 3) Terapkan ke manifest berurutan (sama seperti urutan daftar Drive).
        for (let bi = 0; bi < batch.length; bi++) {
          const f = batch[bi], meta = metas[bi];
          // Gagal baca: tandai folder agar sync berikutnya membaca penuh, foto tidak terlewat.
          if (meta.error) { failedRoots.add(root.id); state.skipped++; continue; }
          state.files++;
          if (meta.gone) continue;
          let tanggal = '', jam = '', jamSlot = '', exifTs = 0;
          if (meta.ex) {
            meta.ex = pakaiTanggalFolder(meta.ex, item.date);
            tanggal = meta.ex.tanggal; jam = meta.ex.jam; jamSlot = meta.ex.jamSlot; exifTs = meta.ex.exifTs;
          } else if (item.date) {
            const parts = String(item.date).split('/');
            if (parts.length === 3) {
              tanggal = item.date; jam = '07:00'; jamSlot = computeTimeSlot30Min(jam);
              exifTs = Math.floor(Date.UTC(+parts[2], +parts[1] - 1, +parts[0], 7, 0) / 60000);
            }
          }
          const dk = manifestDateKey(tanggal);
          const sh = await tx.album(dk);
          if (!sh.data.value && tanggal) sh.data.value = tanggal;
          const existing = findPhoto(sh.data, f.id);
          if (existing) {
            let dirty = false;
            const update = (idx, val) => { if (val !== undefined && val !== '' && existing[idx] !== val) { existing[idx] = val; dirty = true; } };
            if (body.force) {
              update(P.NAME, String(f.name || ''));
              update(P.TIME, jam); update(P.SLOT, jamSlot); update(P.TS, exifTs); update(P.DATE, tanggal);
            }
            update(P.FOLDER, root.id);
            if (root.lokasi) update(P.LOKASI, root.lokasi);
            if (dirty) tx.markAlbum(dk);
            state.skipped++;
            continue;
          }
          if (tx.isDeleted(f.id)) { state.skipped++; continue; }
          sh.data.photos.push(newPhoto({
            fileId: f.id, namaFile: f.name, tanggalFoto: tanggal, jamFoto: jam, jamSlot,
            warna: 'Lainnya', merk: 'Lainnya', tipe: 'lainnya', harga: Number(env.DEFAULT_HARGA) || 20000,
            statusScan: 'PENDING', reviewNote: '', folderId: root.id, r2: '', exifTs, lokasi: root.lokasi || ''
          }));
          tx.markAlbum(dk);
          state.queued++;
        }
        // Hanya majukan kursor bila seluruh file di halaman ini sudah diproses/dilewati;
        // bila berhenti di tengah halaman, kursor tetap sehingga sisa file diproses panggilan berikutnya.
        if (pageConsumed) {
          tree.offset = 0;
          tree.pt = page.nextPageToken || '';
          if (!tree.pt) tree.idx++;
        }
        if (attempted >= maxFiles) break;
      }
      const finished = tree.idx >= tree.q.length;
      if (!finished) state.done = false;
      pending.push({
        key, rootId: root.id, st: finished ? null : { tree },
        since: finished && !body.force ? tree.startedAt : 0
      });
    }
    return true;
  }, { lockTtlMs: 60000 }).catch(async (err) => {
    // Transaksi gagal: tandai folder agar sync berikutnya membaca penuh (jangan sampai foto terlewat).
    await syncFailMark(env, roots.map(r => r.id));
    throw err;
  });

  // Manifest sudah tersimpan: baru sekarang posisi sync boleh dimajukan.
  for (const p of pending) {
    await syncStatePut(env, p.key, p.st);
    if (p.since) await syncSincePut(env, p.rootId, p.since);
  }
  // Ditulis setelah 'since' agar penanda gagal selalu lebih baru.
  await syncFailMark(env, [...failedRoots]);

  return json({
    status: 'success', done: state.done, folders: roots.length,
    scanned: state.scanned, queued: state.queued, skipped: state.skipped, laporan: state.laporan,
    message: state.done ? 'Sinkronisasi selesai untuk putaran ini.' : 'Lanjut pada putaran berikutnya.'
  });
}

// ============================================================================
// ADMIN: sesi, folder, aset, setelan katalog, statistik, cari/ubah foto, dispatch workflow
// ============================================================================
async function checkPassword(env, input) {
  const pw = String(input || '').trim();
  if (!pw) return false;
  const idx = await readIndex(env, { fresh: true });
  const auth = idx.settings ? idx.settings.adminAuth : null;
  if (auth && auth.hash && auth.salt) return safeEqual(await sha256(`${auth.salt}:${pw}`), auth.hash);
  const fallback = String(env.ADMIN_PASSWORD || '').trim();
  return !!fallback && safeEqual(await sha256(pw), await sha256(fallback));
}

async function adminLogin(req, env) {
  const kv = stateStore(env);
  const key = 'loginfail:' + (req.headers.get('cf-connecting-ip') || 'x');
  const fails = Number(await kv.get(key)) || 0;
  if (fails >= 5) return fail('Terlalu banyak percobaan gagal. Coba lagi dalam 15 menit.', 429);
  if (env.SCAN_QUOTA && !(await quotaHit(env, 'login:' + (req.headers.get('cf-connecting-ip') || 'x'), 10, 15))) {
    return fail('Terlalu banyak percobaan. Coba lagi dalam 15 menit.', 429);
  }
  if (!await checkPassword(env, (await body_(req)).password)) {
    await kv.incr(key, 900);
    return fail('Password salah.', 401);
  }
  await kv.delete(key);
  const token = 'sess_' + randomHex(32);
  await kv.put('sess:' + token, 'Admin', { expirationTtl: SESSION_TTL });
  return json({ status: 'success', token, admin: 'Admin' });
}

async function adminPassword(req, env) {
  const b = await body_(req);
  if (!await checkPassword(env, b.oldPassword)) return fail('Password lama salah.', 403);
  const pw = String(b.newPassword || '').trim();
  if (pw.length < 8) return fail('Password baru minimal 8 karakter.');
  const salt = randomHex(16);
  const adminAuth = { salt, hash: await sha256(`${salt}:${pw}`) };
  await mutateManifest(env, async (tx) => { tx.index.settings.adminAuth = adminAuth; return true; });
  const kv = stateStore(env);
  const current = 'sess:' + bearer(req);
  let cursor;
  do {
    const page = await kv.list({ prefix: 'sess:', cursor });
    await mapLimit(page.keys.filter(k => k.name !== current), 6, (k) => kv.delete(k.name));
    cursor = page.list_complete ? '' : page.cursor;
  } while (cursor);
  return json({ status: 'success' });
}

async function adminBootstrap(req, env) {
  const idx = await readIndex(env, { fresh: true });
  const s = { ...(idx.settings || {}) };
  delete s.adminAuth;
  let workflows;
  try { workflows = await workflowState(env, false); } catch (e) { workflows = { error: e.message }; }
  const assets = await readAssets(env);
  let wmDone = 0, wmPending = 0, scanPending = 0, total = 0;
  for (const a of (idx.albums || [])) {
    total += (Number(a.count) || 0) + (Number(a.q && a.q.wm) || 0);
    wmDone += Number(a.count) || 0;
    wmPending += Number(a.q && a.q.wm) || 0;
    scanPending += Number(a.q && a.q.scan) || 0;
  }
  const st = idx.stats || {};
  // Entri album lama belum punya 'fc': hitung dari shard (dibatasi agar aman dari batas subrequest).
  const albumFc = new Map((idx.albums || []).map(a => [a.key, a.fc]));
  const lama = (idx.albums || []).filter(a => !a.fc && Number(a.count) > 0).slice(0, 35);
  await mapLimit(lama, 6, async (a) => {
    const shard = await readAlbum(env, a.key);
    if (shard) albumFc.set(a.key, albumMeta(shard).fc);
  });
  const folderCounts = {};
  for (const fc of albumFc.values()) {
    for (const [id, n] of Object.entries(fc || {})) folderCounts[id] = (folderCounts[id] || 0) + n;
  }
  const dbStats = {
    folderCounts, totalPhotos: total, wmDone, wmPending, scanPending,
    scanDone: st.scanDone || 0, scanError: st.scanError || 0, scanManual: st.scanManual || 0,
    albums: (idx.albums || []).length
  };
  const settings = { scanLimits: s.scanLimits || await getScanLimits(env) };
  for (const k of ['pricing', 'siteTheme', 'assetsVer', 'watermarkConfig', 'locations', 'landingConfig', 'aiCorrections', 'aiStats']) settings[k] = s[k] ?? null;
  settings.locations = normalizeLocations(Array.isArray(s.locations) ? s.locations : Object.keys((idx.facets && idx.facets.lokasi) || {}));
  return json({
    status: 'success', dbStats, wmStats: { wmDone, wmPending },
    folders: idx.folders || [], settings, assets, workflows,
    version: Number(idx.rev) || 0, wmVersion: String(idx.wmVersion || '0')
  });
}

// ---------- FOLDER DRIVE ----------
async function driveFolderName(env, id) {
  const res = await driveGet(env, `https://www.googleapis.com/drive/v3/files/${id}?fields=name&supportsAllDrives=true`);
  if (!res.ok) throw new Error(`Folder Drive tidak bisa dibaca (HTTP ${res.status}). Pastikan sudah dibagikan ke service account.`);
  return (await res.json()).name || '';
}

async function saveFolders(env, folders) {
  const map = {};
  folders.forEach(f => { if (f.download) map[f.id] = 1; });
  await mutateManifest(env, async (tx) => {
    tx.index.folders = folders;
    tx.index.settings.folderDownload = map;
    return true;
  });
}

async function resolveLokasiManifest(env, idx, value) {
  const norm = normalizeLokasi(value);
  if (!norm) return '';
  const list = (idx.settings && idx.settings.locations) || [];
  const key = norm.toLowerCase();
  for (const x of (Array.isArray(list) ? list : [])) {
    const name = String((x && x.name) || x || '').trim();
    if (name && name.replace(/\s+/g, ' ').toLowerCase() === key) return name.slice(0, 40);
  }
  return norm;
}

async function adminFolders(env, url) {
  const idx = await readIndex(env, { fresh: true });
  const folders = (idx.folders || []).map(f => ({ ...f }));
  const refresh = url.searchParams.get('refresh') === '1';
  let changed = false, looked = 0;
  for (const f of folders) {
    if ((!refresh && f.name) || looked >= 25) continue;
    looked++;
    try { f.name = await driveFolderName(env, f.id); changed = true; } catch (_) {}
  }
  if (changed) await saveFolders(env, folders);
  return json({ status: 'success', folders });
}

async function adminFolderAdd(req, env) {
  const b = await body_(req), raw = String(b.folderLink || '');
  const id = (raw.match(/(?:folders\/|[?&]id=)([\w-]{10,100})/) || raw.match(/^\s*([\w-]{10,100})\s*$/) || [])[1];
  if (!id) return fail('Link / ID folder tidak valid.');
  const idx = await readIndex(env, { fresh: true });
  const folders = (idx.folders || []).map(f => ({ ...f }));
  let f = folders.find(x => x.id === id);
  if (!f) folders.push(f = { id, name: '', date: '', lokasi: '', download: false });
  f.name = await driveFolderName(env, id);
  if (b.folderDate !== undefined) {
    const rawDate = String(b.folderDate).trim();
    f.date = parseFolderDate(rawDate) || rawDate;
  }
  if (!f.date) f.date = parseFolderDate(f.name);
  if (b.lokasi !== undefined) f.lokasi = await resolveLokasiManifest(env, idx, b.lokasi);
  await saveFolders(env, folders);
  await stateStore(env).delete(SYNC_SINCE_PREFIX + id);
  let message = 'Folder Google Drive ditambahkan.';
  if (b.autoSync) {
    await dispatchWorkflow(env, env.GITHUB_SYNC_WORKFLOW || 'sync-drive.yml', {
      folders: JSON.stringify([{ id, date: f.date, lokasi: f.lokasi }]), force: 'false', restart: 'false',
      watermark: String(!!b.autoWm), scan: String(!!b.autoAi), all_folders: 'false'
    });
    message = 'Folder ditambahkan; dispatch sync-drive.yml berhasil dikirim ke GitHub Actions.';
  }
  return json({ status: 'success', folders, message });
}

async function adminFolderDownload(req, env) {
  const b = await body_(req);
  const idx = await readIndex(env, { fresh: true });
  const folders = (idx.folders || []).map(f => ({ ...f }));
  const f = folders.find(x => x.id === b.folderId);
  if (!f) return fail('Folder tidak ditemukan.', 404);
  f.download = b.download === true;
  await saveFolders(env, folders);
  return json({ status: 'success', folders });
}

// ---------- CADANGAN MANIFEST (otomatis, disimpan 7 hari; yang terbaru selalu dipertahankan) ----------
const BACKUP_TTL_MS = 7 * 86400000;
async function listKeys(bucket, prefix) {
  const keys = [];
  let cursor;
  do {
    const r = await bucket.list({ prefix, cursor, limit: 1000 });
    keys.push(...r.objects.map(o => o.key));
    cursor = r.truncated ? r.cursor : undefined;
  } while (cursor);
  return keys;
}
async function copyObject(bucket, from, to) {
  const o = await bucket.get(from);
  if (o) await bucket.put(to, await o.arrayBuffer(), { httpMetadata: o.httpMetadata });
}
async function backupManifest(env) {
  const bucket = getBucket(env), id = Date.now();
  // Indeks disalin terakhir: cadangan tanpa manifest.json berarti belum lengkap.
  for (const k of [...await listKeys(bucket, 'manifest/'), MANIFEST_KEY]) await copyObject(bucket, k, `backup/${id}/${k}`);
  const old = (await listKeys(bucket, 'backup/')).filter(k => id - Number(k.split('/')[1]) > BACKUP_TTL_MS);
  for (let i = 0; i < old.length; i += 1000) await bucket.delete(old.slice(i, i + 1000));
}
async function adminBackups(env) {
  const ids = (await listKeys(getBucket(env), 'backup/')).filter(k => k.endsWith('/' + MANIFEST_KEY)).map(k => k.split('/')[1]);
  return json({ status: 'success', backups: ids.sort().reverse() });
}
async function adminBackupRestore(req, env) {
  const id = String((await body_(req)).id || '');
  if (!/^\d{13}$/.test(id)) return fail('Cadangan tidak valid.');
  const bucket = getBucket(env), prefix = `backup/${id}/`;
  const files = (await listKeys(bucket, prefix)).map(k => k.slice(prefix.length));
  if (!files.includes(MANIFEST_KEY)) return fail('Cadangan tidak ditemukan atau tidak lengkap.');
  const lock = await acquireManifestLock(env, 60000);
  try {
    const index = await (await bucket.get(prefix + MANIFEST_KEY)).json();
    const now = await bucket.get(MANIFEST_KEY);
    const rev = Number(now ? (await now.json()).rev : 0) || 0;
    await backupManifest(env); // keadaan sekarang ikut disimpan, jadi pemulihan bisa dibatalkan
    const extra = (await listKeys(bucket, 'manifest/')).filter(k => !files.includes(k));
    for (const k of files) if (k !== MANIFEST_KEY) await copyObject(bucket, prefix + k, k);
    index.rev = rev + 1;
    index.updatedAt = Date.now();
    await bucket.put(MANIFEST_KEY, JSON.stringify(index), { httpMetadata: { contentType: 'application/json', cacheControl: 'public, max-age=30' } });
    if (extra.length) await bucket.delete(extra);
    await invalidateIndexCache(rev);
  } finally {
    if (lock) await lock.release();
  }
  return json({ status: 'success' });
}

async function adminFolderRemove(req, env) {
  const id = String((await body_(req)).folderId || '').trim();
  if (!id) return fail('folderId wajib diisi.');
  await backupManifest(env);
  const { result } = await mutateManifest(env, async (tx) => {
    tx.index.folders = (tx.index.folders || []).filter(x => x.id !== id);
    let removed = 0;
    for (const a of (tx.index.albums || [])) {
      const sh = await tx.album(a.key);
      const before = sh.data.photos.length;
      if (!before) continue;
      const keep = [];
      for (const p of sh.data.photos) {
        if (String(p[P.FOLDER] || '') === id) { tx.markDeleted(p[P.ID], true); removed++; } else keep.push(p);
      }
      if (keep.length !== before) { sh.data.photos = keep; tx.markAlbum(a.key); }
    }
    return { removed };
  });
  return json({ status: 'success', folders: (await readIndex(env, { fresh: true })).folders, removed: result.removed });
}

// ---------- ASET & SETELAN ----------
async function readAssets(env) {
  const o = await getBucket(env).get('meta/assets.json');
  return o ? await o.json().catch(() => ({})) : {};
}
const validAsset = (v) => v === '' || (typeof v === 'string' && v.startsWith('data:image/') && v.length <= 15360);
const putAssets = (env, a) => getBucket(env).put('meta/assets.json', JSON.stringify(a), { httpMetadata: { contentType: 'application/json;charset=utf-8' } });

async function adminAssets(req, env) {
  const b = await body_(req), a = await readAssets(env);
  for (const k of ['siteLogo', 'siteFavicon']) {
    if (b[k] === undefined) continue;
    if (!validAsset(b[k])) return fail(`${k} harus gambar (data URL) maksimal 15 KB.`);
    a[k] = b[k];
  }
  await putAssets(env, a);
  const assetsVer = String(Date.now());
  await mutateManifest(env, async (tx) => { tx.index.settings.assetsVer = assetsVer; return true; });
  return json({ status: 'success', assetsVer });
}

async function handleCatalogSettings(req, env) {
  const body = await body_(req);
  const patch = {};
  if (body.pricing !== undefined) patch.pricing = body.pricing || { basePrice: 20000, discountPrice: 15000, discountMinQty: 2 };
  if (body.siteTheme !== undefined) patch.siteTheme = String(body.siteTheme || '#06b6d4');
  if (body.assetsVer !== undefined) patch.assetsVer = String(body.assetsVer || '1');
  if (body.watermarkConfig !== undefined) patch.watermarkConfig = normalizeWatermarkConfig(body.watermarkConfig);
  if (body.locations !== undefined) patch.locations = normalizeLocations(body.locations);
  if (body.landingConfig !== undefined) patch.landingConfig = normalizeLandingConfig(body.landingConfig);
  if (body.folderDownload !== undefined && body.folderDownload && typeof body.folderDownload === 'object') patch.folderDownload = body.folderDownload;
  if (body.scanLimits !== undefined) patch.scanLimits = body.scanLimits;
  if (body.tipeAliases !== undefined) patch.tipeAliases = normalizeTipeAliasMap(body.tipeAliases);
  if (Object.keys(patch).length) {
    await mutateManifest(env, async (tx) => { Object.assign(tx.index.settings, patch); return true; });
  }
  let wmCfgSaved = false;
  if (body.watermarkConfig !== undefined) {
    try {
      await getBucket(env).put('_meta/wm-config.json', JSON.stringify(normalizeWatermarkConfig(body.watermarkConfig)),
        { httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' } });
      wmCfgSaved = true;
    } catch (_) {}
  }
  return json({ status: 'success', settingsSaved: true, wmConfigSaved: wmCfgSaved });
}

/** Jumlahkan penghitung ana:<tanggal>:... dari Durable Object. days = 0 berarti semua yang masih tersimpan (90 hari). */
async function visitorStats(env, days) {
  const visits = { total: 0, hp: 0, pc: 0 };
  const scans = { total: 0, matched: 0 };
  const motors = new Map();
  const albums = new Map();
  const orders = { total: 0, wa: 0, ig: 0, photos: 0 };
  const kv = stateStore(env);
  const since = days > 0 ? new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10) : '';
  let cursor;
  do {
    const page = await kv.list({ prefix: 'ana:', cursor });
    for (const { name, value } of page.keys) {
      if (since && name.slice(4, 14) < since) continue;
      const [, , kind, device] = name.split(':');
      const n = Number(value) || 0;
      if (kind === 'VISIT') { visits.total += n; if (device === 'HP') visits.hp += n; else visits.pc += n; }
      else if (kind === 'SCAN_AI') scans.total += n;
      else if (kind === 'ALBUM') albums.set(device, (albums.get(device) || 0) + n);
      else if (kind === 'ORDER') { orders.total += n; orders[device === 'IG' ? 'ig' : 'wa'] += n; }
      else if (kind === 'ORDERFOTO') orders.photos += n;
      else if (kind === 'SCANAGG') {
        let agg = {};
        try { agg = JSON.parse(value) || {}; } catch (_) {}
        scans.matched += Number(agg.matched) || 0;
        for (const [motor, count] of Object.entries(agg.motors || {})) motors.set(motor, (motors.get(motor) || 0) + count);
      }
    }
    cursor = page.list_complete ? '' : page.cursor;
  } while (cursor);
  const pct = (n, total) => total ? Math.min(100, Math.round(n * 100 / total)) : 0;
  return {
    visits: { ...visits, hpPct: pct(visits.hp, visits.total), pcPct: pct(visits.pc, visits.total) },
    scans: { ...scans, matchRate: pct(scans.matched, scans.total) },
    orders,
    topAlbums: [...albums].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([key, count]) => ({ key, count })),
    topMotors: [...motors].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 10).map(([motor, count]) => ({ motor, count }))
  };
}

async function handleAdminStats(req, env, url) {
  const idx = await readIndex(env, { fresh: true });
  let wmDone = 0, wmPending = 0, scanPending = 0, total = 0;
  for (const a of (idx.albums || [])) {
    total += (Number(a.count) || 0) + (Number(a.q && a.q.wm) || 0);
    wmDone += Number(a.count) || 0;
    wmPending += Number(a.q && a.q.wm) || 0;
    scanPending += Number(a.q && a.q.scan) || 0;
  }
  const st = idx.stats || {};
  const days = Math.min(3650, Math.max(0, Math.trunc(num(url.searchParams.get('days'), 0))));
  const visitor = await visitorStats(env, days);
  visitor.topAlbums = visitor.topAlbums.map(t => {
    const a = (idx.albums || []).find(x => x.key === t.key) || {};
    return { ...t, label: [a.value || t.key, a.lokasi].filter(Boolean).join(' · ') };
  });
  return json({
    status: 'success',
    ...visitor,
    dbStats: {
      totalPhotos: total, wmDone, wmPending, scanPending,
      scanDone: st.scanDone || 0, scanError: st.scanError || 0, scanManual: st.scanManual || 0,
      albums: (idx.albums || []).length
    },
    wmStats: { wmDone, wmPending },
    facets: idx.facets || emptyFacets(),
    version: Number(idx.rev) || 0
  });
}

function photoToAdminItem(p, album) {
  return {
    fileId: p[P.ID], namaFile: p[P.NAME], tanggalFoto: p[P.DATE], jamFoto: p[P.TIME], jamSlot: p[P.SLOT],
    warna: cleanStoredColor(p[P.WARNA]), merk: p[P.MERK], tipe: p[P.TIPE], exifTs: Number(p[P.TS]) || 0,
    lokasi: p[P.LOKASI] || '', r2: p[P.R2], statusScan: p[P.STATUS], folderId: p[P.FOLDER],
    harga: p[P.HARGA], reviewNote: p[P.NOTE] || '', album
  };
}

/** POST /api/admin/photos/search — filter album (key), merk, tipe, warna, status, folderId, teks; paginasi via cursor album. */
// ---- Tab Revisi AI: filter folder/merk/tipe/warna/status di atas shard manifest ----
function revisiStatus(p) {
  if (String(p[P.NOTE] || '').startsWith('AI_BEDA_HASIL:')) return 'konflik';
  const st = String(p[P.STATUS] || '').toUpperCase();
  if (isManualStatus(st)) return 'locked';
  if (st === 'DONE') {
    const note = p[P.NOTE];
    if (note === 'AI_TAHAP2_SKIP') return 'terlewat';
    if (note === 'RAGU' || note === 'RAGU_WARNA') return 'ragu';
    return 'done';
  }
  if (st === 'ERROR') return 'retry';
  return 'pending';
}

const REVISI_FIELDS = {
  folder: p => String(p[P.FOLDER] || ''),
  merk: p => String(p[P.MERK] || 'Lainnya'),
  tipe: p => String(p[P.TIPE] || 'lainnya'),
  warna: p => String(cleanStoredColor(p[P.WARNA]) || 'Lainnya'),
  jam: p => String(p[P.SLOT] || ''),
  status: revisiStatus
};

async function readRevisiPhotos(env, folder = '') {
  const idx = await readIndex(env, { fresh: true });
  // Lewati album yang jelas tidak memuat folder terpilih. Album tanpa daftar folder (data lama) tetap dibaca.
  // R2 termasuk layanan internal (batas 1.000 per request), jadi 400 shard masih aman dari sisi subrequest.
  const albums = (idx.albums || []).filter(a => !folder || !Array.isArray(a.folders) || a.folders.includes(folder))
    .sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0)).slice(0, 400);
  const shards = await Promise.all(albums.map(a => readAlbum(env, a.key)));
  return shards.flatMap((sh, i) => sh ? sh.photos.map(p => ({ p, album: albums[i].key })) : []);
}

function revisiMatch(p, url, skip = '') {
  return Object.entries(REVISI_FIELDS).every(([name, get]) => {
    const want = url.searchParams.get(name);
    return name === skip || !want || get(p) === want;
  });
}

async function handleRevisiSearch(env, url) {
  const limit = Math.min(200, Math.max(1, Math.trunc(num(url.searchParams.get('limit'), 30))));
  const offset = Math.max(0, Math.trunc(num(url.searchParams.get('offset'), 0)));
  const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
  const hit = (await readRevisiPhotos(env, url.searchParams.get('folder') || '')).filter(r => revisiMatch(r.p, url)
    && (!q || String(photoToAdminItem(r.p, r.album).namaFile || r.p[P.ID]).toLowerCase().includes(q)));
  hit.sort((a, b) => (Number(b.p[P.TS]) || 0) - (Number(a.p[P.TS]) || 0));
  const items = hit.slice(offset, offset + limit).map(r => ({ ...photoToAdminItem(r.p, r.album), ai_status: revisiStatus(r.p) }));
  return json({ status: 'success', items, total: hit.length });
}

async function handleRevisiOptions(env, url) {
  const rows = await readRevisiPhotos(env, url.searchParams.get('folder') || '');
  const out = { status: 'success' };
  for (const [name, get] of Object.entries(REVISI_FIELDS)) {
    const count = {};
    for (const { p } of rows) if (revisiMatch(p, url, name)) { const v = get(p); count[v] = (count[v] || 0) + 1; }
    out[name + 'Count'] = count;
  }
  if (url.searchParams.get('full') === '1') {
    const merk = new Set(MOTOR_BRANDS.values()), tipe = new Set(), warna = new Set(), byMerk = {};
    for (const { p } of rows) {
      const m = REVISI_FIELDS.merk(p), t = REVISI_FIELDS.tipe(p);
      merk.add(m); tipe.add(t); warna.add(REVISI_FIELDS.warna(p));
      (byMerk[m] || (byMerk[m] = new Set())).add(t);
    }
    const sorted = set => [...set].sort();
    out.allOptions = {
      merk: sorted(merk), tipe: sorted(tipe), warna: sorted(warna),
      tipeByMerk: Object.fromEntries(Object.entries(byMerk).map(([m, set]) => [m, sorted(set)]))
    };
  }
  return json(out);
}

async function handleAdminSearch(req, env, url) {
  const body = await body_(req);
  const albumKey = String(body.album || body.dateKey || '').trim();
  const merk = String(body.merk || '').toLowerCase();
  const tipe = String(body.tipe || '').toLowerCase();
  const warna = String(body.warna || '').toLowerCase();
  const status = String(body.status || body.statusScan || '').toUpperCase();
  const folderId = String(body.folderId || '').trim();
  const q = String(body.q || body.search || '').toLowerCase();
  const limit = Math.min(200, Math.max(1, Math.trunc(num(body.limit, 60))));
  const cursor = Math.max(0, Math.trunc(num(body.cursor, 0)));
  const maxShards = Math.min(60, Math.trunc(num(env.ADMIN_SCAN_SHARDS, 25)));
  const idx = await readIndex(env, { fresh: true });
  let albums = idx.albums || [];
  if (albumKey) albums = albums.filter(a => a.key === albumKey);
  const items = [];
  let i = cursor, scanned = 0;
  for (; i < albums.length && scanned < maxShards && items.length < limit; i++, scanned++) {
    const shard = await readAlbum(env, albums[i].key);
    if (!shard) continue;
    for (const p of shard.photos) {
      if (items.length >= limit) break;
      if (merk && String(p[P.MERK]).toLowerCase() !== merk) continue;
      if (tipe && String(p[P.TIPE]).toLowerCase() !== tipe) continue;
      if (warna && String(p[P.WARNA]).toLowerCase() !== warna) continue;
      if (status && String(p[P.STATUS]).toUpperCase() !== status) continue;
      if (folderId && String(p[P.FOLDER]) !== folderId) continue;
      if (q && !(String(p[P.ID]) + ' ' + String(p[P.NAME])).toLowerCase().includes(q)) continue;
      items.push(photoToAdminItem(p, albums[i].key));
    }
  }
  return json({ status: 'success', items, count: items.length, cursor: i, done: i >= albums.length });
}

/** POST /api/admin/photos/{revise|save|validate|unlock}. Body: { ids:[...], patch:{warna,merk,tipe,status,statusScan,reviewNote,note,harga,lokasi}, albums:{id:album} } */
async function handleAdminRevise(req, env, mode) {
  const body = await body_(req);
  const ids = (Array.isArray(body.ids) ? body.ids : Array.isArray(body.fileIds) ? body.fileIds : [body.fileId || body.id])
    .map(x => String(x || '').trim()).filter(x => /^[\w-]{10,100}$/.test(x)).slice(0, 500);
  if (!ids.length) return fail('ids kosong atau tidak valid.');
  let patch = (body.patch && typeof body.patch === 'object') ? body.patch : (body.data && typeof body.data === 'object') ? body.data : body;
  // Koreksi manual / tandai valid menutup catatan konflik AI.
  // Dropdown yang dibiarkan kosong berarti "tidak diubah", bukan "Lainnya".
  if (mode === 'save') {
    patch = { ...patch, reviewNote: '' };
    for (const k of ['warna', 'merk', 'tipe']) if (!String(patch[k] ?? '').trim()) delete patch[k];
  }
  if (mode === 'validate') patch = { statusScan: 'DONE MANUAL', reviewNote: '' };
  const albumMap = (body.albums && typeof body.albums === 'object') ? body.albums : {};
  const need = ids.filter(id => !albumMap[id]);
  const guessed = need.length ? (await locateAny(env, need, 0, 400)).found : {};

  const { result } = await mutateManifest(env, async (tx) => {
    let changed = 0;
    for (const id of ids) {
      const k = albumMap[id] || guessed[id];
      if (!k) continue;
      const sh = await tx.album(k);
      const p = findPhoto(sh.data, id);
      if (!p) continue;
      const before = p.join('\u0001');
      // Simpan tebakan AI sebelum ditimpa. Foto yang sudah direvisi manual bukan tebakan AI.
      const aiGuess = mode === 'save' && String(p[P.STATUS] || '').toUpperCase() === 'DONE'
        ? `${p[P.MERK]} ${p[P.TIPE]}`.trim().toLowerCase() : '';
      if (mode === 'unlock') {
        if (isManualStatus(p[P.STATUS])) { p[P.STATUS] = 'DONE'; tx.markAlbum(k); changed++; }
        continue;
      }
      if (patch.warna !== undefined) p[P.WARNA] = String(patch.warna || 'Lainnya').trim() || 'Lainnya';
      if (patch.merk !== undefined) p[P.MERK] = String(patch.merk || 'Lainnya').trim() || 'Lainnya';
      if (patch.tipe !== undefined) p[P.TIPE] = String(patch.tipe || 'lainnya').trim().toLowerCase() || 'lainnya';
      if (patch.harga !== undefined) p[P.HARGA] = Math.max(0, Math.round(num(patch.harga, p[P.HARGA])));
      if (patch.lokasi !== undefined) p[P.LOKASI] = String(patch.lokasi || '').trim().slice(0, 40);
      if (patch.jamFoto !== undefined) {
        const jm = String(patch.jamFoto || '').trim().match(/^(\d{1,2}):(\d{2})$/);
        if (jm) {
          const h = Math.min(23, Number(jm[1])), m = Math.min(59, Number(jm[2]));
          const hh = String(h).padStart(2, '0'), mm = String(m).padStart(2, '0');
          p[P.TIME] = `${hh}:${mm}`;
          p[P.SLOT] = `${hh}:${m < 30 ? '00' : '30'} - ${hh}:${m < 30 ? '29' : '59'}`;
        }
      }
      if (patch.reviewNote !== undefined || patch.review_note !== undefined) p[P.NOTE] = String(patch.reviewNote ?? patch.review_note ?? '').slice(0, 500);
      const nextStatus = patch.statusScan || patch.status_scan || (mode === 'save' ? 'DONE MANUAL' : undefined);
      if (nextStatus !== undefined) {
        const st = String(nextStatus || '').toUpperCase();
        if (['PENDING', 'DONE', 'ERROR', 'DONE MANUAL', 'MANUAL LOCKED'].includes(st)) {
          const stats = tx.index.stats || (tx.index.stats = { scanDone: 0, scanError: 0, scanManual: 0 });
          const old = String(p[P.STATUS] || '').toUpperCase();
          if (old !== st) {
            if (old === 'DONE') stats.scanDone = Math.max(0, (stats.scanDone || 0) - 1);
            if (old === 'ERROR') stats.scanError = Math.max(0, (stats.scanError || 0) - 1);
            if (isManualStatus(old)) stats.scanManual = Math.max(0, (stats.scanManual || 0) - 1);
            if (st === 'DONE') stats.scanDone = (stats.scanDone || 0) + 1;
            if (st === 'ERROR') stats.scanError = (stats.scanError || 0) + 1;
            if (isManualStatus(st)) stats.scanManual = (stats.scanManual || 0) + 1;
            p[P.STATUS] = st;
          }
        }
      }
      if (p.join('\u0001') !== before) { tx.markAlbum(k); changed++; }
      const fixed = `${p[P.MERK]} ${p[P.TIPE]}`.trim().toLowerCase();
      if (aiGuess && aiGuess !== fixed && !aiGuess.includes('lainnya') && !fixed.includes('lainnya')) {
        const list = Array.isArray(tx.index.settings.aiCorrections) ? tx.index.settings.aiCorrections : [];
        tx.index.settings.aiCorrections = upsertCorrection(list, aiGuess.slice(0, 40), fixed.slice(0, 40));
      }
    }
    return { changed };
  });
  return json({ status: 'success', updated: result.changed });
}

// ---------- AUDIT PER ALBUM (1 shard utuh di browser, simpan sekali kirim) ----------
async function handleAdminAlbumList(env) {
  const idx = await readIndex(env, { fresh: true });
  const albums = (idx.albums || []).map(a => ({
    key: a.key, value: a.value || '', lokasi: a.lokasi || '',
    total: (Number(a.count) || 0) + (Number(a.q && a.q.wm) || 0), scanPending: Number(a.q && a.q.scan) || 0, ts: Number(a.ts) || 0
  }));
  return json({ status: 'success', albums });
}

async function handleAdminAlbumLoad(env, key) {
  const shard = await readAlbum(env, key);
  if (!shard) return fail('Album tidak ditemukan.', 404);
  const idx = await readIndex(env);
  const facets = idx.facets || emptyFacets();
  return json({
    status: 'success', key, value: shard.value || '',
    items: shard.photos.map(p => photoToAdminItem(p, key)),
    options: {
      merk: Object.keys(facets.merk || {}), tipe: Object.keys(facets.tipe || {}), warna: Object.keys(facets.warna || {}),
      tipeByMerk: knownTipeByMerk()
    }
  });
}

/** Tipe baku yang pemilik mereknya pasti (dari tabel alias & aturan merek yang dipakai Scan AI). */
function knownTipeByMerk() {
  const out = {};
  for (const tipe of new Set([...Object.keys(MODEL_ALIAS_GROUPS), ...FAMILY_NO_CC, ...R_SERIES, ...EXTRA_CANONICAL_TYPES])) {
    const merk = CANONICAL_BRAND_NAME[exclusiveBrandKey('', tipe)];
    if (merk) (out[merk] || (out[merk] = [])).push(tipe);
  }
  return out;
}

/** Body: { changes: [{ id, merk?, tipe?, warna?, status?: 'DONE MANUAL'|'PENDING', removed?: boolean }] } */
async function handleAdminAlbumSave(req, env, key) {
  const body = await body_(req);
  const changes = Array.isArray(body.changes) ? body.changes : [];
  if (!changes.length) return fail('Tidak ada perubahan.');
  if (changes.length > 5000) return fail('Maksimal 5.000 foto per simpan.', 413);
  if (!(await readAlbum(env, key))) return fail('Album tidak ditemukan.', 404);
  const { result } = await mutateManifest(env, async (tx) => {
    const sh = await tx.album(key);
    const byId = new Map(sh.data.photos.map(p => [p[P.ID], p]));
    const stats = tx.index.stats || (tx.index.stats = { scanDone: 0, scanError: 0, scanManual: 0 });
    const statKey = (st) => st === 'DONE' ? 'scanDone' : st === 'ERROR' ? 'scanError' : isManualStatus(st) ? 'scanManual' : '';
    const updated = [], missing = [];
    for (const c of changes) {
      const id = String((c && c.id) || '');
      const p = byId.get(id);
      if (!p) { missing.push(id); continue; }
      const text = (v) => typeof v === 'string' ? v.trim().slice(0, 60) : '';
      if (text(c.merk)) p[P.MERK] = text(c.merk);
      if (text(c.tipe)) p[P.TIPE] = text(c.tipe).toLowerCase();
      if (text(c.warna)) p[P.WARNA] = text(c.warna);
      const st = String(c.status || '').toUpperCase();
      if (st === 'DONE MANUAL' || st === 'PENDING') {
        const before = statKey(String(p[P.STATUS] || '').toUpperCase()), after = statKey(st);
        if (before) stats[before] = Math.max(0, (stats[before] || 0) - 1);
        if (after) stats[after] = (stats[after] || 0) + 1;
        p[P.STATUS] = st; p[P.NOTE] = '';
      }
      if (c.removed === true) { p[P.R2] = 'X'; tx.markDeleted(id, true); }
      else if (c.removed === false && p[P.R2] === 'X') { p[P.R2] = 'Y'; tx.markDeleted(id, false); }
      updated.push(id);
    }
    if (updated.length) tx.markAlbum(key);
    return { updated, missing };
  });
  return json({ status: 'success', updated: result.updated.length, missing: result.missing });
}

// ---------- DISPATCH GITHUB ACTIONS ----------
async function dispatchWorkflow(env, workflow, inputs) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) throw new Error('GITHUB_TOKEN atau GITHUB_REPO belum diatur di Worker.');
  const repo = String(env.GITHUB_REPO).trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('GITHUB_REPO harus berbentuk owner/repo.');
  const res = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, {
    method: 'POST',
    headers: {
      'authorization': `Bearer ${env.GITHUB_TOKEN}`, 'accept': 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28', 'content-type': 'application/json', 'user-agent': 'galeribear-worker'
    },
    body: JSON.stringify({ ref: env.GITHUB_REF || 'main', inputs })
  });
  if (!res.ok) throw new Error(`GitHub menolak permintaan dispatch (HTTP ${res.status}). Periksa GITHUB_TOKEN, nama workflow, dan izin Actions.`);
}

async function handleAdminScanDispatch(req, env) {
  const body = await body_(req);
  const folderIds = (Array.isArray(body.folderIds) ? body.folderIds : []).map(String).filter(x => /^[\w-]{10,100}$/.test(x));
  const limit = Math.min(200, Math.max(1, Math.trunc(num(body.limit, 200))));
  try {
    await dispatchWorkflow(env, env.GITHUB_SCAN_WORKFLOW || 'scan-ai.yml', { folderIds: folderIds.join(','), limit: String(limit) });
  } catch (err) { return json({ status: 'error', message: err.message }, 502); }
  return json({ status: 'success', folders: folderIds.length, limit, message: 'Dispatch scan-ai.yml berhasil dikirim ke GitHub Actions.' });
}

async function handleAdminSyncDispatch(req, env) {
  await backupManifest(env);
  const body = await body_(req);
  const roots = (Array.isArray(body.folderIds) ? body.folderIds : [])
    .map(x => (typeof x === 'object' && x) ? x : { id: x })
    .map(x => ({ id: String(x.id || '').trim(), date: String(x.date || '').trim(), lokasi: String(x.lokasi || '').trim().slice(0, 40) }))
    .filter(x => /^[\w-]{10,100}$/.test(x.id));
  if (roots.length > 500) return json({ status: 'error', message: 'Maksimal 500 folder per sync.' }, 413);
  if (!roots.length) return json({ status: 'error', message: 'folderIds kosong atau tidak valid.' }, 400);
  const folders = JSON.stringify(roots);
  if (folders.length > 45000) return json({ status: 'error', message: 'Daftar folder terlalu besar untuk satu workflow.' }, 413);
  try {
    await dispatchWorkflow(env, env.GITHUB_SYNC_WORKFLOW || 'sync-drive.yml', {
      folders, force: String(body.force === true), restart: String(body.restart === true),
      watermark: String(body.watermark !== false), scan: String(body.scan !== false), all_folders: String(body.allFolders === true)
    });
  } catch (err) { return json({ status: 'error', message: err.message }, 502); }
  return json({ status: 'success', folders: roots.length, message: `Dispatch sync-drive.yml untuk ${roots.length} folder berhasil dikirim ke GitHub Actions.` });
}

// ============================================================================
// SCAN PENGUNJUNG + ANALITIK RINGAN (Durable Object)
// ============================================================================

/** Hitungan harian non-kritis: ana:<yyyymmdd>:<jenis>. Gagal = diabaikan. */
function bumpCounter(env, ctx, name, by = 1) {
  const key = `ana:${new Date().toISOString().slice(0, 10)}:${name}`;
  const task = (async () => {
    try { await stateStore(env).incr(key, 90 * 24 * 3600, by); } catch (_) {}
  })();
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(task);
}

/** Motor yang dicari dan apakah ada di katalog. Satu kunci JSON per hari. */
function recordScanStat(env, ctx, detected) {
  const known = (v) => !!v && !/^(lainnya|unknown)$/i.test(String(v));
  if (!known(detected.merk) || !known(detected.tipe)) return;
  const task = (async () => {
    try {
      const facets = (await readIndex(env)).facets || emptyFacets();
      const types = new Set(Object.keys(facets.tipe || {}).map(bikeKey));
      const matched = Object.keys(facets.merk || {}).some(m => bikeKey(m) === bikeKey(detected.merk))
        && [detected.tipe, ...(detected.tipeSama || [])].some(t => types.has(bikeKey(t)));
      const key = `ana:${new Date().toISOString().slice(0, 10)}:SCANAGG`;
      await stateStore(env).addScan(key, `${detected.merk} ${detected.tipe}`, matched, 90 * 24 * 3600);
    } catch (_) {}
  })();
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(task);
}

async function handleTrack(req, env, ctx) {
  const done = () => new Response(null, { status: 204, headers: CORS });
  try {
    if (Number(req.headers.get('content-length') || 0) > 1024) return done();
    const body = await req.json().catch(() => null);
    const who = body && classifyVisitor(req);
    if (!who) return done();
    if (body.type === 'VISIT') bumpCounter(env, ctx, `VISIT:${who.device}`);
    else if (body.type === 'ALBUM') {
      // Hanya album yang benar-benar ada, agar penghitung tidak bisa diisi kunci sembarang.
      const key = String(body.album || '');
      if (((await readIndex(env)).albums || []).some(a => a.key === key)) bumpCounter(env, ctx, `ALBUM:${key}`);
    } else if (body.type === 'ORDER' && (body.channel === 'WA' || body.channel === 'IG')) {
      const photos = Math.min(200, Math.max(1, Math.trunc(Number(body.count)) || 1));
      bumpCounter(env, ctx, `ORDER:${body.channel}`);
      bumpCounter(env, ctx, `ORDERFOTO:${body.channel}`, photos);
    }
  } catch (err) {
    console.error('track gagal: ' + String(err && err.message ? err.message : err));
  }
  return done();
}

async function handleVisitorScan(req, env, ctx) {
  if (Number(req.headers.get('content-length') || 0) > 8 * 1024 * 1024) {
    return json({ status: 'error', message: 'Gambar referensi kosong atau melebihi 5 MB.' }, 413);
  }
  const ip = req.headers.get('cf-connecting-ip') || 'anon';
  const lim = await getScanLimits(env);

  const body = await req.json().catch(() => null);
  if (!body || typeof body !== 'object') return json({ status: 'error', message: 'Body JSON tidak valid.' }, 400);
  const imageSrc = typeof body.imageBase64 === 'string' ? body.imageBase64 : '';
  const commaIdx = imageSrc.startsWith('data:') ? imageSrc.indexOf(',', 5) : -1;
  const rawBase64 = commaIdx > 5 && commaIdx < 128 ? imageSrc.slice(commaIdx + 1) : imageSrc;
  if (!rawBase64 || rawBase64.length > MAX_BASE64_LEN || !/^[A-Za-z0-9+/]+=*$/.test(rawBase64)) {
    return json({ status: 'error', message: 'Gambar referensi kosong, tidak valid, atau melebihi 5 MB.' }, 400);
  }

  const mime = /^image\/(jpeg|png|webp)$/.test(body.mimeType) ? body.mimeType : 'image/jpeg';
  const cropSrc = typeof body.cropMotorBase64 === 'string' ? body.cropMotorBase64 : '';
  const cropCommaIdx = cropSrc.startsWith('data:') ? cropSrc.indexOf(',', 5) : -1;
  const cropMotorBase64 = cropCommaIdx > 5 && cropCommaIdx < 128 ? cropSrc.slice(cropCommaIdx + 1) : cropSrc;
  const cropMotorMime = cropCommaIdx > 5
    ? ((/^data:(image\/(?:jpeg|png|webp));base64$/i.exec(cropSrc.slice(0, cropCommaIdx)) || [])[1] || 'image/jpeg')
    : (/^image\/(jpeg|png|webp)$/.test(body.cropMotorMimeType) ? body.cropMotorMimeType : 'image/jpeg');
  if (cropMotorBase64 && (cropMotorBase64.length > MAX_BASE64_LEN || !/^[A-Za-z0-9+/]+=*$/.test(cropMotorBase64))) {
    return json({ status: 'error', message: 'Crop motor tidak valid atau melebihi batas ukuran.' }, 400);
  }
  if (!(await quotaHit(env, 'ip:' + ip, lim.deviceLimit, lim.deviceWindowMin))) {
    return json({ status: 'error', message: `Terlalu banyak permintaan scan. Silakan tunggu ${lim.deviceWindowMin} menit lagi.` }, 429);
  }
  if (!(await quotaHit(env, 'global', lim.globalLimit, lim.globalWindowMin))) {
    return json({ status: 'error', message: `Kuota scan pengunjung sedang penuh. Coba lagi dalam ${lim.globalWindowMin} menit.` }, 429);
  }

  try {
    const keyConfig = await getAiKeyRuntimeConfig(env);
    const hint = buildCorrectionHint(keyConfig.corrections);
    const budget = { left: MAX_KEY_ATTEMPTS };
    const triage = triageStage1(await callAiWithKeyRotation(env, rawBase64, mime, hint, keyConfig, budget));
    let detected = triage.data;
    const firstYakin = detected.yakin;
    if (triage.escalate) {
      const better = await callEscalation(env, rawBase64, mime, hint, keyConfig, budget, cropMotorBase64 || null, cropMotorMime);
      if (better) {
        better.yakin = adjustYakin(better);
        const rank1 = YAKIN_RANK[firstYakin] ?? 0, rank2 = YAKIN_RANK[better.yakin] ?? 0;
        const sameResult = scanIdentity(detected) === scanIdentity(better) && cleanColor(detected.warna) === cleanColor(better.warna);
        // PCX vs BeAT: bila verifikasi menyatakan BeAT, pakai Tahap 2 (tetap masuk review).
        const pcxKeBeat = String(detected.tipe).toLowerCase() === 'pcx' && String(better.tipe).toLowerCase() === 'beat';
        if (pcxKeBeat) detected = { ...better, yakin: 'rendah' };
        else if (rank2 > rank1) detected = better;
        else if (rank2 === rank1 && !sameResult) detected = { ...better, yakin: 'rendah' };
        else if (rank2 < rank1 && !sameResult) detected = { ...detected, yakin: 'rendah' };
        else detected = { ...detected, yakin: firstYakin };
      } else {
        // Tahap 2 gagal: tebakan vario/aerox belum terverifikasi, jangan biarkan 'tinggi'.
        const rawan = ['vario', 'aerox'].includes(String(detected.tipe || '').trim().toLowerCase());
        detected = { ...detected, yakin: rawan && firstYakin === 'tinggi' ? 'sedang' : firstYakin };
      }
    }
    delete detected.merkDikoreksi;
    detected.tipeSama = tipeEquivalents(detected.merk, detected.tipe, keyConfig && keyConfig.tipeAliases);
    try {
      const who = classifyVisitor(req);
      if (who) {
        bumpCounter(env, ctx, `SCAN_AI:${who.device}`);
        recordScanStat(env, ctx, detected);
      }
    } catch (_) {}
    return json({ status: 'success', detected });
  } catch (err) {
    if (err && err.retryable) return json({ status: 'error', message: 'Layanan scan sedang sibuk. Coba lagi beberapa saat.' }, 503);
    console.error('Scan pengunjung gagal: ' + String(err && err.message ? err.message : err));
    return json({ status: 'error', message: 'Foto tidak dapat dianalisis. Coba foto lain atau ulangi beberapa saat lagi.' }, 502);
  } finally {
    await flushCooldowns();
  }
}

const BOT_UA_RE = /(?:bot|spider|crawler|crawl)[\/;)\s]|(?:bot|spider|crawler)$|\bbot\b|slurp|facebookexternalhit|embedly|headless|lighthouse|pingdom|uptimerobot|statuscake|python-requests|python-urllib|aiohttp|httpx|axios|node-fetch|go-http-client|curl\/|wget|libwww|scrapy|postman|java\//i;
const MOBILE_UA_RE = /Android|iPhone|iPad|iPod|Mobile|Windows Phone|BlackBerry|Opera Mini|IEMobile/i;

function classifyVisitor(req) {
  const ua = String(req.headers.get('user-agent') || '').slice(0, 400);
  if (!ua || BOT_UA_RE.test(ua)) return null;
  const mobile = req.headers.get('sec-ch-ua-mobile') === '?1' || MOBILE_UA_RE.test(ua);
  let os = 'Lainnya';
  if (/Windows Phone/i.test(ua)) os = 'Windows Phone';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/CrOS/i.test(ua)) os = 'ChromeOS';
  else if (/Linux|X11/i.test(ua)) os = 'Linux';
  return { device: mobile ? 'HP' : 'PC', os };
}

/** Batas scan: settings.scanLimits di manifest (cache memori 60 dtk), fallback env. */
let _scanLimitsMemo = { t: 0, v: null };
async function getScanLimits(env) {
  const fallback = {
    deviceLimit: num(env.SCAN_PER_IP_PER_MIN, 6), deviceWindowMin: 1,
    globalLimit: num(env.SCAN_GLOBAL_PER_MIN, 60), globalWindowMin: 1
  };
  const now = Date.now();
  if (_scanLimitsMemo.v && now - _scanLimitsMemo.t < 60000) return _scanLimitsMemo.v;
  let out = fallback;
  try {
    const idx = await readIndex(env);
    if (idx.settings && idx.settings.scanLimits) out = { ...fallback, ...idx.settings.scanLimits };
  } catch (_) {}
  _scanLimitsMemo = { t: now, v: out };
  return out;
}
// ============================================================================
// UTILITAS WORKFLOW GITHUB & PEMAKAIAN R2
// ============================================================================

async function ghApi(env, path, method = 'GET') {
  return fetch(`https://api.github.com/repos/${String(env.GITHUB_REPO || '').trim()}/actions/${path}`, {
    method, headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'galeribear-worker' }
  });
}

async function workflowState(env, stop) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) throw new Error('GITHUB_TOKEN atau GITHUB_REPO belum diatur di Worker.');
  const active = {}; let cancelled = 0;
  for (const wf of ['sync-drive.yml', 'scan-ai.yml', 'watermark.yml']) {
    const res = await ghApi(env, `workflows/${wf}/runs?per_page=20`);
    if (!res.ok) {
      const info = await res.json().catch(() => ({}));
      const need = res.headers.get('x-accepted-github-permissions');
      const habis = res.headers.get('x-ratelimit-remaining') === '0';
      throw new Error(`GitHub API gagal (HTTP ${res.status}) pada ${wf}: ${info.message || 'tanpa pesan'}`
        + (need ? ` | izin yang diminta: ${need}` : '') + (habis ? ' | rate limit habis' : ''));
    }
    const runs = ((await res.json()).workflow_runs || []).filter(r => r.status !== 'completed');
    active[wf] = runs.length;
    if (stop) for (const r of runs) {
      if (cancelled >= 30) break;
      if ((await ghApi(env, `runs/${r.id}/cancel`, 'POST')).ok) cancelled++;
    }
  }
  return { active, cancelled };
}

async function adminWorkflows(env, stop) {
  return json({ status: 'success', ...await workflowState(env, stop) });
}

const USAGE_TTL_SEC = 26 * 3600; // sedikit di atas jadwal recount harian
const PHOTO_OBJECT_RE = /^(?:wm\/|prev\/|orig\/)?[\w-]{10,100}\.jpg$/;

/** Hitung pemakaian R2 (beberapa halaman list per panggilan; sisanya = perkiraan). Disimpan di Durable Object. */
async function computeUsageSnapshot(env) {
  const buckets = Array.from(new Set([getPhotoBucket(env), getBucket(env)]));
  let bytes = 0, objects = 0, photos = 0, partial = false;
  for (const b of buckets) {
    let cursor; let pages = 0;
    do {
      const res = await b.list({ cursor, limit: 1000 });
      for (const o of (res.objects || [])) {
        bytes += Number(o.size) || 0; objects += 1;
        if (/^(?:wm\/|prev\/|orig\/)?[\w-]{10,100}\.jpg$/.test(o.key)) photos += 1;
      }
      cursor = res.truncated ? res.cursor : undefined;
      pages += 1;
      if (pages >= 25) { partial = !!res.truncated; break; }
    } while (cursor);
    if (partial) break;
  }
  return { bytes, objects, photos, partial, at: Date.now() };
}

async function handleUsageReport(env, doRecount) {
  const kv = stateStore(env);
  const cacheKey = 'cache:usage:v1';
  let u = null;
  if (!doRecount) { try { u = await kv.get(cacheKey, { type: 'json' }); } catch (_) {} }
  if (!u || doRecount) {
    u = await computeUsageSnapshot(env);
    if (doRecount) { try { await recountManifest(env); } catch (_) {} }
    try { await kv.put(cacheKey, JSON.stringify(u), { expirationTtl: USAGE_TTL_SEC }); } catch (_) {}
  }
  const limitBytes = num(env.R2_LIMIT_BYTES, 10 * 1e9);
  const softPercent = num(env.R2_SOFT_PCT, 90);
  const softLimitBytes = limitBytes * (softPercent / 100);
  const pct = (u.bytes / limitBytes) * 100;
  const level = pct >= softPercent ? 'critical' : pct >= 75 ? 'warn' : 'ok';
  const photosCount = u.photos || 0;
  const avgBytes = photosCount > 0 ? Math.round(u.bytes / photosCount) : 0;
  const photosLeft = avgBytes > 0 ? Math.max(0, Math.floor((softLimitBytes - u.bytes) / avgBytes)) : null;
  return json({
    status: 'success', level, usedBytes: u.bytes, limitBytes, softLimitBytes, pct: +pct.toFixed(2),
    objects: u.objects, photos: photosCount, photosLeftEstimate: photosLeft, avgBytesPerPhoto: avgBytes,
    month: new Date().toISOString().slice(0, 7), classAMonth: 0, recountedAt: u.at, recountQueued: false,
    partial: !!u.partial,
    health: { r2: true, geminiKeys: getGeminiKeys(env).filter(Boolean).length }
  });
}

/** POST /api/admin/photos/upsert — baris foto → shard album (maks. 40 per panggilan, sama seperti sebelumnya). */
async function handleAdminPhotoUpsert(req, env) {
  const body = await body_(req);
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (rows.length > 40) return fail('Batch upsert maksimal 40 foto per invocation Worker.', 413);
  if (!rows.length) return json({ status: 'success', upserted: 0 });
  if (rows.some(r => !String((r && (r.fileId || r.file_id)) || '').trim())) return fail('Setiap baris harus memiliki fileId.');
  const { result } = await mutateManifest(env, async (tx) => {
    let upserted = 0;
    for (const row of rows) {
      const p = newPhoto(row);
      if (tx.isDeleted(p[P.ID])) continue;
      const dk = manifestDateKey(p[P.DATE]);
      const sh = await tx.album(dk);
      const ex = findPhoto(sh.data, p[P.ID]);
      if (!ex) {
        if (!sh.data.value && p[P.DATE]) sh.data.value = p[P.DATE];
        sh.data.photos.push(p);
        tx.markAlbum(dk);
        upserted += 1;
        continue;
      }
      // Sama dengan ON CONFLICT sebelumnya: r2='Y' baru menang; 'X' lama dipertahankan; lokasi kosong tidak menimpa.
      const newR2 = p[P.R2] === 'Y' ? 'Y' : (ex[P.R2] === 'X' ? 'X' : (p[P.R2] || ex[P.R2] || ''));
      ex[P.NAME] = p[P.NAME]; ex[P.DATE] = p[P.DATE]; ex[P.TIME] = p[P.TIME]; ex[P.SLOT] = p[P.SLOT];
      ex[P.FOLDER] = p[P.FOLDER]; ex[P.TS] = p[P.TS]; ex[P.R2] = newR2;
      if (p[P.LOKASI]) ex[P.LOKASI] = p[P.LOKASI];
      tx.markAlbum(dk);
      upserted += 1;
    }
    return { upserted };
  });
  return json({ status: 'success', upserted: result.upserted });
}

/** Terapkan alias tipe ke foto lama (kecuali status manual). Memindai maks. ADMIN_SCAN_SHARDS album per panggilan; ulangi dengan cursor. */
async function applyAliasEntries(env, entries, cursor = 0) {
  const maxShards = Math.min(60, Math.trunc(num(env.ADMIN_SCAN_SHARDS, 25)));
  cursor = Math.max(0, Math.trunc(num(cursor, 0)));
  return mutateManifest(env, async (tx) => {
    const albums = tx.index.albums || [];
    let changed = 0, i = cursor;
    const parsed = entries.map(([fromRaw, toRaw]) => {
      const from = String(fromRaw || '').trim().toLowerCase().replace(/\s+/g, ' ');
      const to = String(toRaw || '').trim().toLowerCase().replace(/\s+/g, ' ');
      const sep = from.indexOf('::');
      return { brandKey: sep > 0 ? bikeKey(from.slice(0, sep)) : '', fromKey: bikeKey(sep > 0 ? from.slice(sep + 2) : from), to };
    }).filter(e => e.fromKey);
    for (; i < albums.length && i < cursor + maxShards; i++) {
      const sh = await tx.album(albums[i].key);
      let dirty = false;
      for (const p of sh.data.photos) {
        if (isManualStatus(p[P.STATUS])) continue;
        const mKey = bikeKey(p[P.MERK]), tKey = bikeKey(p[P.TIPE]);
        for (const e of parsed) {
          if (e.fromKey !== tKey) continue;
          if (e.brandKey && e.brandKey !== mKey) continue;
          const family = bikeKey(MODEL_ALIASES.get(e.fromKey) || e.fromKey);
          const target = FAMILY_NO_CC.includes(family) ? family : canonicalTipe(e.to);
          if (target && target !== p[P.TIPE]) { p[P.TIPE] = target; dirty = true; changed += 1; }
          break;
        }
      }
      if (dirty) tx.markAlbum(albums[i].key);
    }
    return { changed, done: i >= albums.length, cursor: i };
  });
}

/** POST /api/admin/photos/apply-aliases (dan tipe-fuzzy/apply): body { aliases: {dari: ke}, cursor? }. */
async function handleAdminApplyAliases(req, env) {
  const body = await body_(req);
  const raw = body.aliases && typeof body.aliases === 'object' ? body.aliases : {};
  const entries = Object.entries(raw).filter(([from, to]) => String(from).trim() && String(to).trim());
  const maxEntries = req.url && req.url.includes('/tipe-fuzzy/apply') ? 40 : 45;
  if (entries.length > maxEntries) return json({ status: 'error', message: `Maksimal ${maxEntries} alias per request. Kirim alias secara bertahap.` }, 413);
  if (!entries.length) return json({ status: 'success', changed: 0, done: true, cursor: 0 });
  const { result } = await applyAliasEntries(env, entries, body.cursor);
  return json({ status: 'success', changed: result.changed, done: result.done, cursor: result.cursor });
}

/** Hapus semua posisi sync (termasuk penanda 'since' inkremental). Kegagalan dilempar agar admin tahu dan mengulang. */
async function clearSyncProgress(env) {
  const kv = stateStore(env);
  for (const prefix of [SYNC_STATE_PREFIX, SYNC_SINCE_PREFIX, SYNC_FAIL_PREFIX]) {
    let cursor;
    do {
      const page = await kv.list({ prefix, cursor });
      await mapLimit(page.keys, 6, (k) => kv.delete(k.name));
      cursor = page.list_complete ? '' : page.cursor;
    } while (cursor);
  }
}

/** POST /api/admin/photos/delete — hapus foto satu folder (folderId kosong = semua) dari shard + objek wm/ di R2. */
async function handleAdminDeletePhotos(req, env) {
  const body = await body_(req);
  const folderId = String(body.folderId || '').trim();
  const includeIds = body.includeIds === true;
  if (folderId && !/^[\w-]{10,100}$/.test(folderId)) return fail('folderId tidak valid.');
  await backupManifest(env);
  const { result } = await mutateManifest(env, async (tx) => {
    const ids = [];
    let removed = 0;
    for (const a of (tx.index.albums || [])) {
      const sh = await tx.album(a.key);
      if (!sh.data.photos.length) continue;
      const keep = [];
      for (const p of sh.data.photos) {
        if (!folderId || String(p[P.FOLDER] || '') === folderId) {
          if (folderId) tx.markDeleted(p[P.ID], true);
          ids.push(p[P.ID]);
          removed += 1;
        } else keep.push(p);
      }
      if (keep.length !== sh.data.photos.length) { sh.data.photos = keep; tx.markAlbum(a.key); }
    }
    // Kosongkan seluruh katalog = mulai dari nol: lupakan daftar terhapus, sampul, dan hitungan scan.
    if (!folderId) {
      tx.deletedSet.clear();
      tx.index.albumCovers = {};
      tx.index.coverCrops = {};
      tx.index.stats = { scanDone: 0, scanError: 0, scanManual: 0 };
      tx.index.wmVersion = String(Date.now());
    }
    return { removed, ids };
  }, { lockTtlMs: 60000 });
  let r2Error = false;
  if (result.removed) {
    for (const bucket of new Set([getPhotoBucket(env), getBucket(env)])) {
      for (let i = 0; i < result.ids.length; i += 1000) {
        try { await bucket.delete(result.ids.slice(i, i + 1000).map(id => `wm/${id}.jpg`)); }
        catch (err) { r2Error = true; console.error('hapus objek wm/ gagal: ' + String(err && err.message ? err.message : err)); }
      }
    }
  }
  // Buang posisi sync agar Sync berikutnya membaca ulang dari awal.
  if (folderId) {
    await syncStatePut(env, folderId, null);
    await syncStatePut(env, 'force:' + folderId, null);
    await stateStore(env).delete(SYNC_SINCE_PREFIX + folderId);
  } else {
    await clearSyncProgress(env);
  }
  const out = { status: 'success', removed: result.removed, r2Error };
  if (includeIds) out.fileIds = result.ids;
  return json(out);
}

/** GET /api/admin/tipe-fuzzy — kombinasi merk/tipe dari shard (cache Durable Object per rev). */
async function handleAdminTipeFuzzy(env) {
  const idx = await readIndex(env, { fresh: true });
  const aliases = normalizeTipeAliasMap(idx.settings && idx.settings.tipeAliases);
  const cacheKey = `cache:fuzzy:v2:${idx.rev}`;
  let items = null;
  let partial = false;
  try { items = await stateStore(env).get(cacheKey, { type: 'json' }); } catch (_) {}
  if (!Array.isArray(items)) {
    const map = new Map();
    const maxShards = Math.min(200, Math.trunc(num(env.ADMIN_SCAN_SHARDS, 25)));
    let scanned = 0;
    for (const a of (idx.albums || [])) {
      if (!a.count) continue;
      if (scanned >= maxShards) { partial = true; break; }
      scanned += 1;
      const shard = await readAlbum(env, a.key);
      if (!shard) continue;
      for (const p of shard.photos) {
        if (p[P.R2] !== 'Y') continue;
        const k = (p[P.MERK] || 'Lainnya') + '\u0000' + (p[P.TIPE] || '');
        map.set(k, (map.get(k) || 0) + 1);
      }
    }
    items = Array.from(map.entries()).map(([k, count]) => { const [merk, tipe] = k.split('\u0000'); return { merk, tipe, count }; });
    items.sort((a, b) => b.count - a.count
      || a.merk.toLowerCase().localeCompare(b.merk.toLowerCase())
      || (a.tipe < b.tipe ? -1 : a.tipe > b.tipe ? 1 : 0));
    items = items.slice(0, 1200);
    try { await stateStore(env).put(cacheKey, JSON.stringify(items), { expirationTtl: 300 }); } catch (_) {}
  }
  return json({ status: 'success', items, aliases, totalTypes: items.length, partial,
    message: `${items.length.toLocaleString('id-ID')} kombinasi merek/tipe ditemukan.` });
}

async function handleAdminGetTipeAliases(env) {
  const idx = await readIndex(env, { fresh: true });
  return json({ status: 'success', aliases: normalizeTipeAliasMap(idx.settings && idx.settings.tipeAliases) });
}

async function handleAdminSaveTipeAliases(req, env) {
  const body = await body_(req);
  const aliases = normalizeTipeAliasMap(body.aliases || {});
  const entries = Object.entries(aliases);
  if (entries.length > 1200) return json({ status: 'error', message: 'Maksimal 1.200 aturan alias.' }, 413);
  await mutateManifest(env, async (tx) => { tx.index.settings.tipeAliases = Object.fromEntries(entries); return true; });
  return json({ status: 'success', aliases: Object.fromEntries(entries), saved: entries.length,
    message: `${entries.length} aturan alias/fuzzy disimpan dan langsung digunakan Scan AI berikutnya.` });
}

/** Hitung ulang facet/stats/antrean di indeks dari seluruh shard (satu transaksi). */
async function recountManifest(env) {
  const { result } = await mutateManifest(env, async (tx) => {
    const facets = emptyFacets();
    const stats = { scanDone: 0, scanError: 0, scanManual: 0 };
    let n = 0;
    for (const a of (tx.index.albums || [])) {
      const sh = await tx.album(a.key);
      const meta = albumMeta(sh.data);
      facetAdjust(facets, meta.facets, +1);
      for (const p of sh.data.photos) {
        const st = String(p[P.STATUS] || '').toUpperCase();
        if (st === 'DONE') stats.scanDone += 1;
        else if (st === 'ERROR') stats.scanError += 1;
        else if (isManualStatus(st)) stats.scanManual += 1;
      }
      a.count = meta.count; a.cover = meta.cover; a.ts = meta.ts; a.lokasi = meta.lokasi; a.value = meta.value; a.q = meta.q; a.folders = meta.folders; a.fc = meta.fc; a.jamMin = meta.jamMin; a.jamMax = meta.jamMax;
      n += 1;
    }
    tx.index.facets = facets;
    tx.index.stats = stats;
    return { albums: n };
  }, { lockTtlMs: 180000 });
  return result;
}

/** POST /api/admin/jobs/dispatch — job 'recount'. */
async function handleAdminJobDispatch(req, env) {
  const body = await body_(req);
  const job = String(body.job || body.name || 'recount');
  if (job === 'recount') {
    const result = await recountManifest(env);
    return json({ status: 'success', queued: false, job, message: `Recount selesai: ${result.albums} album dihitung ulang dari shard.` });
  }
  return json({ status: 'success', queued: false, job, message: 'Job ini tidak lagi diperlukan pada arsitektur manifest (tidak ada tabel yang perlu dipangkas).' });
}

// ---------- MAINTENANCE BERTAHAP (galeri-maintenance.yml) ----------
const ORPHAN_MIN_AGE_MS = 60 * 60 * 1000;

/**
 * Semua fileId yang masih tercatat (termasuk r2='X', karena masih bisa dipulihkan).
 * Sengaja gagal bila ada yang tidak terbaca: daftar yang tidak lengkap akan menghapus foto yang masih dipakai.
 */
async function knownPhotoIds(env) {
  const bucket = getBucket(env);
  const obj = await bucket.get(MANIFEST_KEY);
  if (!obj) throw new Error('manifest.json tidak ada; prune dibatalkan.');
  const albums = (await obj.json()).albums;
  if (!Array.isArray(albums) || !albums.length) throw new Error('manifest.json tidak memuat album; prune dibatalkan.');
  const ids = new Set();
  await mapLimit(albums, 6, async (a) => {
    const shard = await bucket.get(albumShardKey(a.key));
    if (!shard) throw new Error(`Shard album ${a.key} hilang; prune dibatalkan.`);
    const data = await shard.json();
    if (!Array.isArray(data.photos)) throw new Error(`Shard album ${a.key} rusak; prune dibatalkan.`);
    for (const p of data.photos) ids.add(String(p[P.ID]));
  });
  return ids;
}

/**
 * POST /api/jobs/step. Body: { job, runId, cursor?, confirm? } → { job, pages, progress, done, next }.
 * Satu langkah memproses satu halaman R2 (maks. 1.000 objek); posisi dibawa di cursor.
 */
async function handleJobStep(req, env) {
  const body = await body_(req);
  const job = String(body.job || '');
  if (!['recount', 'prune-orphans-dry', 'prune-orphans-apply'].includes(job)) return fail('job tidak dikenal.');
  const apply = job === 'prune-orphans-apply';
  if (apply && body.confirm !== 'HAPUS') return fail('prune-orphans-apply butuh confirm = HAPUS.');

  let state = { job, b: 0, c: '', pages: 0, progress: job === 'recount' ? { objects: 0, bytes: 0, photos: 0 } : { scanned: 0, orphans: 0, orphanBytes: 0, deleted: 0 } };
  if (body.cursor) {
    try { state = JSON.parse(body.cursor); } catch (_) { return fail('cursor tidak valid.'); }
    if (!state || state.job !== job) return fail('cursor tidak cocok dengan job.');
  }

  const buckets = [...new Set([getPhotoBucket(env), getBucket(env)])];
  const bucket = buckets[state.b];
  if (!bucket) return fail('cursor tidak valid.');
  const page = await bucket.list({ prefix: job === 'recount' ? undefined : 'wm/', cursor: state.c || undefined, limit: 1000 });
  const objects = page.objects || [];
  const progress = state.progress;

  if (job === 'recount') {
    for (const o of objects) {
      progress.objects += 1;
      progress.bytes += Number(o.size) || 0;
      if (PHOTO_OBJECT_RE.test(o.key)) progress.photos += 1;
    }
  } else {
    // Manifest dibaca SESUDAH daftar objek: foto yang terdaftar di antaranya ikut terhitung dipakai.
    const known = await knownPhotoIds(env);
    const now = Date.now();
    const orphans = objects.filter(o => {
      const m = /^wm\/([\w-]{10,100})\.jpg$/.exec(o.key);
      return m && !known.has(m[1]) && now - new Date(o.uploaded).getTime() > ORPHAN_MIN_AGE_MS;
    });
    progress.scanned += objects.length;
    progress.orphans += orphans.length;
    progress.orphanBytes += orphans.reduce((sum, o) => sum + (Number(o.size) || 0), 0);
    if (apply && orphans.length) {
      await bucket.delete(orphans.map(o => o.key));
      progress.deleted += orphans.length;
    }
  }

  state.pages += 1;
  if (page.truncated) state.c = page.cursor;
  else { state.b += 1; state.c = ''; }
  const done = state.b >= buckets.length;

  if (done && job === 'recount') {
    const { albums } = await recountManifest(env);
    await stateStore(env).put('cache:usage:v1', JSON.stringify({ ...progress, partial: false, at: Date.now() }), { expirationTtl: USAGE_TTL_SEC });
    progress.albums = albums;
  }
  return json({ status: 'success', job, pages: state.pages, progress, done, next: done ? '' : JSON.stringify(state) });
}

async function handleAdminJobStatus(env) {
  return json({ status: 'success', active: false, job: null });
}

async function handleAdminWatermark(req, env) {
  const b = await body_(req), inputs = { limit: '500' };
  if (b.force === true) inputs.force = 'true';
  if (Array.isArray(b.folderIds) && b.folderIds.length) {
    const r = await handleWmJob(new Request('https://internal/wm-job', { method: 'POST', body: JSON.stringify({ folderIds: b.folderIds }) }), env);
    const job = await r.json();
    if (job.status !== 'success') return fail(job.message || 'Gagal membuat daftar job watermark.');
    inputs.job = job.jobKey;
  }
  try { await dispatchWorkflow(env, 'watermark.yml', inputs); } catch (err) { return json({ status: 'error', message: err.message }, 502); }
  return json({ status: 'success', message: 'Dispatch watermark.yml berhasil dikirim ke GitHub Actions.' });
}