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
// ================= каталог моделей =================
// Каждая модель описывает файлы (с SHA-256 и размером) и то, как собрать аргументы
// для sherpa-onnx-offline. Семейства: nemo-ctc | sense-voice | whisper | paraformer |
// transducer | telespeech | funasr-nano. Добавить новую ONNX-модель = добавить запись.
const HF = (repo) => `https://huggingface.co/${repo}/resolve/main`;
const WHISPER_LANGS = ['en', 'ru', 'zh', 'de', 'fr', 'es', 'it', 'pt', 'ja', 'ko', 'uk', 'tr', 'ar', 'hi', 'vi'];

const MODELS = [
  {
    id: 'gigaam-v3',
    name: 'GigaAM v3',
    family: 'nemo-ctc',
    languages: ['ru'],
    note: 'русский, максимальная точность',
    repo: HF('csukuangfj/sherpa-onnx-nemo-ctc-giga-am-v3-russian-2025-12-16'),
    files: [
      { name: 'model.int8.onnx', size: 224721476, sha256: 'f86ebfa0429ced91be6054fc344827e9c6c2572f3c318416cd974b06f66437ec' },
      { name: 'tokens.txt', size: 196, sha256: '17cc514451bcceac9c280068c71502f8448f99e9fb1456b8d0761651fd0392f2' },
    ],
    arg: (d) => [`--nemo-ctc-model=${join(d, 'model.int8.onnx')}`, `--tokens=${join(d, 'tokens.txt')}`],
  },
  {
    id: 'sense-voice-small',
    name: 'SenseVoice Small',
    family: 'sense-voice',
    languages: ['zh', 'en', 'ja', 'ko', 'yue'],
    note: 'китайский/английский/японский/корейский/кантонский, очень быстрая',
    repo: HF('csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09'),
    files: [
      { name: 'model.int8.onnx', size: 237115547, sha256: '12ca1a2ae7ecf3e0019ef2822307ee0b5cadc9196569e379b4c4026f8205276d' },
      { name: 'tokens.txt', size: 315894, sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc' },
    ],
    arg: (d, lang) => [
      `--sense-voice-model=${join(d, 'model.int8.onnx')}`,
      `--tokens=${join(d, 'tokens.txt')}`,
      `--sense-voice-language=${['zh', 'en', 'ja', 'ko', 'yue'].includes(lang) ? lang : 'auto'}`,
    ],
  },
  {
    id: 'whisper-tiny',
    name: 'Whisper tiny',
    family: 'whisper',
    languages: WHISPER_LANGS,
    multilingual: true,
    note: '99 языков, самая быстрая, точность ниже',
    repo: HF('csukuangfj/sherpa-onnx-whisper-tiny'),
    files: [
      { name: 'tiny-encoder.int8.onnx', size: 12937772, sha256: 'd24fb083ae3b1041fc24e97971d60e280c9342201fbb67b0ab428a8b4a51a434' },
      { name: 'tiny-decoder.int8.onnx', size: 89855401, sha256: 'd2fece8dd42771f1df975c6c0445770d0c292bf7547c2cae04a6c0cc57540925' },
      { name: 'tiny-tokens.txt', size: 816730, sha256: 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126' },
    ],
    arg: whisperArgs('tiny'),
  },
  {
    id: 'whisper-base',
    name: 'Whisper base',
    family: 'whisper',
    languages: WHISPER_LANGS,
    multilingual: true,
    note: '99 языков, баланс скорости и точности',
    repo: HF('csukuangfj/sherpa-onnx-whisper-base'),
    files: [
      { name: 'base-encoder.int8.onnx', size: 29120534, sha256: '0b8fb1304b6109976038efff5ace81720e00386f3ff6b54ee8c75291ca0a1e11' },
      { name: 'base-decoder.int8.onnx', size: 130672026, sha256: '9759d217388a01b3a4c7c15533201067b48ae819c4daafc8624e64b9409dc02d' },
      { name: 'base-tokens.txt', size: 816730, sha256: 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126' },
    ],
    arg: whisperArgs('base'),
  },
  {
    id: 'whisper-small',
    name: 'Whisper small',
    family: 'whisper',
    languages: WHISPER_LANGS,
    multilingual: true,
    note: '99 языков, заметно точнее',
    repo: HF('csukuangfj/sherpa-onnx-whisper-small'),
    files: [
      { name: 'small-encoder.int8.onnx', size: 112442483, sha256: '4cbe7b22fa9026b843b60a68640c747de05bafb1a11b57edc0e66c232d9f33a9' },
      { name: 'small-decoder.int8.onnx', size: 262226114, sha256: 'acad50b5c782696e91b55914cc5ab4f756f1532f76e22aa6fc615f39fb69a8ee' },
      { name: 'small-tokens.txt', size: 816730, sha256: 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126' },
    ],
    arg: whisperArgs('small'),
  },
  {
    id: 'paraformer-zh',
    name: 'Paraformer zh',
    family: 'paraformer',
    languages: ['zh', 'en'],
    note: 'китайский + английский, с пунктуацией',
    repo: HF('csukuangfj/sherpa-onnx-paraformer-zh-2023-09-14'),
    files: [
      { name: 'model.int8.onnx', size: 243371218, sha256: 'f36a0433bcf096bd6d6f11b80a3ac8bed110bdca632fe0d731df8d1a84475945' },
      { name: 'tokens.txt', size: 75756, sha256: '59aba8873a2ed1e122c25fee421e25f283b63290efbde85c1f01a853d83cb6e6' },
    ],
    arg: (d) => [`--paraformer=${join(d, 'model.int8.onnx')}`, `--tokens=${join(d, 'tokens.txt')}`],
  },
  {
    id: 'funasr-nano',
    name: 'FunASR-nano (Qwen3)',
    family: 'funasr-nano',
    languages: ['zh', 'en', 'ja', 'yue', 'ko'],
    note: 'на базе Qwen3-0.6B, самая точная, но медленнее',
    repo: HF('csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30'),
    files: [
      { name: 'encoder_adaptor.int8.onnx', size: 237792748, sha256: 'f36dea2e30fbc33b5db1d7a7265cc976c5e5586c77b042d5adb1ad27c72db422' },
      { name: 'llm.int8.onnx', size: 600356593, sha256: 'dfbf9aa3be41bccc257587f151e15c63fbe1b549f2b517f5ccd5bdce3bf4322a' },
      { name: 'embedding.int8.onnx', size: 155584380, sha256: '95e61cd0c9c3b9543339a4cf973c95c116815e745ccc1e0285cbd81f76d18644' },
      { name: 'Qwen3-0.6B/tokenizer.json', size: 11422654, sha256: 'aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4' },
      { name: 'Qwen3-0.6B/vocab.json', size: 2776833, sha256: 'ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910' },
      { name: 'Qwen3-0.6B/merges.txt', size: 1671853, sha256: '8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5' },
    ],
    arg: (d, lang) => [
      `--funasr-nano-encoder-adaptor=${join(d, 'encoder_adaptor.int8.onnx')}`,
      `--funasr-nano-llm=${join(d, 'llm.int8.onnx')}`,
      `--funasr-nano-embedding=${join(d, 'embedding.int8.onnx')}`,
      `--funasr-nano-tokenizer=${join(d, 'Qwen3-0.6B')}`,
      ...(lang ? [`--funasr-nano-language=${lang}`] : []),
    ],
  },
];

function whisperArgs(tag) {
  return (d, lang) => [
    `--whisper-encoder=${join(d, `${tag}-encoder.int8.onnx`)}`,
    `--whisper-decoder=${join(d, `${tag}-decoder.int8.onnx`)}`,
    `--tokens=${join(d, `${tag}-tokens.txt`)}`,
    ...(lang ? [`--whisper-language=${lang}`] : []),
    '--whisper-task=transcribe',
  ];
}

const DEFAULT_MODEL_ID = 'gigaam-v3';
const LOCAL_FAMILIES = [
  { id: 'auto', name: 'определить по файлам' },
  { id: 'nemo-ctc', name: 'NeMo CTC (GigaAM и др.)' },
  { id: 'sense-voice', name: 'SenseVoice' },
  { id: 'whisper', name: 'Whisper' },
  { id: 'paraformer', name: 'Paraformer' },
  { id: 'transducer', name: 'Transducer (encoder/decoder/joiner)' },
  { id: 'telespeech', name: 'TeleSpeech CTC' },
  { id: 'funasr-nano', name: 'FunASR-nano (Qwen3)' },
];

function modelById(id) { return MODELS.find((m) => m.id === id) || null; }
function modelSize(m) { return m.files.reduce((s, f) => s + (f.size || 0), 0); }
// ffmpeg: закреплённая сборка вместо плавающего `latest` (защита от подмены и
// невоспроизводимых установок). У BtbN старые autobuild-релизы удаляются, поэтому
// при 404 пин нужно обновить (или выбрать другую версию в настройках панели).
const FFMPEG_TAG = 'autobuild-2026-11-07-12-47';
const FFMPEG_ASSET = 'ffmpeg-N-128560-g967f0ffb10-win64-gpl.zip';
const FFMPEG_SHA = 'a0dfabeda2b42971e40f8deb9c47e006ba1cf68c31ff7827a542a2062c815da1';
const FFMPEG_URL = `https://github.com/BtbN/FFmpeg-Builds/releases/download/${FFMPEG_TAG}/${FFMPEG_ASSET}`;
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
const modelRoot = (id) => join(dataRoot(), 'models', id);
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

// иконка плагина как data URI: MCP-хост может показать её рядом с сервером
let iconCache;
function pluginIcon() {
  if (iconCache !== undefined) return iconCache;
  iconCache = null;
  for (const p of [join(ROOT, 'dist', 'ui', 'icon-128.png'), join(ROOT, 'icon.png')]) {
    try {
      // sizes в MCP — массив строк (Icon.sizes: string[]), не строка
      iconCache = { src: 'data:image/png;base64,' + readFileSync(p).toString('base64'), mimeType: 'image/png', sizes: ['128x128'] };
      break;
    } catch { }
  }
  return iconCache;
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
  model: { source: 'auto', preset: DEFAULT_MODEL_ID, language: '', localPath: '', tokensPath: '', family: 'auto' },
  ffmpeg: { source: 'auto', localPath: '', version: '' },
  // language — выбор пользователя (пусто = авто, следовать языку ZCode)
  // resolved  — фактический язык панели, его пишет панель при старте
  ui: { language: '', resolved: '' },
};
const UI_LANGS = new Set(['', 'ru', 'en', 'zh']);

// сообщения для интерфейса: язык берётся из настроек панели (settings.ui.language)
const L10N = {
  en: {
    modelNotInstalled: 'Model {name} is not installed — open Voice → Settings and press Install',
    localNoPath: 'no local model path set',
    localNoFile: 'model folder has no file: {name} ({dir})',
    localNoFamily: 'cannot detect the model type from the files — choose the type manually',
    engineNoPath: 'no local sherpa-onnx path set',
    engineNoExe: 'no {exe} in the folder: {path}',
    engineMissing: 'Local sherpa-onnx not found: {path}',
    fieldPathMissing: '{field}: path does not exist — {path}',
    fieldString: '{field}: expected a string',
    fieldSource: '{field}: must be auto, local or version',
    modelSourceVersion: 'model.source: the model accepts auto or local',
    unknownModel: 'model.preset: unknown model "{id}"',
    unknownFamily: 'model.family: unknown family',
    langCode: 'model.language: expected a language code (ru, en, zh, …)',
    langUnsupported: 'model.language: {name} does not support "{lang}" (available: {list})',
    uiLangBad: 'ui.language: ru, en, zh or empty',
    modelPathKind: 'model.localPath: expected a .onnx file or a model folder',
    ffmpegExe: 'ffmpeg.localPath: point to ffmpeg.exe, not a folder',
    ffmpegNoDshow: 'ffmpeg from settings does not support dshow: {path}',
    ffmpegMissing: 'ffmpeg not found at the configured path: {path}',
    jobBusy: 'an install is already running — wait for it to finish',
    ffmpegDownload: 'Could not download ffmpeg ({v}): {msg}. {hint}',
    ffmpegHint: 'Install ffmpeg manually (winget install Gyan.FFmpeg) or set the path to ffmpeg.exe in Settings.',
    engineNoExeArchive: 'sherpa-onnx-offline.exe was not found in the archive',
    ffmpegNoExeArchive: 'ffmpeg.exe was not found in the archive',
  },
  ru: {
    modelNotInstalled: 'Модель {name} не установлена — откройте Voice → Settings и нажмите Install',
    localNoPath: 'не указан путь к локальной модели',
    localNoFile: 'в папке модели нет файла: {name} ({dir})',
    localNoFamily: 'не удалось определить тип модели по файлам — выберите тип вручную',
    engineNoPath: 'не указан путь к локальной сборке sherpa-onnx',
    engineNoExe: 'в каталоге нет {exe}: {path}',
    engineMissing: 'Локальный sherpa-onnx не найден: {path}',
    fieldPathMissing: '{field}: путь не существует — {path}',
    fieldString: '{field}: ожидается строка',
    fieldSource: '{field}: допустимо auto, local или version',
    modelSourceVersion: 'model.source: для модели допустимо auto или local',
    unknownModel: 'model.preset: неизвестная модель «{id}»',
    unknownFamily: 'model.family: неизвестное семейство',
    langCode: 'model.language: ожидается код языка (ru, en, zh, …)',
    langUnsupported: 'model.language: модель {name} не поддерживает «{lang}» (доступно: {list})',
    uiLangBad: 'ui.language: допустимо ru, en, zh или пусто',
    modelPathKind: 'model.localPath: ожидается .onnx файл или каталог с моделью',
    ffmpegExe: 'ffmpeg.localPath: нужен путь к ffmpeg.exe, а не к каталогу',
    ffmpegNoDshow: 'ffmpeg из настроек не поддерживает dshow: {path}',
    ffmpegMissing: 'ffmpeg не найден по пути из настроек: {path}',
    jobBusy: 'установка уже идёт — дождитесь завершения',
    ffmpegDownload: 'Не удалось скачать ffmpeg ({v}): {msg}. {hint}',
    ffmpegHint: 'Установите ffmpeg вручную (winget install Gyan.FFmpeg) или укажите путь к ffmpeg.exe в настройках.',
    engineNoExeArchive: 'в архиве sherpa-onnx не нашлось sherpa-onnx-offline.exe',
    ffmpegNoExeArchive: 'в архиве ffmpeg не нашлось ffmpeg.exe',
  },
  zh: {
    modelNotInstalled: '模型 {name} 尚未安装 — 请打开 Voice → 设置 并点击“安装”',
    localNoPath: '未指定本地模型路径',
    localNoFile: '模型目录中缺少文件：{name}（{dir}）',
    localNoFamily: '无法根据文件判断模型类型 — 请手动选择类型',
    engineNoPath: '未指定本地 sherpa-onnx 路径',
    engineNoExe: '目录中没有 {exe}：{path}',
    engineMissing: '未找到本地 sherpa-onnx：{path}',
    fieldPathMissing: '{field}：路径不存在 — {path}',
    fieldString: '{field}：需要字符串',
    fieldSource: '{field}：只能是 auto、local 或 version',
    modelSourceVersion: 'model.source：模型只支持 auto 或 local',
    unknownModel: 'model.preset：未知模型“{id}”',
    unknownFamily: 'model.family：未知类型',
    langCode: 'model.language：需要语言代码（ru、en、zh……）',
    langUnsupported: 'model.language：模型 {name} 不支持“{lang}”（可用：{list}）',
    uiLangBad: 'ui.language：只能是 ru、en、zh 或留空',
    modelPathKind: 'model.localPath：需要 .onnx 文件或模型目录',
    ffmpegExe: 'ffmpeg.localPath：请指向 ffmpeg.exe，而不是目录',
    ffmpegNoDshow: '设置中的 ffmpeg 不支持 dshow：{path}',
    ffmpegMissing: '未在设置的路径找到 ffmpeg：{path}',
    jobBusy: '正在安装 — 请等待完成',
    ffmpegDownload: '无法下载 ffmpeg（{v}）：{msg}。{hint}',
    ffmpegHint: '请手动安装 ffmpeg（winget install Gyan.FFmpeg），或在设置中指定 ffmpeg.exe 的路径。',
    engineNoExeArchive: '压缩包中没有 sherpa-onnx-offline.exe',
    ffmpegNoExeArchive: '压缩包中没有 ffmpeg.exe',
  },
};

function tr(key, vars) {
  let lang = 'en';
  try {
    const ui = readSettings().ui;
    lang = ui.language || ui.resolved || 'en';
  } catch { }
  const table = L10N[lang] || L10N.en;
  let s = table[key] || L10N.en[key] || key;
  if (vars) for (const k of Object.keys(vars)) s = s.split('{' + k + '}').join(String(vars[k]));
  return s;
}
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
    for (const key of ['engine', 'model', 'ffmpeg', 'ui']) {
      if (raw && raw[key] && typeof raw[key] === 'object') Object.assign(s[key], raw[key]);
    }
  } catch { }
  if (typeof s.ui.language !== 'string') s.ui.language = '';
  if (!UI_LANGS.has(s.ui.language)) s.ui.language = '';
  if (typeof s.ui.resolved !== 'string') s.ui.resolved = '';
  if (!['ru', 'en', 'zh'].includes(s.ui.resolved)) s.ui.resolved = '';
  for (const key of ['engine', 'model', 'ffmpeg']) {
    if (!SOURCES.has(s[key].source)) s[key].source = 'auto';
    if (key === 'model' && s[key].source === 'version') s[key].source = 'auto';
    const fields = key === 'model'
      ? ['source', 'preset', 'language', 'localPath', 'tokensPath', 'family']
      : ['source', 'localPath', 'version'];
    for (const f of Object.keys(s[key])) if (!fields.includes(f)) delete s[key][f];
    for (const f of fields) {
      if (typeof s[key][f] !== 'string') s[key][f] = '';
      else s[key][f] = s[key][f].trim();
    }
  }
  if (!modelById(s.model.preset)) s.model.preset = DEFAULT_MODEL_ID;
  if (!LOCAL_FAMILIES.some((f) => f.id === s.model.family)) s.model.family = 'auto';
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
  if (!copied || !existsSync(installedEnginePath())) throw new Error(tr('engineNoExeArchive'));
  writeInstalled({ engine: { version: asset.version, sha256: asset.sha256, asset: asset.asset, installedAt: new Date().toISOString(), files: copied } });
  return { engine: 'ok', version: asset.version };
}

// файл считаем целым по размеру (быстро); хеш считаем только если размер не сошёлся
// или установку просят принудительно
function modelFileOk(dest, file, verifyHash) {
  try {
    if (statSync(dest).size !== file.size) return false;
  } catch { return false; }
  if (!verifyHash) return true;
  return createHash('sha256').update(readFileSync(dest)).digest('hex') === file.sha256;
}

async function ensureModelFiles(opts = {}) {
  const s = effectiveSettings().model;
  if (s.source === 'local' && s.localPath) {
    localModelArgs(s.localPath, s.family, s.language); // проверка, что файлы на месте
    return { model: 'local' };
  }
  const preset = modelById(s.preset) || modelById(DEFAULT_MODEL_ID);
  const dir = modelRoot(preset.id);
  mkdirSync(dir, { recursive: true });
  let downloaded = 0;
  for (const f of preset.files) {
    const dest = join(dir, f.name);
    if (!opts.force && modelFileOk(dest, f, false)) continue;
    const title = `скачивание ${preset.name} · ${f.name}`;
    phase(title);
    await downloadStream(`${preset.repo}/${f.name.split('/').map(encodeURIComponent).join('/')}`, dest, f.sha256, progressFn(title));
    downloaded++;
  }
  if (downloaded > 0 || opts.force) {
    writeInstalled({ model: { id: preset.id, name: preset.name, files: preset.files.length, installedAt: new Date().toISOString() } });
  }
  return { model: 'ok', preset: preset.id };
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
    throw new Error(tr('ffmpegDownload', { v: asset.version, msg: e.message, hint: tr('ffmpegHint') }));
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
  if (!exe) throw new Error(tr('ffmpegNoExeArchive'));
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
  if (target === 'model' || target === 'all') Object.assign(out, await ensureModelFiles({ force }));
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
  if (job && !job.done) throw new Error(tr('jobBusy'));
  const j = {
    target, version: (opts && opts.version) || '',
    phase: 'подготовка', pct: 0, bytes: 0, total: 0,
    error: '', done: false, startedAt: Date.now(), finishedAt: 0,
  };
  job = j;
  // перекачиваем только по явному запросу версии движка/ffmpeg; модель качается,
  // только если её файлов нет (иначе Install перекачивал бы 200+ МБ зря)
  const force = target === 'engine' || target === 'ffmpeg';
  installTarget(target, { ...(opts || {}), force }, j)
    .then((r) => { j.result = r; j.done = true; j.pct = 100; j.phase = 'готово'; j.finishedAt = Date.now(); })
    .catch((e) => { j.error = e.message; j.done = true; j.phase = 'ошибка'; j.finishedAt = Date.now(); });
  return { started: true, target, version: j.version };
}

// ================= разрешение путей =================
function resolveLocalEngine(p) {
  if (!p) throw new Error(tr('engineNoPath'));
  const st = statSync(p);
  if (st.isDirectory()) {
    const name = IS_WIN ? 'sherpa-onnx-offline.exe' : 'sherpa-onnx-offline';
    const exe = join(p, name);
    if (!existsSync(exe)) throw new Error(tr('engineNoExe', { exe: name, path: p }));
    return exe;
  }
  return p;
}

function engineBinary() {
  const s = effectiveSettings().engine;
  if (s.source === 'local' && s.localPath) return resolveLocalEngine(s.localPath);
  return installedEnginePath();
}

// --- локальная модель: определяем семейство и собираем аргументы ---
function detectFamily(files) {
  const has = (re) => files.some((f) => re.test(f));
  if (has(/joiner[^\\/]*\.onnx$/i)) return 'transducer';
  if (has(/encoder[^\\/]*\.onnx$/i) && has(/decoder[^\\/]*\.onnx$/i)) return 'whisper';
  if (has(/encoder_adaptor[^\\/]*\.onnx$/i) && has(/llm[^\\/]*\.onnx$/i)) return 'funasr-nano';
  return '';
}

function localModelArgs(p, family, lang) {
  if (!p) throw new Error(tr('localNoPath'));
  const st = statSync(p);
  const dir = st.isDirectory() ? p : dirname(p);
  const files = readdirSync(dir).filter((f) => /\.(onnx|txt)$/i.test(f));
  const find = (re) => files.find((f) => re.test(f)) || '';
  const tok = find(/tokens\.txt$/i);
  const single = () => {
    const cand = files.filter((f) => /\.onnx$/i.test(f) && !/(encoder|decoder|joiner|embedding|adaptor|llm)/i.test(f));
    return (cand.find((f) => /int8/i.test(f)) || cand[0] || '');
  };
  const fam = family && family !== 'auto' ? family : detectFamily(files);
  const P = (f) => join(dir, f);
  const need = (name, val) => { if (!val) throw new Error(tr('localNoFile', { name, dir })); return P(val); };

  switch (fam) {
    case 'whisper':
      return [
        `--whisper-encoder=${need('*encoder*.onnx', find(/encoder[^\\/]*\.onnx$/i))}`,
        `--whisper-decoder=${need('*decoder*.onnx', find(/decoder[^\\/]*\.onnx$/i))}`,
        ...(tok ? [`--tokens=${P(tok)}`] : []),
        ...(lang ? [`--whisper-language=${lang}`] : []),
        '--whisper-task=transcribe',
      ];
    case 'transducer':
      return [
        `--encoder=${need('*encoder*.onnx', find(/encoder[^\\/]*\.onnx$/i))}`,
        `--decoder=${need('*decoder*.onnx', find(/decoder[^\\/]*\.onnx$/i))}`,
        `--joiner=${need('*joiner*.onnx', find(/joiner[^\\/]*\.onnx$/i))}`,
        `--tokens=${need('tokens.txt', tok)}`,
      ];
    case 'sense-voice':
      return [
        `--sense-voice-model=${need('*.onnx', single())}`,
        `--tokens=${need('tokens.txt', tok)}`,
        `--sense-voice-language=${['zh', 'en', 'ja', 'ko', 'yue'].includes(lang) ? lang : 'auto'}`,
      ];
    case 'paraformer':
      return [`--paraformer=${need('*.onnx', single())}`, `--tokens=${need('tokens.txt', tok)}`];
    case 'telespeech':
      return [`--telespeech-ctc=${need('*.onnx', single())}`, `--tokens=${need('tokens.txt', tok)}`];
    case 'funasr-nano':
      return [
        `--funasr-nano-encoder-adaptor=${need('*encoder_adaptor*.onnx', find(/encoder_adaptor[^\\/]*\.onnx$/i))}`,
        `--funasr-nano-llm=${need('*llm*.onnx', find(/^llm[^\\/]*\.onnx$/i))}`,
        `--funasr-nano-embedding=${need('*embedding*.onnx', find(/embedding[^\\/]*\.onnx$/i))}`,
        `--funasr-nano-tokenizer=${dir}`,
        ...(lang ? [`--funasr-nano-language=${lang}`] : []),
      ];
    case 'nemo-ctc':
      return [`--nemo-ctc-model=${need('*.onnx', single())}`, `--tokens=${need('tokens.txt', tok)}`];
    default:
      throw new Error(tr('localNoFamily'));
  }
}

// аргументы sherpa-onnx для выбранной модели (пресет или локальная папка)
function modelArgs() {
  const s = effectiveSettings().model;
  if (s.source === 'local' && s.localPath) return localModelArgs(s.localPath, s.family, s.language);
  const preset = modelById(s.preset) || modelById(DEFAULT_MODEL_ID);
  const dir = modelRoot(preset.id);
  const missing = preset.files.filter((f) => !existsSync(join(dir, f.name)));
  if (missing.length) throw new Error(tr('modelNotInstalled', { name: preset.name }));
  return preset.arg(dir, s.language || '');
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
  // CJK: заглавных букв нет, точка — «。»
  if (/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff]/.test(clean)) {
    return /[。！？…!?]$/.test(clean) ? clean : clean + '。';
  }
  // некоторые модели (SenseVoice) отдают английский КАПСОМ — приводим к обычному виду
  let base = clean;
  if (clean.length > 12 && clean === clean.toUpperCase() && /[A-Z]{3,}/.test(clean)) {
    base = clean.toLowerCase();
  }
  let t = base.charAt(0).toUpperCase() + base.slice(1);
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
  const args = modelArgs();
  const input = safeInputPath(wav);
  try {
    const { out } = await spawnRun(engine, [...args, '--num-threads=2', input.path]);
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
    if (!existsSync(s.localPath)) throw new Error(tr('ffmpegMissing', { path: s.localPath }));
    if (await hasDshow(s.localPath)) return s.localPath;
    throw new Error(tr('ffmpegNoDshow', { path: s.localPath }));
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
  // модель проверяем ДО записи: иначе пользователь наговорит минуту и получит ошибку
  modelArgs();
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
  const preset = modelById(s.model.preset) || modelById(DEFAULT_MODEL_ID);
  let modelInfo = {
    preset: preset.id,
    name: preset.name,
    languages: preset.languages,
    family: preset.family,
    language: s.model.language || 'auto',
    dir: modelRoot(preset.id),
  };
  try {
    if (s.model.source === 'local' && s.model.localPath) {
      modelArgs(); // проверяет, что файлы на месте и семейство определяется
      modelInfo = { ...modelInfo, preset: 'local', name: '', languages: [], family: s.model.family, dir: s.model.localPath };
      modelState = 'local';
    } else {
      const missing = preset.files.filter((f) => !existsSync(join(modelRoot(preset.id), f.name)));
      modelState = missing.length ? 'missing' : 'ok';
      modelInfo.missing = missing.length;
    }
  } catch (e) { modelState = 'error: ' + e.message; }

  let ffmpegPath = '';
  let ffmpegState = '';
  try {
    ffmpegPath = (await findFfmpeg()) || '';
    ffmpegState = ffmpegPath ? (s.ffmpeg.source === 'local' ? 'local' : 'ok') : 'will be downloaded on first recording';
  } catch (e) { ffmpegState = 'error: ' + e.message; }

  return {
    version: pluginVersion(),
    dataRoot: dataRoot(),
    settingsPath: settingsPath(),
    panel: 'New tab -> App plugins -> Voice',
    engine: engineState,
    model: modelState,
    ffmpeg: ffmpegState,
    modelInfo,
    paths: { engine: enginePath, model: modelInfo.dir, ffmpeg: ffmpegPath },
    sources: { engine: s.engine, model: s.model, ffmpeg: s.ffmpeg },
    installed,
    builtin: { engine: SHERPA_VERSION, ffmpeg: FFMPEG_TAG, model: DEFAULT_MODEL_ID },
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
      if (!SOURCES.has(p.source)) return { error: tr('fieldSource', { field: `${key}.source` }) };
      if (key === 'model' && p.source === 'version') return { error: tr('modelSourceVersion') };
      next[key].source = p.source;
    }
    for (const f of ['localPath', 'version', 'tokensPath', 'preset', 'language', 'family']) {
      if (p[f] == null) continue;
      if (typeof p[f] !== 'string') return { error: tr('fieldString', { field: `${key}.${f}` }) };
      next[key][f] = p[f].trim();
    }
  }
  if (patch && patch.ui && typeof patch.ui === 'object') {
    if (typeof patch.ui.language === 'string') {
      const lang = patch.ui.language.trim();
      if (!UI_LANGS.has(lang)) return { error: tr('uiLangBad') };
      next.ui.language = lang;
    }
    if (typeof patch.ui.resolved === 'string') {
      const r = patch.ui.resolved.trim();
      next.ui.resolved = ['ru', 'en', 'zh'].includes(r) ? r : '';
    }
  }
  if (!modelById(next.model.preset)) return { error: tr('unknownModel', { id: next.model.preset }) };
  if (!LOCAL_FAMILIES.some((f) => f.id === next.model.family)) return { error: tr('unknownFamily') };
  if (next.model.language === 'auto') next.model.language = ''; // «auto» = определять по модели
  if (next.model.language && !/^[a-z]{2,3}$/.test(next.model.language)) return { error: tr('langCode') };
  if (next.model.language && next.model.preset && !String(next.model.preset).startsWith('local')) {
    const preset = modelById(next.model.preset);
    if (preset && !preset.languages.includes(next.model.language)) {
      return { error: tr('langUnsupported', { name: preset.name, lang: next.model.language, list: preset.languages.join(', ') }) };
    }
  }
  for (const key of ['engine', 'ffmpeg']) {
    if (next[key].version && !/^[A-Za-z0-9._:-]{1,64}$/.test(next[key].version)) {
      return { error: tr('fieldString', { field: `${key}.version` }) };
    }
  }
  if (next.engine.source === 'local' && next.engine.localPath) {
    if (!existsSync(next.engine.localPath)) return { error: tr('fieldPathMissing', { field: 'engine.localPath', path: next.engine.localPath }) };
    try { resolveLocalEngine(next.engine.localPath); } catch (e) { return { error: `engine.localPath: ${e.message}` }; }
  }
  if (next.engine.source === 'local' && !next.engine.localPath) warnings.push('engine: выбран локальный источник, но путь пуст — будет использована установленная сборка');
  if (next.model.source === 'local' && next.model.localPath) {
    if (!existsSync(next.model.localPath)) return { error: tr('fieldPathMissing', { field: 'model.localPath', path: next.model.localPath }) };
    const st = statSync(next.model.localPath);
    if (!st.isDirectory() && !/\.onnx$/i.test(next.model.localPath)) return { error: tr('modelPathKind') };
    if (next.model.tokensPath && !existsSync(next.model.tokensPath)) return { error: tr('fieldPathMissing', { field: 'model.tokensPath', path: next.model.tokensPath }) };
    try { localModelArgs(next.model.localPath, next.model.family, next.model.language); }
    catch (e) { return { error: `model.localPath: ${e.message}` }; }
  }
  if (next.model.source === 'local' && !next.model.localPath) warnings.push('model: выбран локальный источник, но путь пуст — будет использована скачанная модель');
  if (next.ffmpeg.source === 'local' && next.ffmpeg.localPath) {
    if (!existsSync(next.ffmpeg.localPath)) return { error: tr('fieldPathMissing', { field: 'ffmpeg.localPath', path: next.ffmpeg.localPath }) };
    if (statSync(next.ffmpeg.localPath).isDirectory()) return { error: tr('ffmpegExe') };
  }
  if (next.ffmpeg.source === 'local' && !next.ffmpeg.localPath) warnings.push('ffmpeg: выбран локальный источник, но путь пуст — будет использован установленный');
  return { next, warnings };
}

const TOOLS = [
  {
    name: 'voice_setup',
    description: 'Install/repair zcode-voice: download the sherpa-onnx engine and the selected ASR model (default GigaAM v3, ~224 MB, once), plus ffmpeg if missing. After setup the Voice panel is ready to record.',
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
    description: 'Save settings from the Voice panel. Accepts {engine:{source,localPath,version}, model:{source,preset,language,localPath,tokensPath,family}, ffmpeg:{source,localPath,version}}; source = auto | local (| version for engine/ffmpeg). model.preset is a model id from voice_models. Returns validation errors without saving.',
    inputSchema: {
      type: 'object',
      properties: {
        engine: { type: 'object', properties: { source: { type: 'string' }, localPath: { type: 'string' }, version: { type: 'string' } } },
        model: { type: 'object', properties: { source: { type: 'string' }, preset: { type: 'string' }, language: { type: 'string' }, localPath: { type: 'string' }, tokensPath: { type: 'string' }, family: { type: 'string' } } },
        ffmpeg: { type: 'object', properties: { source: { type: 'string' }, localPath: { type: 'string' }, version: { type: 'string' } } },
      },
    },
  },
  {
    name: 'voice_models',
    description: 'List built-in ASR models (id, name, languages, family, size, note) and supported local families. Voice panel service tool.',
    inputSchema: { type: 'object', properties: {} },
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
  if (name === 'voice_models') {
    return {
      models: MODELS.map((m) => ({
        id: m.id,
        name: m.name,
        family: m.family,
        languages: m.languages,
        multilingual: Boolean(m.multilingual),
        note: m.note,
        size: modelSize(m),
      })),
      families: LOCAL_FAMILIES,
      defaultId: DEFAULT_MODEL_ID,
    };
  }
  if (name === 'voice_settings_get') {
    const snap = await statusSnapshot();
    return { version: snap.version, settings: readSettings(), effective: snap.sources, resolved: snap.paths, installed: snap.installed, builtin: snap.builtin, modelInfo: snap.modelInfo, state: { engine: snap.engine, model: snap.model, ffmpeg: snap.ffmpeg }, settingsPath: snap.settingsPath };
  }
  if (name === 'voice_settings_set') {
    const v = validateSettings(args || {});
    if (v.error) return { ok: false, error: v.error };
    writeSettings(v.next);
    micDevice = null;
    const snap = await statusSnapshot();
    return { ok: true, warnings: v.warnings || [], version: snap.version, settings: v.next, resolved: snap.paths, installed: snap.installed, modelInfo: snap.modelInfo, state: { engine: snap.engine, model: snap.model, ffmpeg: snap.ffmpeg } };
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
        serverInfo: {
          name: 'zcode-voice',
          version: pluginVersion(),
          ...(pluginIcon() ? { icons: [pluginIcon()] } : {}),
        },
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
    // на старте молча доставляем только движок (~20 МБ). Модель (99–960 МБ) —
    // только по явной команде Install/voice_setup, чтобы не качать в фоне без спроса
    const s = effectiveSettings();
    const needEngine = s.engine.source !== 'local' && !existsSync(installedEnginePath());
    if (needEngine) await setup();
  } catch (e) {
    try { writeFileSync(join(dataRoot(), 'server.log'), new Date().toISOString() + ' setup: ' + e.message + '\n', { flag: 'a' }); } catch { }
  }
})();
