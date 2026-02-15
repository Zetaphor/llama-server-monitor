const express = require("express");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const dotenv = require("dotenv");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

dotenv.config();

const app = express();
const port = Number(process.env.PORT || 8788);
const llamaBaseUrl = process.env.LLAMA_BASE_URL || "http://127.0.0.1:8011";
const REQUEST_TIMEOUT_MS = 10_000;
const HF_JOB_LIMIT = 100;
const modelsRootDir = path.join(os.homedir(), "Models");
const MODEL_SIZE_CACHE_TTL_MS = 30_000;
const LOG_STREAM_KEEPALIVE_MS = 15_000;
const ROUTER_SERVICE_NAME = "llama-cpp-router.service";

const downloadJobs = new Map();
const modelSizeCache = new Map();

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

function getArgValue(args, flag) {
  if (!Array.isArray(args)) return "";
  const index = args.indexOf(flag);
  if (index < 0) return "";
  const value = args[index + 1];
  return typeof value === "string" ? value : "";
}

function isShardedModelFile(filePath) {
  return /-\d{5}-of-\d{5}\.gguf$/i.test(path.basename(filePath));
}

async function getDirectorySizeBytes(targetDir) {
  let total = 0;
  const entries = await fs.readdir(targetDir, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      total += await getDirectorySizeBytes(entryPath);
      continue;
    }
    if (entry.isFile()) {
      const stat = await fs.stat(entryPath);
      total += stat.size;
    }
  }
  return total;
}

async function getDiskSizeBytesForModelPath(modelPath) {
  if (!modelPath) return null;

  try {
    const stat = await fs.stat(modelPath);
    let sizeTargetPath = modelPath;
    let sizeTargetType = stat.isDirectory() ? "dir" : "file";

    if (stat.isFile() && isShardedModelFile(modelPath)) {
      sizeTargetPath = path.dirname(modelPath);
      sizeTargetType = "dir";
    }

    const cached = modelSizeCache.get(sizeTargetPath);
    const now = Date.now();
    if (cached && now - cached.updatedAt < MODEL_SIZE_CACHE_TTL_MS) {
      return cached.bytes;
    }

    const bytes = sizeTargetType === "dir"
      ? await getDirectorySizeBytes(sizeTargetPath)
      : stat.size;

    modelSizeCache.set(sizeTargetPath, { bytes, updatedAt: now });
    return bytes;
  } catch {
    return null;
  }
}

async function normalizeModels(payload) {
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [];

  return Promise.all(list.map(async (item) => {
    if (typeof item === "string") {
      return { id: item, status: "unknown", diskBytes: null };
    }

    const id = item.id || item.model || item.name || "unknown-model";
    const rawStatus =
      typeof item.status === "string"
        ? item.status
        : typeof item.status?.value === "string"
          ? item.status.value
          : null;

    const status = rawStatus || (item.loaded === true ? "loaded" : item.loaded === false ? "unloaded" : "unknown");
    const modelPath = getArgValue(item.status?.args, "--model");
    const diskBytes = await getDiskSizeBytesForModelPath(modelPath);

    return {
      id,
      status,
      loaded: status === "loaded",
      modelPath: modelPath || null,
      diskBytes
    };
  }));
}

function createApiError(message, status, details) {
  const error = new Error(message);
  error.status = status;
  if (details !== undefined) {
    error.details = details;
  }
  return error;
}

function isValidSystemdServiceName(serviceName) {
  return typeof serviceName === "string" && /^[A-Za-z0-9_.@-]+\.service$/.test(serviceName);
}

function isValidRepoId(repoId) {
  return /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repoId);
}

function isValidRelativeFilePath(filePath) {
  if (typeof filePath !== "string") return false;
  const trimmed = filePath.trim();
  if (!trimmed) return false;
  if (trimmed.includes("\0")) return false;
  if (path.isAbsolute(trimmed)) return false;
  if (trimmed.startsWith("~")) return false;
  if (trimmed.includes("\\")) return false;

  const parts = trimmed.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return false;
  return true;
}

function isValidRelativeFolderPath(folderPath) {
  if (!isValidRelativeFilePath(folderPath)) return false;
  const trimmed = folderPath.trim();
  if (trimmed.includes("*") || trimmed.includes("?")) return false;
  return true;
}

function sanitizeRepoSlug(repoId) {
  return repoId.replace(/[^A-Za-z0-9._-]+/g, "-");
}

function getJobDestPath(repoId, filePath) {
  const repoDir = path.join(modelsRootDir, sanitizeRepoSlug(repoId));
  if (!filePath) return repoDir;
  return path.join(repoDir, filePath);
}

function trimJobsIfNeeded() {
  while (downloadJobs.size > HF_JOB_LIMIT) {
    const oldestJobId = downloadJobs.keys().next().value;
    if (!oldestJobId) break;
    downloadJobs.delete(oldestJobId);
  }
}

function createDownloadJob({ repoId, mode, filePath, folderPath, revision }) {
  const now = Date.now();
  const id = randomUUID();
  const normalizedFilePath = mode === "file" ? filePath.trim() : "";
  const normalizedFolderPath = mode === "folder" ? folderPath.trim() : "";
  const includePattern = mode === "file" ? normalizedFilePath : `${normalizedFolderPath}/*.gguf`;
  const normalizedRevision = revision?.trim() || "main";
  const job = {
    id,
    repoId,
    mode,
    filePath: normalizedFilePath,
    folderPath: normalizedFolderPath,
    includePattern,
    revision: normalizedRevision,
    status: "queued",
    createdAt: now,
    startedAt: null,
    finishedAt: null,
    error: "",
    progressText: "Queued",
    destPath: getJobDestPath(repoId, mode === "file" ? normalizedFilePath : normalizedFolderPath)
  };
  downloadJobs.set(id, job);
  trimJobsIfNeeded();
  return job;
}

function serializeJob(job) {
  return {
    id: job.id,
    repoId: job.repoId,
    mode: job.mode,
    filePath: job.filePath,
    folderPath: job.folderPath,
    includePattern: job.includePattern,
    revision: job.revision,
    status: job.status,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    error: job.error,
    progressText: job.progressText,
    destPath: job.destPath
  };
}

function readLines(stream, onLine) {
  let buffer = "";
  stream.on("data", (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || "";
    for (const line of lines) {
      onLine(line);
    }
  });
  stream.on("end", () => {
    if (buffer) {
      onLine(buffer);
    }
  });
}

function runProcess(command, args, onProgress) {
  return new Promise((resolve, reject) => {
    let stderrText = "";
    const child = spawn(command, args, {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"]
    });

    child.on("error", (error) => {
      reject(error);
    });

    if (child.stdout) {
      readLines(child.stdout, (line) => {
        const text = line.trim();
        if (!text) return;
        onProgress(text);
      });
    }
    if (child.stderr) {
      readLines(child.stderr, (line) => {
        const text = line.trim();
        if (!text) return;
        stderrText = `${stderrText}\n${text}`.trim();
        onProgress(text);
      });
    }

    child.on("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      const error = new Error(stderrText || `Command failed with exit code ${code}`);
      error.exitCode = code;
      error.stderr = stderrText;
      reject(error);
    });
  });
}

function buildHfDownloadArgs(job) {
  const args = [
    "download",
    job.repoId,
    "--include",
    job.includePattern,
    "--repo-type",
    "model",
    "--revision",
    job.revision,
    "--local-dir",
    path.join(modelsRootDir, sanitizeRepoSlug(job.repoId))
  ];
  return args;
}

function isMissingPythonHfCli(error) {
  if (!error) return false;
  if (error.code === "ENOENT") return true;
  const message = `${error.message || ""}\n${error.stderr || ""}`;
  return /No module named ['"]?huggingface_hub(?:[.'"]|$)/i.test(message);
}

async function commandExists(commandPath) {
  try {
    await fs.access(commandPath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function getPythonCandidates() {
  const configured = process.env.HF_PYTHON;
  const venvPython = path.join(modelsRootDir, ".venv", "bin", "python3");
  const candidates = [configured, venvPython, "python3"].filter(Boolean);
  const unique = [];
  for (const candidate of candidates) {
    if (!unique.includes(candidate)) unique.push(candidate);
  }
  return unique;
}

async function getHfCliCandidates() {
  const configured = process.env.HF_CLI;
  const localHf = path.join(os.homedir(), ".local", "bin", "hf");
  const candidates = [configured, localHf, "hf"].filter(Boolean);
  const unique = [];
  for (const candidate of candidates) {
    if (!unique.includes(candidate)) unique.push(candidate);
  }
  return unique;
}

async function runHfDownload(job, onProgress) {
  const args = buildHfDownloadArgs(job);

  const pythonCandidates = await getPythonCandidates();
  const pythonModules = [
    "huggingface_hub.cli.hf", // newer huggingface_hub
    "huggingface_hub.commands.huggingface_cli" // older huggingface_hub
  ];

  for (const pythonCmd of pythonCandidates) {
    // Only absolute/local python paths are checked for executability.
    if (pythonCmd.includes("/") && !(await commandExists(pythonCmd))) {
      continue;
    }
    for (const moduleName of pythonModules) {
      onProgress(`Trying Python CLI module: ${moduleName}`);
      try {
        await runProcess(pythonCmd, ["-m", moduleName, ...args], onProgress);
        return;
      } catch (error) {
        if (!isMissingPythonHfCli(error)) {
          throw error;
        }
      }
    }
  }

  onProgress("Falling back to hf CLI...");
  const hfCliCandidates = await getHfCliCandidates();
  let lastError = null;
  for (const hfCmd of hfCliCandidates) {
    if (hfCmd.includes("/") && !(await commandExists(hfCmd))) {
      continue;
    }
    try {
      await runProcess(hfCmd, args, onProgress);
      return;
    } catch (error) {
      lastError = error;
    }
  }

  if (lastError) {
    throw lastError;
  }

  throw new Error("No usable Hugging Face CLI found");
}

async function runDownloadJob(jobId) {
  const job = downloadJobs.get(jobId);
  if (!job) return;

  job.status = "running";
  job.startedAt = Date.now();
  job.progressText = "Starting download...";
  job.error = "";

  try {
    await fs.mkdir(path.dirname(job.destPath), { recursive: true });
    await runHfDownload(job, (text) => {
      job.progressText = text;
    });
    job.status = "done";
    job.progressText = "Download completed";
  } catch (error) {
    job.status = "failed";
    job.error = error.message || String(error);
    if (job.progressText === "Starting download...") {
      job.progressText = "Download failed";
    }
  } finally {
    job.finishedAt = Date.now();
  }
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

app.post("/api/services/restart-router", async (_req, res) => {
  try {
    await runProcess("systemctl", ["--user", "restart", ROUTER_SERVICE_NAME], () => {});
    await runProcess("systemctl", ["--user", "is-active", ROUTER_SERVICE_NAME], () => {});
    return res.json({ ok: true, service: ROUTER_SERVICE_NAME });
  } catch (error) {
    return res.status(500).json({
      error: "Failed to restart router service",
      details: error.stderr || error.message || String(error)
    });
  }
});

app.get("/api/logs/stream", (req, res) => {
  const service = typeof req.query.service === "string" ? req.query.service.trim() : "llama-cpp-router.service";
  if (!isValidSystemdServiceName(service)) {
    return res.status(400).json({ error: "Invalid service name" });
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  const keepalive = setInterval(() => {
    res.write(": keepalive\n\n");
  }, LOG_STREAM_KEEPALIVE_MS);

  const child = spawn("journalctl", ["--user", "-u", service, "-f", "-n", "200", "-o", "cat"], {
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"]
  });

  const sendLine = (line) => {
    if (!line) return;
    res.write(`data: ${JSON.stringify({ line })}\n\n`);
  };

  if (child.stdout) {
    readLines(child.stdout, (line) => sendLine(line.trimEnd()));
  }

  if (child.stderr) {
    readLines(child.stderr, (line) => {
      const text = line.trim();
      if (!text) return;
      res.write(`event: error\ndata: ${JSON.stringify({ message: text })}\n\n`);
    });
  }

  child.on("error", (error) => {
    res.write(`event: error\ndata: ${JSON.stringify({ message: error.message || String(error) })}\n\n`);
    clearInterval(keepalive);
    res.end();
  });

  child.on("close", (code) => {
    res.write(`event: end\ndata: ${JSON.stringify({ code })}\n\n`);
    clearInterval(keepalive);
    res.end();
  });

  req.on("close", () => {
    clearInterval(keepalive);
    if (!child.killed) {
      child.kill("SIGTERM");
    }
  });
});

app.post("/api/hf/downloads", async (req, res) => {
  try {
    const { repoId, mode, filePath, folderPath, revision } = req.body || {};
    if (typeof repoId !== "string" || !isValidRepoId(repoId.trim())) {
      throw createApiError("Invalid repoId. Expected format: owner/name", 400);
    }
    if (mode !== "folder" && mode !== "file") {
      throw createApiError("Invalid mode. Expected 'folder' or 'file'", 400);
    }
    if (mode === "folder" && !isValidRelativeFolderPath(folderPath)) {
      throw createApiError("Invalid folderPath. Use a relative folder path inside the repo", 400);
    }
    if (mode === "file" && !isValidRelativeFilePath(filePath)) {
      throw createApiError("Invalid filePath. Use a relative path inside the repo", 400);
    }
    if (revision !== undefined && (typeof revision !== "string" || !revision.trim())) {
      throw createApiError("Invalid revision", 400);
    }

    const job = createDownloadJob({
      repoId: repoId.trim(),
      mode,
      filePath: typeof filePath === "string" ? filePath : "",
      folderPath: typeof folderPath === "string" ? folderPath : "",
      revision: typeof revision === "string" ? revision : "main"
    });
    runDownloadJob(job.id).catch((error) => {
      const runningJob = downloadJobs.get(job.id);
      if (!runningJob) return;
      runningJob.status = "failed";
      runningJob.error = error.message || String(error);
      runningJob.finishedAt = Date.now();
    });
    return res.status(202).json({ job: serializeJob(job) });
  } catch (error) {
    return res.status(error.status || 502).json({
      error: "Failed to start Hugging Face download",
      details: error.details || error.message
    });
  }
});

app.get("/api/hf/downloads", (_req, res) => {
  const jobs = Array.from(downloadJobs.values())
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((job) => serializeJob(job));
  res.json({ jobs });
});

app.get("/api/hf/downloads/:jobId", (req, res) => {
  const job = downloadJobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: "Download job not found" });
  }
  return res.json({ job: serializeJob(job) });
});

app.listen(port, () => {
  // eslint-disable-next-line no-console
  console.log(`llama-server-monitor listening on http://localhost:${port}`);
});
