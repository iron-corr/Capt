import {
  deleteAudioBlob,
  deleteIdeaAndAudio,
  extractHashtags,
  formatIdeaMarkdown,
  generateUuid,
  getAllIdeas,
  getAudioBlob,
  getDisplayTitle,
  getIdeaByUuid,
  saveAudioBlob,
  saveIdea
} from './db.js';
import {
  flushPendingOutbox,
  isCloudConfigured,
  loadCloudConfig,
  saveCloudConfig,
  syncSingleIdea,
  testCloudEndpoint
} from './sync.js';
import { transcribeAudioBlob } from './transcriber.js';
import {
  AudioPlaybackController,
  getDefaultVoiceMode,
  hasBrowserSpeechApi,
  IS_MOBILE,
  setSavedVoiceMode,
  VoiceRecorderController
} from './voice.js';

const STATUSES = [
  { id: 'SPARK', label: 'Spark', color: '#fbbf24' },
  { id: 'EXPLORING', label: 'Exploring', color: '#60a5fa' },
  { id: 'ACTIONABLE', label: 'Actionable', color: '#2dd4bf' },
  { id: 'PARKED', label: 'Parked', color: '#7a7a8c' }
];

const state = {
  ideas: [],
  activeTab: 'INBOX',
  selectedStatus: null,
  selectedTag: null,
  searchOpen: false,
  searchQuery: '',
  selectedIdeaUuid: null,
  showResurface: true,
  resurfaceSeed: Math.floor(Date.now() / (1000 * 60 * 60 * 12)),
  cloudConfig: loadCloudConfig(),
  playback: { activeAudioId: null, isPlaying: false, positionMs: 0, durationMs: 0 },
  detailDirty: false,
  transcribing: new Map()
};

const els = {
  inboxView: document.getElementById('inbox-view'),
  detailView: document.getElementById('detail-view'),
  ideaCount: document.getElementById('idea-count'),
  offlinePill: document.getElementById('offline-pill'),
  tabInbox: document.getElementById('tab-inbox'),
  tabArchive: document.getElementById('tab-archive'),
  btnCloudSettings: document.getElementById('btn-cloud-settings'),
  cloudHeaderIcon: document.getElementById('cloud-header-icon'),
  cloudPendingDot: document.getElementById('cloud-pending-dot'),
  btnExportMenu: document.getElementById('btn-export-menu'),
  filterRail: document.getElementById('filter-rail'),
  inboxList: document.getElementById('inbox-list'),
  searchBarWrap: document.getElementById('search-bar-wrap'),
  searchInput: document.getElementById('search-input'),
  btnCloseSearch: document.getElementById('btn-close-search'),
  btnToggleSearch: document.getElementById('btn-toggle-search'),
  btnHeroMic: document.getElementById('btn-hero-mic'),
  btnQuickText: document.getElementById('btn-quick-text'),
  btnDetailBack: document.getElementById('btn-detail-back'),
  btnDetailSave: document.getElementById('btn-detail-save'),
  btnDetailPin: document.getElementById('btn-detail-pin'),
  btnDetailShare: document.getElementById('btn-detail-share'),
  btnDetailArchive: document.getElementById('btn-detail-archive'),
  btnDetailDelete: document.getElementById('btn-detail-delete'),
  detailContent: document.getElementById('detail-content'),
  btnFollowUpVoice: document.getElementById('btn-followup-voice'),
  btnFollowUpText: document.getElementById('btn-followup-text'),
  sheetBackdrop: document.getElementById('sheet-backdrop'),
  sheetPanel: document.getElementById('sheet-panel'),
  toast: document.getElementById('toast')
};

const audioPlayer = new AudioPlaybackController((playback) => {
  state.playback = playback;
  updatePlaybackUiOnly();
});

let activeRecorder = null;
let toastTimer = null;

function haptic(ms = 12) {
  try {
    if (navigator.vibrate) navigator.vibrate(ms);
  } catch {}
}

function escapeHtml(str = '') {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatDuration(ms = 0) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const s = String(totalSec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function formatRelative(ts) {
  const diff = Math.max(0, Date.now() - ts);
  const min = Math.floor(diff / 60000);
  const hr = Math.floor(diff / 3600000);
  const day = Math.floor(diff / 86400000);
  if (min < 1) return 'Just now';
  if (min < 60) return `${min}m ago`;
  if (hr < 24) return `${hr}h ago`;
  if (day === 1) return 'Yesterday';
  if (day < 7) return `${day}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function statusMeta(id) {
  return STATUSES.find((s) => s.id === id) || STATUSES[0];
}

function showToast(message, actionLabel = null, onAction = null) {
  clearTimeout(toastTimer);
  els.toast.innerHTML = '';
  const span = document.createElement('span');
  span.textContent = message;
  els.toast.appendChild(span);

  if (actionLabel && onAction) {
    const btn = document.createElement('button');
    btn.textContent = actionLabel;
    btn.onclick = () => {
      els.toast.classList.add('hidden');
      onAction();
    };
    els.toast.appendChild(btn);
  }

  els.toast.classList.remove('hidden');
  toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 3200);
}

function shouldAutoQueueSync() {
  const cfg = state.cloudConfig;
  return Boolean(cfg.enabled && isCloudConfigured(cfg) && cfg.autoSyncOnCapture);
}

async function refreshIdeas() {
  state.ideas = await getAllIdeas();
  renderAll();
}

async function runAutoTranscriptionForIdea(ideaUuid, blob, overwrite = false) {
  if (!blob) return;
  state.transcribing.set(ideaUuid, 'Transcribing audio on-device…');
  renderAll();

  try {
    const text = await transcribeAudioBlob(blob, (msg) => {
      state.transcribing.set(ideaUuid, msg);
      renderAll();
    });
    const latest = await getIdeaByUuid(ideaUuid);
    if (latest && text) {
      if (overwrite || !latest.body || !latest.body.trim()) {
        latest.body = text;
        latest.tags = Array.from(new Set([...(latest.tags || []), ...extractHashtags(`${latest.title}\n${text}`)]));
        latest.updatedAt = Date.now();
        if (shouldAutoQueueSync()) latest.syncStatus = 'PENDING';
        await saveIdea(latest);
        if (shouldAutoQueueSync()) flushPendingOutbox(refreshIdeas);
        showToast('Transcript ready');
      }
    } else if (!text) {
      showToast('No speech detected in clip');
    }
  } catch (err) {
    showToast(`Auto-transcribe failed: ${err?.message || 'error'}`);
  } finally {
    state.transcribing.delete(ideaUuid);
    await refreshIdeas();
  }
}

async function runAutoTranscriptionForFollowUp(ideaUuid, followUpUuid, blob) {
  if (!blob) return;
  state.transcribing.set(followUpUuid, 'Transcribing follow-up…');
  renderAll();

  try {
    const text = await transcribeAudioBlob(blob, (msg) => {
      state.transcribing.set(followUpUuid, msg);
      renderAll();
    });
    const latest = await getIdeaByUuid(ideaUuid);
    const fu = latest?.followUps?.find((f) => f.clientUuid === followUpUuid);
    if (latest && fu && text && !fu.body?.trim()) {
      fu.body = text;
      latest.updatedAt = Date.now();
      if (shouldAutoQueueSync()) latest.syncStatus = 'PENDING';
      await saveIdea(latest);
      if (shouldAutoQueueSync()) flushPendingOutbox(refreshIdeas);
      showToast('Follow-up transcribed');
    }
  } catch {
    // Non-fatal: audio clip remains saved
  } finally {
    state.transcribing.delete(followUpUuid);
    await refreshIdeas();
  }
}

function updateOnlineBadge() {
  els.offlinePill.classList.toggle('hidden', navigator.onLine);
}

function renderAll() {
  updateOnlineBadge();
  renderCloudHeaderIndicator();
  if (state.selectedIdeaUuid) {
    els.inboxView.classList.remove('active');
    els.detailView.classList.add('active');
    renderDetail();
  } else {
    els.detailView.classList.remove('active');
    els.inboxView.classList.add('active');
    renderInbox();
  }
}

function renderCloudHeaderIndicator() {
  const cfg = state.cloudConfig;
  const pendingCount = state.ideas.filter(
    (i) => i.syncStatus === 'PENDING' || i.syncStatus === 'FAILED' || i.syncStatus === 'SYNCING'
  ).length;

  const active = cfg.enabled && isCloudConfigured(cfg);
  els.cloudHeaderIcon.style.color = !active
    ? 'var(--text-muted)'
    : pendingCount > 0
      ? 'var(--amber)'
      : 'var(--teal)';
  els.cloudPendingDot.classList.toggle('hidden', pendingCount === 0);
}

function getFilteredIdeas() {
  const inTab = state.ideas.filter((i) =>
    state.activeTab === 'ARCHIVE' ? Boolean(i.isArchived) : !i.isArchived
  );
  const q = state.searchQuery.trim().toLowerCase();

  return {
    tabIdeas: inTab,
    filtered: inTab.filter((item) => {
      if (state.selectedStatus && item.status !== state.selectedStatus) return false;
      if (state.selectedTag && !(item.tags || []).includes(state.selectedTag)) return false;
      if (!q) return true;
      return (
        (item.title || '').toLowerCase().includes(q) ||
        (item.body || '').toLowerCase().includes(q) ||
        (item.tags || []).some((t) => t.toLowerCase().includes(q)) ||
        (item.followUps || []).some((f) => (f.body || '').toLowerCase().includes(q))
      );
    })
  };
}

function renderInbox() {
  els.tabInbox.classList.toggle('active', state.activeTab === 'INBOX');
  els.tabArchive.classList.toggle('active', state.activeTab === 'ARCHIVE');
  els.btnToggleSearch.classList.toggle('active', state.searchOpen);
  els.searchBarWrap.classList.toggle('hidden', !state.searchOpen);

  const { tabIdeas, filtered } = getFilteredIdeas();
  els.ideaCount.textContent = `${filtered.length} ${filtered.length === 1 ? 'idea' : 'ideas'} · v4`;

  // Filter rail
  const allTags = Array.from(new Set(tabIdeas.flatMap((i) => i.tags || []))).sort();
  const chips = [
    `<button class="chip ${!state.selectedStatus && !state.selectedTag ? 'active' : ''}" data-filter="all">All</button>`
  ];
  for (const st of STATUSES) {
    const active = state.selectedStatus === st.id ? 'active' : '';
    chips.push(
      `<button class="chip ${active}" style="--chip-color:${st.color}" data-status="${st.id}">${st.label}</button>`
    );
  }
  for (const tag of allTags) {
    const active = state.selectedTag === tag ? 'active' : '';
    chips.push(
      `<button class="chip ${active}" data-tag="${escapeHtml(tag)}">#${escapeHtml(tag)}</button>`
    );
  }
  els.filterRail.innerHTML = chips.join('');

  // Feed content
  if (filtered.length === 0) {
    const hasFilters = Boolean(state.searchQuery.trim() || state.selectedStatus || state.selectedTag);
    const title = hasFilters
      ? 'No matching ideas'
      : state.activeTab === 'ARCHIVE'
        ? 'Archive is empty'
        : 'Tap the mic to capture a spark';
    const sub = hasFilters
      ? 'Try clearing your search or status filter.'
      : state.activeTab === 'ARCHIVE'
        ? 'Archived ideas live here safely out of your Inbox.'
        : 'Speak freely — Capt records your voice, transcribes live, and works offline.';
    els.inboxList.innerHTML = `
      <div class="empty-state">
        <div class="empty-orb">
          <svg viewBox="0 0 24 24" width="28" height="28" fill="currentColor">
            <path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm5.3-3c0 3-2.54 5.1-5.3 5.1S6.7 14 6.7 11H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c3.28-.49 6-3.31 6-6.72h-1.7z"/>
          </svg>
        </div>
        <h2>${title}</h2>
        <p>${sub}</p>
      </div>`;
    return;
  }

  const parts = [];

  // Spark Review banner when >= 3 ideas in Inbox
  if (state.activeTab === 'INBOX' && state.showResurface && tabIdeas.length >= 3 && !state.searchQuery.trim()) {
    const older = tabIdeas.slice(2);
    const pick = older[((state.resurfaceSeed % older.length) + older.length) % older.length];
    if (pick) {
      parts.push(`
        <div class="resurface-card" data-open="${pick.clientUuid}">
          <div class="resurface-top">
            <span class="resurface-label">✦ Spark Review · Revisit an older thought</span>
            <div class="resurface-actions">
              <button class="micro-btn" data-resurface="shuffle" title="Another idea">↻</button>
              <button class="micro-btn" data-resurface="dismiss" title="Dismiss">✕</button>
            </div>
          </div>
          <h3 class="card-title">${escapeHtml(getDisplayTitle(pick))}</h3>
        </div>
      `);
    }
  }

  for (const item of filtered) {
    const st = statusMeta(item.status);
    const title = getDisplayTitle(item);
    const showSnippet = item.body && item.body.trim() && item.body.trim() !== title.trim();
    const isPlaying = state.playback.activeAudioId === item.audioId && state.playback.isPlaying;
    const isAudioActive = state.playback.activeAudioId === item.audioId;
    const displayDur = isAudioActive && state.playback.positionMs > 0
      ? state.playback.positionMs
      : item.audioDurationMs || 0;

    let syncBadge = '';
    if (item.syncStatus === 'SYNCED') syncBadge = `<span title="Synced" style="color:var(--teal)">☁</span>`;
    else if (item.syncStatus === 'PENDING' || item.syncStatus === 'SYNCING') syncBadge = `<span title="Queued for sync" style="color:var(--amber)">↑</span>`;
    else if (item.syncStatus === 'FAILED') syncBadge = `<span title="Sync failed" style="color:var(--record)">!</span>`;

    const footerPills = [];
    const transcribingMsg = state.transcribing.get(item.clientUuid);
    if (transcribingMsg) {
      footerPills.push(`<span class="sync-pill pending">✦ ${escapeHtml(transcribingMsg)}</span>`);
    }
    if (item.audioId) {
      footerPills.push(`
        <button class="audio-pill ${isAudioActive ? 'playing' : ''}" data-play-audio="${item.audioId}" data-dur="${item.audioDurationMs || 0}">
          <span class="audio-pill-play">${isPlaying ? '❚❚' : '▶'}</span>
          <span class="audio-pill-time">${formatDuration(displayDur)}</span>
        </button>
      `);
    }
    if (item.followUps?.length) {
      footerPills.push(`<span class="thread-pill">💬 ${item.followUps.length}</span>`);
    }
    for (const tag of item.tags || []) {
      footerPills.push(`<span class="tag-pill">#${escapeHtml(tag)}</span>`);
    }

    parts.push(`
      <article class="idea-card ${item.isPinned ? 'pinned' : ''}" data-open="${item.clientUuid}">
        <div class="card-meta">
          <div class="card-meta-left">
            <span class="status-dot" style="background:${st.color}"></span>
            <span style="color:${st.color};font-weight:600">${st.label}</span>
            <span>· ${formatRelative(item.updatedAt)}</span>
          </div>
          <div class="card-meta-right">
            ${syncBadge}
            <button class="micro-btn" data-quick-pin="${item.clientUuid}" title="${item.isPinned ? 'Unpin' : 'Pin'}" style="${item.isPinned ? 'color:var(--accent)' : ''}">📌</button>
            <button class="micro-btn" data-quick-archive="${item.clientUuid}" title="${item.isArchived ? 'Restore' : 'Archive'}">${item.isArchived ? '↩' : '📥'}</button>
          </div>
        </div>
        <h3 class="card-title">${escapeHtml(title)}</h3>
        ${showSnippet ? `<p class="card-body">${escapeHtml(item.body)}</p>` : ''}
        ${footerPills.length ? `<div class="card-footer">${footerPills.join('')}</div>` : ''}
      </article>
    `);
  }

  els.inboxList.innerHTML = parts.join('');
}

function renderDetail() {
  const idea = state.ideas.find((i) => i.clientUuid === state.selectedIdeaUuid);
  if (!idea) {
    state.selectedIdeaUuid = null;
    renderAll();
    return;
  }

  els.btnDetailPin.style.color = idea.isPinned ? 'var(--accent)' : 'var(--text-muted)';
  els.btnDetailSave.classList.toggle('hidden', !state.detailDirty);

  const syncClass =
    idea.syncStatus === 'SYNCED'
      ? 'synced'
      : idea.syncStatus === 'PENDING' || idea.syncStatus === 'SYNCING'
        ? 'pending'
        : idea.syncStatus === 'FAILED'
          ? 'failed'
          : '';
  const syncLabel =
    idea.syncStatus === 'SYNCED'
      ? '☁ Synced'
      : idea.syncStatus === 'SYNCING'
        ? '↑ Syncing…'
        : idea.syncStatus === 'PENDING'
          ? '↑ Queued · Sync'
          : idea.syncStatus === 'FAILED'
            ? '! Retry Sync'
            : '↑ Send to Cloud';

  const isAudioActive = idea.audioId && state.playback.activeAudioId === idea.audioId;
  const isPlaying = isAudioActive && state.playback.isPlaying;
  const posMs = isAudioActive ? state.playback.positionMs : 0;
  const durMs = isAudioActive && state.playback.durationMs > 0 ? state.playback.durationMs : idea.audioDurationMs || 0;
  const progress = durMs > 0 ? Math.min(100, Math.round((posMs / durMs) * 100)) : 0;

  const statusChips = STATUSES.map((st) => {
    const active = idea.status === st.id ? 'active' : '';
    return `<button class="chip ${active}" style="--chip-color:${st.color}" data-detail-status="${st.id}">${st.label}</button>`;
  }).join('');

  const tagPills = (idea.tags || [])
    .map(
      (t) =>
        `<span class="tag-removable">#${escapeHtml(t)} <button class="micro-btn" data-remove-tag="${escapeHtml(t)}">✕</button></span>`
    )
    .join('');

  const followUps = [...(idea.followUps || [])].sort((a, b) => a.createdAt - b.createdAt);
  const followUpCards = followUps.length
    ? followUps
        .map((fu) => {
          const fuActive = fu.audioId && state.playback.activeAudioId === fu.audioId;
          const fuPlaying = fuActive && state.playback.isPlaying;
          const fuDur = fuActive && state.playback.positionMs > 0 ? state.playback.positionMs : fu.audioDurationMs || 0;
          return `
            <div class="followup-card">
              <div class="card-meta" style="margin:0">
                <span>${formatRelative(fu.createdAt)}</span>
                <button class="micro-btn" data-delete-followup="${fu.clientUuid}" title="Delete follow-up">✕</button>
              </div>
              ${
                fu.audioId
                  ? `<button class="audio-pill ${fuActive ? 'playing' : ''}" data-play-audio="${fu.audioId}" data-dur="${fu.audioDurationMs || 0}">
                      <span class="audio-pill-play">${fuPlaying ? '❚❚' : '▶'}</span>
                      <span class="audio-pill-time">${formatDuration(fuDur)}</span>
                    </button>`
                  : ''
              }
              ${
                state.transcribing.has(fu.clientUuid)
                  ? `<span class="sync-pill pending">✦ ${escapeHtml(state.transcribing.get(fu.clientUuid))}</span>`
                  : ''
              }
              ${fu.body ? `<div style="font-size:14px;line-height:1.5;white-space:pre-wrap">${escapeHtml(fu.body)}</div>` : ''}
            </div>
          `;
        })
        .join('')
    : `<div class="followup-card" style="color:var(--text-muted);font-size:14px">Append follow-up voice or text thoughts below to evolve this idea over time.</div>`;

  els.detailContent.innerHTML = `
    <div class="filter-rail" style="padding:0">${statusChips}</div>

    <div class="detail-meta-row">
      <span>Captured ${formatRelative(idea.createdAt)}</span>
      <button id="btn-detail-sync" class="sync-pill ${syncClass}">${syncLabel}</button>
    </div>

    ${
      idea.syncStatus === 'FAILED' && idea.lastSyncError
        ? `<div class="status-banner err">${escapeHtml(idea.lastSyncError)}</div>`
        : ''
    }

    <input id="detail-title-input" class="detail-title-input" value="${escapeHtml(idea.title || '')}" placeholder="${escapeHtml(getDisplayTitle(idea))}" />

    ${
      idea.audioId
        ? `<div class="full-player">
            <button class="full-player-btn" data-play-audio="${idea.audioId}" data-dur="${idea.audioDurationMs || 0}">
              ${isPlaying ? '❚❚' : '▶'}
            </button>
            <div class="full-player-track">
              <input id="detail-audio-slider" type="range" min="0" max="100" value="${progress}" ${isAudioActive ? '' : 'disabled'} />
              <div class="full-player-times">
                <span id="detail-audio-pos">${formatDuration(posMs)}</span>
                <span id="detail-audio-dur">${formatDuration(durMs)}</span>
              </div>
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:8px">
            <button id="btn-detail-transcribe" class="sync-pill ${state.transcribing.has(idea.clientUuid) ? 'pending' : ''}" ${state.transcribing.has(idea.clientUuid) ? 'disabled' : ''}>
              ✦ ${escapeHtml(state.transcribing.get(idea.clientUuid) || (idea.body?.trim() ? 'Re-transcribe Audio' : 'Auto-Transcribe Audio'))}
            </button>
          </div>`
        : ''
    }

    <textarea id="detail-body-input" class="detail-body-input" placeholder="Add notes or edit transcript (use #tags inline)…">${escapeHtml(idea.body || '')}</textarea>

    <div class="tags-row">
      ${tagPills}
      <button id="btn-add-tag" class="tag-add-btn">+ Tag</button>
    </div>

    <div class="thread-header">
      <h3>Idea Thread</h3>
      <span style="font-size:12px;color:var(--text-muted)">${followUps.length} follow-up${followUps.length === 1 ? '' : 's'}</span>
    </div>
    ${followUpCards}
  `;

  const titleEl = document.getElementById('detail-title-input');
  const bodyEl = document.getElementById('detail-body-input');
  const markDirty = () => {
    state.detailDirty =
      titleEl.value.trim() !== (idea.title || '').trim() ||
      bodyEl.value.trim() !== (idea.body || '').trim();
    els.btnDetailSave.classList.toggle('hidden', !state.detailDirty);
  };
  titleEl.addEventListener('input', markDirty);
  bodyEl.addEventListener('input', markDirty);

  const slider = document.getElementById('detail-audio-slider');
  if (slider) {
    slider.addEventListener('input', (e) => {
      audioPlayer.seek(Number(e.target.value) / 100);
    });
  }
}

function updatePlaybackUiOnly() {
  if (!state.selectedIdeaUuid) {
    renderInbox();
    return;
  }
  // Avoid clobbering text input focus while scrubbing/playing in detail view
  const idea = state.ideas.find((i) => i.clientUuid === state.selectedIdeaUuid);
  if (!idea) return;
  const activeId = state.playback.activeAudioId;
  const slider = document.getElementById('detail-audio-slider');
  const posEl = document.getElementById('detail-audio-pos');
  const durEl = document.getElementById('detail-audio-dur');
  const playBtn = els.detailContent.querySelector(`.full-player-btn[data-play-audio="${idea.audioId}"]`);

  if (idea.audioId && slider && posEl && durEl && playBtn) {
    const isThis = activeId === idea.audioId;
    playBtn.textContent = isThis && state.playback.isPlaying ? '❚❚' : '▶';
    slider.disabled = !isThis;
    const dur = isThis && state.playback.durationMs > 0 ? state.playback.durationMs : idea.audioDurationMs || 0;
    const pos = isThis ? state.playback.positionMs : 0;
    slider.value = dur > 0 ? String(Math.min(100, Math.round((pos / dur) * 100))) : '0';
    posEl.textContent = formatDuration(pos);
    durEl.textContent = formatDuration(dur);
  }

  // Update follow-up audio pills without rebuilding inputs
  els.detailContent.querySelectorAll('.audio-pill[data-play-audio]').forEach((pill) => {
    const aid = pill.getAttribute('data-play-audio');
    const isThis = activeId === aid;
    pill.classList.toggle('playing', isThis);
    const playIcon = pill.querySelector('.audio-pill-play');
    const timeEl = pill.querySelector('.audio-pill-time');
    if (playIcon) playIcon.textContent = isThis && state.playback.isPlaying ? '❚❚' : '▶';
    if (timeEl) {
      const baseDur = Number(pill.getAttribute('data-dur') || 0);
      timeEl.textContent = formatDuration(isThis && state.playback.positionMs > 0 ? state.playback.positionMs : baseDur);
    }
  });
}

async function saveDetailEdits() {
  const idea = state.ideas.find((i) => i.clientUuid === state.selectedIdeaUuid);
  if (!idea) return;
  const titleEl = document.getElementById('detail-title-input');
  const bodyEl = document.getElementById('detail-body-input');
  if (!titleEl || !bodyEl) return;

  idea.title = titleEl.value.trim();
  idea.body = bodyEl.value.trim();
  idea.tags = Array.from(new Set([...(idea.tags || []), ...extractHashtags(`${idea.title}\n${idea.body}`)]));
  idea.updatedAt = Date.now();
  if (shouldAutoQueueSync()) idea.syncStatus = 'PENDING';
  await saveIdea(idea);
  state.detailDirty = false;
  await refreshIdeas();
  if (shouldAutoQueueSync()) flushPendingOutbox(refreshIdeas);
}

/* ---------------- SHEETS ---------------- */

function openSheet(html) {
  els.sheetPanel.innerHTML = `<div class="sheet-handle"></div>${html}`;
  els.sheetBackdrop.classList.remove('hidden');
}

function closeSheet() {
  if (activeRecorder) {
    activeRecorder.cancel();
    activeRecorder = null;
  }
  els.sheetBackdrop.classList.add('hidden');
  els.sheetPanel.innerHTML = '';
}

function drawWaveform(canvas, bars) {
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 300;
  const h = canvas.clientHeight || 50;
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const count = bars.length;
  const gap = 4;
  const barW = Math.max(3, (w - gap * (count - 1)) / count);
  const mid = h / 2;

  bars.forEach((amp, idx) => {
    const clamped = Math.max(0.08, Math.min(1, amp));
    const bh = Math.max(6, h * clamped);
    const x = idx * (barW + gap);
    const y = mid - bh / 2;
    ctx.fillStyle = `rgba(167, 139, 250, ${0.42 + clamped * 0.58})`;
    ctx.beginPath();
    ctx.roundRect(x, y, barW, bh, barW / 2);
    ctx.fill();
  });
}

async function openVoiceCaptureSheet(target = 'NEW_IDEA', overrideMode = null) {
  audioPlayer.stop();
  haptic(18);
  const isNew = target === 'NEW_IDEA';
  let selectedStatus = 'SPARK';
  let selectedMode = overrideMode || getDefaultVoiceMode();
  let finalizedBlob = null;
  let finalizedDurationMs = 0;
  let isReviewMode = false;

  const modeButtonsHtml = IS_MOBILE
    ? `
      <div class="segmented" id="vc-mode-switch" style="align-self:flex-start">
        ${
          hasBrowserSpeechApi()
            ? `<button class="seg-btn ${selectedMode === 'live' ? 'active' : ''}" data-vc-mode="live">Live Text</button>`
            : ''
        }
        <button class="seg-btn ${selectedMode === 'audio_ai' ? 'active' : ''}" data-vc-mode="audio_ai">Audio + AI</button>
      </div>
    `
    : `
      <div class="segmented" id="vc-mode-switch" style="align-self:flex-start">
        ${
          hasBrowserSpeechApi()
            ? `<button class="seg-btn ${selectedMode === 'both' ? 'active' : ''}" data-vc-mode="both">Live + Audio</button>`
            : ''
        }
        <button class="seg-btn ${selectedMode === 'audio_ai' ? 'active' : ''}" data-vc-mode="audio_ai">Audio + AI</button>
      </div>
    `;

  openSheet(`
    <div class="sheet-head">
      <div class="sheet-title-row">
        <span id="vc-dot" class="rec-dot live"></span>
        <span>${isNew ? 'Voice Capt' : 'Voice Follow-Up'}</span>
        <span id="vc-timer" class="rec-timer">00:00</span>
      </div>
      <button id="vc-close" class="icon-btn" aria-label="Cancel">✕</button>
    </div>
    ${modeButtonsHtml}
    <p id="vc-hint" class="hint-text">Listening…</p>
    <div id="vc-error" class="status-banner err hidden"></div>
    <div id="vc-wave-wrap" class="waveform-box">
      <canvas id="vc-canvas" class="waveform-canvas"></canvas>
    </div>
    <textarea id="vc-transcript" class="sheet-textarea" placeholder="${
      selectedMode === 'audio_ai'
        ? 'Speak freely — audio will auto-transcribe on-device when you stop…'
        : 'Speak your idea… live transcript appears here automatically.'
    }"></textarea>
    ${
      isNew
        ? `<div id="vc-status-row" class="filter-rail" style="padding:0">
            ${STATUSES.map(
              (s) =>
                `<button class="chip ${s.id === selectedStatus ? 'active' : ''}" style="--chip-color:${s.color}" data-vc-status="${s.id}">${s.label}</button>`
            ).join('')}
          </div>`
        : ''
    }
    <div id="vc-actions-live" class="sheet-row">
      <button id="vc-stop-edit" class="btn-outline flex-1">Stop & Edit</button>
      <button id="vc-done-save" class="btn-primary flex-1">✓ Done & Save</button>
    </div>
    <button id="vc-save-final" class="btn-primary hidden">✓ Save Capt</button>
  `);

  const modeSwitchEl = document.getElementById('vc-mode-switch');
  if (modeSwitchEl) {
    modeSwitchEl.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-vc-mode]');
      if (!btn) return;
      const nextMode = btn.getAttribute('data-vc-mode');
      if (nextMode === selectedMode) return;
      setSavedVoiceMode(nextMode);
      if (activeRecorder) {
        activeRecorder.cancel();
        activeRecorder = null;
      }
      openVoiceCaptureSheet(target, nextMode);
    });
  }

  const dotEl = document.getElementById('vc-dot');
  const timerEl = document.getElementById('vc-timer');
  const hintEl = document.getElementById('vc-hint');
  const errEl = document.getElementById('vc-error');
  const waveWrap = document.getElementById('vc-wave-wrap');
  const canvas = document.getElementById('vc-canvas');
  const transcriptEl = document.getElementById('vc-transcript');
  const liveRow = document.getElementById('vc-actions-live');
  const finalSaveBtn = document.getElementById('vc-save-final');

  if (isNew) {
    document.getElementById('vc-status-row').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-vc-status]');
      if (!btn) return;
      selectedStatus = btn.getAttribute('data-vc-status');
      document.querySelectorAll('[data-vc-status]').forEach((b) =>
        b.classList.toggle('active', b.getAttribute('data-vc-status') === selectedStatus)
      );
    });
  }

  const persistVoice = async (text, blob, durationMs) => {
    const audioId = blob ? `aud_${generateUuid()}` : null;
    if (audioId && blob) await saveAudioBlob(audioId, blob);
    const trimmed = (text || '').trim();
    const needsAutoTranscribe = Boolean(blob && !trimmed);

    if (isNew) {
      const now = Date.now();
      const autoQueue = shouldAutoQueueSync() && !needsAutoTranscribe;
      const clientUuid = generateUuid();
      const idea = {
        clientUuid,
        title: '',
        body: trimmed,
        inputType: 'VOICE',
        status: selectedStatus,
        tags: extractHashtags(trimmed),
        isPinned: false,
        isArchived: false,
        audioId,
        audioDurationMs: durationMs,
        followUps: [],
        syncStatus: autoQueue ? 'PENDING' : 'LOCAL_ONLY',
        remoteId: null,
        lastSyncedAt: null,
        lastSyncError: null,
        createdAt: now,
        updatedAt: now
      };
      await saveIdea(idea);
      activeRecorder = null;
      closeSheet();
      await refreshIdeas();

      if (needsAutoTranscribe) {
        showToast('Saved — auto-transcribing voice…');
        runAutoTranscriptionForIdea(clientUuid, blob, false);
      } else {
        if (autoQueue) flushPendingOutbox(refreshIdeas);
        showToast('Voice spark saved');
      }
      return;
    } else if (state.selectedIdeaUuid) {
      const ideaUuid = state.selectedIdeaUuid;
      const idea = await getIdeaByUuid(ideaUuid);
      if (idea) {
        const followUpUuid = generateUuid();
        idea.followUps = idea.followUps || [];
        idea.followUps.push({
          clientUuid: followUpUuid,
          body: trimmed,
          inputType: 'VOICE',
          audioId,
          audioDurationMs: durationMs,
          createdAt: Date.now()
        });
        idea.updatedAt = Date.now();
        if (shouldAutoQueueSync() && !needsAutoTranscribe) idea.syncStatus = 'PENDING';
        await saveIdea(idea);
        activeRecorder = null;
        closeSheet();
        await refreshIdeas();

        if (needsAutoTranscribe) {
          showToast('Saved — auto-transcribing follow-up…');
          runAutoTranscriptionForFollowUp(ideaUuid, followUpUuid, blob);
        } else {
          if (shouldAutoQueueSync()) flushPendingOutbox(refreshIdeas);
          showToast('Voice follow-up added');
        }
        return;
      }
    }

    activeRecorder = null;
    closeSheet();
    await refreshIdeas();
  };

  activeRecorder = new VoiceRecorderController({
    mode: selectedMode,
    onUpdate: (snap) => {
      if (!isReviewMode) {
        timerEl.textContent = formatDuration(snap.elapsedMs);
        if (snap.transcript) transcriptEl.value = snap.transcript;
        drawWaveform(canvas, snap.waveform);
      }
      hintEl.textContent = snap.statusHint || '';
      hintEl.classList.toggle('hidden', !snap.statusHint);
      if (snap.error) {
        errEl.textContent = snap.error;
        errEl.classList.remove('hidden');
        dotEl.classList.remove('live');
        liveRow.classList.add('hidden');
        finalSaveBtn.classList.remove('hidden');
      }
    }
  });

  document.getElementById('vc-close').onclick = () => closeSheet();

  document.getElementById('vc-stop-edit').onclick = async () => {
    haptic(15);
    const res = await activeRecorder.stop();
    isReviewMode = true;
    finalizedBlob = res.blob;
    finalizedDurationMs = res.durationMs;
    if (res.transcript && !transcriptEl.value.trim()) transcriptEl.value = res.transcript;
    dotEl.classList.remove('live');
    timerEl.style.color = 'var(--text-muted)';
    waveWrap.classList.add('hidden');
    liveRow.classList.add('hidden');
    finalSaveBtn.classList.remove('hidden');
    transcriptEl.focus();

    if (!transcriptEl.value.trim() && res.blob) {
      hintEl.classList.remove('hidden');
      hintEl.textContent = 'Auto-transcribing on-device…';
      transcribeAudioBlob(res.blob, (msg) => {
        if (document.body.contains(hintEl)) {
          hintEl.classList.remove('hidden');
          hintEl.textContent = msg;
        }
      })
        .then((text) => {
          if (document.body.contains(transcriptEl) && text && !transcriptEl.value.trim()) {
            transcriptEl.value = text;
          }
          if (document.body.contains(hintEl)) {
            hintEl.textContent = text ? 'Transcript ready — edit or tap Save' : 'No speech detected';
          }
        })
        .catch((err) => {
          if (document.body.contains(hintEl)) {
            hintEl.textContent = `Auto-transcribe unavailable: ${err?.message || 'edit manually'}`;
          }
        });
    }
  };

  document.getElementById('vc-done-save').onclick = async () => {
    haptic(20);
    const res = await activeRecorder.stop();
    await persistVoice(transcriptEl.value || res.transcript, res.blob, res.durationMs);
  };

  finalSaveBtn.onclick = async () => {
    haptic(18);
    await persistVoice(transcriptEl.value, finalizedBlob, finalizedDurationMs);
  };

  try {
    await activeRecorder.start();
  } catch {
    // Error banner already displayed via onUpdate
  }
}

function openTextCaptureSheet(target = 'NEW_IDEA') {
  haptic(12);
  const isNew = target === 'NEW_IDEA';
  let selectedStatus = 'SPARK';

  openSheet(`
    <div class="sheet-head">
      <div class="sheet-title-row"><span>${isNew ? 'Quick Text Spark' : 'Text Follow-Up'}</span></div>
      <button id="tc-close" class="icon-btn" aria-label="Close">✕</button>
    </div>
    <textarea id="tc-input" class="sheet-textarea" placeholder="${
      isNew ? 'Drop your idea here… add #tags inline' : 'Add a follow-up thought to this thread…'
    }"></textarea>
    <div id="tc-tags-preview" class="tags-row hidden"></div>
    ${
      isNew
        ? `<div id="tc-status-row" class="filter-rail" style="padding:0">
            ${STATUSES.map(
              (s) =>
                `<button class="chip ${s.id === selectedStatus ? 'active' : ''}" style="--chip-color:${s.color}" data-tc-status="${s.id}">${s.label}</button>`
            ).join('')}
          </div>`
        : ''
    }
    <button id="tc-save" class="btn-primary" disabled>✓ Save Spark</button>
  `);

  const input = document.getElementById('tc-input');
  const tagsBox = document.getElementById('tc-tags-preview');
  const saveBtn = document.getElementById('tc-save');

  input.focus();
  input.addEventListener('input', () => {
    saveBtn.disabled = !input.value.trim();
    const tags = extractHashtags(input.value);
    tagsBox.classList.toggle('hidden', tags.length === 0);
    tagsBox.innerHTML = tags.map((t) => `<span class="tag-pill">#${escapeHtml(t)}</span>`).join('');
  });

  if (isNew) {
    document.getElementById('tc-status-row').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-tc-status]');
      if (!btn) return;
      selectedStatus = btn.getAttribute('data-tc-status');
      document.querySelectorAll('[data-tc-status]').forEach((b) =>
        b.classList.toggle('active', b.getAttribute('data-tc-status') === selectedStatus)
      );
    });
  }

  document.getElementById('tc-close').onclick = closeSheet;
  saveBtn.onclick = async () => {
    const text = input.value.trim();
    if (!text) return;
    haptic(18);

    if (isNew) {
      const now = Date.now();
      const autoQueue = shouldAutoQueueSync();
      await saveIdea({
        clientUuid: generateUuid(),
        title: '',
        body: text,
        inputType: 'TEXT',
        status: selectedStatus,
        tags: extractHashtags(text),
        isPinned: false,
        isArchived: false,
        audioId: null,
        audioDurationMs: 0,
        followUps: [],
        syncStatus: autoQueue ? 'PENDING' : 'LOCAL_ONLY',
        remoteId: null,
        lastSyncedAt: null,
        lastSyncError: null,
        createdAt: now,
        updatedAt: now
      });
      if (autoQueue) flushPendingOutbox(refreshIdeas);
    } else if (state.selectedIdeaUuid) {
      const idea = await getIdeaByUuid(state.selectedIdeaUuid);
      if (idea) {
        idea.followUps = idea.followUps || [];
        idea.followUps.push({
          clientUuid: generateUuid(),
          body: text,
          inputType: 'TEXT',
          audioId: null,
          audioDurationMs: 0,
          createdAt: Date.now()
        });
        idea.updatedAt = Date.now();
        if (shouldAutoQueueSync()) idea.syncStatus = 'PENDING';
        await saveIdea(idea);
        if (shouldAutoQueueSync()) flushPendingOutbox(refreshIdeas);
      }
    }

    closeSheet();
    await refreshIdeas();
    showToast(isNew ? 'Text spark saved' : 'Follow-up added');
  };
}

function openCloudSettingsSheet(overrideProvider = null) {
  const cfg = state.cloudConfig;
  const provider = overrideProvider || cfg.provider || 'github';
  const pendingCount = state.ideas.filter(
    (i) => i.syncStatus === 'PENDING' || i.syncStatus === 'FAILED'
  ).length;

  const githubFields = `
    <div>
      <label class="field-label" for="cs-gh-repo">GitHub Repository (owner/repo)</label>
      <input id="cs-gh-repo" class="field-input" value="${escapeHtml(cfg.githubRepo || 'iron-corr/second-brain-data')}" placeholder="iron-corr/second-brain-data" />
    </div>
    <div class="sheet-row">
      <div style="flex:0.55">
        <label class="field-label" for="cs-gh-folder">Target Folder</label>
        <input id="cs-gh-folder" class="field-input" value="${escapeHtml(cfg.githubFolder || 'inbox')}" placeholder="inbox" />
      </div>
      <div style="flex:0.45">
        <label class="field-label" for="cs-gh-branch">Branch</label>
        <input id="cs-gh-branch" class="field-input" value="${escapeHtml(cfg.githubBranch || 'main')}" placeholder="main" />
      </div>
    </div>
    <div>
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px">
        <label class="field-label" for="cs-gh-token" style="margin:0">GitHub Fine-Grained Token (stored only on this device)</label>
        <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener" style="font-size:11px;color:var(--accent);text-decoration:none">Create token ↗</a>
      </div>
      <input id="cs-gh-token" class="field-input" type="password" value="${escapeHtml(cfg.githubToken || '')}" placeholder="github_pat_..." />
      <p class="hint-text" style="margin-top:6px">Scope: <strong>Only select repositories → second-brain-data</strong> · Permissions → <strong>Contents: Read and write</strong>.</p>
    </div>
  `;

  const webhookFields = `
    <div>
      <label class="field-label" for="cs-url">Cloud Endpoint URL</label>
      <input id="cs-url" class="field-input" type="url" placeholder="https://api.yourcloud.com/v1/sparks" value="${escapeHtml(cfg.endpointUrl)}" />
    </div>
    <div class="sheet-row">
      <div style="flex:0.44">
        <label class="field-label" for="cs-header">Auth Header</label>
        <input id="cs-header" class="field-input" value="${escapeHtml(cfg.authHeaderName)}" placeholder="Authorization" />
      </div>
      <div style="flex:0.56">
        <label class="field-label" for="cs-token">Token / Key (optional)</label>
        <input id="cs-token" class="field-input" type="password" value="${escapeHtml(cfg.authHeaderValue)}" placeholder="Bearer ..." />
      </div>
    </div>
  `;

  openSheet(`
    <div class="sheet-head">
      <div class="sheet-title-row"><span>☁ Cloud Sync</span></div>
      <button id="cs-close" class="icon-btn">✕</button>
    </div>
    <div class="segmented" id="cs-provider-switch" style="align-self:flex-start">
      <button class="seg-btn ${provider === 'github' ? 'active' : ''}" data-cs-provider="github">GitHub Inbox</button>
      <button class="seg-btn ${provider === 'webhook' ? 'active' : ''}" data-cs-provider="webhook">Custom API</button>
    </div>
    <p class="hint-text" style="margin:0;line-height:1.45">
      ${
        provider === 'github'
          ? 'Commits each capture as a clean Markdown note directly into <strong>iron-corr/second-brain-data/inbox</strong>. Works offline-first and syncs automatically.'
          : 'Send captured sparks to your custom HTTP API or webhook. Works offline-first and syncs automatically.'
      }
    </p>
    <label class="toggle-card">
      <div>
        <strong>Enable Cloud Sync</strong>
        <small>${pendingCount > 0 ? `${pendingCount} idea(s) queued to send` : 'All ideas up to date'}</small>
      </div>
      <input id="cs-enabled" type="checkbox" ${cfg.enabled ? 'checked' : ''} />
    </label>
    ${provider === 'github' ? githubFields : webhookFields}
    <label class="toggle-card">
      <div>
        <strong>Upload voice audio clip</strong>
        <small>${
          provider === 'github'
            ? 'Also saves audio clip under inbox/audio/ and links it in the note.'
            : 'Multipart upload (JSON + audio). Turn off for JSON transcript only.'
        }</small>
      </div>
      <input id="cs-audio" type="checkbox" ${cfg.includeAudioFile ? 'checked' : ''} />
    </label>
    <label class="toggle-card">
      <div>
        <strong>Auto-sync on capture</strong>
        <small>Push new ideas & follow-ups automatically once online.</small>
      </div>
      <input id="cs-autosync" type="checkbox" ${cfg.autoSyncOnCapture ? 'checked' : ''} />
    </label>
    <div id="cs-status" class="status-banner hidden"></div>
    <div class="sheet-row">
      <button id="cs-test" class="btn-outline flex-1">Test Connection</button>
      <button id="cs-sync-all" class="btn-outline flex-1">Sync All Now</button>
    </div>
    <button id="cs-save" class="btn-primary">✓ Save Cloud Settings</button>
  `);

  document.getElementById('cs-provider-switch').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cs-provider]');
    if (!btn) return;
    const next = btn.getAttribute('data-cs-provider');
    if (next !== provider) openCloudSettingsSheet(next);
  });

  const draft = () => {
    const base = {
      ...state.cloudConfig,
      provider,
      enabled: document.getElementById('cs-enabled').checked,
      includeAudioFile: document.getElementById('cs-audio').checked,
      autoSyncOnCapture: document.getElementById('cs-autosync').checked
    };
    if (provider === 'github') {
      base.githubRepo = document.getElementById('cs-gh-repo').value.trim();
      base.githubFolder = document.getElementById('cs-gh-folder').value.trim();
      base.githubBranch = document.getElementById('cs-gh-branch').value.trim();
      base.githubToken = document.getElementById('cs-gh-token').value.trim();
    } else {
      base.endpointUrl = document.getElementById('cs-url').value.trim();
      base.authHeaderName = document.getElementById('cs-header').value.trim() || 'Authorization';
      base.authHeaderValue = document.getElementById('cs-token').value.trim();
    }
    return base;
  };

  const statusBox = document.getElementById('cs-status');
  const setStatus = (ok, msg) => {
    statusBox.textContent = msg;
    statusBox.className = `status-banner ${ok ? 'ok' : 'err'}`;
  };

  document.getElementById('cs-close').onclick = closeSheet;

  document.getElementById('cs-test').onclick = async () => {
    setStatus(true, 'Testing connection…');
    const res = await testCloudEndpoint(draft());
    setStatus(res.ok, res.ok ? res.message || 'Connection succeeded!' : res.error);
  };

  document.getElementById('cs-sync-all').onclick = async () => {
    state.cloudConfig = saveCloudConfig({ ...draft(), enabled: true });
    document.getElementById('cs-enabled').checked = true;
    setStatus(true, 'Syncing unsynced ideas to cloud…');
    await flushPendingOutbox(refreshIdeas, true);
    const failed = state.ideas.filter((i) => i.syncStatus === 'FAILED');
    if (failed.length > 0) {
      setStatus(false, failed[0].lastSyncError || 'Some items failed to sync.');
    } else {
      setStatus(true, 'All ideas synced to your cloud inbox!');
    }
    renderCloudHeaderIndicator();
  };

  document.getElementById('cs-save').onclick = () => {
    state.cloudConfig = saveCloudConfig(draft());
    closeSheet();
    renderCloudHeaderIndicator();
    if (state.cloudConfig.enabled) flushPendingOutbox(refreshIdeas);
    showToast('Cloud settings saved');
  };
}

function openExportSheet() {
  openSheet(`
    <div class="sheet-head">
      <div class="sheet-title-row"><span>Export Ideas</span></div>
      <button id="ex-close" class="icon-btn">✕</button>
    </div>
    <button id="ex-md" class="btn-outline">Download all as Markdown (.md)</button>
    <button id="ex-json" class="btn-outline">Download full backup (.json)</button>
  `);

  document.getElementById('ex-close').onclick = closeSheet;
  document.getElementById('ex-md').onclick = () => {
    const md = state.ideas.length
      ? state.ideas.map(formatIdeaMarkdown).join('\n\n---\n\n')
      : '# Spark Ideas\n\nNo ideas captured yet.';
    downloadText('capt-ideas.md', md, 'text/markdown');
    closeSheet();
  };
  document.getElementById('ex-json').onclick = () => {
    const payload = JSON.stringify({ exportedAt: Date.now(), version: 1, ideas: state.ideas }, null, 2);
    downloadText('capt-ideas-backup.json', payload, 'application/json');
    closeSheet();
  };
}

function downloadText(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------------- EVENTS ---------------- */

els.tabInbox.onclick = () => {
  state.activeTab = 'INBOX';
  renderInbox();
};

els.tabArchive.onclick = () => {
  state.activeTab = 'ARCHIVE';
  renderInbox();
};

els.btnCloudSettings.onclick = openCloudSettingsSheet;
els.btnExportMenu.onclick = openExportSheet;

els.btnToggleSearch.onclick = () => {
  state.searchOpen = !state.searchOpen;
  if (!state.searchOpen) {
    state.searchQuery = '';
    els.searchInput.value = '';
  }
  renderInbox();
  if (state.searchOpen) els.searchInput.focus();
};

els.btnCloseSearch.onclick = () => {
  state.searchOpen = false;
  state.searchQuery = '';
  els.searchInput.value = '';
  renderInbox();
};

els.searchInput.addEventListener('input', (e) => {
  state.searchQuery = e.target.value;
  renderInbox();
});

els.btnHeroMic.onclick = () => openVoiceCaptureSheet('NEW_IDEA');
els.btnQuickText.onclick = () => openTextCaptureSheet('NEW_IDEA');

els.filterRail.addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.dataset.filter === 'all') {
    state.selectedStatus = null;
    state.selectedTag = null;
  } else if (btn.dataset.status) {
    state.selectedStatus = state.selectedStatus === btn.dataset.status ? null : btn.dataset.status;
  } else if (btn.dataset.tag) {
    state.selectedTag = state.selectedTag === btn.dataset.tag ? null : btn.dataset.tag;
  }
  renderInbox();
});

els.inboxList.addEventListener('click', async (e) => {
  const resurfaceBtn = e.target.closest('[data-resurface]');
  if (resurfaceBtn) {
    e.stopPropagation();
    if (resurfaceBtn.dataset.resurface === 'shuffle') state.resurfaceSeed += 1;
    else state.showResurface = false;
    renderInbox();
    return;
  }

  const audioBtn = e.target.closest('[data-play-audio]');
  if (audioBtn) {
    e.stopPropagation();
    const audioId = audioBtn.dataset.playAudio;
    const blob = await getAudioBlob(audioId);
    await audioPlayer.toggle(audioId, blob, Number(audioBtn.dataset.dur || 0));
    return;
  }

  const pinBtn = e.target.closest('[data-quick-pin]');
  if (pinBtn) {
    e.stopPropagation();
    haptic(12);
    const idea = await getIdeaByUuid(pinBtn.dataset.quickPin);
    if (idea) {
      idea.isPinned = !idea.isPinned;
      idea.updatedAt = Date.now();
      if (shouldAutoQueueSync()) idea.syncStatus = 'PENDING';
      await saveIdea(idea);
      await refreshIdeas();
      if (shouldAutoQueueSync()) flushPendingOutbox(refreshIdeas);
    }
    return;
  }

  const archBtn = e.target.closest('[data-quick-archive]');
  if (archBtn) {
    e.stopPropagation();
    haptic(15);
    const idea = await getIdeaByUuid(archBtn.dataset.quickArchive);
    if (idea) {
      const next = !idea.isArchived;
      idea.isArchived = next;
      idea.updatedAt = Date.now();
      if (shouldAutoQueueSync()) idea.syncStatus = 'PENDING';
      await saveIdea(idea);
      await refreshIdeas();
      if (shouldAutoQueueSync()) flushPendingOutbox(refreshIdeas);
      showToast(next ? 'Moved to Archive' : 'Restored to Inbox', 'Undo', async () => {
        idea.isArchived = !next;
        await saveIdea(idea);
        await refreshIdeas();
      });
    }
    return;
  }

  const card = e.target.closest('[data-open]');
  if (card) {
    state.selectedIdeaUuid = card.dataset.open;
    state.detailDirty = false;
    renderAll();
  }
});

// Detail view events
els.btnDetailBack.onclick = async () => {
  if (state.detailDirty) await saveDetailEdits();
  state.selectedIdeaUuid = null;
  renderAll();
};

els.btnDetailSave.onclick = async () => {
  haptic(14);
  await saveDetailEdits();
  showToast('Saved');
};

els.btnDetailPin.onclick = async () => {
  const idea = await getIdeaByUuid(state.selectedIdeaUuid);
  if (!idea) return;
  idea.isPinned = !idea.isPinned;
  idea.updatedAt = Date.now();
  if (shouldAutoQueueSync()) idea.syncStatus = 'PENDING';
  await saveIdea(idea);
  await refreshIdeas();
  if (shouldAutoQueueSync()) flushPendingOutbox(refreshIdeas);
};

els.btnDetailShare.onclick = async () => {
  const idea = await getIdeaByUuid(state.selectedIdeaUuid);
  if (!idea) return;
  const md = formatIdeaMarkdown(idea);
  if (navigator.share) {
    navigator.share({ title: getDisplayTitle(idea), text: md }).catch(() => {});
  } else if (navigator.clipboard) {
    await navigator.clipboard.writeText(md);
    showToast('Copied Markdown to clipboard');
  }
};

els.btnDetailArchive.onclick = async () => {
  const idea = await getIdeaByUuid(state.selectedIdeaUuid);
  if (!idea) return;
  idea.isArchived = !idea.isArchived;
  idea.updatedAt = Date.now();
  if (shouldAutoQueueSync()) idea.syncStatus = 'PENDING';
  await saveIdea(idea);
  await refreshIdeas();
  showToast(idea.isArchived ? 'Archived' : 'Restored to Inbox');
};

els.btnDetailDelete.onclick = async () => {
  const idea = await getIdeaByUuid(state.selectedIdeaUuid);
  if (!idea) return;
  if (!window.confirm('Delete this spark and all its audio clips permanently?')) return;
  audioPlayer.stop();
  await deleteIdeaAndAudio(idea);
  state.selectedIdeaUuid = null;
  await refreshIdeas();
  showToast('Spark deleted');
};

els.detailContent.addEventListener('click', async (e) => {
  const idea = await getIdeaByUuid(state.selectedIdeaUuid);
  if (!idea) return;

  const statusBtn = e.target.closest('[data-detail-status]');
  if (statusBtn) {
    idea.status = statusBtn.dataset.detailStatus;
    idea.updatedAt = Date.now();
    if (shouldAutoQueueSync()) idea.syncStatus = 'PENDING';
    await saveIdea(idea);
    await refreshIdeas();
    if (shouldAutoQueueSync()) flushPendingOutbox(refreshIdeas);
    return;
  }

  if (e.target.closest('#btn-detail-sync')) {
    if (!isCloudConfigured(state.cloudConfig)) {
      openCloudSettingsSheet();
    } else {
      const res = await syncSingleIdea(idea.clientUuid, refreshIdeas);
      showToast(res.ok ? 'Synced to cloud' : 'Cloud sync failed');
    }
    return;
  }

  if (e.target.closest('#btn-detail-transcribe')) {
    if (idea.audioId) {
      const blob = await getAudioBlob(idea.audioId);
      if (blob) {
        runAutoTranscriptionForIdea(idea.clientUuid, blob, true);
      }
    }
    return;
  }

  const audioBtn = e.target.closest('[data-play-audio]');
  if (audioBtn) {
    const audioId = audioBtn.dataset.playAudio;
    const blob = await getAudioBlob(audioId);
    await audioPlayer.toggle(audioId, blob, Number(audioBtn.dataset.dur || 0));
    return;
  }

  const removeTagBtn = e.target.closest('[data-remove-tag]');
  if (removeTagBtn) {
    const tag = removeTagBtn.dataset.removeTag;
    idea.tags = (idea.tags || []).filter((t) => t !== tag);
    idea.updatedAt = Date.now();
    await saveIdea(idea);
    await refreshIdeas();
    return;
  }

  if (e.target.closest('#btn-add-tag')) {
    const raw = window.prompt('Add tag (without #):');
    const clean = (raw || '').trim().replace(/^#/, '').toLowerCase();
    if (clean) {
      idea.tags = Array.from(new Set([...(idea.tags || []), clean]));
      idea.updatedAt = Date.now();
      await saveIdea(idea);
      await refreshIdeas();
    }
    return;
  }

  const delFu = e.target.closest('[data-delete-followup]');
  if (delFu) {
    const fuId = delFu.dataset.deleteFollowup;
    const target = (idea.followUps || []).find((f) => f.clientUuid === fuId);
    if (target?.audioId) {
      if (state.playback.activeAudioId === target.audioId) audioPlayer.stop();
      await deleteAudioBlob(target.audioId);
    }
    idea.followUps = (idea.followUps || []).filter((f) => f.clientUuid !== fuId);
    idea.updatedAt = Date.now();
    await saveIdea(idea);
    await refreshIdeas();
  }
});

els.btnFollowUpVoice.onclick = () => openVoiceCaptureSheet('FOLLOW_UP');
els.btnFollowUpText.onclick = () => openTextCaptureSheet('FOLLOW_UP');

els.sheetBackdrop.addEventListener('click', (e) => {
  if (e.target === els.sheetBackdrop) closeSheet();
});

window.addEventListener('online', () => {
  updateOnlineBadge();
  flushPendingOutbox(refreshIdeas);
});
window.addEventListener('offline', updateOnlineBadge);

/* ---------------- BOOT ---------------- */

async function boot() {
  if ('serviceWorker' in navigator) {
    let reloadedOnUpdate = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!reloadedOnUpdate) {
        reloadedOnUpdate = true;
        window.location.reload();
      }
    });
    navigator.serviceWorker
      .register('./sw.js')
      .then((reg) => reg.update().catch(() => {}))
      .catch(() => {});
  }

  await refreshIdeas();
  if (navigator.onLine) flushPendingOutbox(refreshIdeas);

  // Support PWA App Shortcuts (?action=record or ?action=text)
  const params = new URLSearchParams(window.location.search);
  const action = params.get('action');
  if (action === 'record') {
    history.replaceState({}, '', './');
    openVoiceCaptureSheet('NEW_IDEA');
  } else if (action === 'text') {
    history.replaceState({}, '', './');
    openTextCaptureSheet('NEW_IDEA');
  }
}

boot();
