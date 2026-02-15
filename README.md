# llama-server-monitor

Simple web UI for `llama-server` router mode:

- View loaded vs unloaded models
- Load and unload models in memory
- Monitor host memory usage and available memory
- Queue Hugging Face GGUF downloads into `~/Models`

## Stack

- Node.js + Express
- Tailwind CSS
- Alpine.js (CDN)

## Quick start

```bash
pnpm install
cp .env.example .env
pnpm run build:css
pnpm run dev
```

Then open `http://localhost:8788`.

## Environment

- `PORT` (default: `8788`)
- `LLAMA_BASE_URL` (default: `http://127.0.0.1:8011`)

## Hugging Face downloader setup

The downloader uses Python Hugging Face tooling from the backend:

```bash
python3 -m pip install --upgrade huggingface_hub
```

If `python3 -m huggingface_hub.commands.huggingface_cli ...` is unavailable, the app also attempts the `hf` command as a fallback.

For gated/private repos, set a token before starting the app:

```bash
export HF_TOKEN=hf_xxx_your_token
```

Downloads are written under:

```bash
~/Models/<owner-repo>/
```

## API routes

- `GET /api/models` - list models and their current status
- `POST /api/models/load` - load a model (`{ "model": "model-id" }`)
- `POST /api/models/unload` - unload a model (`{ "model": "model-id" }`)
- `GET /api/memory` - host memory stats
- `GET /api/config` - active server config for UI display
- `POST /api/hf/downloads` - queue a Hugging Face download job (`{ "repoId": "owner/name", "mode": "folder" | "file", "folderPath"?: "IQ2_KS", "filePath"?: "Qwen3-Coder-Next-UD-Q4_K_XL.gguf", "revision"?: "main" }`)
- `GET /api/hf/downloads` - list recent download jobs
- `GET /api/hf/downloads/:jobId` - inspect one download job

## Notes

- The app expects llama router endpoints at `/models`, `/models/load`, and `/models/unload`.
- If `/models` fails, it attempts `/v1/models` for compatibility.
- Memory metrics are host RAM only in this version.
- Folder downloads use `--include "<folderPath>/*.gguf"` semantics.
- Single-file downloads use `--include "<filePath>"` semantics.

Examples matching common GGUF workflows:

```bash
# Folder quant download pattern
huggingface-cli download ubergarm/MiniMax-M2.5-GGUF --include "IQ2_KS/*.gguf" --local-dir ./

# Single-file download pattern
huggingface-cli download unsloth/Qwen3-Coder-Next-GGUF --include "Qwen3-Coder-Next-UD-Q4_K_XL.gguf" --local-dir ./
```
