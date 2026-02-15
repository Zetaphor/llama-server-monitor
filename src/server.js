const express = require("express");
const dotenv = require("dotenv");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

dotenv.config();

const app = express();
const port = Number(process.env.PORT || 8788);
const llamaBaseUrl = process.env.LLAMA_BASE_URL || "http://127.0.0.1:8011";
const REQUEST_TIMEOUT_MS = 10_000;

app.use(express.json());
app.use(express.static(path.join(__dirname, "..", "public")));

function bytesToGiB(bytes) {
  return Number((bytes / (1024 ** 3)).toFixed(2));
}

async function getMemAvailableBytes() {
  try {
    const memInfo = await fs.readFile("/proc/meminfo", "utf8");
    const line = memInfo.split("\n").find((entry) => entry.startsWith("MemAvailable:"));
    if (!line) return null;
    const match = line.match(/MemAvailable:\s+(\d+)\s+kB/i);
    if (!match) return null;
    return Number(match[1]) * 1024;
  } catch {
    return null;
  }
}

async function fetchJson(url, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const text = await response.text();
    const body = text ? JSON.parse(text) : {};

    if (!response.ok) {
      const error = new Error(`Router request failed (${response.status})`);
      error.status = response.status;
      error.body = body;
      throw error;
    }

    return body;
  } finally {
    clearTimeout(timeout);
  }
}

function normalizeModels(payload) {
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [];

  return list.map((item) => {
    if (typeof item === "string") {
      return { id: item, status: "unknown" };
    }

    const id = item.id || item.model || item.name || "unknown-model";
    const rawStatus =
      typeof item.status === "string"
        ? item.status
        : typeof item.status?.value === "string"
          ? item.status.value
          : null;

    const status = rawStatus || (item.loaded === true ? "loaded" : item.loaded === false ? "unloaded" : "unknown");

    return {
      id,
      status,
      loaded: status === "loaded"
    };
  });
}

async function getModelsFromRouter() {
  try {
    const payload = await fetchJson(`${llamaBaseUrl}/models`);
    return normalizeModels(payload);
  } catch {
    const payload = await fetchJson(`${llamaBaseUrl}/v1/models`);
    return normalizeModels(payload);
  }
}

app.get("/api/models", async (_req, res) => {
  try {
    const models = await getModelsFromRouter();
    res.json({ models });
  } catch (error) {
    res.status(error.status || 502).json({
      error: "Failed to fetch models from llama router",
      details: error.body || error.message
    });
  }
});

app.post("/api/models/load", async (req, res) => {
  const { model } = req.body || {};
  if (!model) {
    return res.status(400).json({ error: "Missing required field: model" });
  }

  try {
    const result = await fetchJson(`${llamaBaseUrl}/models/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model })
    });
    return res.json(result);
  } catch (error) {
    return res.status(error.status || 502).json({
      error: "Failed to load model",
      details: error.body || error.message
    });
  }
});

app.post("/api/models/unload", async (req, res) => {
  const { model } = req.body || {};
  if (!model) {
    return res.status(400).json({ error: "Missing required field: model" });
  }

  try {
    const result = await fetchJson(`${llamaBaseUrl}/models/unload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model })
    });
    return res.json(result);
  } catch (error) {
    return res.status(error.status || 502).json({
      error: "Failed to unload model",
      details: error.body || error.message
    });
  }
});

app.get("/api/memory", async (_req, res) => {
  try {
    const totalBytes = os.totalmem();
    const freeBytes = os.freemem();
    const availableBytes = (await getMemAvailableBytes()) ?? freeBytes;
    const usedBytes = totalBytes - freeBytes;
    const usagePercent = Number(((usedBytes / totalBytes) * 100).toFixed(1));

    res.json({
      totalBytes,
      freeBytes,
      availableBytes,
      usedBytes,
      usagePercent,
      totalGiB: bytesToGiB(totalBytes),
      freeGiB: bytesToGiB(freeBytes),
      availableGiB: bytesToGiB(availableBytes),
      usedGiB: bytesToGiB(usedBytes)
    });
  } catch (error) {
    res.status(500).json({
      error: "Failed to collect memory stats",
      details: error.message
    });
  }
});

app.get("/api/config", (_req, res) => {
  res.json({ llamaBaseUrl });
});

app.listen(port, () => {
  // eslint-disable-next-line no-console
  console.log(`llama-server-monitor listening on http://localhost:${port}`);
});
