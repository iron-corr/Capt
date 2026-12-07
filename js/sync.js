import { getAllIdeas, getAudioBlob, getDisplayTitle, getIdeaByUuid, saveIdea } from './db.js';

const CONFIG_STORAGE_KEY = 'spark_pwa_cloud_config_v1';

export function loadCloudConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (!raw) return defaultCloudConfig();
    return { ...defaultCloudConfig(), ...JSON.parse(raw) };
  } catch {
    return defaultCloudConfig();
  }
}

export function defaultCloudConfig() {
  return {
    enabled: false,
    endpointUrl: '',
    authHeaderName: 'Authorization',
    authHeaderValue: '',
    includeAudioFile: true,
    autoSyncOnCapture: true
  };
}

export function saveCloudConfig(config) {
  const clean = {
    ...defaultCloudConfig(),
    ...config,
    endpointUrl: (config.endpointUrl || '').trim(),
    authHeaderName: (config.authHeaderName || 'Authorization').trim() || 'Authorization',
    authHeaderValue: (config.authHeaderValue || '').trim()
  };
  localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(clean));
  return clean;
}

export function isCloudConfigured(config) {
  return Boolean(
    config &&
      config.endpointUrl &&
      (config.endpointUrl.startsWith('https://') || config.endpointUrl.startsWith('http://'))
  );
}

export function buildIdeaPayload(idea) {
  return {
    event: 'spark.idea.upsert',
    schemaVersion: 1,
    source: 'spark-pwa',
    clientUuid: idea.clientUuid,
    remoteId: idea.remoteId || undefined,
    title: getDisplayTitle(idea),
    rawTitle: idea.title || '',
    body: idea.body || '',
    inputType: idea.inputType,
    status: idea.status,
    tags: idea.tags || [],
    isPinned: Boolean(idea.isPinned),
    isArchived: Boolean(idea.isArchived),
    hasAudio: Boolean(idea.audioId),
    audioDurationMs: idea.audioDurationMs || 0,
    createdAt: idea.createdAt,
    updatedAt: idea.updatedAt,
    followUps: (idea.followUps || []).map((fu) => ({
      clientUuid: fu.clientUuid,
      body: fu.body || '',
      inputType: fu.inputType,
      hasAudio: Boolean(fu.audioId),
      audioDurationMs: fu.audioDurationMs || 0,
      createdAt: fu.createdAt
    }))
  };
}

function extensionForMime(mime = '') {
  if (mime.includes('mp4') || mime.includes('m4a')) return 'm4a';
  if (mime.includes('ogg')) return 'ogg';
  if (mime.includes('wav')) return 'wav';
  return 'webm';
}

export async function pushIdeaToCloud(idea, config = loadCloudConfig()) {
  if (!isCloudConfigured(config)) {
    return { ok: false, error: 'Cloud endpoint URL is not configured.' };
  }

  const payload = buildIdeaPayload(idea);
  const headers = {
    Accept: 'application/json',
    'X-Spark-Client-UUID': idea.clientUuid
  };
  if (config.authHeaderValue) {
    headers[config.authHeaderName || 'Authorization'] = config.authHeaderValue;
  }

  let body;
  const primaryAudio = config.includeAudioFile && idea.audioId ? await getAudioBlob(idea.audioId) : null;

  if (config.includeAudioFile && (primaryAudio || (idea.followUps || []).some((f) => f.audioId))) {
    const form = new FormData();
    form.append('payload', new Blob([JSON.stringify(payload)], { type: 'application/json' }), 'payload.json');
    if (primaryAudio) {
      const ext = extensionForMime(primaryAudio.type);
      form.append('audio', primaryAudio, `${idea.clientUuid}.${ext}`);
    }
    const followUps = idea.followUps || [];
    for (let i = 0; i < followUps.length; i++) {
      const fu = followUps[i];
      if (!fu.audioId) continue;
      const fuBlob = await getAudioBlob(fu.audioId);
      if (fuBlob) {
        const ext = extensionForMime(fuBlob.type);
        form.append(`followup_audio_${i}`, fuBlob, `${fu.clientUuid}.${ext}`);
      }
    }
    body = form;
  } else {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(payload);
  }

  try {
    const res = await fetch(config.endpointUrl, {
      method: 'POST',
      headers,
      body
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 140) || res.statusText}` };
    }
    let remoteId = null;
    try {
      const parsed = JSON.parse(text);
      remoteId = parsed.id || parsed.remoteId || parsed.remote_id || null;
    } catch {
      // Non-JSON 200 response (e.g., plain "ok" from webhook) is valid
    }
    return { ok: true, remoteId };
  } catch (err) {
    const msg = err?.message || 'Network or CORS error';
    return { ok: false, error: `${msg} (Check internet & server CORS headers)` };
  }
}

export async function testCloudEndpoint(config) {
  if (!isCloudConfigured(config)) {
    return { ok: false, error: 'Enter a valid http:// or https:// endpoint URL.' };
  }

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json'
  };
  if (config.authHeaderValue) {
    headers[config.authHeaderName || 'Authorization'] = config.authHeaderValue;
  }

  try {
    const res = await fetch(config.endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        event: 'spark.ping',
        source: 'spark-pwa',
        timestamp: Date.now()
      })
    });
    if (res.ok) {
      return { ok: true };
    }
    return { ok: false, error: `Endpoint replied with HTTP ${res.status}` };
  } catch (err) {
    return {
      ok: false,
      error: `${err?.message || 'Request blocked'} — ensure your cloud server allows CORS from this origin.`
    };
  }
}

export async function syncSingleIdea(clientUuid, onStateChange) {
  const config = loadCloudConfig();
  if (!isCloudConfigured(config)) {
    return { ok: false, error: 'Configure a cloud endpoint first.' };
  }
  const idea = await getIdeaByUuid(clientUuid);
  if (!idea) return { ok: false, error: 'Idea not found.' };

  idea.syncStatus = 'SYNCING';
  idea.lastSyncError = null;
  await saveIdea(idea);
  onStateChange?.();

  const result = await pushIdeaToCloud(idea, config);
  if (result.ok) {
    idea.syncStatus = 'SYNCED';
    if (result.remoteId) idea.remoteId = result.remoteId;
    idea.lastSyncedAt = Date.now();
    idea.lastSyncError = null;
  } else {
    idea.syncStatus = 'FAILED';
    idea.lastSyncError = result.error;
  }
  await saveIdea(idea);
  onStateChange?.();
  return result;
}

let flushRunning = false;

export async function flushPendingOutbox(onStateChange, includeLocalOnly = false) {
  if (flushRunning || !navigator.onLine) return;
  const config = loadCloudConfig();
  if (!config.enabled || !isCloudConfigured(config)) return;

  flushRunning = true;
  try {
    const all = await getAllIdeas();
    const queue = all.filter((i) =>
      includeLocalOnly
        ? i.syncStatus !== 'SYNCED'
        : i.syncStatus === 'PENDING' || i.syncStatus === 'FAILED'
    );
    for (const item of queue) {
      if (!navigator.onLine) break;
      await syncSingleIdea(item.clientUuid, onStateChange);
    }
  } finally {
    flushRunning = false;
  }
}
