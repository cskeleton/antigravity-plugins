#!/usr/bin/env node
/**
 * @fileoverview Fast, non-blocking Antigravity hook entry for turn-boundary quota snapshots.
 *
 * Triggered by `PreInvocation` (`mode=pre`, gated on `invocationNum === 0`) and
 * `Stop` (`mode=stop`, gated on `fullyIdle !== false`).
 * Always emits `{}` immediately so the agent loop is never delayed.
 */

import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = join(__dirname, 'quota-snapshot-worker.mjs');

async function readStdinPayload() {
  if (process.stdin.isTTY) return {};
  try {
    const chunks = [];
    for await (const chunk of process.stdin) {
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString('utf-8').trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function main() {
  const mode = process.argv[2] || '';
  const payload = await readStdinPayload();

  let event = null;
  if (mode === 'pre') {
    if (payload.invocationNum !== undefined && Number(payload.invocationNum) === 0) {
      event = 'turn_start';
    }
  } else if (mode === 'stop') {
    if (payload.fullyIdle !== false) {
      event = 'turn_end';
    }
  }

  if (event) {
    const slimPayload = {
      conversationId: String(payload.conversationId || ''),
      modelName: String(payload.modelName || ''),
      terminationReason: String(payload.terminationReason || ''),
      hookEventName: String(payload.hookEventName || ''),
      fullyIdle: payload.fullyIdle !== false,
    };
    try {
      const child = spawn(process.execPath, [WORKER_PATH, event], {
        detached: true,
        stdio: 'ignore',
        env: {
          ...process.env,
          AGY_HOOK_PAYLOAD: JSON.stringify(slimPayload),
        },
      });
      child.unref();
    } catch {
      // Fail open: never break hook contract
    }
  }

  process.stdout.write('{}\n');
  process.exit(0);
}

main().catch(() => {
  process.stdout.write('{}\n');
  process.exit(0);
});
