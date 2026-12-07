const DB_NAME = 'spark_voice_pwa_db';
const DB_VERSION = 1;
const STORE_IDEAS = 'ideas';
const STORE_AUDIO = 'audioBlobs';

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_IDEAS)) {
        const store = db.createObjectStore(STORE_IDEAS, { keyPath: 'clientUuid' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_AUDIO)) {
        db.createObjectStore(STORE_AUDIO, { keyPath: 'audioId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export function generateUuid() {
  if (crypto && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function extractHashtags(text = '') {
  const matches = text.matchAll(/(^|[^\w])#([A-Za-z0-9_\-]{1,32})/g);
  const set = new Set();
  for (const m of matches) {
    set.add(m[2].toLowerCase());
  }
  return Array.from(set);
}

export function getDisplayTitle(idea) {
  if (idea.title && idea.title.trim()) return idea.title.trim();
  const firstLine = (idea.body || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (firstLine) {
    return firstLine.length > 72 ? firstLine.slice(0, 69).trimEnd() + '…' : firstLine;
  }
  return idea.inputType === 'VOICE' ? 'Voice Spark' : 'Untitled Spark';
}

export async function getAllIdeas() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_IDEAS, 'readonly');
    const req = tx.objectStore(STORE_IDEAS).getAll();
    req.onsuccess = () => {
      const items = req.result || [];
      items.sort((a, b) => {
        if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      });
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function getIdeaByUuid(clientUuid) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_IDEAS, 'readonly');
    const req = tx.objectStore(STORE_IDEAS).get(clientUuid);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function saveIdea(idea) {
  const db = await openDb();
  const tx = db.transaction(STORE_IDEAS, 'readwrite');
  tx.objectStore(STORE_IDEAS).put(idea);
  await txDone(tx);
  return idea;
}

export async function saveAudioBlob(audioId, blob) {
  if (!blob) return null;
  const db = await openDb();
  const tx = db.transaction(STORE_AUDIO, 'readwrite');
  tx.objectStore(STORE_AUDIO).put({
    audioId,
    blob,
    mimeType: blob.type || 'audio/webm',
    savedAt: Date.now()
  });
  await txDone(tx);
  return audioId;
}

export async function getAudioBlob(audioId) {
  if (!audioId) return null;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_AUDIO, 'readonly');
    const req = tx.objectStore(STORE_AUDIO).get(audioId);
    req.onsuccess = () => resolve(req.result ? req.result.blob : null);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteAudioBlob(audioId) {
  if (!audioId) return;
  const db = await openDb();
  const tx = db.transaction(STORE_AUDIO, 'readwrite');
  tx.objectStore(STORE_AUDIO).delete(audioId);
  await txDone(tx);
}

export async function deleteIdeaAndAudio(idea) {
  const db = await openDb();
  const tx = db.transaction([STORE_IDEAS, STORE_AUDIO], 'readwrite');
  tx.objectStore(STORE_IDEAS).delete(idea.clientUuid);
  const audioStore = tx.objectStore(STORE_AUDIO);
  if (idea.audioId) audioStore.delete(idea.audioId);
  for (const fu of idea.followUps || []) {
    if (fu.audioId) audioStore.delete(fu.audioId);
  }
  await txDone(tx);
}

export function formatIdeaMarkdown(idea) {
  const created = new Date(idea.createdAt).toLocaleString();
  const meta = [`Status: ${idea.status}`, `Captured: ${created}`];
  if (idea.tags?.length) meta.push(`Tags: ${idea.tags.map((t) => `#${t}`).join(' ')}`);

  const lines = [`# ${getDisplayTitle(idea)}`, '', `> ${meta.join(' · ')}`, ''];
  if (idea.body && idea.body.trim()) {
    lines.push(idea.body.trim(), '');
  }
  if (idea.followUps?.length) {
    lines.push('## Follow-ups', '');
    for (const fu of idea.followUps) {
      const ts = new Date(fu.createdAt).toLocaleString();
      lines.push(`- **${ts}**: ${(fu.body || '').trim() || '(Voice clip)'}`);
    }
    lines.push('');
  }
  return lines.join('\n').trim();
}
