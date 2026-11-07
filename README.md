# zcode-voice

Voice input plugin for [ZCode](https://z.ai): a dictation panel and a `/voice` command. Speak in Russian → get text → send it straight to the chat.

Recognition is **fully local and offline** — the open SOTA model for Russian speech [GigaAM v3 CTC](https://github.com/salute-developers/GigaAM) (Sber, December 2025) via [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) on CPU. No GPU, no internet, no cloud APIs.

## Features

- 🎙 **Voice panel** (*New tab → App plugins → Voice*): `● Record` → live mic waveform + timer → colored progress (🔴 mic start / 🟡 recording / 🟢 transcription) → editable text → `⧉ Copy` / `⤴ To chat` / `✕ Clear`
- ⤴ **To chat** — sends the recognized text as your chat message in one click (the host asks for confirmation — by design)
- 💬 **`/voice` command** — hands-free dictation right in the chat: records, auto-stops after a pause, and the recognized text becomes your message
- 🤫 End of phrase detection: adaptive silence threshold (background calibration), auto-stop after 1.5 s of silence, 8 s no-speech timeout
- 🔒 Private: audio never leaves your machine
- 🪟 Windows (server-side recording via ffmpeg dshow)

## Install

1. Clone or download: `git clone https://github.com/machine202502/zcode-voice.git`
2. In ZCode: **Plugin Marketplace → Add → Add Plugin Marketplace** → point to the cloned folder (the one with `marketplace.json` at its root)
3. **Personal → zcode-voice → Install**
4. The first recording auto-downloads the engine + model (~224 MB, one time) into the user data directory. No Node/Python required — everything ships inside the plugin.

## Settings

Everything is configured in the panel itself: **Voice panel → ⚙ Settings**. There are three components — engine, model, ffmpeg — and each one can be:

| Source | What happens |
|---|---|
| **Auto** | the plugin downloads its built-in pinned build (verified by SHA-256) |
| **Local build** | you point to your own files; nothing is downloaded, the plugin only checks they work |
| **Specific version** | pick a version from the list → **Install**; the plugin resolves the asset and its SHA-256 from GitHub and downloads it |

| Component | Local path to give | Version list |
|---|---|---|
| Engine (`sherpa-onnx`) | `sherpa-onnx-offline.exe` or its folder | ✔ every release with `win-x64-shared-MD-Release` |
| Model (`GigaAM v3`) | `model.int8.onnx` or a folder with model + `tokens.txt` | — (single model) |
| `ffmpeg` | `ffmpeg.exe` (must support dshow) | ✔ every BtbN `win64-gpl` build |

Installs run in the background: the panel shows phase and `MB / MB (%)`. Every download is hashed while streaming and rejected on mismatch — a version is never "close enough". The list of versions is cached for 6 hours; `↻` refreshes it.

Settings live in `<data dir>/settings.json` (Windows: `%LOCALAPPDATA%\zcode-voice`). The panel has priority; the Advanced fields below are the fallback for headless setups.

**Settings → Plugin Management → Installed → zcode-voice → Advanced** (env vars for the plugin server):

| Field | Env |
|---|---|
| `engine_path` | `ZCODE_VOICE_ENGINE_PATH` |
| `model_path` | `ZCODE_VOICE_MODEL_PATH` |
| `ffmpeg_path` | `ZCODE_VOICE_FFMPEG_PATH` |

If you already have ffmpeg with dshow (e.g. `winget install Gyan.FFmpeg`), set `ffmpeg_path` or `PATH` — the plugin uses it and downloads nothing.

## Usage

| What | How |
|---|---|
| Dictate (panel) | Voice panel → `● Record` → speak → pause → edit → `⤴ To chat` or `⧉ Copy` |
| Dictate (chat) | Type `/voice` → speak → pause → the text is inserted as your message |
| Transcribe a WAV | Ask the agent (tool `voice_transcribe`) |
| Diagnostics | Ask the agent (tool `voice_status`) |

## How it works

- Recording: Windows — ffmpeg dshow (16 kHz mono WAV, streamed to disk per packet so short takes are never lost)
- End of phrase: adaptive threshold — the background level is calibrated during the first 1.5 s; speech must exceed it, then 1.5 s of silence finishes the take
- Recognition: `sherpa-onnx-offline`, GigaAM v3 int8, ~0.2× audio duration on CPU
- Minimal punctuation: a capital letter and a period (the model emits bare text)

## Privacy

Audio stays on your machine (`recordings/` inside the plugin data directory). Recognition is offline; only the recognized text goes to the model.

## Credits

- Reference architecture: [machine202502/dsh-voice-ext](https://github.com/machine202502/dsh-voice-ext) (GigaAM v3 CTC + sherpa-onnx, MIT)
- Model: [salute-developers/GigaAM](https://github.com/salute-developers/GigaAM), ONNX conversion [csukuangfj/sherpa-onnx-nemo-ctc-giga-am-v3-russian-2025-12-16](https://huggingface.co/csukuangfj/sherpa-onnx-nemo-ctc-giga-am-v3-russian-2025-12-16)
- Engine: [k2-fsa/sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (Apache-2.0)

## License

[MIT](./LICENSE) © 2026 machine202502.

Third-party components are downloaded at first run and keep their own licenses: sherpa-onnx (Apache-2.0), GigaAM v3 model (MIT), and the ffmpeg build — GPL-licensed binaries from [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds), fetched from a pinned release tag and verified against a SHA-256 hash. If you already have ffmpeg with dshow support on `PATH`, the plugin uses yours and downloads nothing.

---

## 🇷🇺 Русский

Голосовой ввод для ZCode: панель диктовки и команда `/voice`. Говоришь по-русски → получаешь текст → отправляешь прямо в чат.

Распознавание **полностью локальное и офлайн** — открытая SOTA-модель для русской речи [GigaAM v3 CTC](https://github.com/salute-developers/GigaAM) (Сбер, декабрь 2025) через [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) на CPU. Без GPU, без интернета, без облачных API.

**Возможности:** панель Voice с живой индикацией уровня и цветным прогрессом; кнопка «To chat» отправляет текст сообщением в чат; команда `/voice` — диктовка без рук прямо в чат с автостановкой по тишине; адаптивный порог шума; аудио не покидает машину.

**Установка:**
1. `git clone https://github.com/machine202502/zcode-voice.git`
2. ZCode → **Plugin Marketplace → Add → Add Plugin Marketplace** → указать каталог клона (где лежит `marketplace.json`)
3. **Personal → zcode-voice → Install**
4. Первая запись автоматически скачает движок и модель (~224 МБ, один раз)

**Как пользоваться:** панель — «Record» → говорите → пауза → правьте → «To chat» или «Copy»; либо `/voice` → говорите → пауза → текст сам встанет вашим сообщением; расшифровать WAV или продиагностировать — просто попросите агента (инструменты `voice_transcribe` и `voice_status`).

**Настройки — прямо в панели:** вкладка **⚙ Settings**. Для каждого компонента (движок sherpa-onnx, модель GigaAM v3, ffmpeg) можно выбрать:

- **Auto** — плагин скачивает свою закреплённую сборку с проверкой SHA-256;
- **Локальная сборка** — путь к своим файлам (`sherpa-onnx-offline.exe` или папке, `model.int8.onnx` или папке с моделью, `ffmpeg.exe`); ничего не скачивается, плагин только проверяет работоспособность;
- **Конкретная версия** — список версий с GitHub, кнопка **Install**: плагин сам находит нужный ассет и его SHA-256 и качает с прогрессом. Подмена хеша отменяет установку.

Настройки хранятся в `<каталог данных>\settings.json` (Windows: `%LOCALAPPDATA%\zcode-voice`) и имеют приоритет над полями в **Advanced** (`engine_path`, `model_path`, `ffmpeg_path`) — те оставлены для headless-сценариев.
