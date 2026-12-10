/**
 * @fileoverview Quota snapshot storage & idle-gap attribution engine for
 * `antigravity-model-details`.
 *
 * Persists lightweight quota snapshots at turn boundaries (`turn_start` / `turn_end`)
 * into a unified JSONL log and computes idle-gap drops (external / shared-account usage)
 * vs. local active-turn usage within each quota reset cycle.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const MAX_FILE_BYTES = 512 * 1024;
const KEEP_RECORDS_ON_TRIM = 1000;
const CYCLE_TIME_TOLERANCE_MS = 60_000;
const DEDUP_WINDOW_MS = 5000;

/**
 * Rounds a number to 1 decimal place.
 * @param {number} n
 * @returns {number}
 */
function round1(n) {
  return Math.round(n * 10) / 10;
}

/**
 * Resolves the unified JSONL path shared across Antigravity.app and `agy` CLI.
 * @returns {string}
 */
export function getQuotaHistoryPath() {
  if (process.env.AGY_QUOTA_HISTORY_PATH) {
    return process.env.AGY_QUOTA_HISTORY_PATH;
  }
  return join(
    homedir(),
    '.gemini',
    'antigravity',
    'plugin_data',
    'antigravity-model-details',
    'quota-history.jsonl'
  );
}

/**
 * Maps a model config entry to a canonical quota pool family key & display label.
 * @param {{ label?: string, modelId?: string, modelEnum?: string }} model
 * @returns {{ key: string, label: string }}
 */
export function classifyPoolKey(model = {}) {
  const label = String(model.label || '');
  const modelId = String(model.modelId || '');
  const modelEnum = String(model.modelEnum || '');
  const target = `${label} ${modelId}`;

  if (/claude/i.test(target)) {
    return { key: 'claude', label: 'Claude' };
  }
  if (/gemini|orchestrator/i.test(target)) {
    return { key: 'gemini', label: 'Gemini' };
  }
  const slug = (modelId || label || modelEnum || 'other')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return {
    key: slug || 'other',
    label: label || modelId || 'Other',
  };
}

/**
 * Checks whether two snapshots belong to the same quota reset cycle.
 * @param {string | null | undefined} resetA
 * @param {string | null | undefined} resetB
 * @param {number | null} [prevFrac]
 * @param {number | null} [currFrac]
 * @returns {boolean}
 */
export function isSameCycle(resetA, resetB, prevFrac = null, currFrac = null) {
  const msA = resetA ? Date.parse(resetA) : NaN;
  const msB = resetB ? Date.parse(resetB) : NaN;
  if (!Number.isNaN(msA) && !Number.isNaN(msB)) {
    return Math.abs(msA - msB) <= CYCLE_TIME_TOLERANCE_MS;
  }
  if (!resetA && !resetB && prevFrac !== null && currFrac !== null) {
    return currFrac <= prevFrac + 0.005;
  }
  return false;
}

/**
 * Aggregates model quota configs into normalized quota pool entries.
 * Models sharing a family and identical `(remainingFraction, resetTime)` collapse into one pool.
 * @param {Array<object>} models
 * @returns {Record<string, { label: string, remainingFraction: number, remainingPercent: number, resetTime: string | null, modelCount: number }>}
 */
export function buildQuotaPools(models = []) {
  const grouped = new Map();

  for (const m of models) {
    if (
      m.remainingFraction === null ||
      m.remainingFraction === undefined ||
      Number.isNaN(Number(m.remainingFraction))
    ) {
      continue;
    }
    const frac = Math.max(0, Math.min(1, Number(m.remainingFraction)));
    const resetTime = m.resetTime || null;
    const base = classifyPoolKey(m);

    if (!grouped.has(base.key)) {
      grouped.set(base.key, { base, buckets: [] });
    }
    const family = grouped.get(base.key);
    let bucket = family.buckets.find(
      (b) =>
        Math.abs(b.remainingFraction - frac) < 1e-5 &&
        isSameCycle(b.resetTime, resetTime, b.remainingFraction, frac)
    );
    if (!bucket) {
      bucket = {
        remainingFraction: frac,
        resetTime,
        modelCount: 0,
        sampleLabel: m.label || m.modelId || base.label,
        sampleSlug: (m.modelId || m.label || String(family.buckets.length + 1))
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, ''),
      };
      family.buckets.push(bucket);
    }
    bucket.modelCount += 1;
  }

  const pools = {};
  for (const { base, buckets } of grouped.values()) {
    if (buckets.length === 1) {
      const b = buckets[0];
      pools[base.key] = {
        label: base.label,
        remainingFraction: b.remainingFraction,
        remainingPercent: round1(b.remainingFraction * 100),
        resetTime: b.resetTime,
        modelCount: b.modelCount,
      };
    } else {
      buckets.forEach((b, idx) => {
        const subKey = `${base.key}:${b.sampleSlug || idx + 1}`;
        pools[subKey] = {
          label: `${base.label} (${b.sampleLabel})`,
          remainingFraction: b.remainingFraction,
          remainingPercent: round1(b.remainingFraction * 100),
          resetTime: b.resetTime,
          modelCount: b.modelCount,
        };
      });
    }
  }

  return pools;
}

/**
 * Checks whether two pool maps carry identical fractions and reset times.
 * @param {Record<string, object>} poolsA
 * @param {Record<string, object>} poolsB
 * @returns {boolean}
 */
function poolsEqual(poolsA, poolsB) {
  if (!poolsA || !poolsB) return false;
  const keysA = Object.keys(poolsA);
  const keysB = Object.keys(poolsB);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    const a = poolsA[k];
    const b = poolsB[k];
    if (!b) return false;
    if (Math.abs(Number(a.remainingFraction) - Number(b.remainingFraction)) >= 1e-6) {
      return false;
    }
    if ((a.resetTime || null) !== (b.resetTime || null)) {
      return false;
    }
  }
  return true;
}

/**
 * Reads quota snapshot history from disk, sorted ascending by `epochMs`.
 * @param {number} [maxRecords=500]
 * @returns {Array<object>}
 */
export function readQuotaHistory(maxRecords = 500) {
  const filePath = getQuotaHistoryPath();
  if (!existsSync(filePath)) return [];

  try {
    const raw = readFileSync(filePath, 'utf-8');
    const records = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== 'object' || !parsed.pools) continue;
        const epochMs = Number(parsed.epochMs) || Date.parse(parsed.ts) || 0;
        records.push({
          ...parsed,
          epochMs,
          ts: parsed.ts || new Date(epochMs).toISOString(),
        });
      } catch {
        // Ignore corrupted JSONL line
      }
    }
    records.sort((a, b) => a.epochMs - b.epochMs);
    return maxRecords > 0 && records.length > maxRecords
      ? records.slice(-maxRecords)
      : records;
  } catch {
    return [];
  }
}

/**
 * Appends a quota snapshot with short-window deduplication and file-size trimming.
 * @param {object} entry
 * @returns {{ written: boolean, reason?: string, path: string }}
 */
export function appendQuotaSnapshot(entry) {
  const filePath = getQuotaHistoryPath();
  mkdirSync(dirname(filePath), { recursive: true });

  const normalized = {
    ts: entry.ts || new Date().toISOString(),
    epochMs: Number(entry.epochMs) || Date.now(),
    event: entry.event || 'turn_end',
    source: entry.source || 'hook',
    conversationId: entry.conversationId || '',
    model: entry.model || '',
    terminationReason: entry.terminationReason || '',
    pools: entry.pools || {},
  };

  if (Object.keys(normalized.pools).length === 0) {
    return { written: false, reason: 'empty_pools', path: filePath };
  }

  const existing = readQuotaHistory(1);
  const last = existing.at(-1);
  if (
    last &&
    last.event === normalized.event &&
    last.conversationId === normalized.conversationId &&
    Math.abs(normalized.epochMs - last.epochMs) < DEDUP_WINDOW_MS &&
    poolsEqual(last.pools, normalized.pools)
  ) {
    return { written: false, reason: 'duplicate', path: filePath };
  }

  appendFileSync(filePath, JSON.stringify(normalized) + '\n', 'utf-8');

  try {
    if (statSync(filePath).size > MAX_FILE_BYTES) {
      const kept = readQuotaHistory(KEEP_RECORDS_ON_TRIM);
      const tmpPath = `${filePath}.${process.pid}.tmp`;
      writeFileSync(
        tmpPath,
        kept.map((r) => JSON.stringify(r)).join('\n') + '\n',
        'utf-8'
      );
      renameSync(tmpPath, filePath);
    }
  } catch {
    // Trimming is best-effort and must never fail the write
  }

  return { written: true, path: filePath };
}

/**
 * Resolves the pool key corresponding to the currently active model.
 * @param {object | null} currentQuotaData
 * @param {Record<string, object>} currentPools
 * @param {{ activeModelEnum?: string, activeModelId?: string, activeLabel?: string }} [activeContext]
 * @returns {string | null}
 */
function resolveActivePoolKey(currentQuotaData, currentPools, activeContext = {}) {
  const { activeModelEnum, activeModelId, activeLabel } = activeContext;
  const models = currentQuotaData?.models || [];
  const matchedModel = models.find(
    (m) =>
      (activeModelEnum && m.modelEnum === activeModelEnum) ||
      (activeModelId && m.modelId === activeModelId) ||
      (activeModelId && m.modelId?.startsWith(activeModelId))
  );

  const candidate = matchedModel || {
    label: activeLabel || '',
    modelId: activeModelId || '',
    modelEnum: activeModelEnum || '',
  };
  const classified = classifyPoolKey(candidate);
  if (currentPools[classified.key]) return classified.key;

  const subMatch = Object.keys(currentPools).find((k) =>
    k.startsWith(`${classified.key}:`)
  );
  return subMatch || Object.keys(currentPools)[0] || null;
}

/**
 * Computes idle-gap deltas, per-cycle attribution, and recent snapshot changes.
 * @param {{ models?: Array<object> } | null} currentQuotaData
 * @param {{ activeModelEnum?: string, activeModelId?: string, activeLabel?: string }} [activeContext]
 * @returns {object}
 */
export function analyzeQuotaHistory(currentQuotaData, activeContext = {}) {
  const historyPath = getQuotaHistoryPath();
  const records = readQuotaHistory(500);
  const currentPools = buildQuotaPools(currentQuotaData?.models || []);
  const activePoolKey = resolveActivePoolKey(currentQuotaData, currentPools, activeContext);

  const poolKeySet = new Set(Object.keys(currentPools));
  for (const r of records) {
    for (const k of Object.keys(r.pools || {})) {
      poolKeySet.add(k);
    }
  }

  const nowMs = Date.now();
  const pools = {};

  for (const key of poolKeySet) {
    const curr = currentPools[key] || null;
    const poolRecords = records.filter((r) => r.pools && r.pools[key]);
    const label =
      curr?.label ||
      poolRecords.at(-1)?.pools?.[key]?.label ||
      key;

    // Anchor on the latest `turn_end` snapshot (fall back to any snapshot if none)
    let anchorRec = null;
    for (let i = poolRecords.length - 1; i >= 0; i--) {
      if (poolRecords[i].event === 'turn_end') {
        anchorRec = poolRecords[i];
        break;
      }
    }
    if (!anchorRec && poolRecords.length > 0) {
      anchorRec = poolRecords.at(-1);
    }

    const lastTurnEnd = anchorRec
      ? {
          ts: anchorRec.ts,
          epochMs: anchorRec.epochMs,
          event: anchorRec.event,
          conversationId: anchorRec.conversationId || '',
          model: anchorRec.model || '',
          remainingFraction: Number(anchorRec.pools[key].remainingFraction),
          remainingPercent:
            anchorRec.pools[key].remainingPercent ??
            round1(Number(anchorRec.pools[key].remainingFraction) * 100),
          resetTime: anchorRec.pools[key].resetTime || null,
        }
      : null;

    let idleGap = null;
    if (lastTurnEnd && curr) {
      const sameCycle = isSameCycle(
        lastTurnEnd.resetTime,
        curr.resetTime,
        lastTurnEnd.remainingFraction,
        curr.remainingFraction
      );
      const deltaPercent = sameCycle
        ? round1((curr.remainingFraction - lastTurnEnd.remainingFraction) * 100)
        : null;
      const dropPercent =
        sameCycle && deltaPercent !== null && deltaPercent < 0
          ? round1(Math.abs(deltaPercent))
          : 0;
      idleGap = {
        sameCycle,
        resetOccurred: !sameCycle,
        deltaPercent,
        dropPercent,
        durationMs: Math.max(0, nowMs - lastTurnEnd.epochMs),
      };
    }

    let cycleSummary = null;
    if (curr) {
      const inCycle = [];
      for (let i = poolRecords.length - 1; i >= 0; i--) {
        const rec = poolRecords[i];
        const p = rec.pools[key];
        const nextFrac =
          inCycle.length > 0
            ? Number(inCycle[0].pools[key].remainingFraction)
            : curr.remainingFraction;
        const nextReset =
          inCycle.length > 0
            ? inCycle[0].pools[key].resetTime
            : curr.resetTime;
        if (!isSameCycle(p.resetTime, nextReset, Number(p.remainingFraction), nextFrac)) {
          break;
        }
        inCycle.unshift(rec);
      }

      let cycleIdleDropPercent = 0;
      let cycleLocalDropPercent = 0;

      for (let i = 1; i < inCycle.length; i++) {
        const prevRec = inCycle[i - 1];
        const currRec = inCycle[i];
        const diff = round1(
          (Number(currRec.pools[key].remainingFraction) -
            Number(prevRec.pools[key].remainingFraction)) *
            100
        );
        if (diff < 0) {
          const drop = Math.abs(diff);
          if (prevRec.event === 'turn_start' && currRec.event === 'turn_end') {
            cycleLocalDropPercent += drop;
          } else {
            cycleIdleDropPercent += drop;
          }
        }
      }

      if (inCycle.length > 0) {
        const lastRec = inCycle.at(-1);
        const tailDiff = round1(
          (curr.remainingFraction - Number(lastRec.pools[key].remainingFraction)) * 100
        );
        if (tailDiff < 0) {
          cycleIdleDropPercent += Math.abs(tailDiff);
        }
      }

      cycleSummary = {
        cycleIdleDropPercent: round1(cycleIdleDropPercent),
        cycleLocalDropPercent: round1(cycleLocalDropPercent),
        totalUsedPercent: round1((1 - curr.remainingFraction) * 100),
        snapshotCount: inCycle.length,
      };
    }

    pools[key] = {
      key,
      label,
      current: curr
        ? {
            remainingFraction: curr.remainingFraction,
            remainingPercent: curr.remainingPercent,
            resetTime: curr.resetTime,
          }
        : null,
      lastTurnEnd,
      idleGap,
      cycleSummary,
    };
  }

  // Build recent events with per-pool attribution relative to the previous snapshot of that pool
  const prevByPool = new Map();
  const annotated = records.map((rec) => {
    const changes = {};
    for (const [key, p] of Object.entries(rec.pools || {})) {
      const currFrac = Number(p.remainingFraction);
      const currPct = p.remainingPercent ?? round1(currFrac * 100);
      const prev = prevByPool.get(key);

      if (!prev) {
        changes[key] = {
          label: p.label || key,
          remainingPercent: currPct,
          resetTime: p.resetTime || null,
          deltaPercent: null,
          attribution: 'baseline',
        };
      } else {
        const sameCycle = isSameCycle(
          prev.pool.resetTime,
          p.resetTime,
          Number(prev.pool.remainingFraction),
          currFrac
        );
        const deltaPercent = round1((currFrac - Number(prev.pool.remainingFraction)) * 100);
        let attribution = 'unchanged';
        if (!sameCycle || deltaPercent > 0.5) {
          attribution = 'reset';
        } else if (prev.event === 'turn_end' && deltaPercent <= -0.1) {
          attribution = 'idle';
        } else if (prev.event === 'turn_start' && rec.event === 'turn_end') {
          attribution = 'local';
        } else if (deltaPercent <= -0.1) {
          attribution = 'idle';
        }

        changes[key] = {
          label: p.label || key,
          remainingPercent: currPct,
          resetTime: p.resetTime || null,
          deltaPercent,
          attribution,
        };
      }

      prevByPool.set(key, { event: rec.event, pool: p });
    }

    return {
      ts: rec.ts,
      epochMs: rec.epochMs,
      event: rec.event,
      source: rec.source || 'hook',
      conversationId: rec.conversationId || '',
      model: rec.model || '',
      terminationReason: rec.terminationReason || '',
      changes,
    };
  });

  return {
    historyPath,
    recordCount: records.length,
    activePoolKey,
    pools,
    recentEvents: annotated.slice(-12).reverse(),
  };
}
