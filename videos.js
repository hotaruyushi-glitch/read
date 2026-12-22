/**
 * Strip Reader — Videos Module (videos.js)
 * - Scrollable 16:9 Card Grid browsing (2-col phone, 3-4-col desktop)
 * - Direct GitHub upload for clips <= 80 MB (videos/{id}/)
 * - GitHub Releases (videos-store) workflow & auto-sync for large videos (>80 MB up to 2 GB!)
 * - External URL support (direct MP4/WebM, Catbox, Dropbox, Google Drive auto-embed)
 * - Auto 16:9 thumbnail capture & duration detection via HTML5 canvas
 * - Independent Video Collections, Sort Presets, Search, Reordering, Edit & Manager Popup
 * - Minimalist Video Player with resume position, playback speed, loop, fullscreen & Horizontal/Vertical rotate
 */

(() => {
  'use strict';

  const DIRECT_UPLOAD_LIMIT_BYTES = 80 * 1024 * 1024; // 80 MB safe ceiling under GitHub's 100 MB git file limit
  const RELEASE_TAG = 'videos-store';
  const VIDEOS_FOLDER = 'videos';
  const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|mkv|ogv)$/i;

  const vstate = {
    initialized: false,
    videos: [], // [{ id, title, url, embedUrl, thumbUrl, duration, size, source, releaseAssetName, fileName, playlists, createdAt, updatedAt }]
    playlists: [], // [{ id, name }]
    activePlaylistId: localStorage.getItem('sr_video_active_playlist') || 'all',
    sortMode: localStorage.getItem('sr_video_sort_mode') || 'custom',
    customOrder: [],
    search: '',

    activeVideoIndex: -1,
    currentVideo: null,
    loopEnabled: localStorage.getItem('sr_video_loop') === '1',
    playbackRate: parseFloat(localStorage.getItem('sr_video_speed') || '1') || 1,

    // Sync queue
    syncDebounceTimer: null,
    isSyncing: false,
    pendingSync: false,

    // Modals state
    addTab: 'file', // 'file' | 'releases' | 'url'
    pendingFile: null,
    pendingThumbBlob: null,
    pendingThumbDataUrl: '',
    pendingDuration: 0,
    assignModalVideoId: null,
    editingVideoId: null,
    editThumbBlob: null,
    dragIdx: null
  };

  let vel = {};

  function B() {
    return window.__stripBridge;
  }

  function formatDuration(sec) {
    const total = Math.floor(Number(sec) || 0);
    if (total <= 0) return '';
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) {
      return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '';
    if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    if (n >= 1024) return `${Math.round(n / 1024)} KB`;
    return `${n} B`;
  }

  function sanitizeVideoId(name) {
    const base = String(name || 'video')
      .replace(/\.[^/.]+$/, '')
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48) || 'video';
    return `${base}_${Date.now().toString(36)}`;
  }

  function sanitizeReleaseAssetFilename(name) {
    // GitHub Releases replaces spaces/special chars with dots; keep clean ASCII filename for reliable matching
    const dotIdx = String(name || '').lastIndexOf('.');
    const stem = (dotIdx > 0 ? name.slice(0, dotIdx) : name)
      .replace(/[^a-zA-Z0-9._-]+/g, '.')
      .replace(/\.+/g, '.')
      .replace(/^\.+|\.+$/g, '') || 'video';
    const ext = dotIdx > 0 ? name.slice(dotIdx).toLowerCase() : '.mp4';
    return stem + ext;
  }

  function normalizeAssetMatchKey(name) {
    return String(name || '')
      .toLowerCase()
      .replace(/\.[^/.]+$/, '')
      .replace(/[^a-z0-9]+/g, '');
  }

  /**
   * Normalizes pasted external video URLs (Google Drive share links -> embed preview, Dropbox -> raw=1)
   */
  function normalizeVideoUrl(rawUrl) {
    const u = String(rawUrl || '').trim();
    if (!u) return { url: '', embedUrl: '' };

    // Google Drive: /file/d/<ID>/view or open?id=<ID> or uc?id=<ID>
    const gdMatch = u.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?.*id=)([a-zA-Z0-9_-]{10,})/);
    if (gdMatch) {
      return {
        url: u,
        embedUrl: `https://drive.google.com/file/d/${gdMatch[1]}/preview`
      };
    }

    // Dropbox share link -> direct raw stream
    if (/dropbox\.com/i.test(u)) {
      let direct = u.replace(/[?&]dl=[01]/i, '');
      direct += (direct.includes('?') ? '&' : '?') + 'raw=1';
      return { url: direct, embedUrl: '' };
    }

    return { url: u, embedUrl: '' };
  }

  function buildRawVideoUrl(repo, branch, ...segments) {
    return `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${B().ghPath(...segments)}`;
  }

  // --- LOCAL STORAGE CACHE & PLAYBACK RESUME ---
  function getCacheKey() {
    const s = B().getState();
    const repo = (s.ghConfig.repo || 'local').trim();
    const branch = (s.ghConfig.branch || 'main').trim();
    return `sr_videos_cache_v1::${repo}::${branch}`;
  }

  function saveVideosToCache() {
    try {
      const payload = {
        ts: Date.now(),
        playlists: vstate.playlists,
        sortMode: vstate.sortMode,
        customOrder: vstate.videos.map(v => v.id),
        videos: vstate.videos
          .filter(v => !v.localOnly)
          .map(v => ({
            id: v.id,
            title: v.title,
            url: v.url || '',
            embedUrl: v.embedUrl || '',
            thumbUrl: v.thumbUrl || '',
            thumbPath: v.thumbPath || '',
            filePath: v.filePath || '',
            duration: v.duration || 0,
            size: v.size || 0,
            source: v.source || 'url',
            releaseAssetName: v.releaseAssetName || '',
            fileName: v.fileName || '',
            playlists: Array.isArray(v.playlists) ? v.playlists : [],
            createdAt: v.createdAt || 0,
            updatedAt: v.updatedAt || 0
          }))
      };
      localStorage.setItem(getCacheKey(), JSON.stringify(payload));
    } catch (e) {
      console.warn('Could not save video cache:', e);
    }
  }

  function loadVideosFromCache() {
    try {
      const raw = localStorage.getItem(getCacheKey());
      if (!raw) return false;
      const data = JSON.parse(raw);
      if (!data || !Array.isArray(data.videos)) return false;
      vstate.playlists = Array.isArray(data.playlists) ? data.playlists : [];
      if (data.sortMode) vstate.sortMode = data.sortMode;
      if (Array.isArray(data.customOrder)) vstate.customOrder = data.customOrder;
      vstate.videos = data.videos;
      applyOrderOrSort(vstate.customOrder);
      return true;
    } catch (e) {
      return false;
    }
  }

  function saveVideoProgress(videoId, seconds) {
    if (!videoId || isNaN(seconds)) return;
    try {
      const raw = localStorage.getItem('sr_video_pos_v1');
      const map = raw ? JSON.parse(raw) : {};
      map[videoId] = Math.floor(seconds);
      localStorage.setItem('sr_video_pos_v1', JSON.stringify(map));
    } catch (e) {}
  }

  function getSavedVideoProgress(videoId) {
    if (!videoId) return 0;
    try {
      const raw = localStorage.getItem('sr_video_pos_v1');
      const map = raw ? JSON.parse(raw) : {};
      return Number(map[videoId]) || 0;
    } catch (e) {
      return 0;
    }
  }

  // --- AUTO THUMBNAIL & DURATION CAPTURE FROM LOCAL VIDEO FILE ---
  function captureVideoMetadataAndThumb(file) {
    return new Promise((resolve) => {
      const objUrl = URL.createObjectURL(file);
      const vid = document.createElement('video');
      vid.muted = true;
      vid.playsInline = true;
      vid.preload = 'metadata';

      let done = false;
      const finish = (result) => {
        if (done) return;
        done = true;
        try {
          vid.pause();
          vid.removeAttribute('src');
          vid.load();
        } catch (e) {}
        URL.revokeObjectURL(objUrl);
        resolve(result);
      };

      const timeout = setTimeout(() => finish({ duration: vid.duration || 0, thumbBlob: null, thumbDataUrl: '' }), 7000);

      vid.onloadedmetadata = () => {
        const dur = isFinite(vid.duration) ? vid.duration : 0;
        const seekTarget = dur > 2 ? Math.min(2, dur * 0.15) : (dur > 0.2 ? 0.2 : 0);
        try {
          vid.currentTime = seekTarget;
        } catch (e) {
          clearTimeout(timeout);
          finish({ duration: dur, thumbBlob: null, thumbDataUrl: '' });
        }
      };

      vid.onseeked = () => {
        clearTimeout(timeout);
        const dur = isFinite(vid.duration) ? vid.duration : 0;
        try {
          const w = 640;
          const h = 360;
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#000000';
          ctx.fillRect(0, 0, w, h);

          const vw = vid.videoWidth || 16;
          const vh = vid.videoHeight || 9;
          const scale = Math.max(w / vw, h / vh);
          const dw = vw * scale;
          const dh = vh * scale;
          ctx.drawImage(vid, (w - dw) / 2, (h - dh) / 2, dw, dh);

          const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
          canvas.toBlob((blob) => {
            finish({ duration: dur, thumbBlob: blob, thumbDataUrl: dataUrl });
          }, 'image/jpeg', 0.82);
        } catch (e) {
          finish({ duration: dur, thumbBlob: null, thumbDataUrl: '' });
        }
      };

      vid.onerror = () => {
        clearTimeout(timeout);
        finish({ duration: 0, thumbBlob: null, thumbDataUrl: '' });
      };

      vid.src = objUrl;
    });
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = String(reader.result || '');
        const idx = res.indexOf(',');
        resolve(idx >= 0 ? res.slice(idx + 1) : res);
      };
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  // --- GITHUB STORAGE (videos/videos_index.json + RELEASES FOR >80MB) ---
  function setVideoSyncStatus(text, kind = '') {
    if (!vel.videoSyncStatus) return;
    vel.videoSyncStatus.textContent = text;
    vel.videoSyncStatus.classList.remove('is-syncing', 'is-synced', 'is-error');
    if (kind) vel.videoSyncStatus.classList.add(`is-${kind}`);
  }

  async function putGitHubFile(filePath, base64Content, commitMsg) {
    const s = B().getState();
    const repo = s.ghConfig.repo.trim();
    const branch = s.ghConfig.branch.trim() || 'main';
    const encodedPath = B().ghPath(...filePath.split('/'));

    let existingSha = null;
    try {
      const existing = await B().ghRequest(`/repos/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`, { cache: 'no-store' }, 2);
      if (existing && existing.sha) existingSha = existing.sha;
    } catch (e) {}

    const body = {
      message: commitMsg,
      content: base64Content,
      branch
    };
    if (existingSha) body.sha = existingSha;

    return B().ghRequest(`/repos/${repo}/contents/${encodedPath}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }, 3);
  }

  async function deleteGitHubFileIfExists(filePath, commitMsg) {
    const s = B().getState();
    const repo = s.ghConfig.repo.trim();
    const branch = s.ghConfig.branch.trim() || 'main';
    const encodedPath = B().ghPath(...filePath.split('/'));
    try {
      const existing = await B().ghRequest(`/repos/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`, { cache: 'no-store' }, 2);
      if (existing && existing.sha) {
        await B().ghRequest(`/repos/${repo}/contents/${encodedPath}`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: commitMsg, sha: existing.sha, branch })
        }, 2);
      }
    } catch (e) {}
  }

  async function saveVideosIndexToGitHub() {
    const s = B().getState();
    if (!s.ghConnected) {
      saveVideosToCache();
      setVideoSyncStatus('Saved locally');
      return;
    }

    if (vstate.isSyncing) {
      vstate.pendingSync = true;
      return;
    }

    vstate.isSyncing = true;
    setVideoSyncStatus('Syncing...', 'syncing');

    try {
      const indexPayload = {
        version: 1,
        updatedAt: Date.now(),
        sortMode: vstate.sortMode,
        order: vstate.videos.map(v => v.id),
        playlists: vstate.playlists,
        videos: vstate.videos
          .filter(v => !v.localOnly)
          .map(v => ({
            id: v.id,
            title: v.title,
            url: v.url || '',
            embedUrl: v.embedUrl || '',
            thumbUrl: v.thumbUrl || '',
            thumbPath: v.thumbPath || '',
            filePath: v.filePath || '',
            duration: v.duration || 0,
            size: v.size || 0,
            source: v.source || 'url',
            releaseAssetName: v.releaseAssetName || '',
            fileName: v.fileName || '',
            playlists: Array.isArray(v.playlists) ? v.playlists : [],
            createdAt: v.createdAt || 0,
            updatedAt: v.updatedAt || 0
          }))
      };

      await putGitHubFile(
        `${VIDEOS_FOLDER}/videos_index.json`,
        B().utf8ToBase64(JSON.stringify(indexPayload, null, 2)),
        'Update videos library index'
      );

      saveVideosToCache();
      setVideoSyncStatus('✓ Synced', 'synced');
    } catch (err) {
      console.warn('Could not save videos_index.json:', err);
      setVideoSyncStatus('⚠ Sync error (Retry)', 'error');
    } finally {
      vstate.isSyncing = false;
      if (vstate.pendingSync) {
        vstate.pendingSync = false;
        saveVideosIndexToGitHub();
      }
    }
  }

  function scheduleVideoSync(options = {}) {
    if (vstate.syncDebounceTimer) {
      clearTimeout(vstate.syncDebounceTimer);
      vstate.syncDebounceTimer = null;
    }
    saveVideosToCache();
    const s = B().getState();
    if (!s.ghConnected) {
      setVideoSyncStatus('Saved locally');
      return;
    }
    setVideoSyncStatus('Syncing...', 'syncing');
    if (options.immediate) {
      saveVideosIndexToGitHub();
    } else {
      vstate.syncDebounceTimer = setTimeout(() => {
        vstate.syncDebounceTimer = null;
        saveVideosIndexToGitHub();
      }, 900);
    }
  }

  // Ensures a GitHub Release tagged "videos-store" exists in the user's repo (for >80MB up to 2GB files!)
  async function ensureVideosRelease() {
    const s = B().getState();
    if (!s.ghConnected) throw new Error('Please connect your GitHub repository in Settings first.');
    const repo = s.ghConfig.repo.trim();
    const branch = s.ghConfig.branch.trim() || 'main';

    try {
      const existing = await B().ghRequest(`/repos/${repo}/releases/tags/${encodeURIComponent(RELEASE_TAG)}`, { cache: 'no-store' }, 2);
      if (existing && existing.id) return existing;
    } catch (e) {}

    // Create release automatically
    return B().ghRequest(`/repos/${repo}/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tag_name: RELEASE_TAG,
        target_commitish: branch,
        name: 'Videos Store (Large Videos up to 2GB)',
        body: 'Attach large video files (.mp4, .webm, .mov up to 2 GB each) here, then tap Sync Videos in Strip Reader.',
        draft: false,
        prerelease: false
      })
    }, 2);
  }

  async function syncFromGitHub(options = {}) {
    const silent = !!options.silent;
    const s = B().getState();
    if (!s.ghConnected) {
      if (!silent) alert('Connect your GitHub repository in Settings first.');
      return;
    }

    const repo = s.ghConfig.repo.trim();
    const branch = s.ghConfig.branch.trim() || 'main';
    setVideoSyncStatus('Syncing...', 'syncing');
    if (!silent) B().showLoading(true, 'Syncing Videos from GitHub...', 35, repo);

    try {
      // 1. Fetch videos/videos_index.json
      let indexData = null;
      try {
        const res = await fetch(
          `https://api.github.com/repos/${repo}/contents/${B().ghPath(VIDEOS_FOLDER, 'videos_index.json')}?ref=${encodeURIComponent(branch)}`,
          {
            cache: 'no-store',
            headers: {
              'Accept': 'application/vnd.github.v3.raw',
              'Authorization': `Bearer ${s.ghConfig.token.trim()}`
            }
          }
        );
        if (res.ok) {
          indexData = await res.json();
        }
      } catch (e) {}

      // Keep local-only session videos intact
      const localOnlyVideos = vstate.videos.filter(v => v.localOnly);
      let loadedVideos = [];

      if (indexData && Array.isArray(indexData.videos)) {
        vstate.playlists = Array.isArray(indexData.playlists) ? indexData.playlists : [];
        if (indexData.sortMode) vstate.sortMode = indexData.sortMode;
        if (Array.isArray(indexData.order)) vstate.customOrder = indexData.order;
        loadedVideos = indexData.videos.map(v => ({ ...v }));
      }

      // 2. Fetch GitHub Releases assets (100% CORS supported!) to link pending >80MB uploads & auto-import new Release videos
      let indexNeedsSave = false;
      try {
        const releases = await B().ghRequest(`/repos/${repo}/releases?per_page=20`, { cache: 'no-store' }, 2);
        if (Array.isArray(releases)) {
          const allVideoAssets = [];
          releases.forEach(rel => {
            if (Array.isArray(rel.assets)) {
              rel.assets.forEach(asset => {
                if (VIDEO_EXT_RE.test(asset.name || '') || (asset.content_type && asset.content_type.startsWith('video/'))) {
                  allVideoAssets.push({ ...asset, _releaseTag: rel.tag_name });
                }
              });
            }
          });

          const matchedAssetIds = new Set();

          // Match assets to existing entries (especially pending >80MB release entries)
          loadedVideos.forEach(v => {
            const match = allVideoAssets.find(a =>
              (v.url && a.browser_download_url === v.url) ||
              (v.releaseAssetName && a.name.toLowerCase() === v.releaseAssetName.toLowerCase()) ||
              (v.releaseAssetName && normalizeAssetMatchKey(a.name) === normalizeAssetMatchKey(v.releaseAssetName)) ||
              (v.fileName && normalizeAssetMatchKey(a.name) === normalizeAssetMatchKey(v.fileName))
            );
            if (match) {
              matchedAssetIds.add(match.id);
              if (v.url !== match.browser_download_url || v.source === 'release-pending') {
                v.url = match.browser_download_url;
                v.size = match.size || v.size;
                v.source = 'release';
                v.releaseAssetName = match.name;
                v.updatedAt = Date.now();
                indexNeedsSave = true;
              }
            }
          });

          // Auto-import any newly attached video assets from GitHub Releases!
          allVideoAssets.forEach(asset => {
            if (matchedAssetIds.has(asset.id)) return;
            const prettyTitle = (asset.label || asset.name || 'Video')
              .replace(/\.[^/.]+$/, '')
              .replace(/[._-]+/g, ' ')
              .trim();
            loadedVideos.push({
              id: `rel_${asset.id}`,
              title: prettyTitle || asset.name,
              url: asset.browser_download_url,
              embedUrl: '',
              thumbUrl: '',
              duration: 0,
              size: asset.size || 0,
              source: 'release',
              releaseAssetName: asset.name,
              fileName: asset.name,
              playlists: [],
              createdAt: asset.created_at ? Date.parse(asset.created_at) : Date.now(),
              updatedAt: asset.updated_at ? Date.parse(asset.updated_at) : Date.now()
            });
            indexNeedsSave = true;
          });
        }
      } catch (e) {
        console.warn('Could not read GitHub releases:', e);
      }

      vstate.videos = [...loadedVideos, ...localOnlyVideos];
      applyOrderOrSort(vstate.customOrder);
      saveVideosToCache();

      if (indexNeedsSave) {
        saveVideosIndexToGitHub();
      }

      renderVideoCollectionLabels();
      updateVideoSortUI();
      renderHomeGrid();
      renderManagerModal();
      setVideoSyncStatus('✓ Synced', 'synced');
    } catch (err) {
      console.warn('Video sync error:', err);
      setVideoSyncStatus('⚠ Sync error (Retry)', 'error');
    } finally {
      if (!silent) B().showLoading(false);
    }
  }

  // --- FILTERING, SORTING & PLAYLISTS ---
  function applyOrderOrSort(orderIds = []) {
    if (vstate.sortMode === 'az') {
      vstate.videos.sort((a, b) => B().naturalCompare(a.title, b.title));
      return;
    }
    if (vstate.sortMode === 'newest') {
      vstate.videos.sort((a, b) => (b.createdAt || b.updatedAt || 0) - (a.createdAt || a.updatedAt || 0));
      return;
    }
    if (Array.isArray(orderIds) && orderIds.length > 0) {
      const map = new Map();
      orderIds.forEach((id, i) => map.set(id, i));
      vstate.videos.sort((a, b) => {
        const oa = map.has(a.id) ? map.get(a.id) : 999999;
        const ob = map.has(b.id) ? map.get(b.id) : 999999;
        if (oa !== ob) return oa - ob;
        return B().naturalCompare(a.title, b.title);
      });
    }
  }

  function getVisibleVideos() {
    if (!vstate.activePlaylistId || vstate.activePlaylistId === 'all') {
      return vstate.videos;
    }
    return vstate.videos.filter(v => Array.isArray(v.playlists) && v.playlists.includes(vstate.activePlaylistId));
  }

  function getFilteredVideos() {
    const q = (vstate.search || '').trim().toLowerCase();
    const base = getVisibleVideos();
    if (!q) return base;
    return base.filter(v => (v.title || '').toLowerCase().includes(q));
  }

  function setActivePlaylist(plId) {
    vstate.activePlaylistId = plId || 'all';
    localStorage.setItem('sr_video_active_playlist', vstate.activePlaylistId);
    renderVideoCollectionLabels();
    renderHomeGrid();
    renderManagerModal();
    updateVideoNavButtons();
  }

  function createPlaylist() {
    const name = prompt('New video collection name:');
    if (!name || !name.trim()) return null;
    const clean = name.trim();
    if (vstate.playlists.some(p => p.name.toLowerCase() === clean.toLowerCase())) {
      alert(`A video collection named "${clean}" already exists.`);
      return null;
    }
    const pl = { id: `vpl_${Date.now().toString(36)}`, name: clean };
    vstate.playlists.push(pl);
    renderVideoCollectionLabels();
    renderVideoCollectionsPopup();
    if (vstate.assignModalVideoId) renderVideoAssignPopup();
    scheduleVideoSync({ immediate: true });
    return pl.id;
  }

  function renamePlaylist(plId) {
    const pl = vstate.playlists.find(p => p.id === plId);
    if (!pl) return;
    const next = prompt('Rename video collection:', pl.name);
    if (!next || !next.trim() || next.trim() === pl.name) return;
    pl.name = next.trim();
    renderVideoCollectionLabels();
    renderVideoCollectionsPopup();
    renderHomeGrid();
    renderManagerModal();
    scheduleVideoSync({ immediate: true });
  }

  function deletePlaylist(plId) {
    const pl = vstate.playlists.find(p => p.id === plId);
    if (!pl) return;
    if (!confirm(`Delete video collection "${pl.name}"? (Videos themselves will not be deleted.)`)) return;
    vstate.playlists = vstate.playlists.filter(p => p.id !== plId);
    vstate.videos.forEach(v => {
      if (Array.isArray(v.playlists)) {
        v.playlists = v.playlists.filter(id => id !== plId);
      }
    });
    if (vstate.activePlaylistId === plId) {
      vstate.activePlaylistId = 'all';
      localStorage.setItem('sr_video_active_playlist', 'all');
    }
    renderVideoCollectionLabels();
    renderVideoCollectionsPopup();
    renderHomeGrid();
    renderManagerModal();
    scheduleVideoSync({ immediate: true });
  }

  function toggleVideoPlaylist(videoId, plId) {
    const vid = vstate.videos.find(v => v.id === videoId);
    if (!vid) return;
    if (!Array.isArray(vid.playlists)) vid.playlists = [];
    const idx = vid.playlists.indexOf(plId);
    if (idx >= 0) vid.playlists.splice(idx, 1);
    else vid.playlists.push(plId);

    renderVideoCollectionLabels();
    renderVideoCollectionsPopup();
    if (vstate.assignModalVideoId === videoId) renderVideoAssignPopup();
    renderHomeGrid();
    renderManagerModal();
    scheduleVideoSync({ immediate: false });
  }

  function renderVideoCollectionLabels() {
    const mainEl = B().getEl();
    let label = 'All Videos';
    let count = vstate.videos.length;
    if (vstate.activePlaylistId && vstate.activePlaylistId !== 'all') {
      const pl = vstate.playlists.find(p => p.id === vstate.activePlaylistId);
      if (pl) {
        label = pl.name;
        count = vstate.videos.filter(v => Array.isArray(v.playlists) && v.playlists.includes(pl.id)).length;
      } else {
        vstate.activePlaylistId = 'all';
      }
    }

    if (vel.videoActiveCollectionLabel) vel.videoActiveCollectionLabel.textContent = label;
    if (vel.videoActiveCollectionCount) vel.videoActiveCollectionCount.textContent = String(count);

    if (B().getState().activeSection === 'videos') {
      if (mainEl.homeCollectionLabel) mainEl.homeCollectionLabel.textContent = label;
      if (mainEl.homeCollectionCount) mainEl.homeCollectionCount.textContent = String(count);
    }
  }

  function renderVideoCollectionsPopup() {
    const mainEl = B().getEl();
    if (!mainEl.playlistsPopupList) return;
    mainEl.playlistsPopupList.innerHTML = '';

    const allRow = document.createElement('div');
    allRow.className = `playlist-popup-row ${vstate.activePlaylistId === 'all' ? 'active' : ''}`;
    allRow.innerHTML = `
      <button class="playlist-popup-select">
        <span class="playlist-popup-select-left">
          <span class="playlist-popup-check">✓</span>
          <span class="playlist-popup-name">All Videos</span>
        </span>
        <span class="playlist-popup-count">${vstate.videos.length}</span>
      </button>
    `;
    allRow.querySelector('.playlist-popup-select').addEventListener('click', () => {
      setActivePlaylist('all');
      B().closeModal(mainEl.modalPlaylists);
    });
    mainEl.playlistsPopupList.appendChild(allRow);

    if (vstate.playlists.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'library-empty-msg';
      empty.textContent = 'No video collections yet. Click "+ New Collection" below to create one.';
      mainEl.playlistsPopupList.appendChild(empty);
      return;
    }

    vstate.playlists.forEach(pl => {
      const count = vstate.videos.filter(v => Array.isArray(v.playlists) && v.playlists.includes(pl.id)).length;
      const row = document.createElement('div');
      row.className = `playlist-popup-row ${vstate.activePlaylistId === pl.id ? 'active' : ''}`;
      row.innerHTML = `
        <button class="playlist-popup-select">
          <span class="playlist-popup-select-left">
            <span class="playlist-popup-check">✓</span>
            <span class="playlist-popup-name">${pl.name}</span>
          </span>
          <span class="playlist-popup-count">${count}</span>
        </button>
        <div class="playlist-popup-row-actions">
          <button class="library-btn btn-pl-rename" title="Rename collection">Rename</button>
          <button class="library-btn library-btn-danger btn-pl-delete" title="Delete collection">Delete</button>
        </div>
      `;
      row.querySelector('.playlist-popup-select').addEventListener('click', () => {
        setActivePlaylist(pl.id);
        B().closeModal(mainEl.modalPlaylists);
      });
      row.querySelector('.btn-pl-rename').addEventListener('click', (e) => {
        e.stopPropagation();
        renamePlaylist(pl.id);
      });
      row.querySelector('.btn-pl-delete').addEventListener('click', (e) => {
        e.stopPropagation();
        deletePlaylist(pl.id);
      });
      mainEl.playlistsPopupList.appendChild(row);
    });
  }

  function openCollectionsPopup() {
    const mainEl = B().getEl();
    B().setPlaylistModalContext('videos');
    renderVideoCollectionsPopup();
    B().openModal(mainEl.modalPlaylists);
  }

  function renderVideoAssignPopup() {
    const mainEl = B().getEl();
    if (!mainEl.assignPlaylistsList || !vstate.assignModalVideoId) return;
    const vid = vstate.videos.find(v => v.id === vstate.assignModalVideoId);
    if (!vid) return;

    if (mainEl.assignPlaylistTitle) {
      mainEl.assignPlaylistTitle.textContent = `Video Collections: ${vid.title}`;
    }
    mainEl.assignPlaylistsList.innerHTML = '';

    if (vstate.playlists.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'library-empty-msg';
      empty.textContent = 'No video collections yet. Click "+ New Collection" below.';
      mainEl.assignPlaylistsList.appendChild(empty);
      return;
    }

    vstate.playlists.forEach(pl => {
      const isAssigned = Array.isArray(vid.playlists) && vid.playlists.includes(pl.id);
      const count = vstate.videos.filter(v => Array.isArray(v.playlists) && v.playlists.includes(pl.id)).length;
      const row = document.createElement('div');
      row.className = `playlist-popup-row ${isAssigned ? 'active' : ''}`;
      row.innerHTML = `
        <button class="playlist-popup-select">
          <span class="playlist-popup-select-left">
            <span class="playlist-popup-check">✓</span>
            <span class="playlist-popup-name">${pl.name}</span>
          </span>
          <span class="playlist-popup-count">${count}</span>
        </button>
      `;
      row.querySelector('.playlist-popup-select').addEventListener('click', () => {
        toggleVideoPlaylist(vid.id, pl.id);
      });
      mainEl.assignPlaylistsList.appendChild(row);
    });
  }

  function openAssignPopup(videoId) {
    const mainEl = B().getEl();
    B().setPlaylistModalContext('videos');
    vstate.assignModalVideoId = videoId;
    renderVideoAssignPopup();
    B().openModal(mainEl.modalAssignPlaylists);
  }

  function createAndAssignPlaylist() {
    const newId = createPlaylist();
    if (newId && vstate.assignModalVideoId) {
      toggleVideoPlaylist(vstate.assignModalVideoId, newId);
    }
  }

  function updateVideoSortUI() {
    document.querySelectorAll('.video-sort-preset-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.vsort === vstate.sortMode);
    });
    const mainEl = B().getEl();
    if (B().getState().activeSection === 'videos' && mainEl.homeSortSelect) {
      mainEl.homeSortSelect.value = vstate.sortMode || 'custom';
    }
  }

  function applySortPreset(mode) {
    vstate.sortMode = mode || 'custom';
    localStorage.setItem('sr_video_sort_mode', vstate.sortMode);
    updateVideoSortUI();

    const active = vstate.videos[vstate.activeVideoIndex];
    applyOrderOrSort(vstate.customOrder);
    if (active) {
      vstate.activeVideoIndex = vstate.videos.indexOf(active);
    }
    renderHomeGrid();
    renderManagerModal();
    updateVideoNavButtons();
    scheduleVideoSync({ immediate: true });
  }

  // --- HOME SCROLLABLE 16:9 VIDEO CARD GRID ---
  function renderHomeGrid() {
    const mainEl = B().getEl();
    if (!mainEl.homeVideosGrid) return;

    const isVideoSection = B().getState().activeSection === 'videos';
    if (isVideoSection) {
      renderVideoCollectionLabels();
      updateVideoSortUI();
      if (mainEl.homeSearchInput && mainEl.homeSearchInput.value !== vstate.search) {
        mainEl.homeSearchInput.value = vstate.search;
      }
    }

    if (vstate.videos.length === 0) {
      mainEl.homeVideosGrid.innerHTML = '';
      if (isVideoSection && mainEl.dropZone) {
        if (mainEl.dropHeading) mainEl.dropHeading.textContent = 'Videos Library';
        if (mainEl.dropDesc) {
          mainEl.dropDesc.innerHTML = 'Upload video clips directly (≤80 MB), host big videos up to <strong>2 GB via GitHub Releases</strong>, or paste any video URL.';
        }
        if (mainEl.dropFormatList) {
          mainEl.dropFormatList.textContent = 'Supports: MP4, WEBM, MOV, M4V, GitHub Releases (up to 2 GB), Google Drive & Direct URLs';
        }
        if (mainEl.btnPickFiles) mainEl.btnPickFiles.textContent = '+ Add Video';
        if (mainEl.btnSampleRead) mainEl.btnSampleRead.classList.add('hidden');
        mainEl.dropZone.classList.remove('hidden');
      }
      return;
    }

    if (isVideoSection && mainEl.dropZone) {
      mainEl.dropZone.classList.add('hidden');
    }

    const visible = getFilteredVideos();
    mainEl.homeVideosGrid.innerHTML = '';

    if (visible.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'browse-empty-state';
      empty.textContent = (vstate.search || '').trim()
        ? `No videos match "${vstate.search.trim()}".`
        : 'No videos in this collection yet. Open Manage to assign videos here.';
      mainEl.homeVideosGrid.appendChild(empty);
      return;
    }

    const fragment = document.createDocumentFragment();
    visible.forEach(vid => {
      const realIdx = vstate.videos.indexOf(vid);
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'media-card';

      const thumbWrap = document.createElement('div');
      thumbWrap.className = 'media-card-thumb-wrap';

      if (vid.thumbUrl) {
        const img = document.createElement('img');
        img.className = 'media-card-thumb';
        img.loading = 'lazy';
        img.alt = vid.title;
        img.src = vid.thumbUrl;
        thumbWrap.appendChild(img);
      } else {
        const fb = document.createElement('div');
        fb.className = 'media-card-thumb-fallback';
        fb.textContent = '🎬';
        thumbWrap.appendChild(fb);
      }

      const playIcon = document.createElement('span');
      playIcon.className = 'media-card-play';
      playIcon.textContent = '▶';
      thumbWrap.appendChild(playIcon);

      if (vid.duration > 0) {
        const durBadge = document.createElement('span');
        durBadge.className = 'media-card-badge';
        durBadge.textContent = formatDuration(vid.duration);
        thumbWrap.appendChild(durBadge);
      } else if (vid.size > 0) {
        const szBadge = document.createElement('span');
        szBadge.className = 'media-card-badge';
        szBadge.textContent = formatBytes(vid.size);
        thumbWrap.appendChild(szBadge);
      }

      if (vid.source === 'release-pending' && !vid.localObjectUrl) {
        const pend = document.createElement('span');
        pend.className = 'media-card-badge-left';
        pend.textContent = 'Sync Release';
        thumbWrap.appendChild(pend);
      } else if (vid.source === 'release') {
        const rel = document.createElement('span');
        rel.className = 'media-card-badge-left';
        rel.textContent = 'Release';
        thumbWrap.appendChild(rel);
      }

      const body = document.createElement('div');
      body.className = 'media-card-body';

      const titleEl = document.createElement('div');
      titleEl.className = 'media-card-title';
      titleEl.textContent = vid.title;
      body.appendChild(titleEl);

      const assignedNames = (vid.playlists || [])
        .map(plId => vstate.playlists.find(p => p.id === plId)?.name)
        .filter(Boolean);
      if (assignedNames.length > 0) {
        const metaEl = document.createElement('div');
        metaEl.className = 'media-card-meta';
        metaEl.textContent = assignedNames.join(' • ');
        body.appendChild(metaEl);
      }

      card.appendChild(thumbWrap);
      card.appendChild(body);
      card.addEventListener('click', () => playVideo(realIdx));
      fragment.appendChild(card);
    });

    mainEl.homeVideosGrid.appendChild(fragment);
  }

  // --- VIDEO PLAYER VIEW ---
  function pausePlayback() {
    if (vel.mainVideoPlayer) {
      try { vel.mainVideoPlayer.pause(); } catch (e) {}
    }
    if (vel.mainVideoIframe) {
      vel.mainVideoIframe.src = 'about:blank';
    }
  }

  function updateVideoNavButtons() {
    const visible = getVisibleVideos();
    const pos = vstate.currentVideo ? visible.indexOf(vstate.currentVideo) : -1;
    const hasPrev = pos > 0;
    const hasNext = pos >= 0 ? pos < visible.length - 1 : visible.length > 0;

    const mainEl = B().getEl();
    if (B().getState().activeView === 'video-player') {
      if (mainEl.btnPrevRead) mainEl.btnPrevRead.disabled = !hasPrev;
      if (mainEl.btnNextRead) mainEl.btnNextRead.disabled = !hasNext;
    }
    if (vel.btnVideoPrev) vel.btnVideoPrev.disabled = !hasPrev;
    if (vel.btnVideoNext) vel.btnVideoNext.disabled = !hasNext;
  }

  async function playVideo(index) {
    if (index < 0 || index >= vstate.videos.length) return;
    const vid = vstate.videos[index];
    vstate.activeVideoIndex = index;
    vstate.currentVideo = vid;

    const mainEl = B().getEl();
    const s = B().getState();
    s.activeSection = 'videos';

    if (mainEl.homeBrowseView) mainEl.homeBrowseView.classList.add('hidden');
    if (mainEl.readerView) mainEl.readerView.classList.add('hidden');
    if (mainEl.videoPlayerView) mainEl.videoPlayerView.classList.remove('hidden');

    B().updateTopBarForView('video-player');
    if (mainEl.activeReadTitle) mainEl.activeReadTitle.textContent = vid.title;
    if (mainEl.activeReadCount) mainEl.activeReadCount.textContent = vid.duration > 0 ? formatDuration(vid.duration) : 'VID';
    if (mainEl.fsHudTitle) mainEl.fsHudTitle.textContent = vid.title;

    if (vel.videoPlayerTitle) vel.videoPlayerTitle.textContent = vid.title;
    const subParts = [];
    if (vid.duration > 0) subParts.push(formatDuration(vid.duration));
    if (vid.size > 0) subParts.push(formatBytes(vid.size));
    if (vid.source === 'release') subParts.push('GitHub Release');
    else if (vid.source === 'github') subParts.push('GitHub');
    else if (vid.source === 'release-pending') subParts.push('Awaiting Release Sync');
    else if (vid.localOnly) subParts.push('Local File');
    else subParts.push('External URL');
    if (vel.videoPlayerSub) vel.videoPlayerSub.textContent = subParts.join(' • ');

    updateVideoNavButtons();

    // Pending release file with no URL yet and no local blob
    if (!vid.localObjectUrl && !vid.url && !vid.embedUrl) {
      pausePlayback();
      if (vel.mainVideoIframe) vel.mainVideoIframe.classList.add('hidden');
      if (vel.mainVideoPlayer) vel.mainVideoPlayer.classList.remove('hidden');
      alert(`"${vid.title}" hasn't been synced from your GitHub Release yet.\n\nUpload "${vid.releaseAssetName || vid.fileName}" to your repo's "${RELEASE_TAG}" Release on GitHub, then click "↻ Sync".`);
      return;
    }

    const playSrc = vid.localObjectUrl || vid.url;
    if (vid.embedUrl && !vid.localObjectUrl) {
      // Iframe embed (e.g. Google Drive)
      if (vel.mainVideoPlayer) {
        vel.mainVideoPlayer.pause();
        vel.mainVideoPlayer.removeAttribute('src');
        vel.mainVideoPlayer.classList.add('hidden');
      }
      if (vel.mainVideoIframe) {
        vel.mainVideoIframe.classList.remove('hidden');
        vel.mainVideoIframe.src = vid.embedUrl;
      }
    } else {
      // Native HTML5 <video> player
      if (vel.mainVideoIframe) {
        vel.mainVideoIframe.src = 'about:blank';
        vel.mainVideoIframe.classList.add('hidden');
      }
      if (vel.mainVideoPlayer) {
        const player = vel.mainVideoPlayer;
        player.classList.remove('hidden');
        player.poster = vid.thumbUrl || '';
        player.loop = vstate.loopEnabled;
        player.playbackRate = vstate.playbackRate;
        player.src = playSrc;

        const savedPos = getSavedVideoProgress(vid.id);
        player.onloadedmetadata = () => {
          player.playbackRate = vstate.playbackRate;
          if (savedPos > 3 && isFinite(player.duration) && savedPos < player.duration - 5) {
            try { player.currentTime = savedPos; } catch (e) {}
          }
          // Capture duration if we didn't have it yet
          if ((!vid.duration || vid.duration <= 0) && isFinite(player.duration) && player.duration > 0) {
            vid.duration = player.duration;
            saveVideosToCache();
          }
        };

        // Private GitHub repo fallback for direct <=80MB uploads
        player.onerror = async () => {
          if (s.ghConnected && s.ghConfig.token && vid.filePath && !vid._authTried) {
            vid._authTried = true;
            try {
              const res = await fetch(`https://api.github.com/repos/${s.ghConfig.repo.trim()}/contents/${B().ghPath(...vid.filePath.split('/'))}`, {
                headers: {
                  'Accept': 'application/vnd.github.v3.raw',
                  'Authorization': `Bearer ${s.ghConfig.token.trim()}`
                }
              });
              if (res.ok) {
                const blob = await res.blob();
                const objUrl = URL.createObjectURL(blob);
                vid.localObjectUrl = objUrl;
                if (vstate.currentVideo === vid) {
                  player.src = objUrl;
                  player.play().catch(() => {});
                }
              }
            } catch (e) {}
          }
        };

        player.play().catch(() => {});
      }
    }

    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  function playPrevVideo() {
    const visible = getVisibleVideos();
    if (visible.length === 0) return;
    const pos = vstate.currentVideo ? visible.indexOf(vstate.currentVideo) : -1;
    if (pos > 0) {
      const idx = vstate.videos.indexOf(visible[pos - 1]);
      if (idx >= 0) playVideo(idx);
    }
  }

  function playNextVideo() {
    const visible = getVisibleVideos();
    if (visible.length === 0) return;
    const pos = vstate.currentVideo ? visible.indexOf(vstate.currentVideo) : -1;
    if (pos >= 0 && pos < visible.length - 1) {
      const idx = vstate.videos.indexOf(visible[pos + 1]);
      if (idx >= 0) playVideo(idx);
    } else if (pos === -1) {
      const idx = vstate.videos.indexOf(visible[0]);
      if (idx >= 0) playVideo(idx);
    }
  }

  function playRandomVideo() {
    if (vstate.videos.length === 0) {
      alert('No videos in your library yet. Click "+ Add Video" to upload or link one.');
      return;
    }
    let pool = getVisibleVideos();
    if (pool.length === 0) pool = vstate.videos;
    let candidates = pool;
    if (pool.length > 1 && vstate.currentVideo) {
      candidates = pool.filter(v => v !== vstate.currentVideo);
    }
    const picked = candidates[Math.floor(Math.random() * candidates.length)];
    const realIdx = vstate.videos.indexOf(picked);
    if (realIdx >= 0) {
      B().closeModal(vel.modalVideoManager);
      B().closeModal(B().getEl().modalPlaylists);
      playVideo(realIdx);
    }
  }

  // --- ADD / UPLOAD VIDEO MODAL ---
  function setAddTab(tab) {
    vstate.addTab = tab;
    if (vel.btnVtabFile) vel.btnVtabFile.classList.toggle('active', tab === 'file');
    if (vel.btnVtabReleases) vel.btnVtabReleases.classList.toggle('active', tab === 'releases');
    if (vel.btnVtabUrl) vel.btnVtabUrl.classList.toggle('active', tab === 'url');

    if (vel.vtabPanelFile) vel.vtabPanelFile.classList.toggle('hidden', tab !== 'file');
    if (vel.vtabPanelReleases) vel.vtabPanelReleases.classList.toggle('hidden', tab !== 'releases');
    if (vel.vtabPanelUrl) vel.vtabPanelUrl.classList.toggle('hidden', tab !== 'url');
    if (vel.videoSharedMeta) vel.videoSharedMeta.classList.toggle('hidden', tab === 'releases');
    if (vel.btnSubmitVideo) vel.btnSubmitVideo.classList.toggle('hidden', tab === 'releases');

    updateSubmitButtonLabel();
  }

  function updateSubmitButtonLabel() {
    if (!vel.btnSubmitVideo) return;
    if (vstate.addTab === 'file' && vstate.pendingFile) {
      const s = B().getState();
      if (s.ghConnected && vstate.pendingFile.size > DIRECT_UPLOAD_LIMIT_BYTES) {
        vel.btnSubmitVideo.textContent = '🚀 Prepare & Open Release';
      } else if (s.ghConnected) {
        vel.btnSubmitVideo.textContent = 'Upload to GitHub';
      } else {
        vel.btnSubmitVideo.textContent = 'Add Local Video';
      }
    } else {
      vel.btnSubmitVideo.textContent = 'Save Video';
    }
  }

  function resetAddModal() {
    vstate.pendingFile = null;
    vstate.pendingThumbBlob = null;
    vstate.pendingThumbDataUrl = '';
    vstate.pendingDuration = 0;

    if (vel.inputVideoFile) vel.inputVideoFile.value = '';
    if (vel.inputVideoThumb) vel.inputVideoThumb.value = '';
    if (vel.inputVideoTitle) vel.inputVideoTitle.value = '';
    if (vel.inputVideoUrl) vel.inputVideoUrl.value = '';
    if (vel.videoFileSummary) vel.videoFileSummary.textContent = 'No video selected yet (.mp4, .webm, .mov)';
    if (vel.videoLargeNotice) vel.videoLargeNotice.classList.add('hidden');
    if (vel.videoThumbPreview) {
      vel.videoThumbPreview.src = '';
      vel.videoThumbPreview.classList.add('hidden');
    }
    if (vel.videoThumbPlaceholder) vel.videoThumbPlaceholder.classList.remove('hidden');
    setAddTab('file');
  }

  function openAddModal(initialTab = 'file') {
    resetAddModal();
    setAddTab(initialTab);
    B().openModal(vel.modalAddVideo);
  }

  async function onVideoFileChosen(file) {
    if (!file) return;
    vstate.pendingFile = file;
    const isLarge = file.size > DIRECT_UPLOAD_LIMIT_BYTES;

    if (vel.videoFileSummary) {
      vel.videoFileSummary.textContent = `${file.name} (${formatBytes(file.size)})`;
    }
    if (vel.inputVideoTitle && !vel.inputVideoTitle.value.trim()) {
      vel.inputVideoTitle.value = file.name.replace(/\.[^/.]+$/, '').replace(/[._-]+/g, ' ').trim();
    }
    if (vel.videoLargeNotice) {
      vel.videoLargeNotice.classList.toggle('hidden', !isLarge);
    }
    updateSubmitButtonLabel();

    // Auto-capture 16:9 thumbnail & duration
    const meta = await captureVideoMetadataAndThumb(file);
    vstate.pendingDuration = meta.duration || 0;
    if (meta.thumbBlob && !vstate.pendingThumbBlob) {
      vstate.pendingThumbBlob = meta.thumbBlob;
      vstate.pendingThumbDataUrl = meta.thumbDataUrl;
      if (vel.videoThumbPreview && meta.thumbDataUrl) {
        vel.videoThumbPreview.src = meta.thumbDataUrl;
        vel.videoThumbPreview.classList.remove('hidden');
      }
      if (vel.videoThumbPlaceholder) vel.videoThumbPlaceholder.classList.add('hidden');
    }
  }

  async function handleDroppedVideoFile(file) {
    B().showHomeView('videos');
    openAddModal('file');
    await onVideoFileChosen(file);
  }

  async function openGitHubReleasesUploadPage() {
    const s = B().getState();
    if (!s.ghConnected) {
      alert('Please connect your GitHub repository in Settings first.');
      B().openModal(B().getEl().modalSettings);
      return;
    }
    B().showLoading(true, 'Preparing GitHub Release...', 50, RELEASE_TAG);
    try {
      await ensureVideosRelease();
      B().showLoading(false);
      const repo = s.ghConfig.repo.trim();
      window.open(`https://github.com/${repo}/releases/edit/${encodeURIComponent(RELEASE_TAG)}`, '_blank', 'noopener');
    } catch (err) {
      B().showLoading(false);
      alert('Could not create/open GitHub Release: ' + B().getErrorMessage(err));
    }
  }

  async function submitNewVideo() {
    const s = B().getState();
    const title = (vel.inputVideoTitle ? vel.inputVideoTitle.value : '').trim();

    if (vstate.addTab === 'url') {
      const rawUrl = (vel.inputVideoUrl ? vel.inputVideoUrl.value : '').trim();
      if (!rawUrl) {
        alert('Please paste a video URL.');
        return;
      }
      const normalized = normalizeVideoUrl(rawUrl);
      const finalTitle = title || 'Untitled Video';
      const id = sanitizeVideoId(finalTitle);

      let thumbUrl = '';
      let thumbPath = '';
      if (vstate.pendingThumbBlob) {
        if (s.ghConnected) {
          B().showLoading(true, 'Uploading thumbnail to GitHub...', 45, finalTitle);
          try {
            thumbPath = `${VIDEOS_FOLDER}/${id}/thumb.jpg`;
            const b64 = await blobToBase64(vstate.pendingThumbBlob);
            await putGitHubFile(thumbPath, b64, `Add thumbnail for ${finalTitle}`);
            thumbUrl = buildRawVideoUrl(s.ghConfig.repo.trim(), s.ghConfig.branch.trim() || 'main', VIDEOS_FOLDER, id, 'thumb.jpg');
          } catch (e) {
            console.warn('Thumbnail upload failed:', e);
          } finally {
            B().showLoading(false);
          }
        } else {
          thumbUrl = vstate.pendingThumbDataUrl || URL.createObjectURL(vstate.pendingThumbBlob);
        }
      }

      const entry = {
        id,
        title: finalTitle,
        url: normalized.url,
        embedUrl: normalized.embedUrl,
        thumbUrl,
        thumbPath,
        duration: 0,
        size: 0,
        source: 'url',
        playlists: vstate.activePlaylistId !== 'all' ? [vstate.activePlaylistId] : [],
        createdAt: Date.now(),
        updatedAt: Date.now()
      };

      vstate.videos.unshift(entry);
      B().closeModal(vel.modalAddVideo);
      renderHomeGrid();
      renderManagerModal();
      scheduleVideoSync({ immediate: true });
      return;
    }

    // TAB: Upload File
    const file = vstate.pendingFile;
    if (!file) {
      alert('Please choose a video file first.');
      return;
    }

    const finalTitle = title || file.name.replace(/\.[^/.]+$/, '');
    const id = sanitizeVideoId(finalTitle);
    const ext = (file.name.split('.').pop() || 'mp4').toLowerCase().replace(/[^a-z0-9]/g, '') || 'mp4';

    // Offline / Local-only playback if GitHub is not connected
    if (!s.ghConnected) {
      const objUrl = URL.createObjectURL(file);
      const entry = {
        id,
        title: finalTitle,
        url: objUrl,
        localObjectUrl: objUrl,
        embedUrl: '',
        thumbUrl: vstate.pendingThumbDataUrl || '',
        duration: vstate.pendingDuration || 0,
        size: file.size,
        source: 'local',
        localOnly: true,
        fileName: file.name,
        playlists: vstate.activePlaylistId !== 'all' ? [vstate.activePlaylistId] : [],
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      vstate.videos.unshift(entry);
      B().closeModal(vel.modalAddVideo);
      renderHomeGrid();
      renderManagerModal();
      playVideo(0);
      return;
    }

    const repo = s.ghConfig.repo.trim();
    const branch = s.ghConfig.branch.trim() || 'main';

    // CASE A: LARGE FILE (> 80 MB) -> GitHub Releases workflow (up to 2 GB!)
    if (file.size > DIRECT_UPLOAD_LIMIT_BYTES) {
      B().showLoading(true, 'Preparing GitHub Release & Thumbnail...', 30, file.name);
      try {
        await ensureVideosRelease();
        let thumbUrl = '';
        let thumbPath = '';
        if (vstate.pendingThumbBlob) {
          B().updateLoading('Uploading 16:9 thumbnail...', 65, `${VIDEOS_FOLDER}/${id}/thumb.jpg`);
          thumbPath = `${VIDEOS_FOLDER}/${id}/thumb.jpg`;
          const b64 = await blobToBase64(vstate.pendingThumbBlob);
          await putGitHubFile(thumbPath, b64, `Add video thumbnail for ${finalTitle}`);
          thumbUrl = buildRawVideoUrl(repo, branch, VIDEOS_FOLDER, id, 'thumb.jpg');
        }

        const releaseAssetName = sanitizeReleaseAssetFilename(file.name);
        const localUrl = URL.createObjectURL(file);
        const entry = {
          id,
          title: finalTitle,
          url: '',
          localObjectUrl: localUrl, // Playable immediately in current session!
          embedUrl: '',
          thumbUrl,
          thumbPath,
          duration: vstate.pendingDuration || 0,
          size: file.size,
          source: 'release-pending',
          releaseAssetName,
          fileName: file.name,
          playlists: vstate.activePlaylistId !== 'all' ? [vstate.activePlaylistId] : [],
          createdAt: Date.now(),
          updatedAt: Date.now()
        };

        vstate.videos.unshift(entry);
        B().updateLoading('Saving video entry to GitHub...', 90, 'videos/videos_index.json');
        await saveVideosIndexToGitHub();
        B().showLoading(false);
        B().closeModal(vel.modalAddVideo);
        renderHomeGrid();
        renderManagerModal();

        window.open(`https://github.com/${repo}/releases/edit/${encodeURIComponent(RELEASE_TAG)}`, '_blank', 'noopener');
        alert(`Thumbnail & title saved!\n\nIn the GitHub Release tab that just opened:\n1. Drag "${file.name}" into "Attach binaries"\n2. Click "Update release"\n3. Come back here and tap "↻ Sync"\n\n(You can also play it right now on this device.)`);
      } catch (err) {
        B().showLoading(false);
        alert('Error preparing GitHub Release: ' + B().getErrorMessage(err));
      }
      return;
    }

    // CASE B: DIRECT UPLOAD (<= 80 MB) -> GitHub repo videos/{id}/
    B().showLoading(true, `Uploading "${finalTitle}" to GitHub...`, 15, formatBytes(file.size));
    try {
      let thumbUrl = '';
      let thumbPath = '';
      if (vstate.pendingThumbBlob) {
        B().updateLoading('Uploading 16:9 thumbnail...', 30, 'thumb.jpg');
        thumbPath = `${VIDEOS_FOLDER}/${id}/thumb.jpg`;
        const thumbB64 = await blobToBase64(vstate.pendingThumbBlob);
        await putGitHubFile(thumbPath, thumbB64, `Add thumbnail for ${finalTitle}`);
        thumbUrl = buildRawVideoUrl(repo, branch, VIDEOS_FOLDER, id, 'thumb.jpg');
      }

      B().updateLoading('Encoding video for upload...', 45, formatBytes(file.size));
      const vidB64 = await blobToBase64(file);

      B().updateLoading('Uploading video file to GitHub...', 70, `${VIDEOS_FOLDER}/${id}/video.${ext}`);
      const filePath = `${VIDEOS_FOLDER}/${id}/video.${ext}`;
      await putGitHubFile(filePath, vidB64, `Upload video: ${finalTitle}`);

      const rawUrl = buildRawVideoUrl(repo, branch, VIDEOS_FOLDER, id, `video.${ext}`);
      const entry = {
        id,
        title: finalTitle,
        url: rawUrl,
        embedUrl: '',
        thumbUrl,
        thumbPath,
        filePath,
        duration: vstate.pendingDuration || 0,
        size: file.size,
        source: 'github',
        fileName: file.name,
        playlists: vstate.activePlaylistId !== 'all' ? [vstate.activePlaylistId] : [],
        createdAt: Date.now(),
        updatedAt: Date.now()
      };

      vstate.videos.unshift(entry);
      B().updateLoading('Updating videos index...', 92, 'videos/videos_index.json');
      await saveVideosIndexToGitHub();

      B().showLoading(false);
      B().closeModal(vel.modalAddVideo);
      renderHomeGrid();
      renderManagerModal();
    } catch (err) {
      B().showLoading(false);
      alert('Video upload failed: ' + B().getErrorMessage(err) + '\n\nTip: For larger videos, use the "Big File (>80MB)" GitHub Releases tab (up to 2 GB).');
    }
  }

  // --- VIDEO MANAGER MODAL (REORDER, RENAME, EDIT, COLLECTIONS, DELETE) ---
  function moveVideoTo(fromIdx, toIdx, options = {}) {
    if (fromIdx < 0 || fromIdx >= vstate.videos.length) return;
    const clamped = Math.max(0, Math.min(vstate.videos.length - 1, toIdx));
    if (fromIdx === clamped) return;

    const active = vstate.videos[vstate.activeVideoIndex];
    const [moved] = vstate.videos.splice(fromIdx, 1);
    vstate.videos.splice(clamped, 0, moved);

    vstate.sortMode = 'custom';
    vstate.customOrder = vstate.videos.map(v => v.id);
    localStorage.setItem('sr_video_sort_mode', 'custom');
    updateVideoSortUI();

    if (active) {
      vstate.activeVideoIndex = vstate.videos.indexOf(active);
    }

    renderHomeGrid();
    renderManagerModal();
    updateVideoNavButtons();
    scheduleVideoSync({ immediate: !!options.immediateSync });
  }

  function renameVideo(idx) {
    const vid = vstate.videos[idx];
    if (!vid) return;
    const next = prompt('Enter new title for this video:', vid.title);
    if (!next || !next.trim() || next.trim() === vid.title) return;
    vid.title = next.trim();
    vid.updatedAt = Date.now();
    if (vstate.currentVideo === vid) {
      const mainEl = B().getEl();
      if (mainEl.activeReadTitle) mainEl.activeReadTitle.textContent = vid.title;
      if (vel.videoPlayerTitle) vel.videoPlayerTitle.textContent = vid.title;
    }
    renderHomeGrid();
    renderManagerModal();
    scheduleVideoSync({ immediate: true });
  }

  async function deleteVideo(idx) {
    const vid = vstate.videos[idx];
    if (!vid) return;
    if (!confirm(`Delete video "${vid.title}" from your library?`)) return;

    const s = B().getState();
    const wasCurrent = vstate.currentVideo === vid;

    if (s.ghConnected && (vid.filePath || vid.thumbPath)) {
      B().showLoading(true, `Deleting "${vid.title}"...`, 40, 'Removing from GitHub');
      try {
        if (vid.filePath) await deleteGitHubFileIfExists(vid.filePath, `Delete video ${vid.title}`);
        if (vid.thumbPath) await deleteGitHubFileIfExists(vid.thumbPath, `Delete thumbnail ${vid.title}`);
      } catch (e) {
        console.warn('Could not delete video files from GitHub:', e);
      } finally {
        B().showLoading(false);
      }
    }

    vstate.videos.splice(idx, 1);
    if (wasCurrent) {
      pausePlayback();
      vstate.currentVideo = null;
      vstate.activeVideoIndex = -1;
      if (B().getState().activeView === 'video-player') {
        B().showHomeView('videos');
      }
    } else if (vstate.currentVideo) {
      vstate.activeVideoIndex = vstate.videos.indexOf(vstate.currentVideo);
    }

    renderVideoCollectionLabels();
    renderHomeGrid();
    renderManagerModal();
    updateVideoNavButtons();
    scheduleVideoSync({ immediate: true });
  }

  function renderManagerModal() {
    if (!vel.videoManagerGrid) return;
    const visible = getFilteredVideos();
    if (vel.videoManagerCount) vel.videoManagerCount.textContent = String(visible.length);
    vel.videoManagerGrid.innerHTML = '';

    if (visible.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'library-empty-msg';
      empty.textContent = (vstate.search || '').trim()
        ? `No videos match "${vstate.search.trim()}".`
        : 'No videos in this view yet. Click "+ Add Video" to upload or add a URL.';
      vel.videoManagerGrid.appendChild(empty);
      return;
    }

    visible.forEach(vid => {
      const idx = vstate.videos.indexOf(vid);
      const wrap = document.createElement('div');
      wrap.className = 'library-card-wrap';

      const card = document.createElement('div');
      card.className = `library-card ${idx === vstate.activeVideoIndex ? 'active-read' : ''}`;
      card.dataset.index = idx;
      card.draggable = true;

      const assignedPlaylists = (vid.playlists || [])
        .map(plId => vstate.playlists.find(p => p.id === plId))
        .filter(Boolean);
      const playlistTagsHtml = assignedPlaylists.length > 0
        ? `<div class="library-playlist-tags">${assignedPlaylists.map(pl =>
            `<span class="playlist-chip assigned">${pl.name}</span>`
          ).join('')}</div>`
        : '';

      const subParts = [];
      if (vid.duration > 0) subParts.push(formatDuration(vid.duration));
      if (vid.size > 0) subParts.push(formatBytes(vid.size));
      if (vid.source === 'release') subParts.push('GitHub Release');
      else if (vid.source === 'release-pending') subParts.push('Pending Release Sync');
      else if (vid.source === 'github') subParts.push('GitHub');
      else if (vid.localOnly) subParts.push('Local');
      else subParts.push('External URL');

      const thumbHtml = vid.thumbUrl
        ? `<img class="library-thumb library-thumb-video" src="${vid.thumbUrl}" alt="">`
        : `<div class="library-thumb library-thumb-video media-card-thumb-fallback" style="font-size:1rem;">🎬</div>`;

      card.innerHTML = `
        <div class="library-card-main">
          <div class="library-drag-handle" title="Drag to reorder">⠿</div>
          <div class="library-order-num" title="Click to jump to position">#${idx + 1}</div>
          <div class="library-reorder-grid">
            <button class="btn-reorder-arrow btn-lib-top" title="Move to Top (#1)" ${idx === 0 ? 'disabled' : ''}>⤒</button>
            <button class="btn-reorder-arrow btn-lib-up" title="Move Up" ${idx === 0 ? 'disabled' : ''}>▲</button>
            <button class="btn-reorder-arrow btn-lib-bottom" title="Move to Bottom" ${idx === vstate.videos.length - 1 ? 'disabled' : ''}>⤓</button>
            <button class="btn-reorder-arrow btn-lib-down" title="Move Down" ${idx === vstate.videos.length - 1 ? 'disabled' : ''}>▼</button>
          </div>
          ${thumbHtml}
          <div class="library-info">
            <div class="library-title">${vid.title}</div>
            <div class="library-sub">${subParts.join(' • ')}</div>
            ${playlistTagsHtml}
          </div>
        </div>
        <div class="library-actions">
          <button class="library-btn btn-playlist-toggle" title="Assign to video collections">+ List</button>
          <button class="library-btn btn-edit-video" title="Edit title, URL & thumbnail">Edit</button>
          <button class="library-btn btn-rename" title="Rename video">Rename</button>
          <button class="library-btn library-btn-danger btn-delete" title="Delete video">Delete</button>
        </div>
      `;

      const orderNumEl = card.querySelector('.library-order-num');
      orderNumEl.addEventListener('click', (e) => {
        e.stopPropagation();
        const input = document.createElement('input');
        input.type = 'number';
        input.min = '1';
        input.max = String(vstate.videos.length);
        input.value = String(idx + 1);
        input.className = 'library-order-input';
        orderNumEl.replaceWith(input);
        input.focus();
        input.select();

        let committed = false;
        const commit = () => {
          if (committed) return;
          committed = true;
          const val = parseInt(input.value, 10);
          if (!isNaN(val) && val >= 1 && val <= vstate.videos.length && val - 1 !== idx) {
            moveVideoTo(idx, val - 1, { immediateSync: true });
          } else {
            renderManagerModal();
          }
        };
        input.addEventListener('keydown', (ke) => {
          if (ke.key === 'Enter') { ke.preventDefault(); commit(); }
          if (ke.key === 'Escape') { committed = true; renderManagerModal(); }
        });
        input.addEventListener('blur', commit);
        input.addEventListener('click', (ce) => ce.stopPropagation());
      });

      card.addEventListener('click', (e) => {
        if (e.target.closest('button') || e.target.closest('input') || e.target.closest('.library-order-num')) return;
        B().closeModal(vel.modalVideoManager);
        playVideo(idx);
      });

      card.querySelector('.btn-lib-top').addEventListener('click', (e) => { e.stopPropagation(); moveVideoTo(idx, 0, { immediateSync: true }); });
      card.querySelector('.btn-lib-up').addEventListener('click', (e) => { e.stopPropagation(); moveVideoTo(idx, idx - 1); });
      card.querySelector('.btn-lib-bottom').addEventListener('click', (e) => { e.stopPropagation(); moveVideoTo(idx, vstate.videos.length - 1, { immediateSync: true }); });
      card.querySelector('.btn-lib-down').addEventListener('click', (e) => { e.stopPropagation(); moveVideoTo(idx, idx + 1); });
      card.querySelector('.btn-playlist-toggle').addEventListener('click', (e) => { e.stopPropagation(); openAssignPopup(vid.id); });
      card.querySelector('.btn-edit-video').addEventListener('click', (e) => { e.stopPropagation(); openEditVideoModal(vid.id); });
      card.querySelector('.btn-rename').addEventListener('click', (e) => { e.stopPropagation(); renameVideo(idx); });
      card.querySelector('.btn-delete').addEventListener('click', (e) => { e.stopPropagation(); deleteVideo(idx); });

      card.addEventListener('dragstart', () => { vstate.dragIdx = idx; card.classList.add('dragging'); });
      card.addEventListener('dragover', (e) => { e.preventDefault(); card.classList.add('drag-over'); });
      card.addEventListener('dragleave', () => card.classList.remove('drag-over'));
      card.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        card.classList.remove('drag-over');
        if (vstate.dragIdx !== null && vstate.dragIdx !== idx) {
          moveVideoTo(vstate.dragIdx, idx, { immediateSync: true });
        }
      });
      card.addEventListener('dragend', () => {
        vstate.dragIdx = null;
        vel.videoManagerGrid.querySelectorAll('.library-card').forEach(c => c.classList.remove('dragging', 'drag-over'));
      });

      wrap.appendChild(card);
      vel.videoManagerGrid.appendChild(wrap);
    });
  }

  function openManagerModal() {
    renderVideoCollectionLabels();
    updateVideoSortUI();
    renderManagerModal();
    B().openModal(vel.modalVideoManager);
  }

  // --- EDIT VIDEO MODAL ---
  function openEditVideoModal(videoId) {
    const vid = vstate.videos.find(v => v.id === videoId);
    if (!vid) return;
    vstate.editingVideoId = videoId;
    vstate.editThumbBlob = null;

    if (vel.inputEditVideoTitle) vel.inputEditVideoTitle.value = vid.title || '';
    if (vel.inputEditVideoUrl) vel.inputEditVideoUrl.value = vid.url || '';
    if (vel.inputEditVideoThumb) vel.inputEditVideoThumb.value = '';

    if (vid.thumbUrl && vel.editVideoThumbPreview) {
      vel.editVideoThumbPreview.src = vid.thumbUrl;
      vel.editVideoThumbPreview.classList.remove('hidden');
      if (vel.editVideoThumbPlaceholder) vel.editVideoThumbPlaceholder.classList.add('hidden');
    } else {
      if (vel.editVideoThumbPreview) vel.editVideoThumbPreview.classList.add('hidden');
      if (vel.editVideoThumbPlaceholder) vel.editVideoThumbPlaceholder.classList.remove('hidden');
    }

    B().openModal(vel.modalEditVideo);
  }

  async function saveEditedVideo() {
    const vid = vstate.videos.find(v => v.id === vstate.editingVideoId);
    if (!vid) return;

    const nextTitle = (vel.inputEditVideoTitle ? vel.inputEditVideoTitle.value : '').trim();
    const rawUrl = (vel.inputEditVideoUrl ? vel.inputEditVideoUrl.value : '').trim();
    if (nextTitle) vid.title = nextTitle;

    if (rawUrl) {
      const norm = normalizeVideoUrl(rawUrl);
      vid.url = norm.url;
      vid.embedUrl = norm.embedUrl;
      if (vid.source === 'release-pending') vid.source = 'url';
    }

    const s = B().getState();
    if (vstate.editThumbBlob) {
      if (s.ghConnected) {
        B().showLoading(true, 'Uploading new thumbnail...', 50, vid.title);
        try {
          const thumbPath = `${VIDEOS_FOLDER}/${vid.id}/thumb.jpg`;
          const b64 = await blobToBase64(vstate.editThumbBlob);
          await putGitHubFile(thumbPath, b64, `Update thumbnail for ${vid.title}`);
          vid.thumbPath = thumbPath;
          vid.thumbUrl = `${buildRawVideoUrl(s.ghConfig.repo.trim(), s.ghConfig.branch.trim() || 'main', VIDEOS_FOLDER, vid.id, 'thumb.jpg')}?t=${Date.now()}`;
        } catch (err) {
          alert('Could not upload thumbnail: ' + B().getErrorMessage(err));
        } finally {
          B().showLoading(false);
        }
      } else {
        vid.thumbUrl = URL.createObjectURL(vstate.editThumbBlob);
      }
    }

    vid.updatedAt = Date.now();
    B().closeModal(vel.modalEditVideo);
    renderHomeGrid();
    renderManagerModal();
    if (vstate.currentVideo === vid) {
      playVideo(vstate.videos.indexOf(vid));
    }
    scheduleVideoSync({ immediate: true });
  }

  // --- INIT & EVENT BINDING ---
  function init() {
    if (vstate.initialized) return;
    vstate.initialized = true;

    vel = {
      mainVideoPlayer: document.getElementById('main-video-player'),
      mainVideoIframe: document.getElementById('main-video-iframe'),
      videoPlayerTitle: document.getElementById('video-player-title'),
      videoPlayerSub: document.getElementById('video-player-sub'),
      videoSpeedSelect: document.getElementById('video-speed-select'),
      btnVideoLoop: document.getElementById('btn-video-loop'),
      btnVideoPrev: document.getElementById('btn-video-prev'),
      btnVideoRandom: document.getElementById('btn-video-random'),
      btnVideoNext: document.getElementById('btn-video-next'),
      btnVideoEdit: document.getElementById('btn-video-edit'),
      btnVideoDelete: document.getElementById('btn-video-delete'),

      // Add Video Modal
      modalAddVideo: document.getElementById('modal-add-video'),
      btnVtabFile: document.getElementById('btn-vtab-file'),
      btnVtabReleases: document.getElementById('btn-vtab-releases'),
      btnVtabUrl: document.getElementById('btn-vtab-url'),
      vtabPanelFile: document.getElementById('vtab-panel-file'),
      vtabPanelReleases: document.getElementById('vtab-panel-releases'),
      vtabPanelUrl: document.getElementById('vtab-panel-url'),
      videoSharedMeta: document.getElementById('video-shared-meta'),
      inputVideoFile: document.getElementById('input-video-file'),
      btnPickVideoFile: document.getElementById('btn-pick-video-file'),
      videoFileSummary: document.getElementById('video-file-summary'),
      videoLargeNotice: document.getElementById('video-large-notice'),
      btnOpenGhRelease: document.getElementById('btn-open-gh-release'),
      btnSyncFromRelease: document.getElementById('btn-sync-from-release'),
      inputVideoUrl: document.getElementById('input-video-url'),
      inputVideoTitle: document.getElementById('input-video-title'),
      inputVideoThumb: document.getElementById('input-video-thumb'),
      btnPickVideoThumb: document.getElementById('btn-pick-video-thumb'),
      videoThumbPreview: document.getElementById('video-thumb-preview'),
      videoThumbPlaceholder: document.getElementById('video-thumb-placeholder'),
      btnSubmitVideo: document.getElementById('btn-submit-video'),

      // Video Manager Modal
      modalVideoManager: document.getElementById('modal-video-manager'),
      videoManagerCount: document.getElementById('video-manager-count'),
      btnVideoOpenCollections: document.getElementById('btn-video-open-collections'),
      videoActiveCollectionLabel: document.getElementById('video-active-collection-label'),
      videoActiveCollectionCount: document.getElementById('video-active-collection-count'),
      btnVideoMgrRandom: document.getElementById('btn-video-mgr-random'),
      btnVideoNewPlaylist: document.getElementById('btn-video-new-playlist'),
      inputVideoMgrSearch: document.getElementById('input-video-mgr-search'),
      videoSyncStatus: document.getElementById('video-sync-status'),
      videoManagerGrid: document.getElementById('video-manager-grid'),
      btnVideoMgrSync: document.getElementById('btn-video-mgr-sync'),
      btnVideoMgrAdd: document.getElementById('btn-video-mgr-add'),

      // Edit Video Modal
      modalEditVideo: document.getElementById('modal-edit-video'),
      inputEditVideoTitle: document.getElementById('input-edit-video-title'),
      inputEditVideoUrl: document.getElementById('input-edit-video-url'),
      inputEditVideoThumb: document.getElementById('input-edit-video-thumb'),
      btnPickEditVideoThumb: document.getElementById('btn-pick-edit-video-thumb'),
      editVideoThumbPreview: document.getElementById('edit-video-thumb-preview'),
      editVideoThumbPlaceholder: document.getElementById('edit-video-thumb-placeholder'),
      btnSaveEditVideo: document.getElementById('btn-save-edit-video')
    };

    // Load cached videos immediately
    loadVideosFromCache();

    // Playback controls
    if (vel.videoSpeedSelect) {
      vel.videoSpeedSelect.value = String(vstate.playbackRate);
      vel.videoSpeedSelect.addEventListener('change', (e) => {
        vstate.playbackRate = parseFloat(e.target.value) || 1;
        localStorage.setItem('sr_video_speed', String(vstate.playbackRate));
        if (vel.mainVideoPlayer) vel.mainVideoPlayer.playbackRate = vstate.playbackRate;
      });
    }
    if (vel.btnVideoLoop) {
      const updateLoopBtn = () => {
        vel.btnVideoLoop.textContent = vstate.loopEnabled ? 'Loop: On' : 'Loop: Off';
        vel.btnVideoLoop.classList.toggle('btn-primary', vstate.loopEnabled);
      };
      updateLoopBtn();
      vel.btnVideoLoop.addEventListener('click', () => {
        vstate.loopEnabled = !vstate.loopEnabled;
        localStorage.setItem('sr_video_loop', vstate.loopEnabled ? '1' : '0');
        if (vel.mainVideoPlayer) vel.mainVideoPlayer.loop = vstate.loopEnabled;
        updateLoopBtn();
      });
    }

    if (vel.mainVideoPlayer) {
      let lastSavedSec = 0;
      vel.mainVideoPlayer.addEventListener('timeupdate', () => {
        if (!vstate.currentVideo) return;
        const sec = Math.floor(vel.mainVideoPlayer.currentTime || 0);
        if (Math.abs(sec - lastSavedSec) >= 4) {
          lastSavedSec = sec;
          saveVideoProgress(vstate.currentVideo.id, sec);
        }
      });
    }

    if (vel.btnVideoPrev) vel.btnVideoPrev.addEventListener('click', playPrevVideo);
    if (vel.btnVideoRandom) vel.btnVideoRandom.addEventListener('click', playRandomVideo);
    if (vel.btnVideoNext) vel.btnVideoNext.addEventListener('click', playNextVideo);
    if (vel.btnVideoEdit) {
      vel.btnVideoEdit.addEventListener('click', () => {
        if (vstate.currentVideo) openEditVideoModal(vstate.currentVideo.id);
      });
    }
    if (vel.btnVideoDelete) {
      vel.btnVideoDelete.addEventListener('click', () => {
        if (vstate.activeVideoIndex >= 0) deleteVideo(vstate.activeVideoIndex);
      });
    }

    // Add Video Modal Events
    if (vel.btnVtabFile) vel.btnVtabFile.addEventListener('click', () => setAddTab('file'));
    if (vel.btnVtabReleases) vel.btnVtabReleases.addEventListener('click', () => setAddTab('releases'));
    if (vel.btnVtabUrl) vel.btnVtabUrl.addEventListener('click', () => setAddTab('url'));
    if (vel.btnPickVideoFile && vel.inputVideoFile) {
      vel.btnPickVideoFile.addEventListener('click', () => vel.inputVideoFile.click());
      vel.inputVideoFile.addEventListener('change', (e) => {
        const f = e.target.files && e.target.files[0];
        if (f) onVideoFileChosen(f);
      });
    }
    if (vel.btnPickVideoThumb && vel.inputVideoThumb) {
      vel.btnPickVideoThumb.addEventListener('click', () => vel.inputVideoThumb.click());
      vel.inputVideoThumb.addEventListener('change', (e) => {
        const f = e.target.files && e.target.files[0];
        if (!f) return;
        vstate.pendingThumbBlob = f;
        const url = URL.createObjectURL(f);
        vstate.pendingThumbDataUrl = url;
        if (vel.videoThumbPreview) {
          vel.videoThumbPreview.src = url;
          vel.videoThumbPreview.classList.remove('hidden');
        }
        if (vel.videoThumbPlaceholder) vel.videoThumbPlaceholder.classList.add('hidden');
      });
    }
    if (vel.btnOpenGhRelease) vel.btnOpenGhRelease.addEventListener('click', openGitHubReleasesUploadPage);
    if (vel.btnSyncFromRelease) {
      vel.btnSyncFromRelease.addEventListener('click', async () => {
        B().closeModal(vel.modalAddVideo);
        await syncFromGitHub({ silent: false });
      });
    }
    if (vel.btnSubmitVideo) vel.btnSubmitVideo.addEventListener('click', submitNewVideo);

    // Video Manager Modal Events
    if (vel.btnVideoOpenCollections) vel.btnVideoOpenCollections.addEventListener('click', openCollectionsPopup);
    if (vel.btnVideoMgrRandom) vel.btnVideoMgrRandom.addEventListener('click', playRandomVideo);
    if (vel.btnVideoNewPlaylist) vel.btnVideoNewPlaylist.addEventListener('click', createPlaylist);
    if (vel.inputVideoMgrSearch) {
      vel.inputVideoMgrSearch.addEventListener('input', (e) => {
        vstate.search = e.target.value || '';
        const mainEl = B().getEl();
        if (B().getState().activeSection === 'videos' && mainEl.homeSearchInput) {
          mainEl.homeSearchInput.value = vstate.search;
        }
        renderHomeGrid();
        renderManagerModal();
      });
    }
    document.querySelectorAll('.video-sort-preset-btn').forEach(btn => {
      btn.addEventListener('click', () => applySortPreset(btn.dataset.vsort));
    });
    if (vel.videoSyncStatus) {
      vel.videoSyncStatus.addEventListener('click', () => {
        if (vel.videoSyncStatus.classList.contains('is-error')) saveVideosIndexToGitHub();
      });
    }
    if (vel.btnVideoMgrSync) vel.btnVideoMgrSync.addEventListener('click', () => syncFromGitHub({ silent: false }));
    if (vel.btnVideoMgrAdd) {
      vel.btnVideoMgrAdd.addEventListener('click', () => {
        B().closeModal(vel.modalVideoManager);
        openAddModal();
      });
    }

    // Edit Video Modal Events
    if (vel.btnPickEditVideoThumb && vel.inputEditVideoThumb) {
      vel.btnPickEditVideoThumb.addEventListener('click', () => vel.inputEditVideoThumb.click());
      vel.inputEditVideoThumb.addEventListener('change', (e) => {
        const f = e.target.files && e.target.files[0];
        if (!f) return;
        vstate.editThumbBlob = f;
        if (vel.editVideoThumbPreview) {
          vel.editVideoThumbPreview.src = URL.createObjectURL(f);
          vel.editVideoThumbPreview.classList.remove('hidden');
        }
        if (vel.editVideoThumbPlaceholder) vel.editVideoThumbPlaceholder.classList.add('hidden');
      });
    }
    if (vel.btnSaveEditVideo) vel.btnSaveEditVideo.addEventListener('click', saveEditedVideo);

    // Keyboard seek & space play/pause when watching video
    window.addEventListener('keydown', (e) => {
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
      if (B().getState().activeView !== 'video-player') return;
      const player = vel.mainVideoPlayer;
      if (!player || player.classList.contains('hidden')) return;
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        player.currentTime = Math.min(player.duration || 0, (player.currentTime || 0) + 10);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        player.currentTime = Math.max(0, (player.currentTime || 0) - 10);
      } else if (e.key === ' ') {
        e.preventDefault();
        if (player.paused) player.play().catch(() => {});
        else player.pause();
      }
    });
  }

  function onGitHubConnected(options = {}) {
    loadVideosFromCache();
    renderHomeGrid();
    syncFromGitHub({ silent: !!options.silent });
  }

  function setSearch(val) {
    vstate.search = val || '';
    if (vel.inputVideoMgrSearch && vel.inputVideoMgrSearch.value !== vstate.search) {
      vel.inputVideoMgrSearch.value = vstate.search;
    }
    renderHomeGrid();
    renderManagerModal();
  }

  window.VideoApp = {
    init,
    onGitHubConnected,
    syncFromGitHub,
    renderHomeGrid,
    openAddModal,
    openManagerModal,
    openCollectionsPopup,
    createPlaylist,
    createAndAssignPlaylist,
    applySortPreset,
    setSearch,
    playVideo,
    playPrevVideo,
    playNextVideo,
    playRandomVideo,
    pausePlayback,
    handleDroppedVideoFile,
    normalizeVideoUrl
  };
})();
