# llama-server-monitor

Simple web UI for `llama-server` router mode:

- View loaded vs unloaded models
- Load and unload models in memory
- Monitor host memory usage and available memory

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

## API routes

- `GET /api/models` - list models and their current status
- `POST /api/models/load` - load a model (`{ "model": "model-id" }`)
- `POST /api/models/unload` - unload a model (`{ "model": "model-id" }`)
- `GET /api/memory` - host memory stats
- `GET /api/config` - active server config for UI display

## Notes

- The app expects llama router endpoints at `/models`, `/models/load`, and `/models/unload`.
- If `/models` fails, it attempts `/v1/models` for compatibility.
- Memory metrics are host RAM only in this version.
