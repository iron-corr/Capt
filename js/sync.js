import { getAllIdeas, getAudioBlob, getDisplayTitle, getIdeaByUuid, saveIdea } from './db.js';

const CONFIG_STORAGE_KEY = 'spark_pwa_cloud_config_v2';
const LEGACY_CONFIG_KEY = 'spark_pwa_cloud_config_v1';

export function defaultCloudConfig() {
  return {
    provider: 'github', // 'github' | 'webhook'
    enabled: true,
    // Direct GitHub Repo defaults (user only needs to paste a Fine-Grained PAT locally on their device)
    githubRepo: 'iron-corr/second-brain-data',
    githubBranch: 'main',
    githubFolder: 'inbox',
    githubToken: '',
    // Optional custom webhook / REST API fallback
    endpointUrl: '',
    authHeaderName: 'Authorization',
    authHeaderValue: '',
    includeAudioFile: true,
    autoSyncOnCapture: true
  };
}

export function loadCloudConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY) || localStorage.getItem(LEGACY_CONFIG_KEY);
    if (!raw) return defaultCloudConfig();
    return { ...defaultCloudConfig(), ...JSON.parse(raw) };
  } catch {
    return defaultCloudConfig();
  }
}

export function saveCloudConfig(config) {
  const clean = {
    ...defaultCloudConfig(),
    ...config,
    provider: config.provider === 'webhook' ? 'webhook' : 'github',
    githubRepo: (config.githubRepo || 'iron-corr/second-brain-data')
      .trim()
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/\.git$/i, '')
      .replace(/^\/+|\/+$/g, ''),
    githubBranch: (config.githubBranch || 'main').trim() || 'main',
    githubFolder: (config.githubFolder || 'inbox').trim().replace(/^\/+|\/+$/g, '') || 'inbox',
    githubToken: (config.githubToken || '').trim(),
    endpointUrl: (config.endpointUrl || '').trim(),
    authHeaderName: (config.authHeaderName || 'Authorization').trim() || 'Authorization',
    authHeaderValue: (config.authHeaderValue || '').trim()
  };
  localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(clean));
  return clean;
}

export function isCloudConfigured(config) {
  if (!config) return false;
  if (config.provider === 'webhook') {
    return Boolean(
      config.endpointUrl &&
        (config.endpointUrl.startsWith('https://') || config.endpointUrl.startsWith('http://'))
    );
  }
  return Boolean(
    config.githubRepo &&
      config.githubRepo.includes('/') &&
      config.githubToken &&
      config.githubToken.length >= 10
  );
}

/* ---------------- HELPERS ---------------- */

function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function blobToBase64(blob) {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function extensionForMime(mime = '') {
  if (mime.includes('mp4') || mime.includes('m4a')) return 'm4a';
  if (mime.includes('ogg')) return 'ogg';
  if (mime.includes('wav')) return 'wav';
  return 'webm';
}

function slugify(text = '') {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 42) || 'capture';
}

function formatDatePrefix(ts) {
  const d = new Date(ts || Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function yamlEscape(str = '') {
  return JSON.stringify(String(str));
}

export function buildSecondBrainMarkdown(idea, audioRelPath = null) {
  const title = getDisplayTitle(idea);
  const createdIso = new Date(idea.createdAt || Date.now()).toISOString();
  const updatedIso = new Date(idea.updatedAt || Date.now()).toISOString();
  const tags = idea.tags || [];

  const fm = [
    '---',
    `id: ${yamlEscape(idea.clientUuid)}`,
    `title: ${yamlEscape(title)}`,
    'source: capt',
    `input_type: ${(idea.inputType || 'VOICE').toLowerCase()}`,
    `status: ${(idea.status || 'SPARK').toLowerCase()}`,
    `pinned: ${Boolean(idea.isPinned)}`,
    `archived: ${Boolean(idea.isArchived)}`,
    `created_at: ${yamlEscape(createdIso)}`,
    `updated_at: ${yamlEscape(updatedIso)}`
  ];

  if (tags.length > 0) {
    fm.push('tags:');
    for (const t of tags) {
      fm.push(`  - ${yamlEscape(t)}`);
    }
  } else {
    fm.push('tags: []');
  }

  if (audioRelPath) {
    fm.push(`audio_file: ${yamlEscape(audioRelPath)}`);
  }
  fm.push('---', '');

  const bodyLines = [`# ${title}`, ''];
  if (idea.body && idea.body.trim()) {
    bodyLines.push(idea.body.trim(), '');
  } else if (audioRelPath) {
    bodyLines.push('*(Voice capture — audio attached)*', '');
  }

  if (audioRelPath) {
    bodyLines.push(`> Voice clip: [${audioRelPath}](./${audioRelPath})`, '');
  }

  const followUps = [...(idea.followUps || [])].sort((a, b) => a.createdAt - b.createdAt);
  if (followUps.length > 0) {
    bodyLines.push('## Follow-ups', '');
    for (const fu of followUps) {
      const ts = new Date(fu.createdAt).toISOString().replace('T', ' ').slice(0, 16);
      const fuText = (fu.body || '').trim() || '(Voice clip)';
      bodyLines.push(`- **${ts} UTC**: ${fuText}`);
    }
    bodyLines.push('');
  }

  return fm.concat(bodyLines).join('\n').trim() + '\n';
}

/* ---------------- GITHUB DIRECT ADAPTER ---------------- */

function githubHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
}

function encodeRepoPath(path) {
  return path.split('/').map(encodeURIComponent).join('/');
}

async function getGitHubFileSha(config, filePath) {
  const url = `https://api.github.com/repos/${config.githubRepo}/contents/${encodeRepoPath(filePath)}?ref=${encodeURIComponent(config.githubBranch)}`;
  const res = await fetch(url, { headers: githubHeaders(config.githubToken) });
  if (res.status === 404) return null;
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  return data?.sha || null;
}

async function putGitHubFile(config, filePath, base64Content, commitMessage, knownSha = null) {
  const url = `https://api.github.com/repos/${config.githubRepo}/contents/${encodeRepoPath(filePath)}`;
  let sha = knownSha;

  const attempt = async (currentSha, includeBranch = true) => {
    const payload = {
      message: commitMessage,
      content: base64Content
    };
    if (includeBranch && config.githubBranch) payload.branch = config.githubBranch;
    if (currentSha) payload.sha = currentSha;

    return fetch(url, {
      method: 'PUT',
      headers: githubHeaders(config.githubToken),
      body: JSON.stringify(payload)
    });
  };

  let res = await attempt(sha, true);
  // Handle brand-new empty repository where the default branch has no commits yet
  if (res.status === 404) {
    res = await attempt(null, false);
  }
  // If file already exists or SHA drifted, fetch latest SHA once and retry cleanly
  if (res.status === 409 || res.status === 422) {
    const latestSha = await getGitHubFileSha(config, filePath);
    if (latestSha) {
      res = await attempt(latestSha, true);
    }
  }

  const text = await res.text().catch(() => '');
  if (!res.ok) {
    let msg = `GitHub HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(text);
      if (parsed?.message) msg = `GitHub ${res.status}: ${parsed.message}`;
    } catch {}
    return { ok: false, error: msg };
  }

  let newSha = null;
  try {
    const parsed = JSON.parse(text);
    newSha = parsed?.content?.sha || null;
  } catch {}
  return { ok: true, sha: newSha };
}

async function pushIdeaToGitHub(idea, config) {
  const folder = (config.githubFolder || 'inbox').replace(/^\/+|\/+$/g, '');
  const shortId = (idea.clientUuid || '').slice(0, 8);
  const title = getDisplayTitle(idea);

  // Preserve original file path once synced so future edits/follow-ups update the same file
  const notePath =
    idea.remoteId && idea.remoteId.endsWith('.md')
      ? idea.remoteId
      : `${folder}/${formatDatePrefix(idea.createdAt)}_${slugify(title)}_${shortId}.md`;

  let audioRelPath = idea.audioRemoteRelPath || null;

  // Upload primary audio clip once if enabled & present
  if (config.includeAudioFile && idea.audioId && !audioRelPath) {
    const audioBlob = await getAudioBlob(idea.audioId);
    if (audioBlob && audioBlob.size > 0) {
      const ext = extensionForMime(audioBlob.type);
      const rel = `audio/${formatDatePrefix(idea.createdAt)}_${shortId}.${ext}`;
      const fullAudioPath = `${folder}/${rel}`;
      const audioB64 = await blobToBase64(audioBlob);
      const audioRes = await putGitHubFile(
        config,
        fullAudioPath,
        audioB64,
        `Capt audio: ${title.slice(0, 60)}`
      );
      if (!audioRes.ok) {
        return audioRes;
      }
      audioRelPath = rel;
    }
  }

  const markdown = buildSecondBrainMarkdown(idea, audioRelPath);
  const mdB64 = utf8ToBase64(markdown);
  const commitMsg = `${idea.remoteId ? 'Update' : 'Capture'}: ${title.slice(0, 68)}`;

  const noteRes = await putGitHubFile(config, notePath, mdB64, commitMsg, idea.remoteSha || null);
  if (!noteRes.ok) return noteRes;

  return {
    ok: true,
    remoteId: notePath,
    remoteSha: noteRes.sha,
    audioRemoteRelPath: audioRelPath
  };
}

async function testGitHubConnection(config) {
  if (!config.githubRepo || !config.githubRepo.includes('/')) {
    return { ok: false, error: 'Enter repository as owner/repo (e.g. iron-corr/second-brain-data).' };
  }
  if (!config.githubToken) {
    return { ok: false, error: 'Paste your GitHub Personal Access Token first.' };
  }

  try {
    const res = await fetch(`https://api.github.com/repos/${config.githubRepo}`, {
      headers: githubHeaders(config.githubToken)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, error: `GitHub ${res.status}: ${data.message || 'Check token & repo access'}` };
    }
    if (data.permissions && data.permissions.push === false) {
      return { ok: false, error: 'Token only has read access — enable Contents: Read and write.' };
    }
    return {
      ok: true,
      message: `Connected to ${data.full_name} (${data.private ? 'private' : 'public'}) → /${config.githubFolder || 'inbox'}`
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Network error reaching GitHub API.' };
  }
}

/* ---------------- WEBHOOK / REST FALLBACK ---------------- */

export function buildIdeaPayload(idea) {
  return {
    event: 'spark.idea.upsert',
    schemaVersion: 1,
    source: 'capt-pwa',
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

async function pushIdeaToWebhook(idea, config) {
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
      form.append('audio', primaryAudio, `${idea.clientUuid}.${extensionForMime(primaryAudio.type)}`);
    }
    const followUps = idea.followUps || [];
    for (let i = 0; i < followUps.length; i++) {
      const fu = followUps[i];
      if (!fu.audioId) continue;
      const fuBlob = await getAudioBlob(fu.audioId);
      if (fuBlob) {
        form.append(`followup_audio_${i}`, fuBlob, `${fu.clientUuid}.${extensionForMime(fuBlob.type)}`);
      }
    }
    body = form;
  } else {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(payload);
  }

  try {
    const res = await fetch(config.endpointUrl, { method: 'POST', headers, body });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 140) || res.statusText}` };
    }
    let remoteId = null;
    try {
      const parsed = JSON.parse(text);
      remoteId = parsed.id || parsed.remoteId || parsed.remote_id || null;
    } catch {}
    return { ok: true, remoteId };
  } catch (err) {
    return { ok: false, error: `${err?.message || 'Network or CORS error'}` };
  }
}

async function testWebhookEndpoint(config) {
  if (!isCloudConfigured(config)) {
    return { ok: false, error: 'Enter a valid http:// or https:// endpoint URL.' };
  }
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (config.authHeaderValue) {
    headers[config.authHeaderName || 'Authorization'] = config.authHeaderValue;
  }
  try {
    const res = await fetch(config.endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ event: 'capt.ping', source: 'capt-pwa', timestamp: Date.now() })
    });
    return res.ok
      ? { ok: true, message: 'Webhook endpoint connected!' }
      : { ok: false, error: `Endpoint replied with HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, error: `${err?.message || 'Request blocked'} (check server CORS)` };
  }
}

/* ---------------- UNIFIED SYNC ORCHESTRATOR ---------------- */

export async function pushIdeaToCloud(idea, config = loadCloudConfig()) {
  if (!isCloudConfigured(config)) {
    return {
      ok: false,
      error:
        config.provider === 'github'
          ? 'Paste your GitHub token in Cloud Sync settings.'
          : 'Cloud endpoint URL is not configured.'
    };
  }
  if (config.provider === 'webhook') {
    return pushIdeaToWebhook(idea, config);
  }
  return pushIdeaToGitHub(idea, config);
}

export async function testCloudEndpoint(config) {
  return config.provider === 'webhook'
    ? testWebhookEndpoint(config)
    : testGitHubConnection(config);
}

export async function syncSingleIdea(clientUuid, onStateChange) {
  const config = loadCloudConfig();
  if (!isCloudConfigured(config)) {
    return { ok: false, error: 'Configure Cloud Sync first.' };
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
    if (result.remoteSha) idea.remoteSha = result.remoteSha;
    if (result.audioRemoteRelPath) idea.audioRemoteRelPath = result.audioRemoteRelPath;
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
