const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const VALID_CASCADE_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

function resolveBrainDir(overrideDir) {
  if (typeof overrideDir === 'string' && overrideDir.trim()) {
    return overrideDir.trim();
  }
  if (typeof process.env.AGY_TELEMETRY_BRAIN_DIR === 'string' && process.env.AGY_TELEMETRY_BRAIN_DIR.trim()) {
    return process.env.AGY_TELEMETRY_BRAIN_DIR.trim();
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
}

function isValidCascadeId(cascadeId) {
  return typeof cascadeId === 'string' && VALID_CASCADE_ID_RE.test(cascadeId);
}

function toNonNegInt(val) {
  const n = Number(val ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

async function parseTranscriptFile(filePath, cascadeId, stat) {
  const steps = [];
  const models = [];
  const seenModels = new Set();
  let lineIndex = 0;

  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) continue;
      const curLineIndex = lineIndex++;
      if (!line.includes('PLANNER_RESPONSE')) continue;

      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!obj || obj.type !== 'PLANNER_RESPONSE') continue;

      const rawIdx = obj.step_index;
      const stepIdx = typeof rawIdx === 'number' && Number.isInteger(rawIdx) && rawIdx >= 0
        ? rawIdx
        : curLineIndex;

      if (typeof obj.model === 'string') {
        const modelName = obj.model.trim();
        if (modelName && !seenModels.has(modelName)) {
          seenModels.add(modelName);
          models.push(modelName);
        }
      }

      const inTok = toNonNegInt(obj.input_tokens);
      const cacheReadTok = toNonNegInt(obj.cache_read_tokens);
      const outTok = toNonNegInt(obj.output_tokens);
      if (inTok > 0 || cacheReadTok > 0 || outTok > 0) {
        steps.push([stepIdx, inTok, cacheReadTok, outTok]);
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  return {
    cascadeId,
    signature: `${Math.trunc(stat.mtimeMs)}:${stat.size}`,
    steps,
    models,
  };
}

function createTranscriptReader({ brainDir, maxCacheSize = 40 } = {}) {
  const baseDir = resolveBrainDir(brainDir);
  const cache = new Map();

  async function readTranscriptSummary(cascadeId) {
    if (!isValidCascadeId(cascadeId)) return null;
    const filePath = path.join(baseDir, cascadeId, '.system_generated', 'logs', 'transcript.jsonl');

    let stat;
    try {
      stat = await fs.promises.stat(filePath);
    } catch {
      cache.delete(cascadeId);
      return null;
    }
    if (!stat.isFile()) return null;

    const signature = `${Math.trunc(stat.mtimeMs)}:${stat.size}`;
    const cached = cache.get(cascadeId);
    if (cached && cached.signature === signature) {
      return cached.data;
    }

    const data = await parseTranscriptFile(filePath, cascadeId, stat);
    if (!cache.has(cascadeId) && cache.size >= maxCacheSize) {
      cache.delete(cache.keys().next().value);
    }
    cache.set(cascadeId, { signature, data });
    return data;
  }

  return {
    brainDir: baseDir,
    readTranscriptSummary,
  };
}

module.exports = {
  resolveBrainDir,
  isValidCascadeId,
  createTranscriptReader,
};
