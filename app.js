/**
 * Strip Reader — Minimalist Long Strip Viewer with GitHub Repository Cloud Storage
 * - Works 100% on GitHub Pages (static, zero-server)
 * - Saves reads directly to your GitHub repository via GitHub REST API
 * - Persistent forever across all devices (phone, laptop, tablet)
 * - Manual Library Reordering (each item at a time with ▲/▼ or drag-and-drop)
 * - Hide/Show Menu Bar (for distraction-free vertical reading)
 * - Phone Responsive Layout + Auto/Manual Fit Width (fit phone screen seamlessly)
 * - Unpacks ZIP, CBZ, and batches of images with natural alphanumeric ordering
 * - Live Edit Order mode for pages within each read
 */

(() => {
  'use strict';

  // --- STATE ---
  const state = {
    ghConfig: {
      repo: localStorage.getItem('sr_gh_repo') || '',
      token: localStorage.getItem('sr_gh_token') || '',
      branch: localStorage.getItem('sr_gh_branch') || 'main',
      path: localStorage.getItem('sr_gh_path') || 'reads'
    },
    ghConnected: false,
    reads: [], // List of loaded reads
    playlists: [], // [{ id, name }]
    activePlaylistId: localStorage.getItem('sr_active_playlist') || 'all',
    sortMode: localStorage.getItem('sr_sort_mode') || 'custom',
    customOrder: [], // Saved custom read ID order
    librarySearch: '',
    openPlaylistPopoverReadId: null,
    syncDebounceTimer: null,
    isSyncingLibrary: false,
    pendingLibrarySync: false,
    isUploading: false,
    ghRateLimitUntil: 0,
    ghAdaptiveDelayMs: 260,

    activeSection: localStorage.getItem('sr_active_section') || 'reads', // 'reads' | 'videos'
    activeView: 'home-reads', // 'home-reads' | 'reader' | 'home-videos' | 'video-player'
    orientationMode: 'auto', // 'auto' | 'landscape' | 'portrait'
    playlistModalContext: 'reads', // 'reads' | 'videos'

    activeReadIndex: -1,
    currentRead: null,
    readMode: localStorage.getItem('sr_read_mode') || 'strip', // 'strip' | 'page'
    currentPageIndex: 0, // 0-based active page index
    pageEndVisible: false,
    isFullscreen: false,
    fsHudVisible: false,
    assignModalReadId: null,
    zoom: { scale: 1, tx: 0, ty: 0 },

    stripWidth: localStorage.getItem('sr_strip_width') || (window.innerWidth <= 768 ? 'fit-screen' : 'fit-screen'),
    menuHidden: false,

    // Edit Pages Mode
    isEditing: false,
    stagedPages: [],
    hasUnsavedChanges: false,
    dragSrcIndex: null,

    // Library Reorder Drag
    dragLibIndex: null,

    pageObserver: null
  };

  const IMAGE_EXTS = new Set([
    'jpg', 'jpeg', 'jfif', 'jpe', 'jif',
    'png', 'webp', 'gif', 'avif', 'bmp',
    'svg', 'tiff', 'tif', 'jxl'
  ]);

  /**
   * Multi-segment numeric natural sort.
   * Ensures "2.jpg" always comes before "19.jpg" and "20.jpg",
   * and handles multi-segment names like "ch2_p10.png" vs "ch10_p2.png".
   */
  function naturalCompare(a, b) {
    const strA = String(a || '');
    const strB = String(b || '');
    const chunksA = strA.match(/(\d+|\D+)/g) || [];
    const chunksB = strB.match(/(\d+|\D+)/g) || [];
    const len = Math.min(chunksA.length, chunksB.length);

    let leadingZeroTieBreaker = 0;

    for (let i = 0; i < len; i++) {
      const partA = chunksA[i];
      const partB = chunksB[i];
      const isNumA = /^\d+$/.test(partA);
      const isNumB = /^\d+$/.test(partB);

      if (isNumA && isNumB) {
        // Strip leading zeros for numeric comparison without overflow
        const trimA = partA.replace(/^0+/, '') || '0';
        const trimB = partB.replace(/^0+/, '') || '0';
        if (trimA.length !== trimB.length) {
          return trimA.length - trimB.length;
        }
        if (trimA !== trimB) {
          return trimA < trimB ? -1 : 1;
        }
        if (leadingZeroTieBreaker === 0 && partA.length !== partB.length) {
          leadingZeroTieBreaker = partA.length - partB.length;
        }
      } else {
        const lowerA = partA.toLowerCase();
        const lowerB = partB.toLowerCase();
        if (lowerA !== lowerB) {
          return lowerA < lowerB ? -1 : 1;
        }
        if (partA !== partB) {
          return partA < partB ? -1 : 1;
        }
      }
    }

    if (chunksA.length !== chunksB.length) {
      return chunksA.length - chunksB.length;
    }
    return leadingZeroTieBreaker;
  }

  /**
   * Zero-pads numeric segments in a filename (e.g. "20.jpg" -> "0020.jpg", "199.jpg" -> "0199.jpg")
   * so that ASCII/lexicographical sorting on GitHub Web UI, OS folders, and all apps
   * ALWAYS matches natural numerical order.
   */
  function padFilenameNumbers(filename, width = 4) {
    const str = String(filename || '').trim();
    const dotIdx = str.lastIndexOf('.');
    const stem = dotIdx > 0 ? str.slice(0, dotIdx) : str;
    const ext = dotIdx > 0 ? str.slice(dotIdx).toLowerCase() : '';
    const paddedStem = stem.replace(/\d+/g, (digits) => {
      if (digits.length >= width) return digits;
      return digits.padStart(width, '0');
    });
    return paddedStem + ext;
  }

  /**
   * Canonical key ignoring leading zeros in numbers so Resume Missing Pages
   * matches both legacy unpadded ("20.jpg") and zero-padded ("0020.jpg") files.
   */
  function normalizeFilenameKey(filename) {
    return String(filename || '')
      .trim()
      .toLowerCase()
      .replace(/\d+/g, (d) => d.replace(/^0+/, '') || '0');
  }

  /**
   * Safe UTF-8 string to Base64 encoder (handles large JSON payloads without stack overflow).
   */
  function utf8ToBase64(str) {
    const bytes = new TextEncoder().encode(str);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }

  function getMimeType(filename) {
    const ext = (filename || '').split('.').pop().toLowerCase();
    switch (ext) {
      case 'jpg':
      case 'jpeg':
      case 'jfif':
      case 'jpe':
      case 'jif':
        return 'image/jpeg';
      case 'png':
        return 'image/png';
      case 'webp':
        return 'image/webp';
      case 'gif':
        return 'image/gif';
      case 'avif':
        return 'image/avif';
      case 'bmp':
        return 'image/bmp';
      case 'svg':
        return 'image/svg+xml';
      case 'tiff':
      case 'tif':
        return 'image/tiff';
      case 'jxl':
        return 'image/jxl';
      default:
        return 'image/jpeg';
    }
  }

  function getErrorMessage(err) {
    if (!err) return 'Unknown error';
    if (typeof err === 'string') return err;
    if (err.message && typeof err.message === 'string' && err.message !== 'undefined') return err.message;
    if (err.error && typeof err.error === 'string') return err.error;
    if (err.statusText) return `HTTP ${err.status}: ${err.statusText}`;
    if (err.target && err.target.error) return getErrorMessage(err.target.error);
    try {
      const str = JSON.stringify(err);
      if (str && str !== '{}') return str;
    } catch (e) {}
    return String(err) || 'An unexpected error occurred';
  }

  function ghPath(...segments) {
    return segments
      .map(s => String(s || '').replace(/^\/+|\/+$/g, ''))
      .filter(Boolean)
      .map(s => encodeURIComponent(s))
      .join('/');
  }

  // DOM Elements
  const el = {
    topBar: document.getElementById('top-bar'),
    sectionSwitcher: document.getElementById('section-switcher'),
    btnTabReads: document.getElementById('btn-tab-reads'),
    btnTabVideos: document.getElementById('btn-tab-videos'),
    btnGoHome: document.getElementById('btn-go-home'),
    btnHomeUploadIcon: document.getElementById('btn-home-upload-icon'),
    btnRotateScreen: document.getElementById('btn-rotate-screen'),
    btnExitForcedLandscape: document.getElementById('btn-exit-forced-landscape'),

    btnGithubStatus: document.getElementById('btn-github-status'),
    githubDot: document.getElementById('github-dot'),
    githubStatusText: document.getElementById('github-status-text'),

    readNav: document.getElementById('read-nav'),
    btnPrevRead: document.getElementById('btn-prev-read'),
    btnNextRead: document.getElementById('btn-next-read'),
    btnOpenShelf: document.getElementById('btn-open-shelf'),
    activeReadTitle: document.getElementById('active-read-title'),
    activeReadCount: document.getElementById('active-read-count'),

    telemetryBox: document.getElementById('telemetry-box'),
    telemPage: document.getElementById('telem-page'),
    telemTotal: document.getElementById('telem-total'),

    btnReadMode: document.getElementById('btn-read-mode'),
    iconModeStrip: document.getElementById('icon-mode-strip'),
    iconModePage: document.getElementById('icon-mode-page'),
    btnFullscreen: document.getElementById('btn-fullscreen'),
    selectWidth: document.getElementById('select-width'),
    btnToggleMenu: document.getElementById('btn-toggle-menu'),
    btnRevealMenu: document.getElementById('btn-reveal-menu'),
    btnMoreMenu: document.getElementById('btn-more-menu'),
    mobileMenuDropdown: document.getElementById('mobile-menu-dropdown'),
    expandMenuPanel: document.getElementById('expand-menu-panel'),
    btnCloseExpandMenu: document.getElementById('btn-close-expand-menu'),

    // Fullscreen HUD
    fullscreenHud: document.getElementById('fullscreen-hud'),
    fsHudTitle: document.getElementById('fs-hud-title'),
    fsHudPage: document.getElementById('fs-hud-page'),
    btnFsRotate: document.getElementById('btn-fs-rotate'),
    btnFsMode: document.getElementById('btn-fs-mode'),
    btnFsRandom: document.getElementById('btn-fs-random'),
    btnFsLibrary: document.getElementById('btn-fs-library'),
    btnFsExit: document.getElementById('btn-fs-exit'),

    // Expand Menu Items (Popup on Phone, Dropdown on Desktop)
    btnMenuHomeReads: document.getElementById('btn-menu-home-reads'),
    btnMenuHomeVideos: document.getElementById('btn-menu-home-videos'),
    btnMenuLibrary: document.getElementById('btn-menu-library'),
    btnMobileRandom: document.getElementById('btn-mobile-random'),
    btnMobileCollections: document.getElementById('btn-mobile-collections'),
    btnMobileEdit: document.getElementById('btn-mobile-edit'),
    menuWidthRow: document.getElementById('menu-width-row'),
    btnMobileSlider: document.getElementById('btn-mobile-slider'),
    btnMobileSettings: document.getElementById('btn-mobile-settings'),
    btnMobileUpload: document.getElementById('btn-mobile-upload'),
    btnMenuAddVideo: document.getElementById('btn-menu-add-video'),

    // Width Slider Bar
    widthSliderBar: document.getElementById('width-slider-bar'),
    inputCustomWidth: document.getElementById('input-custom-width'),
    customWidthVal: document.getElementById('custom-width-val'),
    btnFitScreenQuick: document.getElementById('btn-fit-screen-quick'),
    btnCloseSlider: document.getElementById('btn-close-slider'),

    masterFileInput: document.getElementById('master-file-input'),

    // Home Browse Page
    homeBrowseView: document.getElementById('home-browse-view'),
    homeSearchInput: document.getElementById('home-search-input'),
    btnHomeCollection: document.getElementById('btn-home-collection'),
    homeCollectionLabel: document.getElementById('home-collection-label'),
    homeCollectionCount: document.getElementById('home-collection-count'),
    homeSortSelect: document.getElementById('home-sort-select'),
    btnHomeRandom: document.getElementById('btn-home-random'),
    btnHomeSync: document.getElementById('btn-home-sync'),
    btnHomeManage: document.getElementById('btn-home-manage'),
    btnHomeUpload: document.getElementById('btn-home-upload'),
    homeReadsGrid: document.getElementById('home-reads-grid'),
    homeVideosGrid: document.getElementById('home-videos-grid'),

    dropZone: document.getElementById('drop-zone'),
    dropHeading: document.getElementById('drop-heading'),
    dropDesc: document.getElementById('drop-desc'),
    dropFormatList: document.getElementById('drop-format-list'),
    btnPickFiles: document.getElementById('btn-pick-files'),
    btnSampleRead: document.getElementById('btn-sample-read'),
    btnSetupGithubQuick: document.getElementById('btn-setup-github-quick'),

    videoPlayerView: document.getElementById('video-player-view'),

    loadingOverlay: document.getElementById('loading-overlay'),
    loadingText: document.getElementById('loading-text'),
    progressBar: document.getElementById('progress-bar'),
    loadingSub: document.getElementById('loading-sub'),

    readerView: document.getElementById('reader-view'),
    editBar: document.getElementById('edit-bar'),
    btnSortPagesNatural: document.getElementById('btn-sort-pages-natural'),
    btnSaveOrder: document.getElementById('btn-save-order'),
    btnResetOrder: document.getElementById('btn-reset-order'),
    btnExitEdit: document.getElementById('btn-exit-edit'),
    editCardsContainer: document.getElementById('edit-cards-container'),
    editCardsList: document.getElementById('edit-cards-list'),

    stripOuter: document.getElementById('strip-outer'),
    stripContainer: document.getElementById('strip-container'),
    btnFooterPrev: document.getElementById('btn-footer-prev'),
    btnFooterTop: document.getElementById('btn-footer-top'),
    btnFooterRandom: document.getElementById('btn-footer-random'),
    btnFooterEdit: document.getElementById('btn-footer-edit'),
    btnFooterNext: document.getElementById('btn-footer-next'),
    btnFooterDelete: document.getElementById('btn-footer-delete'),

    // Single-Page Reader Stage
    pageReaderStage: document.getElementById('page-reader-stage'),
    pageZoomCanvas: document.getElementById('page-zoom-canvas'),
    pageReaderImg: document.getElementById('page-reader-img'),
    pageReaderIndicator: document.getElementById('page-reader-indicator'),
    pageEndCard: document.getElementById('page-end-card'),
    btnPageEndBack: document.getElementById('btn-page-end-back'),
    btnPageEndPrev: document.getElementById('btn-page-end-prev'),
    btnPageEndRandom: document.getElementById('btn-page-end-random'),
    btnPageEndNext: document.getElementById('btn-page-end-next'),

    modalSettings: document.getElementById('modal-settings'),
    inputGhRepo: document.getElementById('input-gh-repo'),
    inputGhToken: document.getElementById('input-gh-token'),
    inputGhBranch: document.getElementById('input-gh-branch'),
    inputGhPath: document.getElementById('input-gh-path'),
    btnSaveGithub: document.getElementById('btn-save-github'),
    btnDisconnectGithub: document.getElementById('btn-disconnect-github'),

    modalLibrary: document.getElementById('modal-library'),
    libraryGrid: document.getElementById('library-grid'),
    libraryCount: document.getElementById('library-count'),
    btnLibrarySync: document.getElementById('btn-library-sync'),
    btnOpenCollections: document.getElementById('btn-open-collections'),
    activeCollectionLabel: document.getElementById('active-collection-label'),
    activeCollectionCount: document.getElementById('active-collection-count'),
    btnLibraryRandom: document.getElementById('btn-library-random'),
    btnNewPlaylist: document.getElementById('btn-new-playlist'),
    inputLibrarySearch: document.getElementById('input-library-search'),
    librarySyncStatus: document.getElementById('library-sync-status'),

    // Collections & Assign Popups
    modalPlaylists: document.getElementById('modal-playlists'),
    playlistsPopupList: document.getElementById('playlists-popup-list'),
    btnPopupNewPlaylist: document.getElementById('btn-popup-new-playlist'),
    modalAssignPlaylists: document.getElementById('modal-assign-playlists'),
    assignPlaylistTitle: document.getElementById('assign-playlist-title'),
    assignPlaylistsList: document.getElementById('assign-playlists-list'),
    btnAssignNewPlaylist: document.getElementById('btn-assign-new-playlist'),

    // Read Editor & Image Replacement
    modalReadEditor: document.getElementById('modal-read-editor'),
    editorReadTitle: document.getElementById('editor-read-title'),
    editorReadSub: document.getElementById('editor-read-sub'),
    inputEditorZip: document.getElementById('input-editor-zip'),
    inputEditorResumeZip: document.getElementById('input-editor-resume-zip'),
    btnEditorResumeMissing: document.getElementById('btn-editor-resume-missing'),
    btnEditorUploadZip: document.getElementById('btn-editor-upload-zip'),
    editorReplacementTray: document.getElementById('editor-replacement-tray'),
    trayCount: document.getElementById('tray-count'),
    trayImagesList: document.getElementById('tray-images-list'),
    btnTrayAppendAll: document.getElementById('btn-tray-append-all'),
    editorPagesCount: document.getElementById('editor-pages-count'),
    editorPagesGrid: document.getElementById('editor-pages-grid'),
    btnEditorSortNatural: document.getElementById('btn-editor-sort-natural'),
    btnEditorAppendPage: document.getElementById('btn-editor-append-page'),
    editorChangesStatus: document.getElementById('editor-changes-status'),
    btnSaveReadEditor: document.getElementById('btn-save-read-editor'),
    inputSinglePageReplace: document.getElementById('input-single-page-replace'),
    inputSinglePageAppend: document.getElementById('input-single-page-append')
  };

  // --- READING PROGRESS PERSISTENCE ---
  function saveReadingProgress(readId, pageIndex) {
    if (!readId) return;
    try {
      localStorage.setItem('sr_last_read_id', readId);
      if (pageIndex && pageIndex > 0) {
        const map = JSON.parse(localStorage.getItem('sr_page_progress') || '{}');
        map[readId] = pageIndex;
        localStorage.setItem('sr_page_progress', JSON.stringify(map));
      }
    } catch (e) {}
  }

  function getSavedPageForRead(readId) {
    try {
      const map = JSON.parse(localStorage.getItem('sr_page_progress') || '{}');
      return map[readId] || 1;
    } catch (e) {
      return 1;
    }
  }

  function getInitialReadIndex() {
    const lastId = localStorage.getItem('sr_last_read_id');
    if (lastId) {
      const idx = state.reads.findIndex(r => r.id === lastId);
      if (idx >= 0) return idx;
    }
    const visible = getVisibleReads();
    if (visible.length > 0) {
      const firstIdx = state.reads.indexOf(visible[0]);
      if (firstIdx >= 0) return firstIdx;
    }
    return state.reads.length > 0 ? 0 : -1;
  }

  // --- INITIALIZATION ---
  async function init() {
    setupEventListeners();
    setupDropZone();
    setupScrollMonitoring();
    setupPageReaderGestures();
    setupStripFullscreenTap();
    updateReadModeUI();

    // Sync fullscreen state if user exits via system Back button / Escape
    const onNativeFsChange = () => {
      const nativeFs = !!(document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement);
      if (!nativeFs && state.isFullscreen) {
        exitFullscreenRead({ skipNativeExit: true });
      }
    };
    document.addEventListener('fullscreenchange', onNativeFsChange);
    document.addEventListener('webkitfullscreenchange', onNativeFsChange);

    // Protect against accidental reload while syncing or uploading to GitHub
    window.addEventListener('beforeunload', (e) => {
      if (state.isUploading || state.isSyncingLibrary || state.pendingLibrarySync || state.syncDebounceTimer) {
        e.preventDefault();
        e.returnValue = '';
      }
    });

    // Populate settings inputs
    el.inputGhRepo.value = state.ghConfig.repo;
    el.inputGhToken.value = state.ghConfig.token;
    el.inputGhBranch.value = state.ghConfig.branch;
    el.inputGhPath.value = state.ghConfig.path;

    // Apply saved or responsive width
    applyWidth(state.stripWidth);

    // Initialize Video module if loaded
    if (window.VideoApp && typeof window.VideoApp.init === 'function') {
      window.VideoApp.init();
    }

    // Always start on the Home Browse Card Grid (Reads or Videos) instead of auto-opening a manga
    showHomeView(state.activeSection === 'videos' ? 'videos' : 'reads');

    // Check if GitHub is already configured
    if (state.ghConfig.repo && state.ghConfig.token) {
      // Stale-while-revalidate: render from localStorage cache instantly
      const hasCache = loadLibraryFromCache();
      if (hasCache) {
        state.ghConnected = true;
        updateGitHubStatusUI(true);
        renderPlaylistTabs();
        updateSortPresetUI();
        updateLibraryUI();
        if (state.activeView === 'home-reads') renderHomeReadsGrid();
        if (window.VideoApp && typeof window.VideoApp.onGitHubConnected === 'function') {
          window.VideoApp.onGitHubConnected({ silent: true });
        }
        // Silently revalidate in the background
        syncReadsFromGitHub({ silent: true });
      } else {
        await connectGitHub();
      }
    } else {
      updateGitHubStatusUI(false);
      if (state.activeView === 'home-reads') renderHomeReadsGrid();
      if (state.activeView === 'home-videos' && window.VideoApp) window.VideoApp.renderHomeGrid();
    }
  }

  // --- HOME BROWSE PAGE & VIEW ROUTER (READS GRID | VIDEOS GRID | READER | VIDEO PLAYER) ---
  function updateTopBarForView(view) {
    state.activeView = view;
    const isHome = view === 'home-reads' || view === 'home-videos';
    const isReader = view === 'reader';
    const isVideo = view === 'video-player';

    document.body.classList.toggle('has-active-read', !isHome);

    if (el.sectionSwitcher) el.sectionSwitcher.classList.toggle('hidden', !isHome);
    if (el.btnTabReads) el.btnTabReads.classList.toggle('active', state.activeSection === 'reads');
    if (el.btnTabVideos) el.btnTabVideos.classList.toggle('active', state.activeSection === 'videos');
    if (el.btnGoHome) el.btnGoHome.classList.toggle('hidden', isHome);
    if (el.readNav) el.readNav.classList.toggle('hidden', isHome);
    if (el.btnHomeUploadIcon) {
      el.btnHomeUploadIcon.classList.toggle('hidden', !isHome);
      el.btnHomeUploadIcon.title = state.activeSection === 'videos' ? 'Add Video' : 'Upload Read';
    }
    if (el.telemetryBox) el.telemetryBox.classList.toggle('hidden', !isReader);
    if (el.btnReadMode) el.btnReadMode.classList.toggle('hidden', !isReader);
    if (el.btnRotateScreen) el.btnRotateScreen.classList.toggle('hidden', isHome);
    if (el.btnFullscreen) el.btnFullscreen.classList.toggle('hidden', isHome);
    if (el.btnToggleMenu) el.btnToggleMenu.classList.toggle('hidden', isHome);
    if (el.btnMobileEdit) el.btnMobileEdit.classList.toggle('hidden', !isReader);

    if (el.btnFsMode) el.btnFsMode.classList.toggle('hidden', !isReader);
    if (el.fsHudPage) el.fsHudPage.classList.toggle('hidden', !isReader);

    // Strip width controls only relevant when reading in Strip Mode
    const showWidthControls = isReader && state.readMode !== 'page';
    if (el.menuWidthRow) el.menuWidthRow.classList.toggle('hidden', !showWidthControls);
    if (el.btnMobileSlider) el.btnMobileSlider.classList.toggle('hidden', !showWidthControls);
  }

  function showHomeView(section = state.activeSection) {
    const targetSection = section === 'videos' ? 'videos' : 'reads';
    state.activeSection = targetSection;
    localStorage.setItem('sr_active_section', targetSection);

    if (state.isFullscreen) exitFullscreenRead();
    exitForcedLandscape();
    if (state.menuHidden) toggleMenuBar(false);
    if (state.isEditing) {
      state.isEditing = false;
      state.hasUnsavedChanges = false;
      if (el.editBar) el.editBar.classList.add('hidden');
      if (el.editCardsContainer) el.editCardsContainer.classList.add('hidden');
    }
    if (window.VideoApp && typeof window.VideoApp.pausePlayback === 'function') {
      window.VideoApp.pausePlayback();
    }

    document.body.classList.remove('page-mode-active');
    if (el.readerView) el.readerView.classList.add('hidden');
    if (el.videoPlayerView) el.videoPlayerView.classList.add('hidden');
    if (el.homeBrowseView) el.homeBrowseView.classList.remove('hidden');

    const isVideos = targetSection === 'videos';
    if (el.homeReadsGrid) el.homeReadsGrid.classList.toggle('hidden', isVideos);
    if (el.homeVideosGrid) el.homeVideosGrid.classList.toggle('hidden', !isVideos);

    updateTopBarForView(isVideos ? 'home-videos' : 'home-reads');

    if (isVideos) {
      if (el.homeSearchInput) {
        el.homeSearchInput.placeholder = 'Search videos...';
      }
      if (el.btnHomeUpload) el.btnHomeUpload.textContent = '+ Add Video';
      if (el.btnHomeManage) el.btnHomeManage.textContent = 'Manage';
      if (window.VideoApp && typeof window.VideoApp.renderHomeGrid === 'function') {
        window.VideoApp.renderHomeGrid();
      }
    } else {
      if (el.homeSearchInput) {
        el.homeSearchInput.placeholder = 'Search reads...';
        el.homeSearchInput.value = state.librarySearch || '';
      }
      if (el.btnHomeUpload) el.btnHomeUpload.textContent = '+ Upload';
      if (el.btnHomeManage) el.btnHomeManage.textContent = 'Manage';
      updateHomeToolbarForReads();
      renderHomeReadsGrid();
    }

    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  function updateHomeToolbarForReads() {
    if (state.activeSection !== 'reads') return;
    if (el.homeSortSelect) el.homeSortSelect.value = state.sortMode || 'custom';

    if (el.homeCollectionLabel && el.homeCollectionCount) {
      if (!state.activePlaylistId || state.activePlaylistId === 'all') {
        el.homeCollectionLabel.textContent = 'All Reads';
        el.homeCollectionCount.textContent = String(state.reads.length);
      } else {
        const pl = state.playlists.find(p => p.id === state.activePlaylistId);
        if (pl) {
          const count = state.reads.filter(r => Array.isArray(r.playlists) && r.playlists.includes(pl.id)).length;
          el.homeCollectionLabel.textContent = pl.name;
          el.homeCollectionCount.textContent = String(count);
        } else {
          el.homeCollectionLabel.textContent = 'All Reads';
          el.homeCollectionCount.textContent = String(state.reads.length);
        }
      }
    }
  }

  function renderHomeReadsGrid() {
    if (!el.homeReadsGrid) return;
    updateHomeToolbarForReads();

    if (state.reads.length === 0) {
      el.homeReadsGrid.innerHTML = '';
      if (state.activeSection === 'reads' && el.dropZone) {
        if (el.dropHeading) el.dropHeading.textContent = 'Strip Reader';
        if (el.dropDesc) el.dropDesc.innerHTML = 'Drop any <strong>ZIP, RAR, CBZ</strong> archive or a batch of <strong>images</strong> to read as a continuous strip or single-page viewer.';
        if (el.dropFormatList) el.dropFormatList.textContent = 'Supports: ZIP, RAR, CBZ, JPG, PNG, WEBP, AVIF, GIF';
        if (el.btnPickFiles) el.btnPickFiles.textContent = 'Select Files';
        if (el.btnSampleRead) el.btnSampleRead.classList.remove('hidden');
        el.dropZone.classList.remove('hidden');
      }
      return;
    }

    if (state.activeSection === 'reads' && el.dropZone) {
      el.dropZone.classList.add('hidden');
    }

    const visibleReads = getFilteredLibraryReads();
    el.homeReadsGrid.innerHTML = '';

    if (visibleReads.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'browse-empty-state';
      empty.textContent = (state.librarySearch || '').trim()
        ? `No reads match "${state.librarySearch.trim()}".`
        : 'No reads in this collection yet. Open Manage to assign titles here.';
      el.homeReadsGrid.appendChild(empty);
      return;
    }

    const fragment = document.createDocumentFragment();
    visibleReads.forEach((read) => {
      const realIdx = state.reads.indexOf(read);
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'media-card';

      const firstPage = read.pages && read.pages[0];
      const thumbUrl = firstPage ? firstPage.url : '';
      const assignedNames = (read.playlists || [])
        .map(plId => state.playlists.find(p => p.id === plId)?.name)
        .filter(Boolean);

      const thumbWrap = document.createElement('div');
      thumbWrap.className = 'media-card-thumb-wrap';

      if (thumbUrl) {
        const img = document.createElement('img');
        img.className = 'media-card-thumb';
        img.loading = 'lazy';
        img.alt = read.title;
        img.src = thumbUrl;
        img.onerror = async () => {
          if (state.ghConnected && state.ghConfig.token && read.isGitHub && firstPage && !firstPage._thumbAuthTried) {
            firstPage._thumbAuthTried = true;
            try {
              const cleanPath = (state.ghConfig.path || 'reads').replace(/^\/|\/$/g, '');
              const rawEndpoint = `/repos/${state.ghConfig.repo}/contents/${ghPath(cleanPath, read.id, firstPage.filename)}`;
              const res = await fetch(`https://api.github.com${rawEndpoint}`, {
                headers: {
                  'Accept': 'application/vnd.github.v3.raw',
                  'Authorization': `Bearer ${state.ghConfig.token.trim()}`
                }
              });
              if (res.ok) {
                const ab = await res.arrayBuffer();
                const blob = new Blob([ab], { type: getMimeType(firstPage.filename) });
                const authUrl = URL.createObjectURL(blob);
                firstPage.url = authUrl;
                img.src = authUrl;
              }
            } catch (e) {}
          }
        };
        thumbWrap.appendChild(img);
      } else {
        const fb = document.createElement('div');
        fb.className = 'media-card-thumb-fallback';
        fb.textContent = '📖';
        thumbWrap.appendChild(fb);
      }

      const pageBadge = document.createElement('span');
      pageBadge.className = 'media-card-badge';
      pageBadge.textContent = `${read.pages.length} P`;
      thumbWrap.appendChild(pageBadge);

      if (read.hasMissingPages) {
        const inc = document.createElement('span');
        inc.className = 'media-card-badge-left';
        inc.textContent = 'Incomplete';
        thumbWrap.appendChild(inc);
      }

      const body = document.createElement('div');
      body.className = 'media-card-body';

      const titleEl = document.createElement('div');
      titleEl.className = 'media-card-title';
      titleEl.textContent = read.title;
      body.appendChild(titleEl);

      if (assignedNames.length > 0) {
        const metaEl = document.createElement('div');
        metaEl.className = 'media-card-meta';
        metaEl.textContent = assignedNames.join(' • ');
        body.appendChild(metaEl);
      }

      card.appendChild(thumbWrap);
      card.appendChild(body);
      card.addEventListener('click', () => {
        loadRead(realIdx, { restorePage: true });
      });

      fragment.appendChild(card);
    });

    el.homeReadsGrid.appendChild(fragment);
  }

  // --- HORIZONTAL / VERTICAL ORIENTATION TOGGLE ENGINE (BOTH READS & VIDEOS) ---
  function updateOrientationButtonUI() {
    const isForced = document.body.classList.contains('force-landscape-view');
    const isLandscape = isForced || state.orientationMode === 'landscape';
    if (el.btnRotateScreen) {
      el.btnRotateScreen.classList.toggle('is-active', isLandscape);
      el.btnRotateScreen.title = isLandscape
        ? 'Switch to Vertical Orientation (Key: O)'
        : 'Switch to Horizontal Orientation (Key: O)';
    }
    if (el.btnFsRotate) {
      el.btnFsRotate.textContent = isLandscape ? '↺ Vertical' : '↻ Horizontal';
    }
    if (el.btnExitForcedLandscape) {
      el.btnExitForcedLandscape.classList.toggle('hidden', !isForced);
    }
  }

  function exitForcedLandscape() {
    document.body.classList.remove('force-landscape-view');
    if (state.orientationMode !== 'auto') {
      state.orientationMode = 'auto';
      try {
        if (screen.orientation && typeof screen.orientation.unlock === 'function') {
          screen.orientation.unlock();
        }
      } catch (e) {}
    }
    updateOrientationButtonUI();
  }

  async function toggleScreenOrientation() {
    closeMobileDropdown();
    const isForced = document.body.classList.contains('force-landscape-view');
    const isCurrentlyLandscape = isForced || state.orientationMode === 'landscape' || window.innerWidth > window.innerHeight;
    const target = isCurrentlyLandscape ? 'portrait' : 'landscape';

    // Switching back to vertical
    if (target === 'portrait') {
      document.body.classList.remove('force-landscape-view');
      state.orientationMode = 'portrait';
      try {
        if (screen.orientation && typeof screen.orientation.lock === 'function') {
          await screen.orientation.lock('portrait-primary');
        }
      } catch (e) {
        try {
          if (screen.orientation && typeof screen.orientation.unlock === 'function') {
            screen.orientation.unlock();
          }
        } catch (e2) {}
      }
      updateOrientationButtonUI();
      if (state.readMode === 'page' && state.currentRead && state.activeView === 'reader') {
        setTimeout(() => resetPagePositionToStart(false), 120);
      }
      return;
    }

    // Switching to horizontal (landscape)
    let nativeLocked = false;
    if (screen.orientation && typeof screen.orientation.lock === 'function') {
      try {
        await screen.orientation.lock('landscape');
        nativeLocked = true;
      } catch (e) {
        // Android Chrome requires fullscreen before screen.orientation.lock() succeeds
        try {
          const root = document.documentElement;
          if (!document.fullscreenElement && root.requestFullscreen) {
            await root.requestFullscreen({ navigationUI: 'hide' });
            state.isFullscreen = true;
            document.body.classList.add('fullscreen-reading');
            setFullscreenHud(false);
          }
          await screen.orientation.lock('landscape');
          nativeLocked = true;
        } catch (e2) {
          nativeLocked = false;
        }
      }
    }

    if (nativeLocked) {
      document.body.classList.remove('force-landscape-view');
      state.orientationMode = 'landscape';
    } else {
      // Fallback for iOS Safari / orientation-locked phones / desktop: crisp 90-degree software rotation
      document.body.classList.add('force-landscape-view');
      state.orientationMode = 'landscape';
    }

    updateOrientationButtonUI();
    if (state.readMode === 'page' && state.currentRead && state.activeView === 'reader') {
      setTimeout(() => resetPagePositionToStart(false), 120);
    }
  }

  // --- WIDTH ENGINE (AUTO FIT PHONE OR MANUAL ADJUSTMENT) ---
  function applyWidth(val) {
    state.stripWidth = val;
    localStorage.setItem('sr_strip_width', val);

    if (val === 'fit-screen') {
      el.stripOuter.className = 'strip-outer width-fit-screen';
      el.stripOuter.style.maxWidth = '100%';
      el.selectWidth.value = 'fit-screen';
      el.widthSliderBar.classList.add('hidden');
    } else if (val === '100%') {
      el.stripOuter.className = 'strip-outer width-100%';
      el.stripOuter.style.maxWidth = '100%';
      el.selectWidth.value = '100%';
      el.widthSliderBar.classList.add('hidden');
    } else if (val === 'custom' || (!isNaN(Number(val)) && !['420', '600', '760', '960', '1200'].includes(val))) {
      const num = parseInt(val, 10) || 1000;
      el.stripOuter.className = 'strip-outer width-custom';
      el.stripOuter.style.maxWidth = `${num}px`;
      el.selectWidth.value = 'custom';
      el.widthSliderBar.classList.remove('hidden');
      el.inputCustomWidth.value = num;
      el.customWidthVal.textContent = `${num}px`;
    } else {
      el.stripOuter.className = `strip-outer width-${val}`;
      el.stripOuter.style.maxWidth = '';
      el.selectWidth.value = val;
      el.widthSliderBar.classList.add('hidden');
    }
  }

  // --- HIDE / SHOW MENU BAR ---
  function toggleMenuBar(forceState) {
    if (typeof forceState === 'boolean') {
      state.menuHidden = forceState;
    } else {
      state.menuHidden = !state.menuHidden;
    }

    if (state.menuHidden) {
      el.topBar.classList.add('bar-hidden');
      document.body.classList.add('bar-is-hidden');
      if (!state.isFullscreen) el.btnRevealMenu.classList.remove('hidden');
      el.widthSliderBar.classList.add('hidden');
      closeMobileDropdown();
    } else {
      el.topBar.classList.remove('bar-hidden');
      document.body.classList.remove('bar-is-hidden');
      el.btnRevealMenu.classList.add('hidden');
    }
  }

  // --- TRUE FULL SCREEN READ / WATCH MODE (HIDES ALL OS & APP BARS, PORTRAIT + LANDSCAPE) ---
  function setFullscreenHud(show) {
    state.fsHudVisible = !!show;
    if (state.fsHudVisible && state.isFullscreen) {
      el.fullscreenHud.classList.remove('hidden');
      document.body.classList.add('fs-hud-open');
    } else {
      el.fullscreenHud.classList.add('hidden');
      document.body.classList.remove('fs-hud-open');
    }
  }

  async function enterFullscreenRead() {
    closeMobileDropdown();
    if (state.activeView !== 'reader' && state.activeView !== 'video-player') return;
    if (state.activeView === 'reader' && !state.currentRead) return;

    state.isFullscreen = true;
    document.body.classList.add('fullscreen-reading');
    el.widthSliderBar.classList.add('hidden');
    el.btnRevealMenu.classList.add('hidden');
    // Keep slim Exit/Rotate HUD visible initially in Video fullscreen so mobile/iOS users can always exit or rotate
    setFullscreenHud(state.activeView === 'video-player');

    // Request native OS fullscreen (hides Android/desktop status bar, battery bar, notifications, nav bar)
    try {
      const root = document.documentElement;
      if (root.requestFullscreen) {
        await root.requestFullscreen({ navigationUI: 'hide' });
      } else if (root.webkitRequestFullscreen) {
        root.webkitRequestFullscreen();
      } else if (root.mozRequestFullScreen) {
        root.mozRequestFullScreen();
      }
    } catch (e) {
      // iOS Safari non-PWA tabs fall back cleanly to pure edge-to-edge CSS fullscreen
    }
  }

  async function exitFullscreenRead(options = {}) {
    state.isFullscreen = false;
    document.body.classList.remove('fullscreen-reading');
    setFullscreenHud(false);

    if (!options.skipNativeExit) {
      try {
        if (document.fullscreenElement && document.exitFullscreen) {
          await document.exitFullscreen();
        } else if (document.webkitFullscreenElement && document.webkitExitFullscreen) {
          document.webkitExitFullscreen();
        }
      } catch (e) {}
    }

    if (state.menuHidden) {
      el.btnRevealMenu.classList.remove('hidden');
    }
  }

  function toggleFullscreenRead() {
    if (state.isFullscreen) exitFullscreenRead();
    else enterFullscreenRead();
  }

  // Tap anywhere on strip or video stage during fullscreen (without scrolling) to toggle the minimal Exit HUD
  function setupStripFullscreenTap() {
    let startX = 0;
    let startY = 0;
    let moved = false;

    el.stripOuter.addEventListener('touchstart', (e) => {
      if (!state.isFullscreen || e.touches.length !== 1) return;
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      moved = false;
    }, { passive: true });

    el.stripOuter.addEventListener('touchmove', (e) => {
      if (!state.isFullscreen || e.touches.length !== 1) return;
      if (Math.abs(e.touches[0].clientX - startX) > 10 || Math.abs(e.touches[0].clientY - startY) > 10) {
        moved = true;
      }
    }, { passive: true });

    el.stripOuter.addEventListener('click', (e) => {
      if (!state.isFullscreen) return;
      if (moved) { moved = false; return; }
      if (e.target.closest('button') || e.target.closest('.reader-footer')) return;
      setFullscreenHud(!state.fsHudVisible);
    });

    const videoStage = document.getElementById('video-player-stage');
    if (videoStage) {
      videoStage.addEventListener('click', (e) => {
        if (!state.isFullscreen || state.activeView !== 'video-player') return;
        if (e.target.closest('button')) return;
        setFullscreenHud(!state.fsHudVisible);
      });
    }
  }

  // --- READ MODE ENGINE (STRIP MODE vs SINGLE-PAGE MODE) ---
  function updateReadModeUI() {
    const isPage = state.readMode === 'page';
    if (el.iconModeStrip) el.iconModeStrip.classList.toggle('hidden', isPage);
    if (el.iconModePage) el.iconModePage.classList.toggle('hidden', !isPage);
    if (el.btnReadMode) {
      el.btnReadMode.classList.toggle('is-active', isPage);
      el.btnReadMode.title = isPage
        ? 'Page Mode (Tap to switch to Strip Mode — Key: M)'
        : 'Strip Mode (Tap to switch to Page Mode — Key: M)';
    }
    if (el.btnFsMode) {
      el.btnFsMode.textContent = isPage ? 'Strip Mode' : 'Page Mode';
    }
    if (el.menuWidthRow) {
      el.menuWidthRow.classList.toggle('hidden', isPage);
    }
    if (el.btnMobileSlider) {
      el.btnMobileSlider.classList.toggle('hidden', isPage);
    }
    document.body.classList.toggle('page-mode-active', isPage && !!state.currentRead && !state.isEditing);
  }

  function setReadMode(mode) {
    const targetMode = mode === 'page' ? 'page' : 'strip';
    state.readMode = targetMode;
    localStorage.setItem('sr_read_mode', targetMode);
    updateReadModeUI();

    if (state.currentRead && !state.isEditing) {
      renderActiveRead({ goToPage: state.currentPageIndex + 1 });
    }
  }

  function toggleReadMode() {
    setReadMode(state.readMode === 'page' ? 'strip' : 'page');
  }

  // --- SINGLE-PAGE ZOOM & GESTURE ENGINE (PINCH ZOOM + PAN + TAP LEFT/RIGHT) ---
  function getPageBaseImageSize() {
    const stageRect = el.pageReaderStage.getBoundingClientRect();
    const stageW = stageRect.width || window.innerWidth || 1;
    const stageH = stageRect.height || window.innerHeight || 1;
    const nw = el.pageReaderImg ? el.pageReaderImg.naturalWidth : 0;
    const nh = el.pageReaderImg ? el.pageReaderImg.naturalHeight : 0;

    if (nw > 0 && nh > 0) {
      const fitRatio = Math.min(stageW / nw, stageH / nh);
      return {
        baseW: nw * fitRatio,
        baseH: nh * fitRatio,
        stageW,
        stageH
      };
    }

    const s = state.zoom.scale || 1;
    const imgRect = el.pageReaderImg ? el.pageReaderImg.getBoundingClientRect() : stageRect;
    return {
      baseW: (imgRect.width / s) || stageW,
      baseH: (imgRect.height / s) || stageH,
      stageW,
      stageH
    };
  }

  function applyPageZoomTransform(animate = false) {
    if (!el.pageZoomCanvas) return;
    el.pageZoomCanvas.style.transition = animate ? 'transform 0.18s ease-out' : 'none';
    el.pageZoomCanvas.style.transform = `translate3d(${state.zoom.tx}px, ${state.zoom.ty}px, 0) scale(${state.zoom.scale})`;
  }

  function clampPageZoomTranslation() {
    const s = state.zoom.scale;
    if (s <= 1.01) {
      state.zoom.scale = 1;
      state.zoom.tx = 0;
      state.zoom.ty = 0;
      return;
    }
    const { baseW, baseH, stageW, stageH } = getPageBaseImageSize();
    const maxX = Math.max(0, (baseW * s - stageW) / 2 + 16);
    const maxY = Math.max(0, (baseH * s - stageH) / 2 + 16);
    state.zoom.tx = Math.max(-maxX, Math.min(maxX, state.zoom.tx));
    state.zoom.ty = Math.max(-maxY, Math.min(maxY, state.zoom.ty));
  }

  function resetPageZoom(animate = false) {
    state.zoom.scale = 1;
    state.zoom.tx = 0;
    state.zoom.ty = 0;
    applyPageZoomTransform(animate);
  }

  // Preserves current zoom scale across page turns while resetting pan to Top-Center of the image
  function resetPagePositionToStart(animate = false) {
    const s = state.zoom.scale;
    if (s <= 1.01) {
      state.zoom.scale = 1;
      state.zoom.tx = 0;
      state.zoom.ty = 0;
      applyPageZoomTransform(animate);
      return;
    }
    const { baseH, stageH } = getPageBaseImageSize();
    const scaledH = baseH * s;
    state.zoom.tx = 0;
    state.zoom.ty = scaledH > stageH ? (scaledH - stageH) / 2 : 0;
    applyPageZoomTransform(animate);
  }

  function renderPageModeCurrent() {
    const read = state.currentRead;
    if (!read || !read.pages || read.pages.length === 0) return;

    const total = read.pages.length;
    if (state.currentPageIndex < 0) state.currentPageIndex = 0;
    if (state.currentPageIndex >= total) state.currentPageIndex = total - 1;

    const page = read.pages[state.currentPageIndex];
    state.pageEndVisible = false;
    el.pageEndCard.classList.add('hidden');

    const img = el.pageReaderImg;
    img.alt = page.filename || `Page #${page.index}`;

    // Re-align top-center once the newly loaded image's natural aspect ratio is known (keeps current zoom!)
    img.onload = () => {
      if (state.readMode === 'page' && !state.pageEndVisible) {
        resetPagePositionToStart(false);
      }
    };

    img.src = page.url || '';
    // Apply immediately as well (zero flicker if cached or same aspect ratio)
    resetPagePositionToStart(false);

    // Authenticated fallback for private GitHub repos
    img.onerror = async () => {
      if (state.ghConnected && state.ghConfig.token && read.isGitHub && !page._authTried) {
        page._authTried = true;
        try {
          const cleanPath = (state.ghConfig.path || 'reads').replace(/^\/|\/$/g, '');
          const rawEndpoint = `/repos/${state.ghConfig.repo}/contents/${ghPath(cleanPath, read.id, page.filename)}`;
          const res = await fetch(`https://api.github.com${rawEndpoint}`, {
            headers: {
              'Accept': 'application/vnd.github.v3.raw',
              'Authorization': `Bearer ${state.ghConfig.token.trim()}`
            }
          });
          if (res.ok) {
            const ab = await res.arrayBuffer();
            const blob = new Blob([ab], { type: getMimeType(page.filename) });
            const authUrl = URL.createObjectURL(blob);
            page.url = authUrl;
            page.blob = blob;
            if (state.currentRead === read && state.currentPageIndex === page.index - 1) {
              img.src = authUrl;
            }
          }
        } catch (e) {}
      }
    };

    updateTelemetry(state.currentPageIndex + 1);

    // Preload next 2 pages & previous page for instant zero-lag page turns
    [state.currentPageIndex + 1, state.currentPageIndex + 2, state.currentPageIndex - 1].forEach(i => {
      if (i >= 0 && i < total && read.pages[i]?.url) {
        const preload = new Image();
        preload.src = read.pages[i].url;
      }
    });
  }

  function stepPage(delta) {
    const read = state.currentRead;
    if (!read || !read.pages || read.pages.length === 0) return;

    const total = read.pages.length;
    if (state.pageEndVisible) {
      if (delta < 0) {
        state.pageEndVisible = false;
        el.pageEndCard.classList.add('hidden');
      }
      return;
    }

    const nextIdx = state.currentPageIndex + delta;
    if (nextIdx < 0) {
      return;
    }
    if (nextIdx >= total) {
      // Reached end of read: show clean end-of-read card
      state.pageEndVisible = true;
      el.pageEndCard.classList.remove('hidden');
      updateNavUI();
      return;
    }

    state.currentPageIndex = nextIdx;
    renderPageModeCurrent();
  }

  function handlePageStageTap(clientX, clientY) {
    if (!state.currentRead || state.readMode !== 'page' || state.pageEndVisible) return;
    let ratio;
    if (document.body.classList.contains('force-landscape-view')) {
      ratio = (typeof clientY === 'number' ? clientY : 0) / (window.innerHeight || 1);
    } else {
      const rect = el.pageReaderStage.getBoundingClientRect();
      ratio = (clientX - rect.left) / (rect.width || 1);
    }

    if (state.isFullscreen) {
      // In Fullscreen: Left 40% = Prev (-1), Center 20% = Toggle Exit HUD, Right 40% = Next (+1)
      if (ratio >= 0.40 && ratio <= 0.60) {
        setFullscreenHud(!state.fsHudVisible);
        return;
      }
      if (state.fsHudVisible) {
        setFullscreenHud(false);
      }
      if (ratio > 0.60) stepPage(1);
      else stepPage(-1);
    } else {
      // Normal Page Mode: Click Right half = +1 page, Click Left half = -1 page (NO < > buttons!)
      if (ratio >= 0.50) stepPage(1);
      else stepPage(-1);
    }
  }

  function setupPageReaderGestures() {
    const stage = el.pageReaderStage;
    if (!stage) return;

    let isPinching = false;
    let isPanning = false;
    let didGestureMove = false;
    let lastPinchEndTime = 0;
    let lastTapTime = 0;
    let singleTapTimer = null;

    let pinchStartDist = 0;
    let pinchStartScale = 1;
    let pinchStartTx = 0;
    let pinchStartTy = 0;
    let pinchStartMidX = 0;
    let pinchStartMidY = 0;

    let panStartX = 0;
    let panStartY = 0;
    let panOriginTx = 0;
    let panOriginTy = 0;

    const getTouchDist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

    stage.addEventListener('touchstart', (e) => {
      if (e.target.closest('#page-end-card')) return;

      if (e.touches.length === 2) {
        isPinching = true;
        isPanning = false;
        didGestureMove = true;
        if (singleTapTimer) { clearTimeout(singleTapTimer); singleTapTimer = null; }

        pinchStartDist = getTouchDist(e.touches[0], e.touches[1]) || 1;
        pinchStartScale = state.zoom.scale;
        pinchStartTx = state.zoom.tx;
        pinchStartTy = state.zoom.ty;
        pinchStartMidX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        pinchStartMidY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      } else if (e.touches.length === 1) {
        isPinching = false;
        didGestureMove = false;
        panStartX = e.touches[0].clientX;
        panStartY = e.touches[0].clientY;
        panOriginTx = state.zoom.tx;
        panOriginTy = state.zoom.ty;
        isPanning = state.zoom.scale > 1.02;
      }
    }, { passive: true });

    stage.addEventListener('touchmove', (e) => {
      if (e.target.closest('#page-end-card')) return;

      if (isPinching && e.touches.length === 2) {
        e.preventDefault();
        const dist = getTouchDist(e.touches[0], e.touches[1]);
        const newScale = Math.max(1, Math.min(4.5, pinchStartScale * (dist / pinchStartDist)));
        const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;

        const rect = stage.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const scaleRatio = newScale / pinchStartScale;

        state.zoom.scale = newScale;
        state.zoom.tx = (midX - cx) - ((pinchStartMidX - cx) - pinchStartTx) * scaleRatio;
        state.zoom.ty = (midY - cy) - ((pinchStartMidY - cy) - pinchStartTy) * scaleRatio;
        clampPageZoomTranslation();
        applyPageZoomTransform(false);
      } else if (e.touches.length === 1) {
        const dx = e.touches[0].clientX - panStartX;
        const dy = e.touches[0].clientY - panStartY;
        if (Math.hypot(dx, dy) > 8) {
          didGestureMove = true;
        }
        if (isPanning && state.zoom.scale > 1.02) {
          e.preventDefault();
          state.zoom.tx = panOriginTx + dx;
          state.zoom.ty = panOriginTy + dy;
          clampPageZoomTranslation();
          applyPageZoomTransform(false);
        }
      }
    }, { passive: false });

    stage.addEventListener('touchend', (e) => {
      if (e.target.closest('#page-end-card')) return;

      if (isPinching && e.touches.length < 2) {
        isPinching = false;
        lastPinchEndTime = Date.now();
        if (state.zoom.scale < 1.05) {
          resetPageZoom(true);
        }
        return;
      }

      if (e.touches.length === 0) {
        isPanning = false;
        // Ignore ghost taps immediately after pinch or pan
        if (didGestureMove || Date.now() - lastPinchEndTime < 280) {
          didGestureMove = false;
          return;
        }

        const touch = e.changedTouches[0];
        if (!touch) return;
        const now = Date.now();

        // Double-tap toggles 2.2x zoom cleanly
        if (now - lastTapTime < 250) {
          if (singleTapTimer) { clearTimeout(singleTapTimer); singleTapTimer = null; }
          lastTapTime = 0;
          if (state.zoom.scale > 1.1) {
            resetPageZoom(true);
          } else {
            const rect = stage.getBoundingClientRect();
            const cx = rect.left + rect.width / 2;
            const cy = rect.top + rect.height / 2;
            state.zoom.scale = 2.2;
            state.zoom.tx = (cx - touch.clientX) * 1.2;
            state.zoom.ty = (cy - touch.clientY) * 1.2;
            clampPageZoomTranslation();
            applyPageZoomTransform(true);
          }
          return;
        }

        lastTapTime = now;
        const tapX = touch.clientX;
        const tapY = touch.clientY;
        // Prevent synthetic mouse click double-firing
        e.preventDefault();
        singleTapTimer = setTimeout(() => {
          singleTapTimer = null;
          handlePageStageTap(tapX, tapY);
        }, 210);
      }
    }, { passive: false });

    // Desktop mouse click & Ctrl+Wheel zoom support
    let mouseDragging = false;
    let mouseDragged = false;
    let mouseStartX = 0;
    let mouseStartY = 0;

    stage.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || e.target.closest('#page-end-card')) return;
      mouseStartX = e.clientX;
      mouseStartY = e.clientY;
      mouseDragged = false;
      if (state.zoom.scale > 1.02) {
        mouseDragging = true;
        panOriginTx = state.zoom.tx;
        panOriginTy = state.zoom.ty;
      }
    });

    window.addEventListener('mousemove', (e) => {
      if (!mouseDragging) return;
      const dx = e.clientX - mouseStartX;
      const dy = e.clientY - mouseStartY;
      if (Math.hypot(dx, dy) > 6) mouseDragged = true;
      state.zoom.tx = panOriginTx + dx;
      state.zoom.ty = panOriginTy + dy;
      clampPageZoomTranslation();
      applyPageZoomTransform(false);
    });

    window.addEventListener('mouseup', () => {
      mouseDragging = false;
    });

    stage.addEventListener('click', (e) => {
      if (e.target.closest('#page-end-card')) return;
      if (mouseDragged) { mouseDragged = false; return; }
      handlePageStageTap(e.clientX, e.clientY);
    });

    stage.addEventListener('wheel', (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.15 : 0.87;
      state.zoom.scale = Math.max(1, Math.min(4.5, state.zoom.scale * factor));
      clampPageZoomTranslation();
      applyPageZoomTransform(false);
    }, { passive: false });

    const handleViewportChange = () => {
      if (state.readMode === 'page' && state.currentRead && !state.pageEndVisible && state.zoom.scale > 1.01) {
        clampPageZoomTranslation();
        applyPageZoomTransform(false);
      }
    };
    window.addEventListener('resize', handleViewportChange);
    window.addEventListener('orientationchange', () => setTimeout(handleViewportChange, 120));
  }

  function toggleMobileDropdown() {
    el.mobileMenuDropdown.classList.toggle('hidden');
  }

  function closeMobileDropdown() {
    el.mobileMenuDropdown.classList.add('hidden');
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  // --- GITHUB REPOSITORY CLOUD STORAGE API ---
  async function waitForRateLimitCooldown() {
    while (state.ghRateLimitUntil > Date.now()) {
      const remSec = Math.ceil((state.ghRateLimitUntil - Date.now()) / 1000);
      if (el.loadingOverlay && !el.loadingOverlay.classList.contains('hidden')) {
        updateLoading(`GitHub rate limit cooldown: ${remSec}s remaining...`, null, 'Automatically resuming once GitHub cooldown clears');
      }
      await sleep(Math.min(1000, Math.max(200, state.ghRateLimitUntil - Date.now())));
    }
  }

  async function ghRequest(endpoint, options = {}, retries = 4) {
    if (!state.ghConfig.token) throw new Error('GitHub Personal Access Token not provided.');
    const method = (options.method || 'GET').toUpperCase();
    const isMutating = method !== 'GET' && method !== 'HEAD';
    const headers = {
      'Accept': 'application/vnd.github.v3+json',
      'Authorization': `Bearer ${state.ghConfig.token.trim()}`,
      ...(options.headers || {})
    };

    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (isMutating) {
        await waitForRateLimitCooldown();
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 45000);

      try {
        const res = await fetch(`https://api.github.com${endpoint}`, {
          ...options,
          headers,
          cache: 'no-store',
          signal: controller.signal
        });
        clearTimeout(timeoutId);

        if (res.status === 403 || res.status === 429) {
          const errData = await res.json().catch(() => ({}));
          const errMsg = errData.message || (errData.errors && errData.errors[0]?.message) || '';
          const retryAfterHdr = res.headers.get('retry-after');
          const resetHdr = res.headers.get('x-ratelimit-reset');
          const remainingHdr = res.headers.get('x-ratelimit-remaining');
          const isRateLimit =
            res.status === 429 ||
            !!retryAfterHdr ||
            remainingHdr === '0' ||
            /rate limit|secondary|abuse|too many/i.test(errMsg);

          if (isRateLimit && attempt < retries) {
            let waitSec = 15 * Math.pow(2, attempt); // 15s, 30s, 60s, 120s
            if (retryAfterHdr && !isNaN(Number(retryAfterHdr))) {
              waitSec = Math.max(5, Math.min(120, Number(retryAfterHdr) + 2));
            } else if (remainingHdr === '0' && resetHdr && !isNaN(Number(resetHdr))) {
              const delta = Math.ceil(Number(resetHdr) - Date.now() / 1000) + 2;
              if (delta > 0 && delta <= 180) waitSec = delta;
            }
            // Slow adaptive pacing and engage global cooldown for all workers
            state.ghAdaptiveDelayMs = Math.min(1200, Math.max(state.ghAdaptiveDelayMs * 1.6, 650));
            state.ghRateLimitUntil = Math.max(state.ghRateLimitUntil, Date.now() + waitSec * 1000);
            console.warn(`GitHub rate limit hit. Pausing all workers for ${waitSec}s (attempt ${attempt + 1}/${retries})...`);
            await waitForRateLimitCooldown();
            continue;
          }
          const err = new Error(errMsg || `GitHub API rate limit (HTTP ${res.status})`);
          err.status = res.status;
          throw err;
        }

        if ((res.status === 408 || (res.status >= 500 && res.status < 600)) && attempt < retries) {
          const waitMs = Math.pow(2, attempt) * 1200;
          await sleep(waitMs);
          continue;
        }

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          const subMsg = errData.errors && errData.errors[0]?.message;
          const detail = subMsg ? `${errData.message}: ${subMsg}` : errData.message;
          const err = new Error(detail || `GitHub API error: HTTP ${res.status}`);
          err.status = res.status;
          throw err;
        }
        return await res.json();
      } catch (err) {
        clearTimeout(timeoutId);
        lastError = err;
        const msg = getErrorMessage(err);
        const isAbort = err && err.name === 'AbortError';
        const isRetryable = isAbort || /rate limit|secondary|fetch|network|timeout|50\d|408/i.test(msg);
        if (attempt >= retries || !isRetryable) {
          throw (err instanceof Error ? err : new Error(msg));
        }
        await sleep(1500 * Math.pow(2, attempt));
      }
    }
    throw (lastError instanceof Error ? lastError : new Error(getErrorMessage(lastError)));
  }

  function buildRawGitHubUrl(repo, branch, cleanPath, readId, filename) {
    return `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${ghPath(cleanPath, readId, filename)}`;
  }

  // --- LOCALSTORAGE CACHE (STALE-WHILE-REVALIDATE) ---
  function getLibraryCacheKey() {
    const repo = (state.ghConfig.repo || '').trim();
    const branch = (state.ghConfig.branch || 'main').trim();
    const cleanPath = (state.ghConfig.path || 'reads').replace(/^\/|\/$/g, '');
    return `sr_lib_cache_v1_${repo}_${branch}_${cleanPath}`;
  }

  function buildLibraryIndexPayload() {
    const cleanPath = (state.ghConfig.path || 'reads').replace(/^\/|\/$/g, '');

    return {
      version: 2,
      updatedAt: Date.now(),
      sortMode: state.sortMode,
      order: state.reads.map(r => r.id),
      playlists: state.playlists.map(pl => ({ id: pl.id, name: pl.name })),
      reads: state.reads.map(r => ({
        id: r.id,
        title: r.title,
        path: r.path || `${cleanPath}/${r.id}`,
        createdAt: r.createdAt || Date.now(),
        updatedAt: r.updatedAt || Date.now(),
        playlists: Array.isArray(r.playlists) ? r.playlists : [],
        isGitHub: !!r.isGitHub,
        hasMissingPages: !!r.hasMissingPages,
        pageCount: r.pages.length,
        pages: r.pages.map((p) => {
          const entry = { filename: p.filename };
          if (p.size) entry.size = p.size;
          if (p.sha) entry.sha = p.sha;
          // Omit redundant GitHub raw URL (reconstructed on load to keep library_index.json tiny)
          return entry;
        })
      }))
    };
  }

  function saveLibraryToCache() {
    if (!state.ghConfig.repo) return;
    try {
      const payload = buildLibraryIndexPayload();
      localStorage.setItem(getLibraryCacheKey(), JSON.stringify(payload));
      localStorage.setItem('sr_library_order', JSON.stringify(payload.order));
    } catch (e) {
      console.warn('Could not save library cache to localStorage:', e);
    }
  }

  function loadLibraryFromCache() {
    if (!state.ghConfig.repo) return false;
    try {
      const raw = localStorage.getItem(getLibraryCacheKey());
      if (!raw) return false;
      const data = JSON.parse(raw);
      if (!data || !Array.isArray(data.reads) || data.reads.length === 0) return false;

      const repo = state.ghConfig.repo.trim();
      const branch = state.ghConfig.branch.trim() || 'main';
      const cleanPath = (state.ghConfig.path || 'reads').replace(/^\/|\/$/g, '');

      state.playlists = Array.isArray(data.playlists) ? data.playlists : [];
      if (data.sortMode) state.sortMode = data.sortMode;
      if (Array.isArray(data.order)) state.customOrder = data.order;

      // Ensure activePlaylistId is still valid
      if (state.activePlaylistId !== 'all' && !state.playlists.some(p => p.id === state.activePlaylistId)) {
        state.activePlaylistId = 'all';
      }

      state.reads = data.reads.map(r => ({
        id: r.id,
        title: r.title || r.id.replace(/_/g, ' '),
        path: r.path || `${cleanPath}/${r.id}`,
        createdAt: r.createdAt || 0,
        updatedAt: r.updatedAt || 0,
        playlists: Array.isArray(r.playlists) ? r.playlists : [],
        isGitHub: r.isGitHub !== false,
        hasMissingPages: !!r.hasMissingPages,
        pageCount: (r.pages || []).length,
        pages: (r.pages || []).map((p, idx) => ({
          index: idx + 1,
          filename: p.filename,
          url: p.url || buildRawGitHubUrl(repo, branch, cleanPath, r.id, p.filename),
          size: p.size || 0,
          sha: p.sha || null
        }))
      }));

      applyOrderOrSort(data.order || []);
      return true;
    } catch (e) {
      console.warn('Could not load library cache:', e);
      return false;
    }
  }

  function applyOrderOrSort(savedOrder = []) {
    if (state.sortMode === 'az') {
      state.reads.sort((a, b) => naturalCompare(a.title, b.title));
    } else if (state.sortMode === 'newest') {
      state.reads.sort((a, b) => (b.createdAt || b.updatedAt || 0) - (a.createdAt || a.updatedAt || 0));
    } else if (Array.isArray(savedOrder) && savedOrder.length > 0) {
      const orderMap = new Map();
      savedOrder.forEach((id, idx) => orderMap.set(id, idx));
      state.reads.sort((a, b) => {
        const oA = orderMap.has(a.id) ? orderMap.get(a.id) : 999999;
        const oB = orderMap.has(b.id) ? orderMap.get(b.id) : 999999;
        return oA - oB;
      });
    }
  }

  // --- PLAYLISTS & VISIBLE READS ---
  function getVisibleReads() {
    let list = state.reads;
    if (state.activePlaylistId && state.activePlaylistId !== 'all') {
      list = list.filter(r => Array.isArray(r.playlists) && r.playlists.includes(state.activePlaylistId));
    }
    return list;
  }

  function getFilteredLibraryReads() {
    let list = getVisibleReads();
    const q = (state.librarySearch || '').trim().toLowerCase();
    if (q) {
      list = list.filter(r => (r.title || '').toLowerCase().includes(q));
    }
    return list;
  }

  function setActivePlaylist(playlistId) {
    state.activePlaylistId = playlistId || 'all';
    localStorage.setItem('sr_active_playlist', state.activePlaylistId);
    renderPlaylistTabs();
    updateLibraryUI();
    updateNavUI();
  }

  function createPlaylist() {
    const name = prompt('Enter new collection / playlist name:');
    if (!name || !name.trim()) return null;
    const cleanName = name.trim();
    const id = 'pl_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4);
    state.playlists.push({ id, name: cleanName });
    saveLibraryToCache();
    renderPlaylistTabs();
    renderPlaylistsPopup();
    if (state.assignModalReadId) renderAssignPlaylistsPopup();
    updateLibraryUI();
    scheduleLibrarySync({ immediate: true });
    return id;
  }

  function renamePlaylist(playlistId) {
    const pl = state.playlists.find(p => p.id === playlistId);
    if (!pl) return;
    const newName = prompt('Rename collection / playlist:', pl.name);
    if (!newName || !newName.trim() || newName.trim() === pl.name) return;
    pl.name = newName.trim();
    saveLibraryToCache();
    renderPlaylistTabs();
    renderPlaylistsPopup();
    if (state.assignModalReadId) renderAssignPlaylistsPopup();
    updateLibraryUI();
    scheduleLibrarySync({ immediate: true });
  }

  function deletePlaylist(playlistId) {
    const pl = state.playlists.find(p => p.id === playlistId);
    if (!pl) return;
    if (!confirm(`Delete collection "${pl.name}"? Reads inside will remain in your library.`)) return;

    state.playlists = state.playlists.filter(p => p.id !== playlistId);
    state.reads.forEach(r => {
      if (Array.isArray(r.playlists)) {
        r.playlists = r.playlists.filter(id => id !== playlistId);
      }
    });
    if (state.activePlaylistId === playlistId) {
      state.activePlaylistId = 'all';
      localStorage.setItem('sr_active_playlist', 'all');
    }

    saveLibraryToCache();
    renderPlaylistTabs();
    renderPlaylistsPopup();
    if (state.assignModalReadId) renderAssignPlaylistsPopup();
    updateLibraryUI();
    updateNavUI();
    scheduleLibrarySync({ immediate: true });
  }

  function toggleReadPlaylist(readId, playlistId) {
    const read = state.reads.find(r => r.id === readId);
    if (!read) return;
    if (!Array.isArray(read.playlists)) read.playlists = [];

    const idx = read.playlists.indexOf(playlistId);
    if (idx >= 0) {
      read.playlists.splice(idx, 1);
    } else {
      read.playlists.push(playlistId);
    }

    saveLibraryToCache();
    renderPlaylistTabs();
    renderPlaylistsPopup();
    if (state.assignModalReadId === readId) renderAssignPlaylistsPopup();
    updateLibraryUI();
    updateNavUI();
    scheduleLibrarySync({ immediate: false });
  }

  // Updates the active Collection picker button inside the Library modal & Home Browse bar
  function renderPlaylistTabs() {
    if (el.activeCollectionLabel && el.activeCollectionCount) {
      if (!state.activePlaylistId || state.activePlaylistId === 'all') {
        el.activeCollectionLabel.textContent = 'All Reads';
        el.activeCollectionCount.textContent = String(state.reads.length);
      } else {
        const pl = state.playlists.find(p => p.id === state.activePlaylistId);
        if (pl) {
          const count = state.reads.filter(r => Array.isArray(r.playlists) && r.playlists.includes(pl.id)).length;
          el.activeCollectionLabel.textContent = pl.name;
          el.activeCollectionCount.textContent = String(count);
        } else {
          state.activePlaylistId = 'all';
          el.activeCollectionLabel.textContent = 'All Reads';
          el.activeCollectionCount.textContent = String(state.reads.length);
        }
      }
    }
    updateHomeToolbarForReads();
  }

  // Dedicated spacious Collections / Playlists Picker Popup Modal
  function renderPlaylistsPopup() {
    if (!el.playlistsPopupList) return;
    el.playlistsPopupList.innerHTML = '';

    // "All Reads" row
    const allRow = document.createElement('div');
    allRow.className = `playlist-popup-row ${state.activePlaylistId === 'all' ? 'active' : ''}`;
    allRow.innerHTML = `
      <button class="playlist-popup-select">
        <span class="playlist-popup-select-left">
          <span class="playlist-popup-check">✓</span>
          <span class="playlist-popup-name">All Reads</span>
        </span>
        <span class="playlist-popup-count">${state.reads.length}</span>
      </button>
    `;
    allRow.querySelector('.playlist-popup-select').addEventListener('click', () => {
      setActivePlaylist('all');
      closeModal(el.modalPlaylists);
    });
    el.playlistsPopupList.appendChild(allRow);

    if (state.playlists.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'library-empty-msg';
      empty.textContent = 'No custom collections yet. Click "+ New Collection" below to create one.';
      el.playlistsPopupList.appendChild(empty);
      return;
    }

    state.playlists.forEach(pl => {
      const count = state.reads.filter(r => Array.isArray(r.playlists) && r.playlists.includes(pl.id)).length;
      const row = document.createElement('div');
      row.className = `playlist-popup-row ${state.activePlaylistId === pl.id ? 'active' : ''}`;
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
        closeModal(el.modalPlaylists);
      });
      row.querySelector('.btn-pl-rename').addEventListener('click', (e) => {
        e.stopPropagation();
        renamePlaylist(pl.id);
      });
      row.querySelector('.btn-pl-delete').addEventListener('click', (e) => {
        e.stopPropagation();
        deletePlaylist(pl.id);
      });

      el.playlistsPopupList.appendChild(row);
    });
  }

  function openPlaylistsPopup() {
    state.playlistModalContext = 'reads';
    renderPlaylistsPopup();
    openModal(el.modalPlaylists);
  }

  // Dedicated spacious Assign Read to Collections Popup Modal
  function renderAssignPlaylistsPopup() {
    if (!el.assignPlaylistsList || !state.assignModalReadId) return;
    const read = state.reads.find(r => r.id === state.assignModalReadId);
    if (!read) return;

    if (el.assignPlaylistTitle) {
      el.assignPlaylistTitle.textContent = `Collections: ${read.title}`;
    }
    el.assignPlaylistsList.innerHTML = '';

    if (state.playlists.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'library-empty-msg';
      empty.textContent = 'No collections yet. Click "+ New Collection" below to create your first collection.';
      el.assignPlaylistsList.appendChild(empty);
      return;
    }

    state.playlists.forEach(pl => {
      const isAssigned = Array.isArray(read.playlists) && read.playlists.includes(pl.id);
      const count = state.reads.filter(r => Array.isArray(r.playlists) && r.playlists.includes(pl.id)).length;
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
        toggleReadPlaylist(read.id, pl.id);
      });
      el.assignPlaylistsList.appendChild(row);
    });
  }

  function openAssignPlaylistsPopup(readId) {
    state.playlistModalContext = 'reads';
    state.assignModalReadId = readId;
    renderAssignPlaylistsPopup();
    openModal(el.modalAssignPlaylists);
  }

  // Random Read Picker (picks random title from active collection or full library, avoiding current read)
  function loadRandomRead() {
    closeMobileDropdown();
    if (state.reads.length === 0) {
      alert('Your library is empty. Connect GitHub or upload a ZIP/images first.');
      return;
    }

    let pool = getVisibleReads();
    if (pool.length === 0) pool = state.reads;

    let candidates = pool;
    if (pool.length > 1 && state.currentRead) {
      candidates = pool.filter(r => r !== state.currentRead);
    }

    const picked = candidates[Math.floor(Math.random() * candidates.length)];
    const realIdx = state.reads.indexOf(picked);
    if (realIdx >= 0) {
      closeModal(el.modalLibrary);
      closeModal(el.modalPlaylists);
      loadRead(realIdx);
      if (state.isFullscreen) setFullscreenHud(false);
    }
  }

  function updateSortPresetUI() {
    document.querySelectorAll('#modal-library .sort-preset-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.sort === state.sortMode);
    });
    if (state.activeSection === 'reads' && el.homeSortSelect) {
      el.homeSortSelect.value = state.sortMode || 'custom';
    }
  }

  function applySortPreset(mode) {
    state.sortMode = mode;
    localStorage.setItem('sr_sort_mode', mode);
    updateSortPresetUI();

    const activeRead = state.reads[state.activeReadIndex];
    if (mode === 'az') {
      state.reads.sort((a, b) => naturalCompare(a.title, b.title));
    } else if (mode === 'newest') {
      state.reads.sort((a, b) => (b.createdAt || b.updatedAt || 0) - (a.createdAt || a.updatedAt || 0));
    } else if (mode === 'custom' && state.customOrder.length > 0) {
      applyOrderOrSort(state.customOrder);
    }

    if (activeRead) {
      state.activeReadIndex = state.reads.indexOf(activeRead);
    }

    saveLibraryToCache();
    updateLibraryUI();
    updateNavUI();
    scheduleLibrarySync({ immediate: true });
  }

  function setSyncStatusText(text, kind = '') {
    if (!el.librarySyncStatus) return;
    el.librarySyncStatus.textContent = text;
    el.librarySyncStatus.classList.remove('is-syncing', 'is-synced', 'is-error');
    if (kind) el.librarySyncStatus.classList.add(`is-${kind}`);
  }

  function scheduleLibrarySync(options = {}) {
    const immediate = !!options.immediate;
    if (state.syncDebounceTimer) {
      clearTimeout(state.syncDebounceTimer);
      state.syncDebounceTimer = null;
    }

    if (!state.ghConnected) {
      setSyncStatusText('Saved locally');
      return;
    }

    setSyncStatusText('Syncing to GitHub...', 'syncing');

    if (immediate) {
      saveLibraryOrder();
    } else {
      state.syncDebounceTimer = setTimeout(() => {
        state.syncDebounceTimer = null;
        saveLibraryOrder();
      }, 450);
    }
  }

  function debouncedSyncLibrary() {
    scheduleLibrarySync({ immediate: false });
  }

  async function flushPendingLibrarySync() {
    if (state.syncDebounceTimer) {
      clearTimeout(state.syncDebounceTimer);
      state.syncDebounceTimer = null;
      await saveLibraryOrder();
    } else if (state.isSyncingLibrary || state.pendingLibrarySync) {
      while (state.isSyncingLibrary || state.pendingLibrarySync) {
        await sleep(150);
      }
    }
  }

  async function connectGitHub() {
    showLoading(true, 'Connecting to GitHub repository...', 30, state.ghConfig.repo);
    try {
      await ghRequest(`/repos/${state.ghConfig.repo.trim()}`);
      state.ghConnected = true;
      updateGitHubStatusUI(true);

      localStorage.setItem('sr_gh_repo', state.ghConfig.repo.trim());
      localStorage.setItem('sr_gh_token', state.ghConfig.token.trim());
      localStorage.setItem('sr_gh_branch', state.ghConfig.branch.trim() || 'main');
      localStorage.setItem('sr_gh_path', state.ghConfig.path.trim() || 'reads');

      await syncReadsFromGitHub({ silent: false });
      if (window.VideoApp && typeof window.VideoApp.onGitHubConnected === 'function') {
        window.VideoApp.onGitHubConnected({ silent: true });
      }
      showLoading(false);
    } catch (err) {
      showLoading(false);
      state.ghConnected = false;
      updateGitHubStatusUI(false);
      alert('Could not connect to GitHub repository: ' + getErrorMessage(err));
    }
  }

  function updateGitHubStatusUI(connected) {
    if (connected) {
      el.githubDot.classList.add('connected');
      el.githubStatusText.textContent = state.ghConfig.repo;
    } else {
      el.githubDot.classList.remove('connected');
      el.githubStatusText.textContent = 'Connect GitHub';
    }
  }

  // Sync existing reads from GitHub repository (1-request library_index.json with legacy folder fallback)
  async function syncReadsFromGitHub(options = {}) {
    const silent = !!options.silent;
    if (!state.ghConnected) return;

    // Never overwrite pending local reorders/playlist edits before they finish saving
    if (!silent) {
      await flushPendingLibrarySync();
    } else if (state.isSyncingLibrary || state.pendingLibrarySync || state.syncDebounceTimer || state.isUploading) {
      return;
    }

    const repo = state.ghConfig.repo.trim();
    const branch = state.ghConfig.branch.trim() || 'main';
    const cleanPath = (state.ghConfig.path || 'reads').replace(/^\/|\/$/g, '');
    const previousActiveId = state.currentRead ? state.currentRead.id : null;

    setSyncStatusText('Syncing...', 'syncing');

    try {
      // 1. Try single-request master library_index.json first (cache: 'no-store' for fresh data)
      let indexData = null;
      try {
        const indexRes = await fetch(
          `https://api.github.com/repos/${repo}/contents/${ghPath(cleanPath, 'library_index.json')}?ref=${encodeURIComponent(branch)}`,
          {
            cache: 'no-store',
            headers: {
              'Accept': 'application/vnd.github.v3.raw',
              'Authorization': `Bearer ${state.ghConfig.token.trim()}`
            }
          }
        );
        if (indexRes.ok) {
          indexData = await indexRes.json();
        }
      } catch (e) {
        console.warn('Could not fetch library_index.json directly:', e);
      }

      if (indexData && Array.isArray(indexData.reads)) {
        state.playlists = Array.isArray(indexData.playlists) ? indexData.playlists : [];
        if (indexData.sortMode) {
          state.sortMode = indexData.sortMode;
          localStorage.setItem('sr_sort_mode', state.sortMode);
        }
        if (Array.isArray(indexData.order)) {
          state.customOrder = indexData.order;
        }
        if (state.activePlaylistId !== 'all' && !state.playlists.some(p => p.id === state.activePlaylistId)) {
          state.activePlaylistId = 'all';
        }

        const loadedReads = indexData.reads.map(r => {
          const pages = (r.pages || []).map((p, idx) => ({
            index: idx + 1,
            filename: p.filename,
            url: p.url || buildRawGitHubUrl(repo, branch, cleanPath, r.id, p.filename),
            size: p.size || 0,
            sha: p.sha || null
          }));
          return {
            id: r.id,
            title: r.title || r.id.replace(/_/g, ' '),
            path: r.path || `${cleanPath}/${r.id}`,
            createdAt: r.createdAt || 0,
            updatedAt: r.updatedAt || 0,
            playlists: Array.isArray(r.playlists) ? r.playlists : [],
            pages,
            pageCount: pages.length,
            isGitHub: true,
            hasMissingPages: !!r.hasMissingPages
          };
        });

        state.reads = loadedReads;
        applyOrderOrSort(indexData.order || []);
        saveLibraryToCache();
      } else {
        // Fallback: legacy folder-by-folder scan, then auto-generate library_index.json
        const contents = await ghRequest(`/repos/${repo}/contents/${cleanPath}?ref=${encodeURIComponent(branch)}`).catch(() => []);

        let savedOrder = [];
        let savedPlaylists = [];
        let savedReadPlaylists = {};
        const orderFile = contents.find(f => f.name === 'library_order.json');
        if (orderFile) {
          try {
            const orderRes = await fetch(orderFile.download_url, { cache: 'no-store' });
            const orderData = await orderRes.json();
            if (Array.isArray(orderData.order)) savedOrder = orderData.order;
            if (Array.isArray(orderData.playlists)) savedPlaylists = orderData.playlists;
            if (orderData.readPlaylists && typeof orderData.readPlaylists === 'object') {
              savedReadPlaylists = orderData.readPlaylists;
            }
          } catch (e) {
            console.warn('Could not read library_order.json:', e);
          }
        }

        if (savedOrder.length === 0) {
          const localOrder = localStorage.getItem('sr_library_order');
          if (localOrder) {
            try { savedOrder = JSON.parse(localOrder); } catch (e) {}
          }
        }

        state.playlists = savedPlaylists;
        state.customOrder = savedOrder;

        const folders = contents.filter(item => item.type === 'dir');
        const loadedReads = [];

        for (const dir of folders) {
          try {
            const files = await ghRequest(`/repos/${repo}/contents/${dir.path}?ref=${encodeURIComponent(branch)}`);

            const manifestFile = files.find(f => f.name === 'manifest.json');
            let manifest = null;
            if (manifestFile) {
              const manifestRes = await fetch(manifestFile.download_url, { cache: 'no-store' });
              manifest = await manifestRes.json();
            }

            const imageFiles = files.filter(f => {
              const ext = f.name.split('.').pop().toLowerCase();
              return IMAGE_EXTS.has(ext);
            });

            // Sequence images according to manifest or multi-segment natural sort
            if (manifest && manifest.pages && manifest.pages.length > 0) {
              const orderMap = new Map();
              manifest.pages.forEach((p, idx) => orderMap.set(p.filename, idx));
              imageFiles.sort((a, b) => {
                const oA = orderMap.has(a.name) ? orderMap.get(a.name) : 999999;
                const oB = orderMap.has(b.name) ? orderMap.get(b.name) : 999999;
                if (oA !== oB) return oA - oB;
                return naturalCompare(a.name, b.name);
              });
            } else {
              imageFiles.sort((a, b) => naturalCompare(a.name, b.name));
            }

            const pages = imageFiles.map((f, idx) => ({
              index: idx + 1,
              filename: f.name,
              url: buildRawGitHubUrl(repo, branch, cleanPath, dir.name, f.name),
              size: f.size,
              sha: f.sha
            }));

            if (pages.length > 0) {
              loadedReads.push({
                id: dir.name,
                title: manifest?.title || dir.name.replace(/_/g, ' '),
                path: dir.path,
                createdAt: manifest?.createdAt || 0,
                updatedAt: manifest?.updatedAt || 0,
                playlists: Array.isArray(manifest?.playlists)
                  ? manifest.playlists
                  : (Array.isArray(savedReadPlaylists[dir.name]) ? savedReadPlaylists[dir.name] : []),
                pages,
                pageCount: pages.length,
                isGitHub: true
              });
            }
          } catch (e) {
            console.warn(`Could not load folder ${dir.name}:`, e);
          }
        }

        state.reads = loadedReads;
        applyOrderOrSort(savedOrder);
        saveLibraryToCache();

        // Create master library_index.json so future reloads take 1 request
        if (state.reads.length > 0) {
          saveLibraryOrder().catch(e => console.warn('Could not write initial library_index.json:', e));
        }
      }

      renderPlaylistTabs();
      updateSortPresetUI();
      updateLibraryUI();
      setSyncStatusText('✓ Synced', 'synced');

      // Preserve active read if user is currently reading
      if (state.activeView === 'reader' && previousActiveId) {
        const newIdx = state.reads.findIndex(r => r.id === previousActiveId);
        if (newIdx >= 0) {
          state.activeReadIndex = newIdx;
          state.currentRead = state.reads[newIdx];
          updateNavUI();
          return;
        }
        // Active read was deleted remotely -> return to Home Browse Grid
        showHomeView('reads');
        return;
      }

      // Otherwise stay on Home Browse Grid (or Video view) and refresh Reads grid
      if (state.activeView === 'home-reads') {
        renderHomeReadsGrid();
      }
    } catch (err) {
      setSyncStatusText('⚠ Sync error (Retry)', 'error');
      console.warn('Error reading from GitHub:', err);
    }
  }

  // Upload binary blobs via GitHub Git Data API with adaptive pacing, global cooldown, and exponential backoff
  async function uploadBlobsConcurrently(pages, repo, concurrency = 2, onProgress) {
    let completed = 0;
    let failed = 0;
    let idx = 0;
    const failedPages = [];
    const effectiveConcurrency = Math.max(1, Math.min(concurrency, pages.length));

    const workers = Array.from({ length: effectiveConcurrency }, async () => {
      while (idx < pages.length) {
        const currentIdx = idx++;
        const page = pages[currentIdx];

        if (page.sha) {
          completed++;
          if (onProgress) onProgress(completed, pages.length, page.filename);
          continue;
        }

        if (!page.blob) {
          failed++;
          failedPages.push(page);
          if (onProgress) onProgress(completed, pages.length, page.filename);
          continue;
        }

        let success = false;
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            await waitForRateLimitCooldown();
            const base64 = await blobToBase64(page.blob);
            const res = await ghRequest(`/repos/${repo}/git/blobs`, {
              method: 'POST',
              body: JSON.stringify({ content: base64, encoding: 'base64' })
            });
            if (res && res.sha) {
              page.sha = res.sha;
              success = true;
              break;
            }
          } catch (err) {
            console.warn(`Retry ${attempt + 1}/4 uploading blob for ${page.filename}:`, err);
            if (attempt < 3) {
              const backoffMs = 1000 * Math.pow(2, attempt) + Math.floor(Math.random() * 400);
              await sleep(backoffMs);
            }
          }
        }

        if (success) {
          completed++;
        } else {
          failed++;
          failedPages.push(page);
          console.error(`Failed to upload blob for ${page.filename}`);
        }

        if (onProgress) onProgress(completed, pages.length, page.filename);

        // Gentle adaptive pacing to stay comfortably under GitHub's secondary rate limits on 60-300+ page uploads
        if (idx < pages.length) {
          await sleep(state.ghAdaptiveDelayMs);
        }
      }
    });

    await Promise.all(workers);
    return { completed, failed, failedPages };
  }

  // Get current branch commit sha and tree sha, auto-initializing if empty repo
  async function getBranchHeadAndTree(repo, branch) {
    let commitSha = null;
    let treeSha = null;

    try {
      const branchData = await ghRequest(`/repos/${repo}/branches/${encodeURIComponent(branch)}`);
      commitSha = branchData.commit?.sha;
      treeSha = branchData.commit?.commit?.tree?.sha;
    } catch (e) {
      try {
        const refData = await ghRequest(`/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`);
        commitSha = refData.object?.sha;
        if (commitSha) {
          const commitData = await ghRequest(`/repos/${repo}/git/commits/${commitSha}`);
          treeSha = commitData.tree?.sha;
        }
      } catch (refErr) {}
    }

    if (!commitSha) {
      // Empty repo or new branch: initialize it
      await ghRequest(`/repos/${repo}/contents/README.md`, {
        method: 'PUT',
        body: JSON.stringify({
          message: 'Initialize Strip Reader storage',
          content: utf8ToBase64('# Strip Reader Library\nStorage for your manga and comic strip reads.\n'),
          branch: branch
        })
      });
      const branchData = await ghRequest(`/repos/${repo}/branches/${encodeURIComponent(branch)}`);
      commitSha = branchData.commit?.sha;
      treeSha = branchData.commit?.commit?.tree?.sha;
    }

    return { commitSha, treeSha };
  }

  // Commit treeItems to branch with automatic conflict retry (handles 409 / 422 non-fast-forward cleanly)
  async function commitTreeToBranch(repo, branch, treeItems, commitMessage) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { commitSha, treeSha } = await getBranchHeadAndTree(repo, branch);

      const newTree = await ghRequest(`/repos/${repo}/git/trees`, {
        method: 'POST',
        body: JSON.stringify({
          base_tree: treeSha,
          tree: treeItems
        })
      });

      const newCommit = await ghRequest(`/repos/${repo}/git/commits`, {
        method: 'POST',
        body: JSON.stringify({
          message: commitMessage,
          tree: newTree.sha,
          parents: [commitSha]
        })
      });

      try {
        await ghRequest(`/repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            sha: newCommit.sha,
            force: false
          })
        });
        return newCommit.sha;
      } catch (refErr) {
        const isConflict = refErr && (refErr.status === 409 || refErr.status === 422 || /fast forward|conflict|update is not/i.test(getErrorMessage(refErr)));
        if (isConflict && attempt < 2) {
          console.warn(`Branch ref conflict on attempt ${attempt + 1}, refreshing HEAD and retrying...`);
          await sleep(600 * (attempt + 1));
          continue;
        }
        throw refErr;
      }
    }
  }

  // Build library_order.json + library_index.json blobs for a single atomic commit
  async function createLibraryMetadataBlobs(repo) {
    const order = state.reads.map(r => r.id);
    if (state.sortMode === 'custom') {
      state.customOrder = order;
    }

    const readPlaylists = {};
    state.reads.forEach(r => {
      if (Array.isArray(r.playlists) && r.playlists.length > 0) {
        readPlaylists[r.id] = r.playlists;
      }
    });

    const orderStr = JSON.stringify({
      order,
      playlists: state.playlists,
      readPlaylists,
      updatedAt: Date.now()
    });
    const indexStr = JSON.stringify(buildLibraryIndexPayload());

    const orderBlob = await ghRequest(`/repos/${repo}/git/blobs`, {
      method: 'POST',
      body: JSON.stringify({ content: utf8ToBase64(orderStr), encoding: 'base64' })
    });
    const indexBlob = await ghRequest(`/repos/${repo}/git/blobs`, {
      method: 'POST',
      body: JSON.stringify({ content: utf8ToBase64(indexStr), encoding: 'base64' })
    });

    return { orderBlob, indexBlob };
  }

  // Save new or resumed read to GitHub in checkpointed 35-page batches (reliable for 60, 100, 300+ pages!)
  async function saveReadToGitHub(read) {
    if (!state.ghConnected) return;

    const cleanPath = (state.ghConfig.path || 'reads').replace(/^\/|\/$/g, '');
    const repo = state.ghConfig.repo.trim();
    const branch = state.ghConfig.branch.trim() || 'main';
    const BATCH_SIZE = 35;

    state.isUploading = true;
    state.ghAdaptiveDelayMs = 260;
    showLoading(true, 'Saving read to your GitHub repository...', 0, 'Preparing chunked upload...');

    try {
      const pendingPages = read.pages.filter(p => !p.sha && p.blob);
      const totalPages = read.pages.length;
      const alreadyUploaded = read.pages.filter(p => p.sha).length;

      if (pendingPages.length === 0 && alreadyUploaded === 0) {
        throw new Error('No page data available to upload.');
      }

      const batches = [];
      for (let i = 0; i < pendingPages.length; i += BATCH_SIZE) {
        batches.push(pendingPages.slice(i, i + BATCH_SIZE));
      }

      let allFailedPages = [];
      let committedSoFar = alreadyUploaded;

      for (let b = 0; b < batches.length; b++) {
        const batch = batches[b];
        const batchLabel = batches.length > 1 ? `Batch ${b + 1}/${batches.length} • ` : '';

        // Pass 1 for this batch (2 concurrent streams + adaptive pacing)
        const pass1 = await uploadBlobsConcurrently(
          batch,
          repo,
          2,
          (curr, batchTotal, fn) => {
            const overallDone = committedSoFar + curr;
            const pct = Math.min(95, Math.round((overallDone / totalPages) * 92));
            updateLoading(
              `${batchLabel}Uploading ${overallDone} / ${totalPages} pages...`,
              pct,
              `${fn} (${committedSoFar} saved to GitHub)`
            );
          }
        );

        // Pass 2 retry for any failed pages in this batch (serial concurrency=1, longer pause)
        let batchFailed = pass1.failedPages || [];
        if (batchFailed.length > 0) {
          updateLoading(
            `${batchLabel}2nd-pass retry for ${batchFailed.length} page(s)...`,
            null,
            'Recovering dropped pages...'
          );
          await sleep(2500);
          const pass2 = await uploadBlobsConcurrently(
            batchFailed,
            repo,
            1,
            (curr, failTotal, fn) => {
              updateLoading(`${batchLabel}2nd-pass retry: ${curr}/${failTotal}...`, null, fn);
            }
          );
          batchFailed = pass2.failedPages || [];
        }

        allFailedPages = allFailedPages.concat(batchFailed);
        const batchUploaded = batch.filter(p => p.sha);

        if (batchUploaded.length > 0) {
          updateLoading(
            `${batchLabel}Saving checkpoint to GitHub (${committedSoFar + batchUploaded.length}/${totalPages})...`,
            Math.min(98, Math.round(((committedSoFar + batchUploaded.length) / totalPages) * 95)),
            'Committing batch so progress is never lost'
          );

          read.createdAt = read.createdAt || Date.now();
          read.updatedAt = Date.now();
          read.isGitHub = true;
          read.hasMissingPages = read.pages.some(p => !p.sha);

          // Ensure read is in state.reads before building index
          if (!state.reads.includes(read)) {
            state.reads.push(read);
          }

          const manifest = {
            title: read.title,
            createdAt: read.createdAt,
            updatedAt: read.updatedAt,
            playlists: Array.isArray(read.playlists) ? read.playlists : [],
            pages: read.pages.map(p => ({ filename: p.filename, order: p.index }))
          };
          const manifestBlob = await ghRequest(`/repos/${repo}/git/blobs`, {
            method: 'POST',
            body: JSON.stringify({ content: utf8ToBase64(JSON.stringify(manifest, null, 2)), encoding: 'base64' })
          });

          const { orderBlob, indexBlob } = await createLibraryMetadataBlobs(repo);

          const treeItems = batchUploaded.map(page => ({
            path: `${cleanPath}/${read.id}/${page.filename}`,
            mode: '100644',
            type: 'blob',
            sha: page.sha
          }));
          treeItems.push(
            { path: `${cleanPath}/${read.id}/manifest.json`, mode: '100644', type: 'blob', sha: manifestBlob.sha },
            { path: `${cleanPath}/library_order.json`, mode: '100644', type: 'blob', sha: orderBlob.sha },
            { path: `${cleanPath}/library_index.json`, mode: '100644', type: 'blob', sha: indexBlob.sha }
          );

          await commitTreeToBranch(
            repo,
            branch,
            treeItems,
            `Add/Update ${read.title} (batch ${b + 1}/${batches.length}: ${committedSoFar + batchUploaded.length}/${totalPages} pages)`
          );

          // Free uploaded blob references to keep browser RAM low on 100-300+ page ZIPs
          batchUploaded.forEach(page => {
            page.blob = null;
          });

          committedSoFar += batchUploaded.length;
          saveLibraryToCache();
          updateLibraryUI();
        }

        // Brief breather between batches to avoid GitHub burst secondary rate limits
        if (b < batches.length - 1) {
          await sleep(1500);
        }
      }

      if (committedSoFar === 0) {
        throw new Error('All page uploads failed. Check your connection or token and use Resume Missing Pages.');
      }

      read.hasMissingPages = read.pages.some(p => !p.sha);
      saveLibraryToCache();
      updateLibraryUI();
      setSyncStatusText('✓ Synced', 'synced');
      showLoading(false);

      if (allFailedPages.length > 0) {
        alert(`Read partially saved to GitHub: ${committedSoFar} of ${totalPages} pages safely committed (${allFailedPages.length} failed after 2 passes). Click "↻ Resume" in the Library to upload only the remaining pages.`);
      }
    } catch (saveErr) {
      read.hasMissingPages = read.pages.some(p => !p.sha);
      saveLibraryToCache();
      updateLibraryUI();
      showLoading(false);
      throw saveErr;
    } finally {
      state.isUploading = false;
    }
  }

  // Resume uploading only pages without a GitHub SHA
  async function resumeMissingPages(readIdx) {
    const read = state.reads[readIdx];
    if (!read) return;
    if (!state.ghConnected) {
      alert('Please connect GitHub in Settings first.');
      return;
    }

    const hasInMemoryMissing = read.pages.some(p => !p.sha && p.blob);
    if (hasInMemoryMissing) {
      try {
        await saveReadToGitHub(read);
        alert(`Resume complete for "${read.title}"!`);
      } catch (err) {
        alert('Resume encountered an issue: ' + getErrorMessage(err));
      }
    } else {
      // Open Read Editor and trigger Resume Missing Pages file picker
      closeModal(el.modalLibrary);
      openReadEditor(readIdx);
      if (el.inputEditorResumeZip) {
        el.inputEditorResumeZip.value = '';
        el.inputEditorResumeZip.click();
      }
    }
  }

  // Serialized save of library order, playlists, and master library_index.json to GitHub
  async function saveLibraryOrder() {
    saveLibraryToCache();

    if (!state.ghConnected) {
      setSyncStatusText('Saved locally');
      return;
    }

    if (state.isSyncingLibrary) {
      state.pendingLibrarySync = true;
      return;
    }

    state.isSyncingLibrary = true;
    try {
      do {
        state.pendingLibrarySync = false;
        setSyncStatusText('Syncing to GitHub...', 'syncing');

        const cleanPath = (state.ghConfig.path || 'reads').replace(/^\/|\/$/g, '');
        const repo = state.ghConfig.repo.trim();
        const branch = state.ghConfig.branch.trim() || 'main';

        const { orderBlob, indexBlob } = await createLibraryMetadataBlobs(repo);

        await commitTreeToBranch(
          repo,
          branch,
          [
            { path: `${cleanPath}/library_order.json`, mode: '100644', type: 'blob', sha: orderBlob.sha },
            { path: `${cleanPath}/library_index.json`, mode: '100644', type: 'blob', sha: indexBlob.sha }
          ],
          'Update library index, order & playlists'
        );

        saveLibraryToCache();
      } while (state.pendingLibrarySync);

      setSyncStatusText('✓ Saved to GitHub', 'synced');
    } catch (err) {
      setSyncStatusText('⚠ Sync failed (Retry)', 'error');
      console.warn('Could not sync library index/order to GitHub:', err);
    } finally {
      state.isSyncingLibrary = false;
    }
  }

  // Move library item from index to targetIdx (supports ▲/▼, Top, Bottom, drag, and direct # jump)
  function moveLibraryItemTo(fromIdx, toIdx, options = {}) {
    if (fromIdx < 0 || fromIdx >= state.reads.length) return;
    const clampedTarget = Math.max(0, Math.min(state.reads.length - 1, toIdx));
    if (fromIdx === clampedTarget) return;

    const activeRead = state.reads[state.activeReadIndex];
    const [moved] = state.reads.splice(fromIdx, 1);
    state.reads.splice(clampedTarget, 0, moved);

    if (activeRead) {
      state.activeReadIndex = state.reads.findIndex(r => r === activeRead);
    }

    state.sortMode = 'custom';
    state.customOrder = state.reads.map(r => r.id);
    localStorage.setItem('sr_sort_mode', 'custom');
    updateSortPresetUI();

    saveLibraryToCache();
    updateLibraryUI();
    updateNavUI();
    scheduleLibrarySync({ immediate: !!options.immediateSync });
  }

  // Move library item manually, one position at a time
  function moveLibraryItem(index, delta) {
    moveLibraryItemTo(index, index + delta, { immediateSync: false });
  }

  // Update page order within a read on GitHub
  async function updateManifestOnGitHub(readId, orderedFilenames) {
    if (!state.ghConnected) return;

    showLoading(true, 'Updating page order in GitHub repository...', 50, 'Saving manifest.json');
    try {
      const cleanPath = (state.ghConfig.path || 'reads').replace(/^\/|\/$/g, '');
      const manifestEndpoint = `/repos/${state.ghConfig.repo}/contents/${ghPath(cleanPath, readId, 'manifest.json')}`;

      let currentSha = null;
      try {
        const existing = await ghRequest(`${manifestEndpoint}?ref=${state.ghConfig.branch}`);
        currentSha = existing.sha;
      } catch (e) {}

      const manifest = {
        title: state.currentRead ? state.currentRead.title : readId,
        updatedAt: Date.now(),
        pages: orderedFilenames.map((fn, idx) => ({ filename: fn, order: idx + 1 }))
      };

      const manifestBase64 = utf8ToBase64(JSON.stringify(manifest, null, 2));
      const body = {
        message: `Update page order for ${manifest.title}`,
        content: manifestBase64,
        branch: state.ghConfig.branch
      };
      if (currentSha) body.sha = currentSha;

      await ghRequest(manifestEndpoint, {
        method: 'PUT',
        body: JSON.stringify(body)
      });
    } catch (err) {
      console.warn('Could not update manifest on GitHub:', err);
    } finally {
      showLoading(false);
    }
  }

  // --- FILE HANDLING PIPELINE (ZIP, CBZ, IMAGES) ---
  async function handleFilesSelected(fileList) {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);

    const archives = [];
    const images = [];

    for (const file of files) {
      const ext = file.name.split('.').pop().toLowerCase();
      if (['zip', 'cbz'].includes(ext)) {
        archives.push(file);
      } else if (['rar', 'cbr', '7z'].includes(ext)) {
        archives.push(file);
      } else if (IMAGE_EXTS.has(ext)) {
        images.push(file);
      }
    }

    for (const arch of archives) {
      const ext = arch.name.split('.').pop().toLowerCase();
      if (['zip', 'cbz'].includes(ext)) {
        await unpackZipArchive(arch);
      } else {
        alert(`RAR archive "${arch.name}" detected. ZIP and raw images are recommended for static GitHub hosting. Please convert to ZIP or extract images before uploading.`);
      }
    }

    if (images.length > 0) {
      await processLooseImages(images);
    }
  }

  function makeUniquePaddedFilename(rawName, usedNames) {
    let candidate = padFilenameNumbers(rawName, 4);
    if (!usedNames.has(candidate.toLowerCase())) {
      usedNames.add(candidate.toLowerCase());
      return candidate;
    }
    const dotIdx = candidate.lastIndexOf('.');
    const stem = dotIdx > 0 ? candidate.slice(0, dotIdx) : candidate;
    const ext = dotIdx > 0 ? candidate.slice(dotIdx) : '';
    let counter = 2;
    while (usedNames.has(`${stem}_${String(counter).padStart(2, '0')}${ext}`.toLowerCase())) {
      counter++;
    }
    const unique = `${stem}_${String(counter).padStart(2, '0')}${ext}`;
    usedNames.add(unique.toLowerCase());
    return unique;
  }

  async function unpackZipArchive(file) {
    showLoading(true, `Unpacking ${file.name}...`, 15, 'Reading archive entries');

    try {
      const zip = new JSZip();
      const loadedZip = await zip.loadAsync(file);
      const entries = [];

      loadedZip.forEach((relPath, entry) => {
        const cleanPath = relPath.replace(/\\/g, '/');
        const basename = cleanPath.split('/').pop().trim();
        if (entry.dir || 
            cleanPath.includes('__MACOSX') || 
            basename.startsWith('.') || 
            basename.startsWith('._') ||
            basename.toLowerCase() === 'thumbs.db' ||
            basename.toLowerCase() === 'desktop.ini') {
          return;
        }
        const ext = basename.split('.').pop().toLowerCase();
        if (IMAGE_EXTS.has(ext)) {
          entries.push({ entry, basename, cleanPath });
        }
      });

      if (entries.length === 0) {
        throw new Error('No valid images (JPG, PNG, WEBP, etc.) found in archive.');
      }

      // Sort by full relative path with multi-segment natural sort (handles nested chapter folders too)
      entries.sort((a, b) => naturalCompare(a.cleanPath, b.cleanPath));

      const usedNames = new Set();
      const pages = [];
      for (let i = 0; i < entries.length; i++) {
        const { entry, basename } = entries[i];
        const pct = Math.round(((i + 1) / entries.length) * 70) + 20;
        updateLoading(`Extracting page ${i + 1} of ${entries.length}...`, pct, basename);

        try {
          const mime = getMimeType(basename);
          const buffer = await entry.async('arraybuffer');
          if (buffer && buffer.byteLength > 10) {
            const blob = new Blob([buffer], { type: mime });
            const url = URL.createObjectURL(blob);
            // Zero-pad filename so GitHub folders & all file viewers sort 0001..0020..0199..0201 naturally
            const storageName = makeUniquePaddedFilename(basename, usedNames);
            pages.push({
              index: pages.length + 1,
              filename: storageName,
              url: url,
              blob: blob,
              size: blob.size,
              mime: mime
            });
          } else {
            console.warn(`Skipping empty or invalid entry: ${basename}`);
          }
        } catch (e) {
          console.warn(`Skipping unreadable entry ${basename}:`, e);
        }

        // Non-blocking yield so browser UI remains responsive on 50-300+ pages
        if (i % 4 === 0) {
          await sleep(5);
        }
      }

      if (pages.length === 0) {
        throw new Error('No valid images could be decoded from this archive.');
      }

      const readId = sanitizeId(file.name.replace(/\.[^/.]+$/, '')) || `read_${Date.now()}`;
      const now = Date.now();
      const newRead = {
        id: readId,
        title: file.name.replace(/\.[^/.]+$/, ''),
        createdAt: now,
        updatedAt: now,
        playlists: state.activePlaylistId && state.activePlaylistId !== 'all' ? [state.activePlaylistId] : [],
        pages: pages,
        pageCount: pages.length,
        isGitHub: false
      };

      state.reads.push(newRead);
      saveLibraryToCache();
      renderPlaylistTabs();
      updateLibraryUI();
      loadRead(state.reads.length - 1);
      showLoading(false);

      if (state.ghConnected) {
        try {
          await saveReadToGitHub(newRead);
        } catch (ghErr) {
          console.error('GitHub save error:', ghErr);
          const msg = getErrorMessage(ghErr);
          alert(`"${newRead.title}" loaded into reader successfully! Cloud sync to GitHub encountered an issue: ${msg}. Progress was checkpointed — click "↻ Resume" in the library to finish remaining pages.`);
        }
      }
    } catch (err) {
      showLoading(false);
      const msg = getErrorMessage(err);
      alert(`Could not extract ${file.name}: ` + msg);
    }
  }

  async function processLooseImages(files) {
    showLoading(true, 'Processing image batch...', 30, `${files.length} images`);

    files.sort((a, b) => naturalCompare(a.name, b.name));

    const usedNames = new Set();
    const pages = files.map((file, idx) => {
      const mime = file.type || getMimeType(file.name);
      const storageName = makeUniquePaddedFilename(file.name, usedNames);
      return {
        index: idx + 1,
        filename: storageName,
        url: URL.createObjectURL(file),
        blob: file,
        size: file.size,
        mime: mime
      };
    });

    const dateStr = new Date().toISOString().slice(0, 10);
    const title = `Image Set ${dateStr}`;
    const readId = `images_${Date.now()}`;
    const now = Date.now();

    const newRead = {
      id: readId,
      title: title,
      createdAt: now,
      updatedAt: now,
      playlists: state.activePlaylistId && state.activePlaylistId !== 'all' ? [state.activePlaylistId] : [],
      pages: pages,
      pageCount: pages.length,
      isGitHub: false
    };

    state.reads.push(newRead);
    saveLibraryToCache();
    renderPlaylistTabs();
    updateLibraryUI();
    loadRead(state.reads.length - 1);
    showLoading(false);

    if (state.ghConnected) {
      try {
        await saveReadToGitHub(newRead);
      } catch (ghErr) {
        console.error('GitHub save error:', ghErr);
        const msg = getErrorMessage(ghErr);
        alert(`"${newRead.title}" loaded into reader successfully! Cloud sync to GitHub encountered an issue: ${msg}. Progress was checkpointed — click "↻ Resume" in the library to finish remaining pages.`);
      }
    }
  }

  function sanitizeId(str) {
    return str.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').toLowerCase();
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      if (!blob || !(blob instanceof Blob)) {
        return reject(new Error('Invalid image blob: file is empty or corrupted'));
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (!reader.result || typeof reader.result !== 'string') {
          return reject(new Error('FileReader returned empty result'));
        }
        const parts = reader.result.split(',');
        if (parts.length < 2 || !parts[1]) {
          return reject(new Error('Could not extract base64 data from file'));
        }
        resolve(parts[1]);
      };
      reader.onerror = () => {
        const err = reader.error;
        reject(new Error(err?.message || 'FileReader failed to read image blob'));
      };
      reader.readAsDataURL(blob);
    });
  }

  // --- READING & STRIP RENDERING ---
  function loadRead(index, options = {}) {
    if (index < 0 || index >= state.reads.length) return;
    state.activeReadIndex = index;
    state.currentRead = state.reads[index];

    saveReadingProgress(state.currentRead.id, null);

    if (state.isEditing) exitEditMode();

    renderActiveRead(options);
    updateNavUI();
  }

  function renderActiveRead(options = {}) {
    const read = state.currentRead;
    if (!read) return;

    if (state.pageObserver) state.pageObserver.disconnect();

    if (window.VideoApp && typeof window.VideoApp.pausePlayback === 'function') {
      window.VideoApp.pausePlayback();
    }
    state.activeSection = 'reads';
    if (el.homeBrowseView) el.homeBrowseView.classList.add('hidden');
    if (el.videoPlayerView) el.videoPlayerView.classList.add('hidden');
    if (el.dropZone) el.dropZone.classList.add('hidden');
    el.readerView.classList.remove('hidden');
    updateTopBarForView('reader');

    el.activeReadTitle.textContent = read.title;
    el.activeReadCount.textContent = `${read.pages.length} P`;
    if (el.fsHudTitle) el.fsHudTitle.textContent = read.title;

    // Determine target 1-based page number
    let targetPage = 1;
    if (options.goToPage && options.goToPage >= 1 && options.goToPage <= read.pages.length) {
      targetPage = options.goToPage;
    } else if (options.restorePage) {
      const savedPage = getSavedPageForRead(read.id);
      if (savedPage >= 1 && savedPage <= read.pages.length) {
        targetPage = savedPage;
      }
    }
    state.currentPageIndex = targetPage - 1;

    updateReadModeUI();

    // --- PAGE READ MODE (1 page at a time, tap left/right, pinch zoom) ---
    if (state.readMode === 'page') {
      el.stripOuter.classList.add('hidden');
      el.pageReaderStage.classList.remove('hidden');
      document.body.classList.add('page-mode-active');
      renderPageModeCurrent();
      return;
    }

    // --- STRIP READ MODE ---
    el.pageReaderStage.classList.add('hidden');
    el.stripOuter.classList.remove('hidden');
    document.body.classList.remove('page-mode-active');

    el.stripContainer.innerHTML = '';
    const fragment = document.createDocumentFragment();

    state.pageObserver = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          const idx = parseInt(entry.target.dataset.pageIndex, 10);
          updateTelemetry(idx);
        }
      });
    }, { rootMargin: '-20% 0px -60% 0px' });

    read.pages.forEach(page => {
      const pageEl = document.createElement('div');
      pageEl.className = 'strip-page';
      pageEl.dataset.pageIndex = page.index;

      const badge = document.createElement('div');
      badge.className = 'page-badge';
      badge.textContent = `#${page.index}`;

      const img = document.createElement('img');
      img.alt = page.filename || `Page #${page.index}`;
      img.loading = 'lazy';
      if (page.url) {
        img.src = page.url;
      }

      img.onerror = async () => {
        // Authenticated fallback for private GitHub repositories
        if (state.ghConnected && state.ghConfig.token && read.isGitHub) {
          try {
            const cleanPath = (state.ghConfig.path || 'reads').replace(/^\/|\/$/g, '');
            const rawEndpoint = `/repos/${state.ghConfig.repo}/contents/${ghPath(cleanPath, read.id, page.filename)}`;
            const res = await fetch(`https://api.github.com${rawEndpoint}`, {
              headers: {
                'Accept': 'application/vnd.github.v3.raw',
                'Authorization': `Bearer ${state.ghConfig.token.trim()}`
              }
            });
            if (res.ok) {
              const mime = getMimeType(page.filename);
              const ab = await res.arrayBuffer();
              const blob = new Blob([ab], { type: mime });
              const authUrl = URL.createObjectURL(blob);
              page.url = authUrl;
              page.blob = blob;
              img.src = authUrl;
              return;
            }
          } catch (e) {
            console.warn(`Auth fallback load failed for ${page.filename}:`, e);
          }
        }

        // Show fallback notice in the strip
        pageEl.classList.add('image-render-failed');
        if (!pageEl.querySelector('.render-error-notice')) {
          const notice = document.createElement('div');
          notice.className = 'render-error-notice';
          notice.innerHTML = `
            <div class="render-error-content">
              <span class="render-error-icon">⚠️</span>
              <div class="render-error-details">
                <strong>Page #${page.index} could not be rendered</strong>
                <span class="render-error-fn">${page.filename || 'Unknown image'}</span>
              </div>
            </div>
            <div class="render-error-actions">
              <button class="btn btn-small btn-retry-render">Retry</button>
              <button class="btn btn-small btn-replace-render">Replace</button>
            </div>
          `;
          notice.querySelector('.btn-retry-render').addEventListener('click', (e) => {
            e.stopPropagation();
            if (page.blob) {
              img.src = URL.createObjectURL(page.blob);
            } else if (page.url) {
              img.src = page.url + (page.url.includes('?') ? '&' : '?') + 't=' + Date.now();
            }
          });
          notice.querySelector('.btn-replace-render').addEventListener('click', (e) => {
            e.stopPropagation();
            openReadEditor(state.activeReadIndex);
          });
          pageEl.appendChild(notice);
        }
      };

      img.onload = () => {
        pageEl.classList.remove('image-render-failed');
        const notice = pageEl.querySelector('.render-error-notice');
        if (notice) notice.remove();
      };

      pageEl.appendChild(badge);
      pageEl.appendChild(img);
      fragment.appendChild(pageEl);

      state.pageObserver.observe(pageEl);
    });

    el.stripContainer.appendChild(fragment);

    if (targetPage > 1 && targetPage <= read.pages.length) {
      const targetEl = el.stripContainer.querySelector(`.strip-page[data-page-index="${targetPage}"]`);
      if (targetEl) {
        requestAnimationFrame(() => targetEl.scrollIntoView({ behavior: 'auto', block: 'start' }));
        updateTelemetry(targetPage);
        return;
      }
    }
    window.scrollTo({ top: 0, behavior: 'auto' });
    updateTelemetry(1);
  }

  function updateTelemetry(pageNum) {
    if (!state.currentRead) return;
    state.currentPageIndex = Math.max(0, Math.min(state.currentRead.pages.length - 1, pageNum - 1));
    const pageStr = String(pageNum).padStart(2, '0');
    const totalStr = String(state.currentRead.pages.length).padStart(2, '0');
    el.telemPage.textContent = pageStr;
    el.telemTotal.textContent = totalStr;
    if (el.pageReaderIndicator) el.pageReaderIndicator.textContent = `${pageStr} / ${totalStr}`;
    if (el.fsHudPage) el.fsHudPage.textContent = `${pageStr} / ${totalStr}`;
    saveReadingProgress(state.currentRead.id, pageNum);
  }

  function setupScrollMonitoring() {
    // Keep telemetry sync
  }

  function showEmptyState() {
    showHomeView('reads');
  }

  function updateNavUI() {
    const visible = getVisibleReads();
    const pos = state.currentRead ? visible.indexOf(state.currentRead) : -1;

    const hasPrev = pos > 0;
    const hasNext = pos >= 0 ? pos < visible.length - 1 : visible.length > 0;

    el.btnPrevRead.disabled = !hasPrev;
    el.btnNextRead.disabled = !hasNext;
    el.btnFooterPrev.disabled = !hasPrev;
    el.btnFooterNext.disabled = !hasNext;
    if (el.btnPageEndPrev) el.btnPageEndPrev.disabled = !hasPrev;
    if (el.btnPageEndNext) el.btnPageEndNext.disabled = !hasNext;
  }

  function loadPrevRead() {
    const visible = getVisibleReads();
    if (visible.length === 0) return;
    const pos = state.currentRead ? visible.indexOf(state.currentRead) : -1;
    if (pos > 0) {
      const realIdx = state.reads.indexOf(visible[pos - 1]);
      if (realIdx >= 0) loadRead(realIdx);
    }
  }

  function loadNextRead() {
    const visible = getVisibleReads();
    if (visible.length === 0) return;
    const pos = state.currentRead ? visible.indexOf(state.currentRead) : -1;
    if (pos >= 0 && pos < visible.length - 1) {
      const realIdx = state.reads.indexOf(visible[pos + 1]);
      if (realIdx >= 0) loadRead(realIdx);
    } else if (pos === -1) {
      const realIdx = state.reads.indexOf(visible[0]);
      if (realIdx >= 0) loadRead(realIdx);
    }
  }

  // --- EDIT ORDER MODE (FOR PAGES WITHIN ACTIVE READ) ---
  function toggleEditMode() {
    closeMobileDropdown();
    if (state.isEditing) exitEditMode();
    else enterEditMode();
  }

  function enterEditMode() {
    if (!state.currentRead) return;
    if (state.isFullscreen) exitFullscreenRead();
    state.isEditing = true;
    state.stagedPages = state.currentRead.pages.map(p => ({ ...p }));
    state.hasUnsavedChanges = false;
    document.body.classList.remove('page-mode-active');

    if (el.btnMobileEdit) el.btnMobileEdit.textContent = '✕ Exit Edit';
    el.editBar.classList.remove('hidden');
    el.editCardsContainer.classList.remove('hidden');
    el.stripOuter.classList.add('hidden');
    el.pageReaderStage.classList.add('hidden');

    renderEditCards();
  }

  function exitEditMode() {
    state.isEditing = false;
    state.hasUnsavedChanges = false;
    if (el.btnMobileEdit) el.btnMobileEdit.textContent = '✏️ Edit Order';
    el.editBar.classList.add('hidden');
    el.editCardsContainer.classList.add('hidden');

    renderActiveRead({ goToPage: state.currentPageIndex + 1 });
  }

  function renderEditCards() {
    el.editCardsList.innerHTML = '';

    state.stagedPages.forEach((page, idx) => {
      const card = document.createElement('div');
      card.className = 'edit-card';
      card.dataset.index = idx;
      card.draggable = true;

      card.innerHTML = `
        <div class="edit-card-handle">⠿</div>
        <div class="edit-card-num">#${idx + 1}</div>
        <img class="edit-card-thumb" src="${page.url}" alt="${page.filename}">
        <div class="edit-card-title">${page.filename}</div>
        <div class="edit-card-actions">
          <button class="btn btn-small btn-up" ${idx === 0 ? 'disabled' : ''}>▲</button>
          <button class="btn btn-small btn-down" ${idx === state.stagedPages.length - 1 ? 'disabled' : ''}>▼</button>
          <button class="btn-del-page" title="Delete page">🗑️</button>
        </div>
      `;

      card.querySelector('.btn-up').addEventListener('click', () => movePage(idx, -1));
      card.querySelector('.btn-down').addEventListener('click', () => movePage(idx, 1));
      card.querySelector('.btn-del-page').addEventListener('click', (e) => {
        e.stopPropagation();
        if (confirm(`Delete page "${page.filename}"?`)) {
          state.stagedPages.splice(idx, 1);
          state.hasUnsavedChanges = true;
          renderEditCards();
        }
      });

      card.addEventListener('dragstart', handleDragStart);
      card.addEventListener('dragover', handleDragOver);
      card.addEventListener('drop', handleDrop);
      card.addEventListener('dragend', handleDragEnd);

      el.editCardsList.appendChild(card);
    });

    el.btnSaveOrder.disabled = !state.hasUnsavedChanges;
  }

  function movePage(index, delta) {
    const target = index + delta;
    if (target < 0 || target >= state.stagedPages.length) return;
    const [moved] = state.stagedPages.splice(index, 1);
    state.stagedPages.splice(target, 0, moved);
    state.hasUnsavedChanges = true;
    renderEditCards();
  }

  function handleDragStart(e) {
    state.dragSrcIndex = parseInt(this.dataset.index, 10);
    this.classList.add('dragging');
  }
  function handleDragOver(e) {
    e.preventDefault();
    this.classList.add('drag-over');
  }
  function handleDrop(e) {
    e.stopPropagation();
    const dest = parseInt(this.dataset.index, 10);
    if (state.dragSrcIndex !== null && state.dragSrcIndex !== dest) {
      const [moved] = state.stagedPages.splice(state.dragSrcIndex, 1);
      state.stagedPages.splice(dest, 0, moved);
      state.hasUnsavedChanges = true;
      renderEditCards();
    }
  }
  function handleDragEnd() {
    state.dragSrcIndex = null;
    document.querySelectorAll('.edit-card').forEach(c => {
      c.classList.remove('dragging');
      c.classList.remove('drag-over');
    });
  }

  async function saveOrder() {
    if (!state.currentRead || !state.hasUnsavedChanges) return;

    state.currentRead.pages = state.stagedPages.map((p, idx) => ({ ...p, index: idx + 1 }));
    state.hasUnsavedChanges = false;

    if (state.ghConnected && state.currentRead.isGitHub) {
      await updateManifestOnGitHub(state.currentRead.id, state.currentRead.pages.map(p => p.filename));
    }
    saveLibraryToCache();
    scheduleLibrarySync({ immediate: true });

    exitEditMode();
  }

  // --- LIBRARY MODAL (WITH EFFORTLESS REORDERING, SEARCH, PLAYLISTS & DELETE) ---
  function updateLibraryUI() {
    renderHomeReadsGrid();
    const visibleReads = getFilteredLibraryReads();
    el.libraryCount.textContent = visibleReads.length;
    el.libraryGrid.innerHTML = '';

    if (visibleReads.length === 0) {
      const emptyMsg = document.createElement('div');
      emptyMsg.className = 'library-empty-msg';
      if ((state.librarySearch || '').trim()) {
        emptyMsg.textContent = `No reads match "${state.librarySearch.trim()}".`;
      } else {
        emptyMsg.textContent = state.activePlaylistId === 'all'
          ? 'No reads in library yet. Drop a ZIP or images to get started.'
          : 'No reads in this playlist yet. Click "+ List" on any read in "All" to assign it here.';
      }
      el.libraryGrid.appendChild(emptyMsg);
      return;
    }

    visibleReads.forEach((read) => {
      const idx = state.reads.indexOf(read);
      const wrap = document.createElement('div');
      wrap.className = 'library-card-wrap';

      const card = document.createElement('div');
      card.className = `library-card ${idx === state.activeReadIndex ? 'active-read' : ''}`;
      card.dataset.index = idx;
      card.draggable = true;

      const missingInMem = read.pages.filter(p => !p.sha && p.blob).length;
      const showResumeBtn = read.hasMissingPages || missingInMem > 0;

      // Playlist badges on the card
      const assignedPlaylists = (read.playlists || [])
        .map(plId => state.playlists.find(p => p.id === plId))
        .filter(Boolean);

      const playlistTagsHtml = assignedPlaylists.length > 0
        ? `<div class="library-playlist-tags">${assignedPlaylists.map(pl =>
            `<span class="playlist-chip assigned" title="Tap + List to manage collections">${pl.name}</span>`
          ).join('')}</div>`
        : '';

      card.innerHTML = `
        <div class="library-card-main">
          <div class="library-drag-handle" title="Drag to reorder">⠿</div>
          <div class="library-order-num" title="Click to jump to position">#${idx + 1}</div>
          <div class="library-reorder-grid">
            <button class="btn-reorder-arrow btn-lib-top" title="Move to Top (#1)" ${idx === 0 ? 'disabled' : ''}>⤒</button>
            <button class="btn-reorder-arrow btn-lib-up" title="Move Up" ${idx === 0 ? 'disabled' : ''}>▲</button>
            <button class="btn-reorder-arrow btn-lib-bottom" title="Move to Bottom" ${idx === state.reads.length - 1 ? 'disabled' : ''}>⤓</button>
            <button class="btn-reorder-arrow btn-lib-down" title="Move Down" ${idx === state.reads.length - 1 ? 'disabled' : ''}>▼</button>
          </div>
          <img class="library-thumb" src="${read.pages[0]?.url || ''}" alt="">
          <div class="library-info">
            <div class="library-title">${read.title}</div>
            <div class="library-sub">${read.pages.length} Pages ${read.isGitHub ? '• Saved on GitHub' : '• Local'}${showResumeBtn ? ' • Incomplete' : ''}</div>
            ${playlistTagsHtml}
          </div>
        </div>
        <div class="library-actions">
          ${showResumeBtn ? `<button class="library-btn library-btn-resume btn-resume-read" title="Resume uploading only missing pages">↻ Resume</button>` : ''}
          <button class="library-btn btn-playlist-toggle" title="Assign to collections">+ List</button>
          <button class="library-btn btn-edit-read" title="Edit read & replace images">Edit</button>
          <button class="library-btn btn-rename" title="Rename read">Rename</button>
          <button class="library-btn library-btn-danger btn-delete" title="Delete read">Delete</button>
        </div>
      `;

      // Click position number (#) to type target position directly (syncs immediately to GitHub!)
      const orderNumEl = card.querySelector('.library-order-num');
      orderNumEl.addEventListener('click', (e) => {
        e.stopPropagation();
        const input = document.createElement('input');
        input.type = 'number';
        input.min = '1';
        input.max = String(state.reads.length);
        input.value = String(idx + 1);
        input.className = 'library-order-input';

        orderNumEl.replaceWith(input);
        input.focus();
        input.select();

        let committed = false;
        const commitJump = () => {
          if (committed) return;
          committed = true;
          const val = parseInt(input.value, 10);
          if (!isNaN(val) && val >= 1 && val <= state.reads.length && val - 1 !== idx) {
            moveLibraryItemTo(idx, val - 1, { immediateSync: true });
          } else {
            updateLibraryUI();
          }
        };

        input.addEventListener('click', (ev) => ev.stopPropagation());
        input.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            commitJump();
          } else if (ev.key === 'Escape') {
            committed = true;
            updateLibraryUI();
          }
        });
        input.addEventListener('blur', commitJump);
      });

      // Top / Bottom / Up / Down manual button moves
      card.querySelector('.btn-lib-top').addEventListener('click', (e) => {
        e.stopPropagation();
        moveLibraryItemTo(idx, 0, { immediateSync: true });
      });
      card.querySelector('.btn-lib-bottom').addEventListener('click', (e) => {
        e.stopPropagation();
        moveLibraryItemTo(idx, state.reads.length - 1, { immediateSync: true });
      });
      card.querySelector('.btn-lib-up').addEventListener('click', (e) => {
        e.stopPropagation();
        moveLibraryItem(idx, -1);
      });
      card.querySelector('.btn-lib-down').addEventListener('click', (e) => {
        e.stopPropagation();
        moveLibraryItem(idx, 1);
      });

      // Open spacious Assign Collections Popup Modal
      card.querySelector('.btn-playlist-toggle').addEventListener('click', (e) => {
        e.stopPropagation();
        openAssignPlaylistsPopup(read.id);
      });
      card.querySelectorAll('.playlist-chip').forEach(chip => {
        chip.addEventListener('click', (e) => {
          e.stopPropagation();
          openAssignPlaylistsPopup(read.id);
        });
      });

      const resumeBtn = card.querySelector('.btn-resume-read');
      if (resumeBtn) {
        resumeBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          resumeMissingPages(idx);
        });
      }

      // Card click to load read
      card.addEventListener('click', (e) => {
        if (
          e.target.closest('.library-actions') ||
          e.target.closest('.library-reorder-grid') ||
          e.target.closest('.library-drag-handle') ||
          e.target.closest('.library-order-num') ||
          e.target.closest('.library-order-input') ||
          e.target.closest('.playlist-chip')
        ) return;
        loadRead(idx);
        closeModal(el.modalLibrary);
      });

      card.querySelector('.btn-edit-read').addEventListener('click', (e) => {
        e.stopPropagation();
        closeModal(el.modalLibrary);
        openReadEditor(idx);
      });

      card.querySelector('.btn-rename').addEventListener('click', (e) => {
        e.stopPropagation();
        renameRead(idx);
      });

      card.querySelector('.btn-delete').addEventListener('click', (e) => {
        e.stopPropagation();
        deleteRead(idx);
      });

      // Drag and drop for library cards
      card.addEventListener('dragstart', handleLibDragStart);
      card.addEventListener('dragover', handleLibDragOver);
      card.addEventListener('drop', handleLibDrop);
      card.addEventListener('dragend', handleLibDragEnd);

      wrap.appendChild(card);
      el.libraryGrid.appendChild(wrap);
    });
  }

  function handleLibDragStart(e) {
    state.dragLibIndex = parseInt(this.dataset.index, 10);
    this.classList.add('dragging');
  }
  function handleLibDragOver(e) {
    e.preventDefault();
    this.classList.add('drag-over');
  }
  function handleLibDrop(e) {
    e.stopPropagation();
    const dest = parseInt(this.dataset.index, 10);
    if (state.dragLibIndex !== null && state.dragLibIndex !== dest) {
      moveLibraryItemTo(state.dragLibIndex, dest, { immediateSync: true });
    }
  }
  function handleLibDragEnd() {
    state.dragLibIndex = null;
    document.querySelectorAll('.library-card').forEach(c => {
      c.classList.remove('dragging');
      c.classList.remove('drag-over');
    });
  }

  async function deleteRead(idx) {
    if (idx < 0 || idx >= state.reads.length) return;
    const read = state.reads[idx];
    if (!read) return;

    const confirmMsg = read.isGitHub
      ? `Permanently delete "${read.title}" and all its pages from your GitHub repository?`
      : `Delete "${read.title}" from your library?`;

    if (!confirm(confirmMsg)) return;

    if (read.isGitHub && state.ghConnected) {
      showLoading(true, `Deleting "${read.title}" from GitHub...`, 30, 'Removing folder in 1 atomic commit');
      try {
        const cleanPath = (state.ghConfig.path || 'reads').replace(/^\/|\/$/g, '');
        const repo = state.ghConfig.repo.trim();
        const branch = state.ghConfig.branch.trim() || 'main';
        const folderPath = `${cleanPath}/${read.id}`;

        const files = await ghRequest(`/repos/${repo}/contents/${ghPath(cleanPath, read.id)}?ref=${encodeURIComponent(branch)}`).catch(() => []);

        // Remove from local array first so metadata blobs reflect deletion
        state.reads.splice(idx, 1);

        const treeItems = Array.isArray(files)
          ? files.filter(f => f.type === 'file').map(f => ({
              path: f.path,
              mode: '100644',
              type: 'blob',
              sha: null
            }))
          : [];

        const { orderBlob, indexBlob } = await createLibraryMetadataBlobs(repo);
        treeItems.push(
          { path: `${cleanPath}/library_order.json`, mode: '100644', type: 'blob', sha: orderBlob.sha },
          { path: `${cleanPath}/library_index.json`, mode: '100644', type: 'blob', sha: indexBlob.sha }
        );

        updateLoading(`Committing deletion of "${read.title}"...`, 80, `${treeItems.length} entries`);
        await commitTreeToBranch(repo, branch, treeItems, `Delete ${read.title}`);
        showLoading(false);
      } catch (err) {
        // Restore read in state if GitHub delete failed
        state.reads.splice(idx, 0, read);
        showLoading(false);
        alert(`Error deleting from GitHub: ${getErrorMessage(err)}`);
        return;
      }
    } else {
      if (read.pages) {
        read.pages.forEach(p => {
          if (p.url && p.url.startsWith('blob:')) URL.revokeObjectURL(p.url);
        });
      }
      state.reads.splice(idx, 1);
    }

    if (state.activeReadIndex === idx) {
      if (state.reads.length > 0) {
        loadRead(Math.max(0, idx - 1));
      } else {
        state.activeReadIndex = -1;
        state.currentRead = null;
        showEmptyState();
      }
    } else if (state.activeReadIndex > idx) {
      state.activeReadIndex--;
    }

    saveLibraryToCache();
    renderPlaylistTabs();
    updateLibraryUI();
    updateNavUI();
    if (!read.isGitHub && state.ghConnected) {
      scheduleLibrarySync({ immediate: true });
    } else {
      setSyncStatusText('✓ Saved to GitHub', 'synced');
    }
  }

  async function renameRead(idx) {
    if (idx < 0 || idx >= state.reads.length) return;
    const read = state.reads[idx];
    if (!read) return;

    const newTitle = prompt('Enter new title for this read:', read.title);
    if (!newTitle || newTitle.trim() === '' || newTitle.trim() === read.title) return;

    read.title = newTitle.trim();
    read.updatedAt = Date.now();

    if (read.isGitHub && state.ghConnected) {
      await updateManifestOnGitHub(read.id, read.pages.map(p => p.filename));
    }

    if (state.activeReadIndex === idx) {
      el.activeReadTitle.textContent = read.title;
    }

    saveLibraryToCache();
    updateLibraryUI();
    scheduleLibrarySync({ immediate: true });
  }

  // --- SAMPLE READ GENERATOR ---
  async function loadSampleRead() {
    showLoading(true, 'Generating sample comic strip...', 30, 'Drawing panels');

    const zip = new JSZip();
    for (let i = 1; i <= 5; i++) {
      const canvas = document.createElement('canvas');
      canvas.width = 1200;
      canvas.height = 1600;
      const ctx = canvas.getContext('2d');

      ctx.fillStyle = '#111';
      ctx.fillRect(0, 0, 1200, 1600);

      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 4;
      ctx.strokeRect(80, 80, 1040, 680);
      ctx.strokeRect(80, 840, 1040, 680);

      ctx.fillStyle = '#fff';
      ctx.font = 'bold 36px sans-serif';
      ctx.fillText(`SAMPLE STRIP — PAGE ${i}`, 140, 160);

      ctx.fillStyle = '#888';
      ctx.font = '22px sans-serif';
      ctx.fillText(`Seamless zero-gap long strip reading demonstration.`, 140, 220);
      ctx.fillText(`Continuous page flow without borders or visual breaks.`, 140, 260);

      const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.88));
      zip.file(`page_0${i}.jpg`, blob);
    }

    const blob = await zip.generateAsync({ type: 'blob' });
    const file = new File([blob], 'Sample_Strip.zip', { type: 'application/zip' });
    await unpackZipArchive(file);
  }

  // --- UTILITY: FORMAT BYTES ---
  function formatBytes(bytes) {
    if (!bytes || bytes === 0) return '';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  }

  // --- READ EDITOR & IMAGE REPLACEMENT ---
  let editorState = {
    readIndex: -1,
    read: null,
    pages: [],
    replacementTray: [],
    targetPageIndex: null
  };

  function openReadEditor(readIndex) {
    if (readIndex < 0 || readIndex >= state.reads.length) return;
    const targetRead = state.reads[readIndex];

    editorState.readIndex = readIndex;
    editorState.read = targetRead;
    editorState.replacementTray = [];
    editorState.targetPageIndex = null;

    // Clone pages
    editorState.pages = targetRead.pages.map((p, idx) => ({
      id: 'p_' + idx + '_' + Math.random().toString(36).substr(2, 6),
      index: idx + 1,
      filename: p.filename,
      url: p.url,
      blob: p.blob || null,
      size: p.size || 0,
      sha: p.sha || null,
      isModified: false,
      originalFilename: p.filename
    }));

    el.editorReadTitle.textContent = `Edit Read: ${targetRead.title}`;
    el.editorReadSub.textContent = `${editorState.pages.length} Pages • Upload local ZIP/images to replace or reorder`;

    renderReplacementTray();
    renderEditorPages();
    updateEditorChangesStatus();

    openModal(el.modalReadEditor);
  }

  function appendTrayItem(trayIdx) {
    const item = editorState.replacementTray[trayIdx];
    if (!item) return;

    editorState.pages.push({
      id: 'p_app_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
      index: editorState.pages.length + 1,
      filename: item.filename,
      url: item.url,
      blob: item.blob,
      size: item.size,
      sha: null,
      isModified: true
    });
    renderEditorPages();
    updateEditorChangesStatus();
  }

  function appendAllTrayItems() {
    if (!editorState.replacementTray || editorState.replacementTray.length === 0) return;

    editorState.replacementTray.forEach((item, idx) => {
      editorState.pages.push({
        id: 'p_app_' + Date.now() + '_' + idx + '_' + Math.random().toString(36).substr(2, 4),
        index: editorState.pages.length + 1,
        filename: item.filename,
        url: item.url,
        blob: item.blob,
        size: item.size,
        sha: null,
        isModified: true
      });
    });

    renderEditorPages();
    updateEditorChangesStatus();
  }

  function executeTrayAction(trayIdx, action, selectEl) {
    const item = editorState.replacementTray[trayIdx];
    if (!item) return;

    if (action === 'append') {
      appendTrayItem(trayIdx);
      return;
    }

    if (action === 'replace') {
      const pageCount = editorState.pages.length;
      if (pageCount === 0) {
        alert('There are no pages to replace yet. Use append instead.');
        if (selectEl) selectEl.value = 'append';
        return;
      }

      const input = prompt(`Replace which page with "${item.filename}"?\nEnter page number (1 to ${pageCount}):`, '1');
      if (!input) {
        if (selectEl) selectEl.value = 'append';
        return;
      }

      const pageNum = parseInt(input.trim(), 10);
      if (isNaN(pageNum) || pageNum < 1 || pageNum > pageCount) {
        alert(`Please enter a valid page number between 1 and ${pageCount}.`);
        if (selectEl) selectEl.value = 'append';
        return;
      }

      replacePageWithTrayItem(pageNum - 1, trayIdx);
      if (selectEl) selectEl.value = 'append';
    }
  }

  function renderReplacementTray() {
    el.trayImagesList.innerHTML = '';
    el.trayCount.textContent = editorState.replacementTray.length;

    if (editorState.replacementTray.length === 0) {
      el.editorReplacementTray.classList.add('hidden');
      return;
    }

    el.editorReplacementTray.classList.remove('hidden');

    editorState.replacementTray.forEach((item, trayIdx) => {
      const card = document.createElement('div');
      card.className = 'tray-item';
      card.draggable = true;
      card.dataset.trayIndex = trayIdx;

      card.innerHTML = `
        <img class="tray-thumb" src="${item.url}" alt="${item.filename}">
        <div class="tray-filename" title="${item.filename}">${item.filename}</div>
        <div class="tray-actions">
          <select class="tray-action-select" aria-label="Action for ${item.filename}">
            <option value="append" selected>+ Append (Default)</option>
            <option value="replace">Replace Page #</option>
          </select>
          <button class="tray-btn-apply" title="Execute selected action">Apply</button>
        </div>
      `;

      card.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('text/plain', String(trayIdx));
        e.dataTransfer.effectAllowed = 'copy';
      });

      const selectEl = card.querySelector('.tray-action-select');
      const applyBtn = card.querySelector('.tray-btn-apply');

      selectEl.addEventListener('change', () => {
        if (selectEl.value === 'replace') {
          executeTrayAction(trayIdx, 'replace', selectEl);
        }
      });

      applyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        executeTrayAction(trayIdx, selectEl.value, selectEl);
      });

      el.trayImagesList.appendChild(card);
    });
  }

  function replacePageWithTrayItem(pageIdx, trayIdx) {
    const targetPage = editorState.pages[pageIdx];
    const trayItem = editorState.replacementTray[trayIdx];
    if (!targetPage || !trayItem) return;

    targetPage.url = trayItem.url;
    targetPage.blob = trayItem.blob;
    targetPage.size = trayItem.size;
    targetPage.filename = trayItem.filename;
    targetPage.isModified = true;
    targetPage.sha = null;

    renderEditorPages();
    updateEditorChangesStatus();
  }

  function renderEditorPages() {
    el.editorPagesCount.textContent = editorState.pages.length;
    el.editorPagesGrid.innerHTML = '';

    editorState.pages.forEach((page, idx) => {
      page.index = idx + 1;

      const card = document.createElement('div');
      card.className = `editor-page-card ${page.isModified ? 'is-modified' : ''}`;
      card.dataset.pageIndex = idx;

      const sizeStr = page.size ? formatBytes(page.size) : '';

      card.innerHTML = `
        <img class="editor-page-thumb" src="${page.url}" alt="Page ${idx + 1}">
        <div class="editor-page-details">
          <div class="editor-page-top">
            <span class="editor-page-num">Page #${idx + 1}</span>
            ${page.isModified ? '<span class="badge-replaced">Replaced</span>' : ''}
          </div>
          <div class="editor-page-fn" title="${page.filename}">${page.filename}</div>
          ${sizeStr ? `<div class="editor-page-size">${sizeStr}</div>` : ''}
          <div class="editor-page-actions">
            <button class="btn-pg-action btn-pg-replace" title="Replace image for page ${idx + 1}">Replace</button>
            <button class="btn-pg-action btn-pg-up" title="Move page up" ${idx === 0 ? 'disabled' : ''}>▲</button>
            <button class="btn-pg-action btn-pg-down" title="Move page down" ${idx === editorState.pages.length - 1 ? 'disabled' : ''}>▼</button>
            <button class="btn-pg-action btn-pg-del" title="Delete page">✕</button>
          </div>
        </div>
      `;

      card.querySelector('.btn-pg-replace').addEventListener('click', (e) => {
        e.stopPropagation();
        triggerPageReplacement(idx);
      });

      card.querySelector('.btn-pg-up').addEventListener('click', (e) => {
        e.stopPropagation();
        if (idx > 0) {
          const [moved] = editorState.pages.splice(idx, 1);
          editorState.pages.splice(idx - 1, 0, moved);
          renderEditorPages();
          updateEditorChangesStatus();
        }
      });

      card.querySelector('.btn-pg-down').addEventListener('click', (e) => {
        e.stopPropagation();
        if (idx < editorState.pages.length - 1) {
          const [moved] = editorState.pages.splice(idx, 1);
          editorState.pages.splice(idx + 1, 0, moved);
          renderEditorPages();
          updateEditorChangesStatus();
        }
      });

      card.querySelector('.btn-pg-del').addEventListener('click', (e) => {
        e.stopPropagation();
        if (editorState.pages.length <= 1) {
          alert('A read must have at least one page.');
          return;
        }
        if (confirm(`Remove Page #${idx + 1} (${page.filename}) from this read?`)) {
          editorState.pages.splice(idx, 1);
          renderEditorPages();
          updateEditorChangesStatus();
        }
      });

      card.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        card.classList.add('drag-target');
      });
      card.addEventListener('dragleave', () => {
        card.classList.remove('drag-target');
      });
      card.addEventListener('drop', (e) => {
        e.preventDefault();
        card.classList.remove('drag-target');
        const trayIdxStr = e.dataTransfer.getData('text/plain');
        if (trayIdxStr !== '') {
          const trayIdx = parseInt(trayIdxStr, 10);
          if (!isNaN(trayIdx)) {
            replacePageWithTrayItem(idx, trayIdx);
          }
        }
      });

      el.editorPagesGrid.appendChild(card);
    });
  }

  function triggerPageReplacement(pageIndex) {
    editorState.targetPageIndex = pageIndex;

    if (editorState.replacementTray.length > 0) {
      const trayNames = editorState.replacementTray.map((item, i) => `${i + 1}: ${item.filename}`).join('\n');
      const choice = prompt(
        `Replace Page #${pageIndex + 1} with an image from your Replacement Tray:\n\n${trayNames}\n\nEnter number (1-${editorState.replacementTray.length}), or click Cancel to browse a local file directly:`,
        '1'
      );
      if (choice) {
        const pickIdx = parseInt(choice.trim(), 10) - 1;
        if (pickIdx >= 0 && pickIdx < editorState.replacementTray.length) {
          replacePageWithTrayItem(pageIndex, pickIdx);
          return;
        }
      }
    }

    el.inputSinglePageReplace.value = '';
    el.inputSinglePageReplace.click();
  }

  function handleEditorReplaceFile(fileList) {
    if (!fileList || fileList.length === 0 || editorState.targetPageIndex === null) return;
    const file = fileList[0];
    const targetPage = editorState.pages[editorState.targetPageIndex];
    if (!targetPage) return;

    targetPage.url = URL.createObjectURL(file);
    targetPage.blob = file;
    targetPage.size = file.size;
    targetPage.filename = padFilenameNumbers(file.name, 4);
    targetPage.isModified = true;
    targetPage.sha = null;

    renderEditorPages();
    updateEditorChangesStatus();
  }

  function handleEditorAppendFiles(fileList) {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList).sort((a, b) => naturalCompare(a.name, b.name));
    const usedNames = new Set(editorState.pages.map(p => (p.filename || '').toLowerCase()));
    files.forEach(file => {
      editorState.pages.push({
        id: 'p_app_' + Math.random().toString(36).substr(2, 6),
        index: editorState.pages.length + 1,
        filename: makeUniquePaddedFilename(file.name, usedNames),
        url: URL.createObjectURL(file),
        blob: file,
        size: file.size,
        sha: null,
        isModified: true
      });
    });

    renderEditorPages();
    updateEditorChangesStatus();
  }

  function updateEditorChangesStatus() {
    const modified = editorState.pages.filter(p => p.isModified).length;
    const initialCount = editorState.read?.pages?.length || 0;
    const isCountChanged = editorState.pages.length !== initialCount;

    let msg = [];
    if (modified > 0) msg.push(`${modified} page(s) modified/added`);
    if (isCountChanged) msg.push(`total pages: ${editorState.pages.length} (was ${initialCount})`);

    if (msg.length > 0) {
      el.editorChangesStatus.textContent = msg.join(' • ') + ' (unsaved)';
      el.btnSaveReadEditor.disabled = false;
    } else {
      el.editorChangesStatus.textContent = 'No modifications yet';
      el.btnSaveReadEditor.disabled = false;
    }
  }

  async function handleEditorResumeMissing(fileList) {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList).sort((a, b) => naturalCompare(a.name, b.name));

    showLoading(true, 'Scanning for missing pages...', 15, 'Comparing against existing pages');
    const candidatePages = [];

    try {
      for (const file of files) {
        const ext = file.name.split('.').pop().toLowerCase();
        if (['zip', 'cbz'].includes(ext)) {
          const zip = new JSZip();
          const loadedZip = await zip.loadAsync(file);
          const entries = [];

          loadedZip.forEach((relPath, entry) => {
            const cleanPath = relPath.replace(/\\/g, '/');
            const basename = cleanPath.split('/').pop().trim();
            if (entry.dir ||
                cleanPath.includes('__MACOSX') ||
                basename.startsWith('.') ||
                basename.startsWith('._') ||
                basename.toLowerCase() === 'thumbs.db' ||
                basename.toLowerCase() === 'desktop.ini') {
              return;
            }
            const entryExt = basename.split('.').pop().toLowerCase();
            if (IMAGE_EXTS.has(entryExt)) {
              entries.push({ entry, basename, cleanPath });
            }
          });

          entries.sort((a, b) => naturalCompare(a.cleanPath, b.cleanPath));

          for (let i = 0; i < entries.length; i++) {
            const { entry, basename } = entries[i];
            const pct = Math.round(((i + 1) / entries.length) * 65) + 15;
            updateLoading(`Checking ${i + 1} of ${entries.length}...`, pct, basename);
            const mime = getMimeType(basename);
            const buffer = await entry.async('arraybuffer');
            if (buffer && buffer.byteLength > 10) {
              const blob = new Blob([buffer], { type: mime });
              candidatePages.push({ filename: basename, blob, size: blob.size });
            }
            if (i % 5 === 0) await sleep(5);
          }
        } else if (IMAGE_EXTS.has(ext)) {
          candidatePages.push({ filename: file.name, blob: file, size: file.size });
        }
      }

      // Match by exact filename OR canonical unpadded key (matches both legacy "20.jpg" and padded "0020.jpg")
      const existingByExact = new Map();
      const existingByKey = new Map();
      const usedNames = new Set();
      editorState.pages.forEach((p, idx) => {
        existingByExact.set(p.filename.toLowerCase(), { p, idx });
        existingByKey.set(normalizeFilenameKey(p.filename), { p, idx });
        usedNames.add(p.filename.toLowerCase());
      });

      let addedCount = 0;
      let filledCount = 0;
      candidatePages.forEach(cand => {
        const paddedName = padFilenameNumbers(cand.filename, 4);
        const existing =
          existingByExact.get(cand.filename.toLowerCase()) ||
          existingByExact.get(paddedName.toLowerCase()) ||
          existingByKey.get(normalizeFilenameKey(cand.filename));

        if (existing) {
          if (!existing.p.sha) {
            existing.p.blob = cand.blob;
            existing.p.url = URL.createObjectURL(cand.blob);
            existing.p.size = cand.size;
            existing.p.isModified = true;
            filledCount++;
          }
        } else {
          const storageName = makeUniquePaddedFilename(cand.filename, usedNames);
          editorState.pages.push({
            id: 'p_res_' + Math.random().toString(36).substr(2, 6),
            index: editorState.pages.length + 1,
            filename: storageName,
            url: URL.createObjectURL(cand.blob),
            blob: cand.blob,
            size: cand.size,
            sha: null,
            isModified: true
          });
          addedCount++;
        }
      });

      // Re-sort combined pages naturally so missing pages land in their proper order
      editorState.pages.sort((a, b) => naturalCompare(a.filename, b.filename));

      showLoading(false);
      renderEditorPages();
      updateEditorChangesStatus();

      const totalMissing = addedCount + filledCount;
      if (totalMissing === 0) {
        alert('All pages from the selected files are already present on GitHub!');
      } else {
        alert(`Found ${totalMissing} missing page(s). Click "Save Changes" to upload only the missing pages.`);
      }
    } catch (err) {
      showLoading(false);
      alert('Could not scan files for missing pages: ' + getErrorMessage(err));
    }
  }

  async function handleEditorZipUpload(fileList) {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList).sort((a, b) => naturalCompare(a.name, b.name));

    showLoading(true, 'Processing replacement archive/images...', 20, 'Reading files');

    try {
      for (const file of files) {
        const ext = file.name.split('.').pop().toLowerCase();
        if (['zip', 'cbz'].includes(ext)) {
          const zip = new JSZip();
          const loadedZip = await zip.loadAsync(file);
          const entries = [];

          loadedZip.forEach((relPath, entry) => {
            const cleanPath = relPath.replace(/\\/g, '/');
            const basename = cleanPath.split('/').pop().trim();
            if (entry.dir || 
                cleanPath.includes('__MACOSX') || 
                basename.startsWith('.') || 
                basename.startsWith('._') ||
                basename.toLowerCase() === 'thumbs.db' ||
                basename.toLowerCase() === 'desktop.ini') {
              return;
            }
            const entryExt = basename.split('.').pop().toLowerCase();
            if (IMAGE_EXTS.has(entryExt)) {
              entries.push({ entry, basename, cleanPath });
            }
          });

          entries.sort((a, b) => naturalCompare(a.cleanPath, b.cleanPath));

          for (let i = 0; i < entries.length; i++) {
            const { entry, basename } = entries[i];
            const pct = Math.round(((i + 1) / entries.length) * 70) + 20;
            updateLoading(`Unpacking replacement ${i + 1} of ${entries.length}...`, pct, basename);

            try {
              const mime = getMimeType(basename);
              const buffer = await entry.async('arraybuffer');
              if (buffer && buffer.byteLength > 10) {
                const blob = new Blob([buffer], { type: mime });
                editorState.replacementTray.push({
                  id: 'tray_' + Math.random().toString(36).substr(2, 6),
                  filename: padFilenameNumbers(basename, 4),
                  url: URL.createObjectURL(blob),
                  blob: blob,
                  size: blob.size,
                  mime: mime
                });
              }
            } catch (entryErr) {
              console.warn('Skipping entry:', basename, entryErr);
            }

            if (i % 4 === 0) await sleep(5);
          }
        } else if (IMAGE_EXTS.has(ext)) {
          const mime = file.type || getMimeType(file.name);
          editorState.replacementTray.push({
            id: 'tray_' + Math.random().toString(36).substr(2, 6),
            filename: padFilenameNumbers(file.name, 4),
            url: URL.createObjectURL(file),
            blob: file,
            size: file.size,
            mime: mime
          });
        }
      }

      editorState.replacementTray.sort((a, b) => naturalCompare(a.filename, b.filename));
      showLoading(false);
      renderReplacementTray();
    } catch (err) {
      showLoading(false);
      alert('Could not unpack replacement files: ' + getErrorMessage(err));
    }
  }

  async function saveReadEditorChanges() {
    const targetRead = editorState.read;
    if (!targetRead) return;

    const hasGitHub = state.ghConnected && targetRead.isGitHub;
    let remainingFailed = [];

    if (hasGitHub) {
      state.isUploading = true;
      state.ghAdaptiveDelayMs = 260;
      showLoading(true, `Saving changes to GitHub for "${targetRead.title}"...`, 10, 'Uploading modified pages...');
      const cleanPath = (state.ghConfig.path || 'reads').replace(/^\/|\/$/g, '');
      const repo = state.ghConfig.repo.trim();
      const branch = state.ghConfig.branch.trim() || 'main';
      const BATCH_SIZE = 35;

      try {
        // 1. Upload newly added or modified page blobs in checkpointed batches of 35
        const pagesToUpload = editorState.pages.filter(p => p.blob && (!p.sha || p.isModified));
        const previousPages = targetRead.pages || [];

        if (pagesToUpload.length > 0) {
          const batches = [];
          for (let i = 0; i < pagesToUpload.length; i += BATCH_SIZE) {
            batches.push(pagesToUpload.slice(i, i + BATCH_SIZE));
          }

          let uploadedSoFar = 0;
          for (let b = 0; b < batches.length; b++) {
            const batch = batches[b];
            const batchLabel = batches.length > 1 ? `Batch ${b + 1}/${batches.length} • ` : '';

            const pass1 = await uploadBlobsConcurrently(
              batch,
              repo,
              2,
              (curr, batchTotal, fn) => {
                const pct = Math.round(((uploadedSoFar + curr) / pagesToUpload.length) * 65) + 10;
                updateLoading(`${batchLabel}Uploading pages: ${uploadedSoFar + curr} of ${pagesToUpload.length}...`, pct, fn);
              }
            );

            let batchFailed = pass1.failedPages || [];
            if (batchFailed.length > 0) {
              updateLoading(`${batchLabel}2nd-pass retry for ${batchFailed.length} failed page(s)...`, null, 'Recovering...');
              await sleep(2500);
              const pass2 = await uploadBlobsConcurrently(
                batchFailed,
                repo,
                1,
                (curr, total, fn) => {
                  updateLoading(`${batchLabel}2nd-pass retry: ${curr} of ${total}...`, null, fn);
                }
              );
              batchFailed = pass2.failedPages || [];
            }

            remainingFailed = remainingFailed.concat(batchFailed);
            uploadedSoFar += batch.filter(p => p.sha).length;

            // Checkpoint intermediate batch if there are multiple batches
            if (batches.length > 1 && b < batches.length - 1) {
              const batchItems = batch.filter(p => p.sha).map(p => ({
                path: `${cleanPath}/${targetRead.id}/${p.filename}`,
                mode: '100644',
                type: 'blob',
                sha: p.sha
              }));
              if (batchItems.length > 0) {
                updateLoading(`${batchLabel}Saving checkpoint to GitHub...`, null, 'Committing batch');
                await commitTreeToBranch(repo, branch, batchItems, `Update ${targetRead.title} (batch ${b + 1}/${batches.length})`);
                batch.filter(p => p.sha).forEach(p => { p.blob = null; });
                await sleep(1500);
              }
            }
          }
        }

        // 2. Prepare updated manifest & library_index blobs
        updateLoading('Creating manifest & index blobs...', 82, 'manifest.json');
        targetRead.updatedAt = Date.now();
        const manifest = {
          title: targetRead.title,
          createdAt: targetRead.createdAt || targetRead.updatedAt,
          updatedAt: targetRead.updatedAt,
          playlists: Array.isArray(targetRead.playlists) ? targetRead.playlists : [],
          pages: editorState.pages.map((p, idx) => ({ filename: p.filename, order: idx + 1 }))
        };
        const manifestBlob = await ghRequest(`/repos/${repo}/git/blobs`, {
          method: 'POST',
          body: JSON.stringify({ content: utf8ToBase64(JSON.stringify(manifest, null, 2)), encoding: 'base64' })
        });

        // Apply updated pages before building library_index.json
        targetRead.pages = editorState.pages.map((p, idx) => ({
          index: idx + 1,
          filename: p.filename,
          url: p.url,
          blob: p.sha ? null : (p.blob || null),
          size: p.size || 0,
          sha: p.sha || null
        }));
        targetRead.pageCount = targetRead.pages.length;
        targetRead.hasMissingPages = remainingFailed.length > 0;

        const { orderBlob, indexBlob } = await createLibraryMetadataBlobs(repo);

        // 3. Build Git Tree items
        const treeItems = [];
        editorState.pages.forEach(p => {
          if (p.sha) {
            treeItems.push({
              path: `${cleanPath}/${targetRead.id}/${p.filename}`,
              mode: '100644',
              type: 'blob',
              sha: p.sha
            });
          }
        });
        const activeFilenames = new Set(editorState.pages.map(p => p.filename));
        previousPages.forEach(origP => {
          if (!activeFilenames.has(origP.filename)) {
            treeItems.push({
              path: `${cleanPath}/${targetRead.id}/${origP.filename}`,
              mode: '100644',
              type: 'blob',
              sha: null
            });
          }
        });
        treeItems.push(
          { path: `${cleanPath}/${targetRead.id}/manifest.json`, mode: '100644', type: 'blob', sha: manifestBlob.sha },
          { path: `${cleanPath}/library_order.json`, mode: '100644', type: 'blob', sha: orderBlob.sha },
          { path: `${cleanPath}/library_index.json`, mode: '100644', type: 'blob', sha: indexBlob.sha }
        );

        // 4. Commit atomically with conflict retry
        updateLoading('Committing updates to GitHub...', 92, `${treeItems.length} entries`);
        await commitTreeToBranch(repo, branch, treeItems, `Update ${targetRead.title} (${editorState.pages.length} pages)`);
        setSyncStatusText('✓ Saved to GitHub', 'synced');
      } catch (ghErr) {
        showLoading(false);
        alert('Encountered issue while saving to GitHub: ' + getErrorMessage(ghErr));
        return;
      } finally {
        state.isUploading = false;
      }
    } else {
      targetRead.pages = editorState.pages.map((p, idx) => ({
        index: idx + 1,
        filename: p.filename,
        url: p.url,
        blob: p.blob || null,
        size: p.size || 0,
        sha: p.sha || null
      }));
      targetRead.pageCount = targetRead.pages.length;
    }

    saveLibraryToCache();
    showLoading(false);
    closeModal(el.modalReadEditor);

    if (state.activeReadIndex === editorState.readIndex) {
      state.currentRead = targetRead;
      renderActiveRead();
      updateNavUI();
    }

    updateLibraryUI();
    if (remainingFailed.length > 0) {
      alert(`Saved with ${remainingFailed.length} failed page(s). Use "Resume Missing Pages" to retry only the remaining pages.`);
    } else {
      alert(`Changes saved successfully for "${targetRead.title}" (${targetRead.pages.length} pages).`);
    }
  }

  // --- EVENT LISTENERS ---
  function setupEventListeners() {
    // Home Section Switcher (Reads | Videos) & Back-to-Home
    if (el.btnTabReads) el.btnTabReads.addEventListener('click', () => showHomeView('reads'));
    if (el.btnTabVideos) el.btnTabVideos.addEventListener('click', () => showHomeView('videos'));
    if (el.btnGoHome) el.btnGoHome.addEventListener('click', () => showHomeView(state.activeSection));
    if (el.btnHomeUploadIcon) {
      el.btnHomeUploadIcon.addEventListener('click', () => {
        if (state.activeSection === 'videos' && window.VideoApp) {
          window.VideoApp.openAddModal();
        } else {
          el.masterFileInput.click();
        }
      });
    }

    // Home Browse Toolbar Controls (shared across Reads & Videos sections)
    if (el.homeSearchInput) {
      el.homeSearchInput.addEventListener('input', (e) => {
        const val = e.target.value || '';
        if (state.activeSection === 'videos' && window.VideoApp) {
          window.VideoApp.setSearch(val);
        } else {
          state.librarySearch = val;
          if (el.inputLibrarySearch) el.inputLibrarySearch.value = val;
          updateLibraryUI();
        }
      });
    }
    if (el.btnHomeCollection) {
      el.btnHomeCollection.addEventListener('click', () => {
        if (state.activeSection === 'videos' && window.VideoApp) {
          window.VideoApp.openCollectionsPopup();
        } else {
          openPlaylistsPopup();
        }
      });
    }
    if (el.homeSortSelect) {
      el.homeSortSelect.addEventListener('change', (e) => {
        const mode = e.target.value;
        if (state.activeSection === 'videos' && window.VideoApp) {
          window.VideoApp.applySortPreset(mode);
        } else {
          applySortPreset(mode);
        }
      });
    }
    if (el.btnHomeRandom) {
      el.btnHomeRandom.addEventListener('click', () => {
        if (state.activeSection === 'videos' && window.VideoApp) {
          window.VideoApp.playRandomVideo();
        } else {
          loadRandomRead();
        }
      });
    }
    if (el.btnHomeSync) {
      el.btnHomeSync.addEventListener('click', () => {
        if (state.activeSection === 'videos' && window.VideoApp) {
          window.VideoApp.syncFromGitHub({ silent: false });
        } else {
          syncReadsFromGitHub({ silent: false });
        }
      });
    }
    if (el.btnHomeManage) {
      el.btnHomeManage.addEventListener('click', () => {
        if (state.activeSection === 'videos' && window.VideoApp) {
          window.VideoApp.openManagerModal();
        } else {
          renderPlaylistTabs();
          updateSortPresetUI();
          updateLibraryUI();
          openModal(el.modalLibrary);
        }
      });
    }
    if (el.btnHomeUpload) {
      el.btnHomeUpload.addEventListener('click', () => {
        if (state.activeSection === 'videos' && window.VideoApp) {
          window.VideoApp.openAddModal();
        } else {
          el.masterFileInput.click();
        }
      });
    }

    // File inputs
    el.btnPickFiles.addEventListener('click', () => {
      if (state.activeSection === 'videos' && window.VideoApp) {
        window.VideoApp.openAddModal();
      } else {
        el.masterFileInput.click();
      }
    });
    el.masterFileInput.addEventListener('change', (e) => {
      handleFilesSelected(e.target.files);
      el.masterFileInput.value = '';
    });

    el.btnSampleRead.addEventListener('click', loadSampleRead);

    // Read / Video navigation in Top Bar (respects active section & collection)
    el.btnPrevRead.addEventListener('click', () => {
      if (state.activeView === 'video-player' && window.VideoApp) window.VideoApp.playPrevVideo();
      else loadPrevRead();
    });
    el.btnNextRead.addEventListener('click', () => {
      if (state.activeView === 'video-player' && window.VideoApp) window.VideoApp.playNextVideo();
      else loadNextRead();
    });
    el.btnFooterPrev.addEventListener('click', loadPrevRead);
    el.btnFooterNext.addEventListener('click', loadNextRead);
    el.btnFooterTop.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
    if (el.btnFooterRandom) el.btnFooterRandom.addEventListener('click', loadRandomRead);
    if (el.btnFooterEdit) {
      el.btnFooterEdit.addEventListener('click', () => {
        if (state.activeReadIndex >= 0) openReadEditor(state.activeReadIndex);
      });
    }
    if (el.btnFooterDelete) {
      el.btnFooterDelete.addEventListener('click', () => deleteRead(state.activeReadIndex));
    }

    // Read Mode, Horizontal/Vertical Orientation & True Fullscreen controls (top bar icon buttons)
    if (el.btnReadMode) el.btnReadMode.addEventListener('click', toggleReadMode);
    if (el.btnRotateScreen) el.btnRotateScreen.addEventListener('click', toggleScreenOrientation);
    if (el.btnExitForcedLandscape) el.btnExitForcedLandscape.addEventListener('click', exitForcedLandscape);
    if (el.btnFullscreen) el.btnFullscreen.addEventListener('click', toggleFullscreenRead);

    // Fullscreen HUD actions
    if (el.btnFsRotate) el.btnFsRotate.addEventListener('click', toggleScreenOrientation);
    if (el.btnFsMode) {
      el.btnFsMode.addEventListener('click', () => {
        toggleReadMode();
        setFullscreenHud(false);
      });
    }
    if (el.btnFsRandom) {
      el.btnFsRandom.addEventListener('click', () => {
        if (state.activeView === 'video-player' && window.VideoApp) window.VideoApp.playRandomVideo();
        else loadRandomRead();
      });
    }
    if (el.btnFsLibrary) {
      el.btnFsLibrary.addEventListener('click', () => {
        setFullscreenHud(false);
        if (state.activeView === 'video-player' && window.VideoApp) {
          window.VideoApp.openManagerModal();
        } else {
          renderPlaylistTabs();
          updateSortPresetUI();
          updateLibraryUI();
          openModal(el.modalLibrary);
        }
      });
    }
    if (el.btnFsExit) el.btnFsExit.addEventListener('click', () => exitFullscreenRead());

    // Page Mode End-of-Read card buttons
    if (el.btnPageEndBack) {
      el.btnPageEndBack.addEventListener('click', (e) => {
        e.stopPropagation();
        state.pageEndVisible = false;
        el.pageEndCard.classList.add('hidden');
      });
    }
    if (el.btnPageEndPrev) {
      el.btnPageEndPrev.addEventListener('click', (e) => {
        e.stopPropagation();
        loadPrevRead();
      });
    }
    if (el.btnPageEndRandom) {
      el.btnPageEndRandom.addEventListener('click', (e) => {
        e.stopPropagation();
        loadRandomRead();
      });
    }
    if (el.btnPageEndNext) {
      el.btnPageEndNext.addEventListener('click', (e) => {
        e.stopPropagation();
        loadNextRead();
      });
    }

    // Library, Collections Popups, Search & Sort Presets
    el.btnOpenShelf.addEventListener('click', () => {
      if (state.activeView === 'video-player' && window.VideoApp) {
        window.VideoApp.openManagerModal();
        return;
      }
      renderPlaylistTabs();
      updateSortPresetUI();
      updateLibraryUI();
      openModal(el.modalLibrary);
    });
    el.btnLibrarySync.addEventListener('click', () => syncReadsFromGitHub({ silent: false }));
    if (el.btnOpenCollections) {
      el.btnOpenCollections.addEventListener('click', openPlaylistsPopup);
    }
    if (el.btnLibraryRandom) {
      el.btnLibraryRandom.addEventListener('click', loadRandomRead);
    }
    if (el.btnNewPlaylist) {
      el.btnNewPlaylist.addEventListener('click', createPlaylist);
    }
    if (el.btnPopupNewPlaylist) {
      el.btnPopupNewPlaylist.addEventListener('click', () => {
        if (state.playlistModalContext === 'videos' && window.VideoApp) {
          window.VideoApp.createPlaylist();
        } else {
          createPlaylist();
        }
      });
    }
    if (el.btnAssignNewPlaylist) {
      el.btnAssignNewPlaylist.addEventListener('click', () => {
        if (state.playlistModalContext === 'videos' && window.VideoApp) {
          window.VideoApp.createAndAssignPlaylist();
        } else {
          const newId = createPlaylist();
          if (newId && state.assignModalReadId) {
            toggleReadPlaylist(state.assignModalReadId, newId);
          }
        }
      });
    }
    if (el.inputLibrarySearch) {
      el.inputLibrarySearch.addEventListener('input', (e) => {
        state.librarySearch = e.target.value || '';
        if (state.activeSection === 'reads' && el.homeSearchInput) {
          el.homeSearchInput.value = state.librarySearch;
        }
        updateLibraryUI();
      });
    }
    if (el.librarySyncStatus) {
      el.librarySyncStatus.addEventListener('click', () => {
        if (el.librarySyncStatus.classList.contains('is-error')) {
          saveLibraryOrder();
        }
      });
    }
    document.querySelectorAll('#modal-library .sort-preset-btn').forEach(btn => {
      btn.addEventListener('click', () => applySortPreset(btn.dataset.sort));
    });

    // Settings
    el.btnGithubStatus.addEventListener('click', () => {
      closeMobileDropdown();
      openModal(el.modalSettings);
    });
    el.btnSetupGithubQuick.addEventListener('click', () => openModal(el.modalSettings));

    el.btnSaveGithub.addEventListener('click', () => {
      state.ghConfig.repo = el.inputGhRepo.value.trim();
      state.ghConfig.token = el.inputGhToken.value.trim();
      state.ghConfig.branch = el.inputGhBranch.value.trim() || 'main';
      state.ghConfig.path = el.inputGhPath.value.trim() || 'reads';
      closeModal(el.modalSettings);
      connectGitHub();
    });

    el.btnDisconnectGithub.addEventListener('click', () => {
      localStorage.removeItem('sr_gh_repo');
      localStorage.removeItem('sr_gh_token');
      state.ghConfig.repo = '';
      state.ghConfig.token = '';
      state.ghConnected = false;
      updateGitHubStatusUI(false);
      closeModal(el.modalSettings);
    });

    // Strip width dropdown (inside expand menu)
    el.selectWidth.addEventListener('change', (e) => {
      applyWidth(e.target.value);
      closeMobileDropdown();
    });

    // Manual Width Slider
    el.inputCustomWidth.addEventListener('input', (e) => {
      const px = e.target.value;
      el.customWidthVal.textContent = `${px}px`;
      el.stripOuter.style.maxWidth = `${px}px`;
      localStorage.setItem('sr_strip_width', px);
    });
    el.btnFitScreenQuick.addEventListener('click', () => {
      applyWidth('fit-screen');
    });
    el.btnCloseSlider.addEventListener('click', () => {
      el.widthSliderBar.classList.add('hidden');
    });

    // Hide / Reveal Menu Bar
    el.btnToggleMenu.addEventListener('click', () => toggleMenuBar());
    el.btnRevealMenu.addEventListener('click', () => toggleMenuBar(false));

    // Expand Menu (Popup Modal on Phone, Dropdown on Desktop)
    el.btnMoreMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleMobileDropdown();
    });
    if (el.btnCloseExpandMenu) {
      el.btnCloseExpandMenu.addEventListener('click', closeMobileDropdown);
    }
    if (el.btnMenuHomeReads) {
      el.btnMenuHomeReads.addEventListener('click', () => {
        closeMobileDropdown();
        showHomeView('reads');
      });
    }
    if (el.btnMenuHomeVideos) {
      el.btnMenuHomeVideos.addEventListener('click', () => {
        closeMobileDropdown();
        showHomeView('videos');
      });
    }
    if (el.btnMenuLibrary) {
      el.btnMenuLibrary.addEventListener('click', () => {
        closeMobileDropdown();
        if (state.activeSection === 'videos' && window.VideoApp) {
          window.VideoApp.openManagerModal();
        } else {
          renderPlaylistTabs();
          updateSortPresetUI();
          updateLibraryUI();
          openModal(el.modalLibrary);
        }
      });
    }
    if (el.btnMobileRandom) {
      el.btnMobileRandom.addEventListener('click', () => {
        closeMobileDropdown();
        if (state.activeSection === 'videos' && window.VideoApp) {
          window.VideoApp.playRandomVideo();
        } else {
          loadRandomRead();
        }
      });
    }
    if (el.btnMobileCollections) {
      el.btnMobileCollections.addEventListener('click', () => {
        closeMobileDropdown();
        if (state.activeSection === 'videos' && window.VideoApp) {
          window.VideoApp.openCollectionsPopup();
        } else {
          openPlaylistsPopup();
        }
      });
    }
    if (el.btnMobileEdit) {
      el.btnMobileEdit.addEventListener('click', () => {
        closeMobileDropdown();
        toggleEditMode();
      });
    }
    if (el.btnMobileSlider) {
      el.btnMobileSlider.addEventListener('click', () => {
        closeMobileDropdown();
        applyWidth('custom');
      });
    }
    if (el.btnMobileSettings) {
      el.btnMobileSettings.addEventListener('click', () => {
        closeMobileDropdown();
        openModal(el.modalSettings);
      });
    }
    if (el.btnMobileUpload) {
      el.btnMobileUpload.addEventListener('click', () => {
        closeMobileDropdown();
        el.masterFileInput.click();
      });
    }
    if (el.btnMenuAddVideo) {
      el.btnMenuAddVideo.addEventListener('click', () => {
        closeMobileDropdown();
        if (window.VideoApp) window.VideoApp.openAddModal();
      });
    }

    // Close expand menu when clicking phone modal backdrop or outside desktop panel
    document.addEventListener('click', (e) => {
      if (!e.target.closest('#expand-menu-panel') && !e.target.closest('#btn-more-menu')) {
        closeMobileDropdown();
      }
    });

    // Edit Order
    if (el.btnSortPagesNatural) {
      el.btnSortPagesNatural.addEventListener('click', () => {
        state.stagedPages.sort((a, b) => naturalCompare(a.filename, b.filename));
        state.hasUnsavedChanges = true;
        renderEditCards();
      });
    }
    el.btnSaveOrder.addEventListener('click', saveOrder);
    el.btnResetOrder.addEventListener('click', () => {
      state.stagedPages = state.currentRead.pages.map(p => ({ ...p }));
      state.hasUnsavedChanges = false;
      renderEditCards();
    });
    el.btnExitEdit.addEventListener('click', exitEditMode);

    // Read Editor Controls
    if (el.btnEditorSortNatural) {
      el.btnEditorSortNatural.addEventListener('click', () => {
        editorState.pages.sort((a, b) => naturalCompare(a.filename, b.filename));
        renderEditorPages();
        updateEditorChangesStatus();
      });
    }
    if (el.btnEditorUploadZip) {
      el.btnEditorUploadZip.addEventListener('click', () => el.inputEditorZip.click());
    }
    if (el.inputEditorZip) {
      el.inputEditorZip.addEventListener('change', (e) => {
        handleEditorZipUpload(e.target.files);
        el.inputEditorZip.value = '';
      });
    }
    if (el.btnEditorResumeMissing && el.inputEditorResumeZip) {
      el.btnEditorResumeMissing.addEventListener('click', () => el.inputEditorResumeZip.click());
      el.inputEditorResumeZip.addEventListener('change', (e) => {
        handleEditorResumeMissing(e.target.files);
        el.inputEditorResumeZip.value = '';
      });
    }
    if (el.btnEditorAppendPage) {
      el.btnEditorAppendPage.addEventListener('click', () => el.inputSinglePageAppend.click());
    }
    if (el.inputSinglePageAppend) {
      el.inputSinglePageAppend.addEventListener('change', (e) => {
        handleEditorAppendFiles(e.target.files);
        el.inputSinglePageAppend.value = '';
      });
    }
    if (el.inputSinglePageReplace) {
      el.inputSinglePageReplace.addEventListener('change', (e) => {
        handleEditorReplaceFile(e.target.files);
        el.inputSinglePageReplace.value = '';
      });
    }
    if (el.btnSaveReadEditor) {
      el.btnSaveReadEditor.addEventListener('click', saveReadEditorChanges);
    }
    if (el.btnTrayAppendAll) {
      el.btnTrayAppendAll.addEventListener('click', appendAllTrayItems);
    }

    // Modal close buttons
    document.querySelectorAll('[data-close]').forEach(btn => {
      btn.addEventListener('click', () => {
        const modal = document.getElementById(btn.dataset.close);
        if (modal) closeModal(modal);
      });
    });

    // Backdrop click to dismiss collection popups cleanly
    [el.modalPlaylists, el.modalAssignPlaylists].forEach(modal => {
      if (!modal) return;
      modal.addEventListener('click', (e) => {
        if (e.target === modal) closeModal(modal);
      });
    });

    // Global keyboard shortcuts
    window.addEventListener('keydown', (e) => {
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
      if (e.key === '[') {
        if (state.activeView === 'video-player' && window.VideoApp) window.VideoApp.playPrevVideo();
        else if (state.activeView === 'reader') loadPrevRead();
      }
      if (e.key === ']') {
        if (state.activeView === 'video-player' && window.VideoApp) window.VideoApp.playNextVideo();
        else if (state.activeView === 'reader') loadNextRead();
      }
      if ((e.key === 'h' || e.key === 'H') && (state.activeView === 'reader' || state.activeView === 'video-player')) {
        toggleMenuBar();
      }
      if ((e.key === 'f' || e.key === 'F') && (state.activeView === 'reader' || state.activeView === 'video-player')) {
        toggleFullscreenRead();
      }
      if ((e.key === 'o' || e.key === 'O') && (state.activeView === 'reader' || state.activeView === 'video-player')) {
        toggleScreenOrientation();
      }
      if ((e.key === 'm' || e.key === 'M') && state.activeView === 'reader') {
        toggleReadMode();
      }
      if (e.key === 'r' || e.key === 'R') {
        if (state.activeSection === 'videos' && window.VideoApp) window.VideoApp.playRandomVideo();
        else loadRandomRead();
      }
      if (state.activeView === 'reader' && state.readMode === 'page' && state.currentRead && !state.isEditing) {
        if (e.key === 'ArrowRight' || e.key === ' ') {
          e.preventDefault();
          stepPage(1);
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          stepPage(-1);
        }
      }
      if (e.key === 'Escape') {
        if (document.body.classList.contains('force-landscape-view')) {
          exitForcedLandscape();
          return;
        }
        if (state.isFullscreen) {
          exitFullscreenRead();
          return;
        }
        const openModals = document.querySelectorAll('.modal-backdrop:not(.hidden)');
        if (openModals.length > 0) {
          openModals.forEach(m => closeModal(m));
          return;
        }
        closeMobileDropdown();
        el.widthSliderBar.classList.add('hidden');
        if (state.isEditing) {
          exitEditMode();
          return;
        }
        if (state.activeView === 'reader' || state.activeView === 'video-player') {
          showHomeView(state.activeSection);
        }
      }
    });
  }

  // --- DROP ZONE ---
  function setupDropZone() {
    const zone = el.dropZone;
    const card = zone ? zone.querySelector('.drop-card') : null;

    ['dragenter', 'dragover'].forEach(name => {
      window.addEventListener(name, (e) => {
        e.preventDefault();
        if (card) card.classList.add('drag-over');
      });
    });

    ['dragleave', 'drop'].forEach(name => {
      window.addEventListener(name, (e) => {
        e.preventDefault();
        if (card) card.classList.remove('drag-over');
      });
    });

    window.addEventListener('drop', (e) => {
      const files = e.dataTransfer.files;
      if (!files || files.length === 0) return;
      const first = files[0];
      const isVideoDrop = first && (
        (first.type && first.type.startsWith('video/')) ||
        /\.(mp4|webm|mov|m4v|mkv|ogv)$/i.test(first.name || '')
      );
      if (isVideoDrop && window.VideoApp) {
        window.VideoApp.handleDroppedVideoFile(first);
      } else {
        handleFilesSelected(files);
      }
    });
  }

  function openModal(modal) { if (modal) modal.classList.remove('hidden'); }
  function closeModal(modal) { if (modal) modal.classList.add('hidden'); }

  function showLoading(show, title = '', percent = 0, sub = '') {
    if (show) {
      el.loadingText.textContent = title;
      if (percent !== null && percent !== undefined) {
        el.progressBar.style.width = `${percent}%`;
      }
      el.loadingSub.textContent = sub;
      el.loadingOverlay.classList.remove('hidden');
    } else {
      el.loadingOverlay.classList.add('hidden');
    }
  }

  function updateLoading(title, percent, sub) {
    if (title !== null && title !== undefined) el.loadingText.textContent = title;
    if (percent !== null && percent !== undefined) {
      el.progressBar.style.width = `${percent}%`;
    }
    if (sub !== null && sub !== undefined) el.loadingSub.textContent = sub;
  }

  // --- SHARED BRIDGE FOR VIDEOS MODULE (videos.js) ---
  window.__stripBridge = {
    getState: () => state,
    getEl: () => el,
    ghRequest,
    ghPath,
    utf8ToBase64,
    naturalCompare,
    getErrorMessage,
    openModal,
    closeModal,
    showLoading,
    updateLoading,
    showHomeView,
    updateTopBarForView,
    enterFullscreenRead,
    exitFullscreenRead,
    toggleScreenOrientation,
    exitForcedLandscape,
    setPlaylistModalContext: (ctx) => { state.playlistModalContext = ctx; }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

})();
