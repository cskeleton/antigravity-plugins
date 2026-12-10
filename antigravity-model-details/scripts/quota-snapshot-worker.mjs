#!/usr/bin/env node
/**
 * @fileoverview Short-lived detached worker that records a turn-boundary quota snapshot.
 *
 * Filters out subagent/swarm conversations via `isRootConversation`, waits briefly after
 * `turn_end` for server-side quota settlement, fetches `GetUserStatus`, and appends to
 * `quota-history.jsonl`.
 */

import { appendQuotaSnapshot, buildQuotaPools } from '../lib/quota-history.mjs';
import { fetchModelQuotas, isRootConversation } from '../lib/stats-core.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseHookPayload() {
  try {
    const raw = process.env.AGY_HOOK_PAYLOAD;
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function main() {
  const event = process.argv[2] === 'turn_start' ? 'turn_start' : 'turn_end';
  const payload = parseHookPayload();
  const conversationId = String(payload.conversationId || '');

  if (conversationId && !isRootConversation(conversationId)) {
    process.exit(0);
  }

  if (event === 'turn_end') {
    const rawDelay = process.env.AGY_QUOTA_STOP_DELAY_MS;
    const delayMs = rawDelay !== undefined ? Math.max(0, Number(rawDelay) || 0) : 2500;
    if (delayMs > 0) {
      await sleep(delayMs);
    }
  }

  const quotaData = await Promise.race([
    fetchModelQuotas(),
    sleep(4000).then(() => null),
  ]);

  if (!quotaData || !Array.isArray(quotaData.models) || quotaData.models.length === 0) {
    process.exit(0);
  }

  const pools = buildQuotaPools(quotaData.models);
  if (Object.keys(pools).length === 0) {
    process.exit(0);
  }

  const now = new Date();
  appendQuotaSnapshot({
    ts: now.toISOString(),
    epochMs: now.getTime(),
    event,
    source: 'hook',
    conversationId,
    model: String(payload.modelName || ''),
    terminationReason: String(payload.terminationReason || ''),
    pools,
  });

  process.exit(0);
}

main().catch(() => {
  process.exit(0);
});
