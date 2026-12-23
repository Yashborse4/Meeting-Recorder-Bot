/**
 * backend/src/services/webhookService.js
 * Receives, validates, and stores webhook events sent by the Chrome extension's webhook.ts
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');

const EVENTS_FILE = path.resolve(config.ROOT_DIR, 'webhook_events.json');
const MAX_STORED_EVENTS = 100;

let recentEvents = [];
let latestStatus = {
  state: 'idle',
  meetingId: null,
  updatedAt: null,
  lastPayload: null,
};

function loadEvents() {
  try {
    if (fs.existsSync(EVENTS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(EVENTS_FILE, 'utf-8'));
      if (Array.isArray(parsed)) {
        recentEvents = parsed.slice(0, MAX_STORED_EVENTS);
      }
    }
  } catch {
    recentEvents = [];
  }
}

function persistEvents() {
  try {
    fs.writeFileSync(EVENTS_FILE, JSON.stringify(recentEvents, null, 2), 'utf-8');
  } catch (err) {
    console.warn('[WebhookService] Could not persist webhook events:', err.message);
  }
}

/**
 * Verifies optional HMAC-SHA256 signature header (X-Meet-Recorder-Signature).
 * Returns true if no secret is configured.
 */
function verifySignature(rawBody, signatureHeader, secret) {
  if (!secret) return true;
  if (!signatureHeader || typeof signatureHeader !== 'string') return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const provided = signatureHeader.replace(/^sha256=/i, '').trim();
  if (expected.length !== provided.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(provided, 'hex'));
  } catch {
    return false;
  }
}

function recordWebhookEvent(payload = {}) {
  const entry = {
    id: crypto.randomUUID(),
    receivedAt: new Date().toISOString(),
    event: payload.event || payload.type || 'recording.completed',
    meetingId: payload.meetingId || null,
    platform: payload.platform || null,
    durationMs: payload.durationMs ?? null,
    files: payload.files || null,
    metadata: payload,
  };

  recentEvents.unshift(entry);
  if (recentEvents.length > MAX_STORED_EVENTS) {
    recentEvents = recentEvents.slice(0, MAX_STORED_EVENTS);
  }
  persistEvents();

  latestStatus = {
    state: entry.event,
    meetingId: entry.meetingId,
    updatedAt: entry.receivedAt,
    lastPayload: entry,
  };

  return entry;
}

function getWebhookStatus() {
  return {
    latest: latestStatus,
    count: recentEvents.length,
    recentEvents: recentEvents.slice(0, 20),
  };
}

loadEvents();

module.exports = {
  verifySignature,
  recordWebhookEvent,
  getWebhookStatus,
};
