// zcode-voice MCP server: recording runs in the PLUGIN BACKEND (ffmpeg, dshow),
// the Voice panel is UI only. Recognition: sherpa-onnx-offline (GigaAM v3), fully local.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const IS_WIN = process.platform === 'win32';

// --- встроенные пины (по умолчанию) ---
const SHERPA_VERSION = '1.13.8';
const SHERPA_URL = `https://github.com/k2-fsa/sherpa-onnx/releases/download/v${SHERPA_VERSION}/sherpa-onnx-v${SHERPA_VERSION}-win-x64-shared-MD-Release.tar.bz2`;
const SHERPA_SHA = '3e971a04b2e0ba4dfa53d381a006367ce8c9f5f09b4ae00043e9845c2baded22';
const MODEL_REPO = 'https://huggingface.co/csukuangfj/sherpa-onnx-nemo-ctc-giga-am-v3-russian-2025-12-16/resolve/main';
const MODEL_SHA = 'f86ebfa0429ced91be6054fc344827e9c6c2572f3c318416cd974b06f66437ec';
const TOKENS_SHA = '17cc514451bcceac9c280068c71502f8448f99e9fb1456b8d0761651fd0392f2';
// ffmpeg: закреплённая сборка вместо плавающего `latest` (защита от подмены и
// невоспроизводимых установок). У BtbN старые autobuild-релизы удаляются, поэтому
// при 404 пин нужно обновить (или выбрать другую версию в настройках панели).
const FFMPEG_TAG = 'autobuild-2026-11-07-12-47';
const FFMPEG_ASSET = 'ffmpeg-N-128560-g967f0ffb10-win64-gpl.zip';
const FFMPEG_SHA = 'a0dfabeda2b42971e40f8deb9c47e006ba1cf68c31ff7827a542a2062c815da1';
const FFMPEG_URL = `https://github.com/BtbN/FFmpeg-Builds/releases/download/${FFMPEG_TAG}/${FFMPEG_ASSET}`;
const FFMPEG_HINT = 'Установите ffmpeg вручную (winget install --id Gyan.FFmpeg) или укажите путь к своему ffmpeg.exe в настройках плагина.';
const MAX_RECORD_SEC = 180;
const GITHUB_API = 'https://api.github.com';
const VERSIONS_TTL = 6 * 60 * 60 * 1000;

function dataRoot() {
  if (process.env.ZCODE_VOICE_DATA_ROOT) return process.env.ZCODE_VOICE_DATA_ROOT;
  if (IS_WIN) return join(process.env.LOCALAPPDATA || '.', 'zcode-voice');
  return join(process.env.HOME || '.', 'Library/Application Support/zcode-voice');
}
const installedEnginePath = () => join(dataRoot(), 'bin', IS_WIN ? 'sherpa-onnx-offline.exe' : 'sherpa-onnx-offline');
const installedFfmpegPath = () => join(dataRoot(), 'bin', 'ffmpeg.exe');
const defaultModelPath = () => join(dataRoot(), 'models', 'gigaam-v3', 'model.int8.onnx');
const defaultTokensPath = () => join(dataRoot(), 'models', 'gigaam-v3', 'tokens.txt');
const PANEL_HTML = join(ROOT, 'dist', 'ui', 'panel.html');
const settingsPath = () => join(dataRoot(), 'settings.json');
const installedPath = () => join(dataRoot(), 'installed.json');

const DBG = (...a) => { try { writeFileSync(join(dataRoot(), 'debug.log'), new Date().toISOString().slice(11, 23) + ' ' + a.map(String).join(' ') + String.fromCharCode(10), { flag: 'a' }); } catch { } };
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const replyErr = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
const notify = (method, params) => send({ jsonrpc: '2.0', method, params });

function pluginVersion() {
  try { return readJson(join(ROOT, '.zcode-plugin', 'plugin.json')).version || '0.0.0'; } catch { return '0.0.0'; }
}

function spawnRun(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => reject(e));
    p.on('exit', (code) => (code === 0 ? resolve({ out, err }) : reject(new Error((err || `код ${code}`).trim().slice(-300)))));
  });
}

// ================= настройки (панель Voice -> settings.json) =================
// Приоритет: settings.json (панель) -> env из ZCode Advanced -> встроенный пин.
const DEFAULT_SETTINGS = {
  engine: { source: 'auto', localPath: '', version: '' },
  model: { source: 'auto', localPath: '', tokensPath: '' },
  ffmpeg: { source: 'auto', localPath: '', version: '' },
};
const SOURCES = new Set(['auto', 'local', 'version']);

function cloneSettings() { return JSON.parse(JSON.stringify(DEFAULT_SETTINGS)); }

// Notepad и PowerShell пишут BOM — JSON.parse на нём падает
function readJson(p) {
  return JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
}

function readSettings() {
  const s = cloneSettings();
  try {
    const raw = readJson(settingsPath());
    for (const key of ['engine', 'model', 'ffmpeg']) {
      if (raw && raw[key] && typeof raw[key] === 'object') Object.assign(s[key], raw[key]);
    }
  } catch { }
  for (const key of ['engine', 'model', 'ffmpeg']) {
    if (!SOURCES.has(s[key].source)) s[key].source = 'auto';
    if (key === 'model' && s[key].source === 'version') s[key].source = 'auto';
    const fields = key === 'model' ? ['source', 'localPath', 'tokensPath'] : ['source', 'localPath', 'version'];
    for (const f of Object.keys(s[key])) if (!fields.includes(f)) delete s[key][f];
    for (const f of fields) {
      if (typeof s[key][f] !== 'string') s[key][f] = '';
      else s[key][f] = s[key][f].trim();
    }
  }
  return s;
}

function writeSettings(next) {
  mkdirSync(dataRoot(), { recursive: true });
  writeFileSync(settingsPath(), JSON.stringify(next, null, 2));
}

// env из ZCode Advanced применяется только там, где панель оставила auto
function effectiveSettings() {
  const s = readSettings();
  const envEngine = (process.env.ZCODE_VOICE_ENGINE_PATH || '').trim();
  const envModel = (process.env.ZCODE_VOICE_MODEL_PATH || '').trim();
  const envFfmpeg = (process.env.ZCODE_VOICE_FFMPEG_PATH || '').trim();
  if (s.engine.source === 'auto' && envEngine) { s.engine.source = 'local'; s.engine.localPath = envEngine; }
  if (s.model.source === 'auto' && envModel) { s.model.source = 'local'; s.model.localPath = envModel; }
  if (s.ffmpeg.source === 'auto' && envFfmpeg) { s.ffmpeg.source = 'local'; s.ffmpeg.localPath = envFfmpeg; }
  return s;
}

function readInstalled() {
  try { return readJson(installedPath()) || {}; } catch { }
  // миграция с версий <= 1.0.1: они писали только version.json
  try {
    const legacy = readJson(join(dataRoot(), 'version.json'));
    if (legacy && legacy.sherpaVersion) {
      return { engine: { version: String(legacy.sherpaVersion), installedAt: legacy.installedAt || '', legacy: true } };
    }
  } catch { }
  return {};
}
function writeInstalled(patch) {
  try { writeFileSync(installedPath(), JSON.stringify({ ...readInstalled(), ...patch }, null, 2)); } catch { }
}

// ================= прогресс установки (панель опрашивает) =================
let job = null;
let activeJob = null; // объект, который обновляют загрузки (null = фоновая установка без прогресса)
function jobSnapshot() {
  if (!job) return { active: false, done: true, phase: 'idle', pct: 0, bytes: 0, total: 0, error: '', target: null, version: '' };
  return { ...job, active: !job.done };
}
function jobSet(patch) { if (activeJob) Object.assign(activeJob, patch); }
// смена фазы сбрасывает счётчики, иначе «100% 214 МБ» висело бы над tokens.txt
function phase(name) { jobSet({ phase: name, bytes: 0, total: 0, pct: 0 }); }

// всe установки идут строго по очереди: параллельная закачка в один и тот же
// файл ломала rename, а прогресс двух задач смешивался в один
let installChain = Promise.resolve();
function withInstallLock(fn) {
  const run = installChain.then(fn, fn);
  installChain = run.then(() => { }, () => { });
  return run;
}

// ================= загрузки с проверкой SHA-256 и прогрессом =================
async function downloadStream(url, out, expectSha, onProgress) {
  mkdirSync(dirname(out), { recursive: true });
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const total = Number(res.headers.get('content-length') || 0);
  const hash = createHash('sha256');
  const tmp = out + '.part';
  rmSync(tmp, { force: true });
  let got = 0;
  await new Promise((resolve, reject) => {
    const ws = createWriteStream(tmp);
    ws.on('error', reject);
    ws.on('finish', resolve);
    (async () => {
      try {
        for await (const chunk of res.body) {
          hash.update(chunk);
          got += chunk.length;
          if (onProgress) onProgress(got, total);
          if (!ws.write(chunk)) await new Promise((r) => ws.once('drain', r));
        }
        ws.end();
      } catch (e) {
        try { ws.destroy(); } catch { }
        reject(e);
      }
    })();
  });
  const sha256 = hash.digest('hex');
  if (expectSha && sha256 !== String(expectSha).toLowerCase()) {
    rmSync(tmp, { force: true });
    throw new Error(`SHA-256 не совпал: получен ${sha256}, ожидался ${expectSha}. Загрузка отменена.`);
  }
  // атомарная замена: недокачанный файл никогда не выглядит установленным
  renameSync(tmp, out);
  return { sha256, bytes: got };
}

function progressFn(phase) {
  return (bytes, total) => jobSet({ phase, bytes, total, pct: total > 0 ? Math.min(100, Math.round((bytes / total) * 100)) : 0 });
}

// ================= каталог версий (GitHub API, кэш на диске) =================
const versionsCachePath = () => join(dataRoot(), 'versions-cache.json');
function readVersionsCache() {
  try { return readJson(versionsCachePath()) || {}; } catch { return {}; }
}
function writeVersionsCache(v) { try { writeFileSync(versionsCachePath(), JSON.stringify(v)); } catch { } }

function digestOf(asset) {
  const d = String((asset && asset.digest) || '');
  return /^sha256:[0-9a-f]{64}$/i.test(d) ? d.slice(7).toLowerCase() : '';
}

async function ghJson(path) {
  const res = await fetch(GITHUB_API + path, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'zcode-voice' },
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status} для ${path}`);
  return res.json();
}

async function listEngineVersions(force) {
  const c = readVersionsCache();
  if (!force && Array.isArray(c.engine) && c.engine.length && Date.now() - (c.engineAt || 0) < VERSIONS_TTL) return c.engine;
  const releases = await ghJson('/repos/k2-fsa/sherpa-onnx/releases?per_page=40');
  const out = [];
  for (const r of releases) {
    const tag = String(r.tag_name || '');
    if (!/^v\d+\.\d+\.\d+$/.test(tag)) continue;
    const asset = (r.assets || []).find((a) => /win-x64-shared-MD-Release\.tar\.bz2$/.test(a.name));
    if (!asset) continue;
    out.push({
      version: tag.slice(1),
      asset: asset.name,
      size: asset.size,
      sha256: digestOf(asset),
      url: asset.browser_download_url,
      published: r.published_at,
    });
  }
  if (!out.length) throw new Error('GitHub не вернул ни одной сборки sherpa-onnx для Windows');
  writeVersionsCache({ ...c, engine: out, engineAt: Date.now() });
  return out;
}

async function listFfmpegVersions(force) {
  const c = readVersionsCache();
  if (!force && Array.isArray(c.ffmpeg) && c.ffmpeg.length && Date.now() - (c.ffmpegAt || 0) < VERSIONS_TTL) return c.ffmpeg;
  const releases = await ghJson('/repos/BtbN/FFmpeg-Builds/releases?per_page=40');
  const out = [];
  for (const r of releases) {
    const asset = (r.assets || []).find((a) => /win64-gpl\.zip$/.test(a.name));
    if (!asset) continue;
    out.push({
      version: String(r.tag_name || ''),
      asset: asset.name,
      size: asset.size,
      sha256: digestOf(asset),
      url: asset.browser_download_url,
      published: r.published_at,
    });
  }
  if (!out.length) throw new Error('GitHub не вернул ни одной сборки ffmpeg для Windows');
  writeVersionsCache({ ...c, ffmpeg: out, ffmpegAt: Date.now() });
  return out;
}

async function resolveEngineAsset(version) {
  const want = String(version || '').trim().replace(/^v/, '');
  if (!want) return { version: SHERPA_VERSION, asset: SHERPA_URL.split('/').pop(), url: SHERPA_URL, sha256: SHERPA_SHA, size: 0 };
  const list = await listEngineVersions(false);
  const hit = list.find((x) => x.version === want);
  if (!hit) throw new Error(`sherpa-onnx ${want} нет в списке. Обновите список версий (кнопка «Обновить»).`);
  if (!hit.sha256) throw new Error(`GitHub не отдал SHA-256 для sherpa-onnx ${want} — установка отменена ради безопасности.`);
  return hit;
}

async function resolveFfmpegAsset(version) {
  const want = String(version || '').trim();
  if (!want) return { version: FFMPEG_TAG, asset: FFMPEG_ASSET, url: FFMPEG_URL, sha256: FFMPEG_SHA, size: 0 };
  // «latest» — единственный плавающий тег, который мы разрешаем, и только явным выбором
  if (want === 'latest') {
    const list = await listFfmpegVersions(true);
    const hit = list.find((x) => x.version === 'latest') || list[0];
    if (!hit || !hit.sha256) throw new Error('Не удалось разрешить ffmpeg «latest» в конкретную сборку с SHA-256.');
    return hit;
  }
  const list = await listFfmpegVersions(false);
  const hit = list.find((x) => x.version === want || x.asset === want);
  if (!hit) throw new Error(`ffmpeg ${want} нет в списке. Обновите список версий.`);
  if (!hit.sha256) throw new Error(`GitHub не отдал SHA-256 для ffmpeg ${want} — установка отменена.`);
  return hit;
}

// ================= установка компонентов =================
function walkCopy(dir, destDir) {
  let n = 0;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) n += walkCopy(full, destDir);
    else if (/\.(exe|dll)$/i.test(name)) {
      mkdirSync(destDir, { recursive: true });
      writeFileSync(join(destDir, name), readFileSync(full));
      n++;
    }
  }
  return n;
}

async function installEngine(version, opts = {}) {
  const asset = await resolveEngineAsset(version);
  if (!opts.force) {
    const inst = readInstalled().engine;
    if (inst && inst.version === asset.version && existsSync(installedEnginePath())) return { engine: 'ok', version: asset.version, cached: true };
  }
  const archive = join(dataRoot(), 'sherpa.tar.bz2');
  const extract = join(dataRoot(), '.extract');
  rmSync(extract, { recursive: true, force: true });
  mkdirSync(extract, { recursive: true });
  phase(`скачивание sherpa-onnx ${asset.version}`);
  await downloadStream(asset.url, archive, asset.sha256, progressFn(`скачивание sherpa-onnx ${asset.version}`));
  phase('распаковка sherpa-onnx');
  const tar = IS_WIN ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  await spawnRun(tar, ['-xf', archive, '-C', extract]);
  const copied = walkCopy(extract, join(dataRoot(), 'bin'));
  try { rmSync(archive, { force: true }); rmSync(extract, { recursive: true, force: true }); } catch { }
  if (!copied || !existsSync(installedEnginePath())) throw new Error('в архиве sherpa-onnx не нашлось sherpa-onnx-offline.exe');
  writeInstalled({ engine: { version: asset.version, sha256: asset.sha256, asset: asset.asset, installedAt: new Date().toISOString(), files: copied } });
  return { engine: 'ok', version: asset.version };
}

async function ensureModelFiles() {
  mkdirSync(dirname(defaultModelPath()), { recursive: true });
  const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
  const okModel = existsSync(defaultModelPath()) && sha(defaultModelPath()) === MODEL_SHA;
  const okTokens = existsSync(defaultTokensPath()) && sha(defaultTokensPath()) === TOKENS_SHA;
  if (okModel && okTokens) return { model: 'ok' };
  if (!okModel) {
    phase('скачивание модели GigaAM v3 (~214 МБ)');
    await downloadStream(`${MODEL_REPO}/model.int8.onnx`, defaultModelPath(), MODEL_SHA, progressFn('скачивание модели GigaAM v3 (~214 МБ)'));
  }
  if (!okTokens) {
    phase('скачивание tokens.txt');
    await downloadStream(`${MODEL_REPO}/tokens.txt`, defaultTokensPath(), TOKENS_SHA, progressFn('скачивание tokens.txt'));
  }
  writeInstalled({ model: { version: 'gigaam-v3', sha256: MODEL_SHA, installedAt: new Date().toISOString() } });
  return { model: 'ok' };
}

async function installFfmpeg(version, opts = {}) {
  if (!IS_WIN) throw new Error('ffmpeg ставится автоматически только на Windows');
  const asset = await resolveFfmpegAsset(version);
  if (!opts.force) {
    const inst = readInstalled().ffmpeg;
    if (inst && inst.version === asset.version && existsSync(installedFfmpegPath())) return { ffmpeg: 'ok', version: asset.version, cached: true };
  }
  const zip = join(dataRoot(), 'ffmpeg.zip');
  const extract = join(dataRoot(), '.ffmpeg-extract');
  rmSync(extract, { recursive: true, force: true });
  mkdirSync(extract, { recursive: true });
  try {
    phase(`скачивание ffmpeg ${asset.version}`);
    await downloadStream(asset.url, zip, asset.sha256, progressFn(`скачивание ffmpeg ${asset.version}`));
  } catch (e) {
    throw new Error(`Не удалось скачать ffmpeg (${asset.version}): ${e.message}. ${FFMPEG_HINT}`);
  }
  phase('распаковка ffmpeg');
  const tar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  await spawnRun(tar, ['-xf', zip, '-C', extract]);
  let exe = null;
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name === 'ffmpeg.exe') exe = full;
    }
  };
  walk(extract);
  if (!exe) throw new Error('в архиве ffmpeg не нашлось ffmpeg.exe');
  mkdirSync(join(dataRoot(), 'bin'), { recursive: true });
  writeFileSync(installedFfmpegPath(), readFileSync(exe));
  try { rmSync(zip, { force: true }); rmSync(extract, { recursive: true, force: true }); } catch { }
  writeInstalled({ ffmpeg: { version: asset.version, sha256: asset.sha256, asset: asset.asset, installedAt: new Date().toISOString() } });
  micDevice = null;
  return { ffmpeg: 'ok', version: asset.version };
}

async function doInstall(target, opts = {}) {
  const version = String(opts.version || '').trim();
  const force = Boolean(opts.force);
  const out = {};
  // 'all' = движок + модель; ffmpeg ставится только по явному запросу
  if (target === 'engine' || target === 'all') {
    Object.assign(out, await installEngine(version || effectiveSettings().engine.version, { force }));
  }
  if (target === 'model' || target === 'all') Object.assign(out, await ensureModelFiles());
  if (target === 'ffmpeg') {
    const v = version || effectiveSettings().ffmpeg.version;
    Object.assign(out, await installFfmpeg(v, { force }));
  }
  return out;
}

// прогресс привязывается к задаче внутри блокировки: иначе фоновая установка
// писала бы свои байты в чужой прогресс-бар
function locked(fn, jobRef) {
  return withInstallLock(async () => {
    const prev = activeJob;
    activeJob = jobRef || null;
    try { return await fn(); } finally { activeJob = prev; }
  });
}

function installTarget(target, opts = {}, jobRef = null) {
  return locked(() => doInstall(target, opts), jobRef);
}

function startJob(target, opts) {
  if (job && !job.done) throw new Error('установка уже идёт — дождитесь завершения');
  const j = {
    target, version: (opts && opts.version) || '',
    phase: 'подготовка', pct: 0, bytes: 0, total: 0,
    error: '', done: false, startedAt: Date.now(), finishedAt: 0,
  };
  job = j;
  installTarget(target, { ...(opts || {}), force: true }, j)
    .then((r) => { j.result = r; j.done = true; j.pct = 100; j.phase = 'готово'; j.finishedAt = Date.now(); })
    .catch((e) => { j.error = e.message; j.done = true; j.phase = 'ошибка'; j.finishedAt = Date.now(); });
  return { started: true, target, version: j.version };
}

// ================= разрешение путей =================
function resolveLocalEngine(p) {
  if (!p) throw new Error('не указан путь к локальной сборке sherpa-onnx');
  const st = statSync(p);
  if (st.isDirectory()) {
    const exe = join(p, IS_WIN ? 'sherpa-onnx-offline.exe' : 'sherpa-onnx-offline');
    if (!existsSync(exe)) throw new Error(`в каталоге нет ${IS_WIN ? 'sherpa-onnx-offline.exe' : 'sherpa-onnx-offline'}: ${p}`);
    return exe;
  }
  return p;
}

function engineBinary() {
  const s = effectiveSettings().engine;
  if (s.source === 'local' && s.localPath) return resolveLocalEngine(s.localPath);
  return installedEnginePath();
}

function modelPaths() {
  const s = effectiveSettings().model;
  if (s.source === 'local' && s.localPath) {
    const st = statSync(s.localPath);
    if (st.isDirectory()) {
      return {
        model: join(s.localPath, 'model.int8.onnx'),
        tokens: s.tokensPath || join(s.localPath, 'tokens.txt'),
      };
    }
    return { model: s.localPath, tokens: s.tokensPath || defaultTokensPath() };
  }
  return { model: defaultModelPath(), tokens: defaultTokensPath() };
}

// ================= установка/проверка =================
async function ensureEngine() {
  const s = effectiveSettings().engine;
  if (s.source === 'local' && s.localPath) {
    const exe = resolveLocalEngine(s.localPath);
    if (!existsSync(exe)) throw new Error(`Локальный sherpa-onnx не найден: ${exe}`);
    return { engine: 'local', path: exe };
  }
  if (existsSync(installedEnginePath())) return { engine: 'ok' };
  return installEngine(s.source === 'version' ? s.version : '');
}

async function setup() {
  return locked(async () => {
    const engine = await ensureEngine();
    const model = effectiveSettings().model.source === 'local' ? { model: 'local' } : await ensureModelFiles();
    return { ...engine, ...model };
  }, null);
}

// ================= распознавание =================
function tidy(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  let t = clean.charAt(0).toUpperCase() + clean.slice(1);
  if (!/[.!?…]$/.test(t)) t += '.';
  return t;
}

const isAscii = (p) => /^[\x20-\x7e]*$/.test(p);

// sherpa-onnx на Windows открывает файлы через узкие (ANSI) пути и падает на
// кириллице/юникоде в пути — такой wav копируем во временный ASCII-путь
function safeInputPath(wav) {
  if (isAscii(wav)) return { path: wav, cleanup: null };
  const candidates = [join(dataRoot(), 'tmp'), tmpdir()].filter((d) => d && isAscii(d));
  if (!candidates.length) return { path: wav, cleanup: null };
  const dir = candidates[0];
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, `voice-input-${Date.now()}.wav`);
  writeFileSync(dest, readFileSync(wav));
  return { path: dest, cleanup: dest };
}

async function transcribeFile(wav) {
  if (!existsSync(wav)) throw new Error(`file not found: ${wav}`);
  const engine = engineBinary();
  if (!existsSync(engine)) throw new Error('engine is not installed - run voice_setup');
  const mp = modelPaths();
  if (!existsSync(mp.model)) throw new Error(`модель не найдена: ${mp.model} (проверьте настройки модели)`);
  if (!existsSync(mp.tokens)) throw new Error(`tokens.txt не найден: ${mp.tokens} (проверьте настройки модели)`);
  const input = safeInputPath(wav);
  try {
    const { out } = await spawnRun(engine, [
      `--nemo-ctc-model=${mp.model}`, `--tokens=${mp.tokens}`, '--num-threads=2', input.path,
    ]);
    const parsed = JSON.parse(out.trim());
    return { text: tidy(parsed.text) };
  } finally {
    if (input.cleanup) { try { rmSync(input.cleanup, { force: true }); } catch { } }
  }
}

// ================= ffmpeg =================
async function hasDshow(ffmpeg) {
  try {
    const { out } = await spawnRun(ffmpeg, ['-hide_banner', '-demuxers']);
    return /dshow/i.test(out);
  } catch { return false; }
}

async function findFfmpeg() {
  const s = effectiveSettings().ffmpeg;
  if (s.source === 'local' && s.localPath) {
    if (!existsSync(s.localPath)) throw new Error(`ffmpeg не найден по пути из настроек: ${s.localPath}`);
    if (await hasDshow(s.localPath)) return s.localPath;
    throw new Error(`ffmpeg из настроек не поддерживает dshow: ${s.localPath}`);
  }
  const local = installedFfmpegPath();
  if (existsSync(local) && (await hasDshow(local))) return local;
  try {
    const { out } = await spawnRun(IS_WIN ? 'where.exe' : 'which', ['ffmpeg']);
    const p = out.trim().split(/\r?\n/)[0];
    if (p && (await hasDshow(p))) return p;
  } catch { }
  return null;
}

async function ensureFfmpeg() {
  const found = await findFfmpeg();
  if (found) return found;
  if (!IS_WIN) throw new Error('ffmpeg not found. Install ffmpeg (brew install ffmpeg / apt install ffmpeg) and try again.');
  const s = effectiveSettings().ffmpeg;
  await installTarget('ffmpeg', { version: s.source === 'version' ? s.version : '' });
  return installedFfmpegPath();
}

let micDevice = null;
async function pickMic() {
  if (micDevice) return micDevice;
  const ffmpeg = await ensureFfmpeg();
  let err = '';
  await new Promise((resolve) => {
    const p = spawn(ffmpeg, ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], { windowsHide: true });
    const killer = setTimeout(() => { try { p.kill('SIGKILL'); } catch { } resolve(); }, 12000);
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', () => { clearTimeout(killer); resolve(); });
    p.on('exit', () => { clearTimeout(killer); resolve(); });
  });
  const norm = err.split(String.fromCharCode(13)).join('');
  const audioIdx = norm.toLowerCase().indexOf('directshow audio devices');
  const section = audioIdx >= 0 ? norm.slice(audioIdx) : norm;
  const names = [...section.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const mic = names.find((n) => /микрофон|microphone|micro/i.test(n)) || names[0];
  if (!mic) {
    throw new Error('DirectShow sees no audio input: the microphone is missing, disabled, or not passed through to the system (VM). Check Settings -> Sound -> Input.');
  }
  micDevice = mic;
  return mic;
}

// активная сессия записи (одна одновременно)
let rec = null;

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

async function recordStart() {
  if (rec) return { already: true, startedAt: rec.startedAt };
  if (!IS_WIN) throw new Error('server-side recording is supported on Windows (ffmpeg dshow)');
  const ffmpeg = await ensureFfmpeg();
  const dir = join(dataRoot(), 'recordings');
  mkdirSync(dir, { recursive: true });
  // синхронно бронируем слот до всяких await, чтобы параллельный вызов не создал вторую запись
  const session = { child: null, raw: '', wav: '', startedAt: Date.now(), manualStop: false, timer: null };
  rec = session;
  let lastDevice = '';
  try {
    // захват может не стартовать разово (устройство занято другим приложением на миг) - до 3 попыток
    for (let attempt = 0; attempt < 3; attempt++) {
      const device = await pickMic();
      lastDevice = device;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      session.raw = join(dir, `voice-${stamp}.raw`);
      session.wav = join(dir, `voice-${stamp}.wav`);
      const child = spawn(ffmpeg, [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'dshow', '-i', `audio=${device}`,
        '-ar', '16000', '-ac', '1', '-f', 's16le',
        // сбрасывать каждый пакет на диск сразу: без этого данные копятся в буфере
        // ~256КБ и короткие записи (несколько секунд) остаются пустыми файлами
        '-flush_packets', '1', session.raw,
      ], { windowsHide: true });
      session.child = child;
      // убедимся, что pcm реально течёт в файл (до 3с), иначе считаем попытку неудачной
      const flowing = await new Promise((resolve) => {
        const probe = setInterval(() => {
          try { if (statSync(session.raw).size > 0) { clearInterval(probe); resolve(true); } } catch { }
        }, 150);
        const giveup = setTimeout(() => { clearInterval(probe); resolve(false); }, 3000);
        child.on('exit', () => { clearInterval(probe); clearTimeout(giveup); resolve(false); });
      });
      if (flowing) {
        child.on('exit', () => {
          if (session.timer) clearTimeout(session.timer);
          if (!session.manualStop && rec === session) rec = null;
        });
        session.timer = setTimeout(() => { if (rec === session) stopRecording().catch(() => { }); }, (MAX_RECORD_SEC + 10) * 1000);
        return { started: true, device, maxSeconds: MAX_RECORD_SEC };
      }
      try { child.kill('SIGKILL'); } catch { }
      await new Promise((r) => { child.on('exit', r); setTimeout(r, 1500); });
      session.child = null;
      micDevice = null; // переопределить устройство на следующей попытке
      await sleepMs(400);
    }
    throw new Error(`microphone "${lastDevice}" did not start streaming: busy or unavailable. Close other apps using the microphone and try again.`);
  } catch (e) {
    if (session.child) { try { session.child.kill('SIGKILL'); } catch { } }
    if (rec === session) rec = null;
    throw e;
  }
}

function wrapWav(rawPath, wavPath) {
  const dataLen = statSync(rawPath).size;
  if (dataLen < 3200) throw new Error('recording is empty - the microphone produced no signal');
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(dataLen + 36, 4);
  head.write('WAVE', 8); head.write('fmt ', 12);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(16000, 24); head.writeUInt32LE(32000, 28);
  head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(dataLen, 40);
  const data = readFileSync(rawPath);
  writeFileSync(wavPath, Buffer.concat([head, data]));
}

async function stopRecording() {
  if (rec && !rec.child) throw new Error('recording is still starting, one moment…');
  if (!rec || !rec.child) { rec = null; throw new Error('no recording in progress'); }
  const session = rec;
  rec = null;
  session.manualStop = true;
  const duration = (Date.now() - session.startedAt) / 1000;
  try { session.child.kill(); } catch { }
  await new Promise((resolve) => {
    if (session.child.exitCode != null) return resolve();
    session.child.on('exit', resolve);
    setTimeout(resolve, 3000);
  });
  wrapWav(session.raw, session.wav);
  try { rmSync(session.raw, { force: true }); } catch { }
  const result = await transcribeFile(session.wav);
  return { ...result, seconds: Math.round(duration), wav: session.wav };
}

async function cancelRecording() {
  if (!rec) return;
  const session = rec;
  rec = null;
  session.manualStop = true;
  if (session.timer) clearTimeout(session.timer);
  try { session.child.kill('SIGKILL'); } catch { }
  try { rmSync(session.raw, { force: true }); } catch { }
}

// rms хвоста pcm-файла (s16le 16k mono)
function tailRms(path, bytes) {
  let buf = null;
  try {
    const size = statSync(path).size;
    const len = Math.min(bytes, size);
    if (len < 2) return 0;
    const fd = openSync(path, 'r');
    buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    closeSync(fd);
  } catch { return 0; }
  let sum = 0, n = 0;
  for (let i = 0; i + 1 < buf.length; i += 2) { const v = buf.readInt16LE(i); sum += v * v; n++; }
  return n ? Math.sqrt(sum / n) : 0;
}

// запись с автостановкой по тишине: блокируется до конца фразы, потом распознаёт
async function recordAuto() {
  await recordStart();
  const session = rec;
  if (!session || !session.child) throw new Error('recording did not start');
  const startedAt = Date.now();
  let baseline = -1, threshold = 0, speechSeen = false, lastSpeechAt = 0, lastSize = 0;
  try {
    while (true) {
      await sleepMs(250);
      if (rec !== session) throw new Error('recording was stopped manually');
      let size = 0;
      try { size = statSync(session.raw).size; } catch { }
      if (size > lastSize) {
        const rms = tailRms(session.raw, Math.min(size - lastSize + 3200, 32000));
        if (threshold === 0) {
          // адаптивный порог: калибровка по фону первых 1.5 c
          if (Date.now() - startedAt < 1500) {
            if (baseline < 0 || rms < baseline) baseline = rms;
          } else {
            threshold = baseline >= 0 && baseline < 200 ? Math.max(120, baseline * 3) : 120;
          }
        }
        if (threshold > 0 && rms >= threshold) { speechSeen = true; lastSpeechAt = Date.now(); }
        lastSize = size;
      }
      const elapsed = (Date.now() - startedAt) / 1000;
      if (speechSeen && Date.now() - lastSpeechAt >= 1500) break;
      if (!speechSeen && elapsed >= 8) {
        await cancelRecording();
        throw new Error('no speech detected within 8s. Check the microphone (level/muted) and try /voice again.');
      }
      if (elapsed >= MAX_RECORD_SEC) break;
    }
  } catch (e) {
    if (rec === session) await cancelRecording();
    throw e;
  }
  const result = await stopRecording();
  return { ...result, mode: 'auto' };
}

// ================= диагностика и настройки =================
async function statusSnapshot() {
  const s = effectiveSettings();
  const installed = readInstalled();
  let enginePath = '';
  let engineState = 'missing';
  const engineLocal = s.engine.source === 'local' && Boolean(s.engine.localPath);
  try {
    enginePath = engineBinary();
    engineState = existsSync(enginePath) ? (engineLocal ? 'local' : 'ok') : 'missing (voice_setup)';
  } catch (e) { engineState = 'error: ' + e.message; }

  let modelState = 'missing (voice_setup)';
  let mp = { model: defaultModelPath(), tokens: defaultTokensPath() };
  try {
    mp = modelPaths();
    modelState = existsSync(mp.model) && existsSync(mp.tokens)
      ? (s.model.source === 'local' ? 'local' : 'ok')
      : 'missing';
  } catch (e) { modelState = 'error: ' + e.message; }

  let ffmpegPath = '';
  let ffmpegState = '';
  try {
    ffmpegPath = (await findFfmpeg()) || '';
    ffmpegState = ffmpegPath ? (s.ffmpeg.source === 'local' ? 'local' : 'ok') : 'will be downloaded on first recording';
  } catch (e) { ffmpegState = 'error: ' + e.message; }

  return {
    dataRoot: dataRoot(),
    settingsPath: settingsPath(),
    panel: 'New tab -> App plugins -> Voice',
    engine: engineState,
    model: modelState,
    ffmpeg: ffmpegState,
    paths: { engine: enginePath, model: mp.model, tokens: mp.tokens, ffmpeg: ffmpegPath },
    sources: { engine: s.engine, model: s.model, ffmpeg: s.ffmpeg },
    installed,
    builtin: { engine: SHERPA_VERSION, ffmpeg: FFMPEG_TAG, model: 'gigaam-v3' },
  };
}

// проверка предлагаемых настроек без сохранения
function validateSettings(patch) {
  const next = readSettings();
  const warnings = [];
  for (const key of ['engine', 'model', 'ffmpeg']) {
    const p = patch && patch[key];
    if (!p || typeof p !== 'object') continue;
    if (p.source != null) {
      if (!SOURCES.has(p.source)) return { error: `${key}.source: допустимо auto, local или version` };
      if (key === 'model' && p.source === 'version') return { error: 'model.source: для модели допустимо auto или local' };
      next[key].source = p.source;
    }
    for (const f of ['localPath', 'version', 'tokensPath']) {
      if (p[f] == null) continue;
      if (typeof p[f] !== 'string') return { error: `${key}.${f}: ожидается строка` };
      next[key][f] = p[f].trim();
    }
  }
  for (const key of ['engine', 'ffmpeg']) {
    if (next[key].version && !/^[A-Za-z0-9._:-]{1,64}$/.test(next[key].version)) {
      return { error: `${key}.version: недопустимые символы` };
    }
  }
  if (next.engine.source === 'local' && next.engine.localPath) {
    if (!existsSync(next.engine.localPath)) return { error: `engine.localPath: путь не существует — ${next.engine.localPath}` };
    try { resolveLocalEngine(next.engine.localPath); } catch (e) { return { error: `engine.localPath: ${e.message}` }; }
  }
  if (next.engine.source === 'local' && !next.engine.localPath) warnings.push('engine: выбран локальный источник, но путь пуст — будет использована установленная сборка');
  if (next.model.source === 'local' && next.model.localPath) {
    if (!existsSync(next.model.localPath)) return { error: `model.localPath: путь не существует — ${next.model.localPath}` };
    const st = statSync(next.model.localPath);
    if (!st.isDirectory() && !/\.onnx$/i.test(next.model.localPath)) return { error: 'model.localPath: ожидается .onnx файл или каталог с моделью' };
    if (next.model.tokensPath && !existsSync(next.model.tokensPath)) return { error: `model.tokensPath: путь не существует — ${next.model.tokensPath}` };
  }
  if (next.model.source === 'local' && !next.model.localPath) warnings.push('model: выбран локальный источник, но путь пуст — будет использована скачанная модель');
  if (next.ffmpeg.source === 'local' && next.ffmpeg.localPath) {
    if (!existsSync(next.ffmpeg.localPath)) return { error: `ffmpeg.localPath: путь не существует — ${next.ffmpeg.localPath}` };
    if (statSync(next.ffmpeg.localPath).isDirectory()) return { error: 'ffmpeg.localPath: нужен путь к ffmpeg.exe, а не к каталогу' };
  }
  if (next.ffmpeg.source === 'local' && !next.ffmpeg.localPath) warnings.push('ffmpeg: выбран локальный источник, но путь пуст — будет использован установленный');
  return { next, warnings };
}

const TOOLS = [
  {
    name: 'voice_setup',
    description: 'Install/repair zcode-voice: download the sherpa-onnx engine and the GigaAM v3 model (~224 MB, once), plus ffmpeg if missing. After setup the Voice panel is ready to record.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'voice_record_start',
    description: 'Start microphone recording in the plugin backend (ffmpeg dshow). Returns {started}. Stop with voice_record_stop. Voice panel service tool; do not call without a user request.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'voice_record',
    description: 'Record microphone speech and transcribe it (GigaAM v3, local; Russian-oriented model). Blocks until the phrase ends: stops automatically after 1.5 s of silence (max 180 s; errors if no speech within 8 s). Returns {text, seconds, wav}. Use for voice dictation on user request.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'voice_level',
    description: 'Current input level of the active recording (rms 0..~10000). Voice panel service tool for the level indicator.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'voice_record_stop',
    description: 'Stop the recording and transcribe it (GigaAM v3). Returns {text}. Voice panel service tool.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'voice_transcribe',
    description: 'Transcribe a ready PCM WAV file (16 kHz mono works best) locally (GigaAM v3). Returns the text.',
    inputSchema: { type: 'object', properties: { wav: { type: 'string', description: 'Path to a wav file' } }, required: ['wav'] },
  },
  {
    name: 'voice_log_ui',
    description: 'Service: append a ui-bridge probe result to the log (ui-probe.log).',
    inputSchema: { type: 'object', properties: { data: { type: 'string', description: 'Log line' } }, required: ['data'] },
  },
  {
    name: 'voice_status',
    description: 'zcode-voice diagnostics: engine, model, ffmpeg, resolved paths, active recording.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'voice_settings_get',
    description: 'Current settings (engine/model/ffmpeg sources, local paths, pinned versions), resolved paths and installed versions. Voice panel service tool.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'voice_settings_set',
    description: 'Save settings from the Voice panel. Accepts {engine:{source,localPath,version}, model:{source,localPath,tokensPath}, ffmpeg:{source,localPath,version}}; source = auto | local | version. Returns validation errors without saving.',
    inputSchema: {
      type: 'object',
      properties: {
        engine: { type: 'object', properties: { source: { type: 'string' }, localPath: { type: 'string' }, version: { type: 'string' } } },
        model: { type: 'object', properties: { source: { type: 'string' }, localPath: { type: 'string' }, tokensPath: { type: 'string' } } },
        ffmpeg: { type: 'object', properties: { source: { type: 'string' }, localPath: { type: 'string' }, version: { type: 'string' } } },
      },
    },
  },
  {
    name: 'voice_versions',
    description: 'List installable versions with their SHA-256: target=engine (sherpa-onnx) or target=ffmpeg (BtbN builds). Cached for 6 hours; refresh=true forces a reload. Voice panel service tool.',
    inputSchema: { type: 'object', properties: { target: { type: 'string' }, refresh: { type: 'boolean' } }, required: ['target'] },
  },
  {
    name: 'voice_install',
    description: 'Start installing target=engine|model|ffmpeg|all in the background (optional explicit version). Returns immediately; poll voice_install_status. Every download is verified against SHA-256.',
    inputSchema: { type: 'object', properties: { target: { type: 'string' }, version: { type: 'string' } }, required: ['target'] },
  },
  {
    name: 'voice_install_status',
    description: 'Progress of the background install: phase, bytes, total, pct, error, done. Voice panel service tool.',
    inputSchema: { type: 'object', properties: {} },
  },
];

const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));

async function callTool(name, args) {
  if (name === 'voice_setup') return setup();
  if (name === 'voice_record') return recordAuto();
  if (name === 'voice_level') {
    if (!rec || !rec.child) return { recording: false, rms: 0 };
    return { recording: true, rms: tailRms(rec.raw, 6400) };
  }
  if (name === 'voice_record_start') return recordStart();
  if (name === 'voice_record_stop') return stopRecording();
  if (name === 'voice_transcribe') return transcribeFile(args && args.wav);
  if (name === 'voice_log_ui') {
    try { writeFileSync(join(dataRoot(), 'ui-probe.log'), new Date().toISOString() + ' ' + (args && args.data) + '\n', { flag: 'a' }); } catch { }
    return { logged: true };
  }
  if (name === 'voice_status') return statusSnapshot();
  if (name === 'voice_settings_get') {
    const snap = await statusSnapshot();
    return { settings: readSettings(), effective: snap.sources, resolved: snap.paths, installed: snap.installed, builtin: snap.builtin, state: { engine: snap.engine, model: snap.model, ffmpeg: snap.ffmpeg }, settingsPath: snap.settingsPath };
  }
  if (name === 'voice_settings_set') {
    const v = validateSettings(args || {});
    if (v.error) return { ok: false, error: v.error };
    writeSettings(v.next);
    micDevice = null;
    const snap = await statusSnapshot();
    return { ok: true, warnings: v.warnings || [], settings: v.next, resolved: snap.paths, installed: snap.installed, state: { engine: snap.engine, model: snap.model, ffmpeg: snap.ffmpeg } };
  }
  if (name === 'voice_versions') {
    const target = String((args && args.target) || '').trim();
    const force = Boolean(args && args.refresh);
    if (target === 'engine') return { target, versions: await listEngineVersions(force) };
    if (target === 'ffmpeg') return { target, versions: await listFfmpegVersions(force) };
    throw new Error('target должен быть engine или ffmpeg');
  }
  if (name === 'voice_install') {
    const target = String((args && args.target) || '').trim();
    if (!['engine', 'model', 'ffmpeg', 'all'].includes(target)) throw new Error('target: engine | model | ffmpeg | all');
    return startJob(target, { version: (args && args.version) || '' });
  }
  if (name === 'voice_install_status') return jobSnapshot();
  throw new Error('unknown tool: ' + name);
}

// --- JSON-RPC over stdio (MCP, newline-delimited) ---
createInterface({ input: process.stdin, terminal: false }).on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize':
      reply(id, {
        protocolVersion: (params && params.protocolVersion) || '2025-06-18',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'zcode-voice', version: pluginVersion() },
      });
      break;
    case 'notifications/initialized':
    case 'notifications/cancelled':
      break;
    case 'resources/list':
      reply(id, { resources: [{
        uri: 'ui://voice/panel.html',
        name: 'Voice panel',
        mimeType: 'text/html;profile=mcp-app',
        _meta: { ui: { resourceUri: 'ui://voice/panel.html' } },
      }] });
      break;
    case 'resources/read': {
      const uri = (params && params.uri) || '';
      if (uri.endsWith('panel.html')) {
        reply(id, { contents: [{
          uri,
          mimeType: 'text/html;profile=mcp-app',
          text: readFileSync(PANEL_HTML, 'utf8'),
          _meta: { ui: { resourceUri: uri } },
        }] });
      } else replyErr(id, -32602, 'unknown resource: ' + uri);
      break;
    }
    case 'tools/list':
      reply(id, { tools: TOOLS });
      break;
    case 'tools/call': {
      const name = params && params.name;
      if (!TOOL_NAMES.has(name)) { replyErr(id, -32602, 'no such tool: ' + name); break; }
      const token = params && params._meta && params._meta.progressToken;
      if (token != null) notify('notifications/progress', { progressToken: token, progress: 0, total: 1, message: 'working…' });
      callTool(name, params && params.arguments)
        .then((r) => reply(id, { content: [{ type: 'text', text: JSON.stringify(r, null, 2) }], structuredContent: r }))
        .catch((e) => reply(id, { content: [{ type: 'text', text: 'Error: ' + e.message }], isError: true }));
      break;
    }
    case 'ping':
      if (id != null) reply(id, {});
      break;
    default:
      if (id != null) replyErr(id, -32601, 'method not supported: ' + method);
  }
});
process.on('disconnect', () => process.exit(0));

// фоновая проверка установки при старте (не блокирует MCP); не запускается,
// если выбраны локальные пути и всё уже на месте
(async () => {
  try {
    const s = effectiveSettings();
    const needEngine = s.engine.source !== 'local' && !existsSync(installedEnginePath());
    const mp = modelPaths();
    const needModel = !(existsSync(mp.model) && existsSync(mp.tokens));
    if (needEngine || needModel) await setup();
  } catch (e) {
    try { writeFileSync(join(dataRoot(), 'server.log'), new Date().toISOString() + ' setup: ' + e.message + '\n', { flag: 'a' }); } catch { }
  }
})();
