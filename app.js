(function () {
  "use strict";

  const STORAGE_KEY = "audiobook_timeline_state_v2";
  const LEGACY_V1_KEY = "livro_timeline_state_v1";
  const BATCH_SIZE = 35;
  const PLAYBACK_RATES = [1, 1.25, 1.5, 2, 0.75];

  // =========================================================
  // Utilitários de texto, hash, tempo e busca tolerante
  // =========================================================

  function normalizeForHash(text) {
    return String(text || "")
      .replace(/\u00a0/g, " ")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();
  }

  function stripAccents(str) {
    return String(str || "")
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "");
  }

  function fnv1a32(str) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(36);
  }

  function tokenize(str) {
    return stripAccents(str.toLowerCase())
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .split(/\s+/)
      .filter(Boolean);
  }

  function textSimilarity(a, b) {
    if (!a || !b) return 0;
    const normA = stripAccents(a.replace(/\u00a0/g, " ").toLowerCase().trim());
    const normB = stripAccents(b.replace(/\u00a0/g, " ").toLowerCase().trim());
    if (normA === normB) return 1;

    const wordsA = new Set(tokenize(normA));
    const wordsB = new Set(tokenize(normB));
    if (wordsA.size === 0 || wordsB.size === 0) return 0;

    let intersection = 0;
    for (const w of wordsA) {
      if (wordsB.has(w)) intersection++;
    }
    const wordScore = (2 * intersection) / (wordsA.size + wordsB.size);

    const bigrams = (s) => {
      const set = new Set();
      for (let i = 0; i < s.length - 1; i++) {
        set.add(s.slice(i, i + 2));
      }
      return set;
    };
    const bgA = bigrams(normA);
    const bgB = bigrams(normB);
    let bgInter = 0;
    for (const bg of bgA) {
      if (bgB.has(bg)) bgInter++;
    }
    const bgScore = bgA.size + bgB.size > 0 ? (2 * bgInter) / (bgA.size + bgB.size) : 0;

    return wordScore * 0.6 + bgScore * 0.4;
  }

  function formatDateTime(isoString) {
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleString("pt-BR", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function formatAudioTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
    const totalSec = Math.floor(seconds);
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const mm = String(mins).padStart(2, "0");
    const ss = String(secs).padStart(2, "0");
    return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  /**
   * Normaliza texto para busca ignorando acentos, maiúsculas, espaços extras (\u00a0)
   * e marcadores de formatação (_itálico_, **negrito**, ==destaque==, 🟡).
   * Retorna o texto normalizado e os índices originais correspondentes para destaque fiel.
   */
  function buildSearchableIndex(text) {
    const normChars = [];
    const origIndices = [];
    let lastWasSpace = true;

    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === "_" || ch === "*" || ch === "=" || ch === "\uD83D" || ch === "\uDFE1") {
        continue;
      }
      if (ch === "\u00a0" || /\s/.test(ch)) {
        if (!lastWasSpace) {
          normChars.push(" ");
          origIndices.push(i);
          lastWasSpace = true;
        }
        continue;
      }
      const stripped = stripAccents(ch.toLowerCase());
      for (let j = 0; j < stripped.length; j++) {
        normChars.push(stripped[j]);
        origIndices.push(i);
      }
      lastWasSpace = false;
    }

    while (normChars.length > 0 && normChars[normChars.length - 1] === " ") {
      normChars.pop();
      origIndices.pop();
    }

    return { normText: normChars.join(""), origIndices };
  }

  function normalizeQuery(query) {
    return buildSearchableIndex(String(query || "")).normText.trim();
  }

  function matchesSearch(text, query) {
    const normQuery = normalizeQuery(query);
    if (!normQuery) return true;
    return buildSearchableIndex(text).normText.includes(normQuery);
  }

  function highlightTextFragment(text, query) {
    const frag = document.createDocumentFragment();
    const normQuery = normalizeQuery(query);
    if (!normQuery) {
      frag.appendChild(document.createTextNode(text));
      return frag;
    }

    const { normText, origIndices } = buildSearchableIndex(text);
    let cursorOrig = 0;
    let searchFrom = 0;

    while (searchFrom <= normText.length - normQuery.length) {
      const matchPos = normText.indexOf(normQuery, searchFrom);
      if (matchPos === -1) break;

      const startOrig = origIndices[matchPos];
      const endOrig = origIndices[matchPos + normQuery.length - 1] + 1;

      if (startOrig > cursorOrig) {
        frag.appendChild(document.createTextNode(text.slice(cursorOrig, startOrig)));
      }
      const mark = document.createElement("mark");
      mark.className = "search-highlight";
      mark.textContent = text.slice(startOrig, endOrig);
      frag.appendChild(mark);

      cursorOrig = endOrig;
      searchFrom = matchPos + normQuery.length;
    }

    if (cursorOrig < text.length) {
      frag.appendChild(document.createTextNode(text.slice(cursorOrig)));
    }

    return frag;
  }

  // =========================================================
  // Parser e carregamento de capítulos (.txt ou inline)
  // =========================================================

  const chapterCache = new Map();

  function chapterCacheKey(bookId, chapterId) {
    return `${bookId}::${chapterId}`;
  }

  function parseChapterText(rawText, book, chapter) {
    const lines = String(rawText || "").split(/\r?\n/);
    const timelineItems = [];
    const posts = [];
    const seenHashes = new Map();

    let sectionCount = 0;
    let paragraphCount = 0;
    const chapterShort = `Cap. ${chapter.number}`;

    for (const rawLine of lines) {
      const trimmed = rawLine.replace(/\u00a0/g, " ").trim();
      if (!trimmed) continue;

      if (trimmed.startsWith("#")) {
        sectionCount++;
        const title = trimmed.replace(/^#+\s*/, "").trim() || `Seção ${sectionCount}`;
        timelineItems.push({
          type: "chapter",
          id: `sec_${sectionCount}_${fnv1a32(normalizeForHash(title))}`,
          title,
          shortLabel: chapterShort,
        });
        continue;
      }

      let text = rawLine.trim();
      let explicitId = null;
      const idMatch = text.match(/\s*\{#([a-zA-Z0-9_-]+)\}\s*$/);
      if (idMatch) {
        explicitId = idMatch[1];
        text = text.slice(0, idMatch.index).trim();
      }
      if (!text.replace(/\u00a0/g, " ").trim()) continue;

      paragraphCount++;

      let id;
      if (explicitId) {
        id = `id_${explicitId}`;
      } else {
        const baseHash = fnv1a32(normalizeForHash(text));
        const occ = (seenHashes.get(baseHash) || 0) + 1;
        seenHashes.set(baseHash, occ);
        id = occ === 1 ? `p_${baseHash}` : `p_${baseHash}_${occ}`;
      }

      const post = {
        type: "post",
        id,
        bookId: book.id,
        chapterId: chapter.id,
        chapterTitle: chapter.title,
        chapterLabel: chapterShort,
        paragraphNumber: paragraphCount,
        text,
        authorName: book.authorName,
        authorHandle: book.authorHandle,
        authorInitials: book.authorInitials,
      };
      posts.push(post);
      timelineItems.push(post);
    }

    return { timelineItems, posts, error: null };
  }

  async function loadChapterData(book, chapter) {
    const key = chapterCacheKey(book.id, chapter.id);
    if (chapterCache.has(key)) {
      return chapterCache.get(key);
    }

    let rawText = null;
    let loadError = null;

    if (chapter.textFile) {
      try {
        const res = await fetch(chapter.textFile, { cache: "no-cache" });
        if (res.ok) {
          rawText = await res.text();
        } else {
          loadError = `Não foi possível carregar ${chapter.textFile} (HTTP ${res.status}).`;
        }
      } catch {
        loadError = `Não foi possível ler "${chapter.textFile}". Se abriu o HTML direto pelo arquivo (file://), rode um servidor local (ex.: python3 -m http.server) ou publique no site.`;
      }
    }

    if (rawText === null && typeof chapter.text === "string" && chapter.text.trim()) {
      rawText = chapter.text;
      loadError = null;
    }

    if (rawText === null) {
      const emptyResult = {
        timelineItems: [],
        posts: [],
        error: loadError || "Nenhum texto configurado para este capítulo em books.js.",
      };
      return emptyResult;
    }

    const parsed = parseChapterText(rawText, book, chapter);
    const chState = getChapterState(book.id, chapter.id);
    if (reconcileInteractions(chState, parsed.posts)) {
      saveState();
    }
    chapterCache.set(key, parsed);
    return parsed;
  }

  // =========================================================
  // Persistência v2 (Livros -> Capítulos -> Áudio + Timeline)
  // =========================================================

  const catalog = Array.isArray(typeof BOOKS_CATALOG !== "undefined" ? BOOKS_CATALOG : null)
    ? BOOKS_CATALOG
    : [];

  function defaultChapterState() {
    return {
      audioTime: 0,
      updatedAt: 0,
      readingPosition: { postId: null, index: 0, offset: 0 },
      interactions: {},
    };
  }

  function normalizeChapterState(chEntry) {
    const pos = chEntry.readingPosition || {};
    return {
      audioTime: Number.isFinite(chEntry.audioTime) && chEntry.audioTime >= 0 ? chEntry.audioTime : 0,
      updatedAt: Number.isFinite(chEntry.updatedAt) ? Math.max(0, chEntry.updatedAt) : 0,
      readingPosition: {
        postId: typeof pos.postId === "string" ? pos.postId : null,
        index: Number.isFinite(pos.index) ? Math.max(0, pos.index) : 0,
        offset: Number.isFinite(pos.offset) ? pos.offset : 0,
      },
      interactions: normalizeInteractionsMap(chEntry.interactions),
    };
  }

  function defaultState() {
    return {
      version: 2,
      updatedAt: 0,
      theme: "dark",
      playbackRate: 1,
      navigation: {
        tab: "books",
        bookId: catalog[0] ? catalog[0].id : null,
        chapterId: null,
      },
      books: {},
    };
  }

  function normalizeInteractionsMap(rawMap) {
    const clean = {};
    if (!rawMap || typeof rawMap !== "object") return clean;

    for (const [id, entry] of Object.entries(rawMap)) {
      if (!entry || typeof entry !== "object") continue;
      const comments = Array.isArray(entry.comments)
        ? entry.comments
            .filter((c) => c && typeof c.text === "string" && c.text.trim())
            .map((c) => ({
              id: typeof c.id === "string" ? c.id : `c_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
              text: c.text,
              createdAt: typeof c.createdAt === "string" ? c.createdAt : new Date().toISOString(),
              audioTime: Number.isFinite(c.audioTime) && c.audioTime >= 0 ? c.audioTime : null,
            }))
        : [];
      const liked = Boolean(entry.liked);
      const likes = Number.isFinite(entry.likes) ? Math.max(liked ? 1 : 0, entry.likes) : liked ? 1 : 0;

      if (liked || likes > 0 || comments.length > 0) {
        clean[id] = {
          liked,
          likes,
          comments,
          textSnapshot: typeof entry.textSnapshot === "string" ? entry.textSnapshot : "",
          paragraphNumber: Number.isFinite(entry.paragraphNumber) ? entry.paragraphNumber : null,
        };
      }
    }
    return clean;
  }

  function normalizeState(raw) {
    const base = defaultState();
    if (!raw || typeof raw !== "object") return base;

    base.updatedAt = Number.isFinite(raw.updatedAt) ? Math.max(0, raw.updatedAt) : 0;
    base.theme = raw.theme === "light" ? "light" : "dark";
    base.playbackRate = PLAYBACK_RATES.includes(raw.playbackRate) ? raw.playbackRate : 1;

    // Suporte a importação de backup legado v1
    if (raw.version === 1 || (!raw.books && raw.interactions)) {
      const firstBook = catalog[0];
      const firstChapter = firstBook && firstBook.chapters[0];
      if (firstBook && firstChapter) {
        base.navigation.bookId = firstBook.id;
        base.navigation.chapterId = firstChapter.id;
        base.books[firstBook.id] = {
          chapters: {
            [firstChapter.id]: {
              audioTime: 0,
              updatedAt: base.updatedAt,
              readingPosition: {
                postId: raw.readingPosition && typeof raw.readingPosition.postId === "string" ? raw.readingPosition.postId : null,
                index: raw.readingPosition && Number.isFinite(raw.readingPosition.index) ? Math.max(0, raw.readingPosition.index) : 0,
                offset: raw.readingPosition && Number.isFinite(raw.readingPosition.offset) ? raw.readingPosition.offset : 0,
              },
              interactions: normalizeInteractionsMap(raw.interactions),
            },
          },
        };
      }
      return base;
    }

    if (raw.navigation && typeof raw.navigation === "object") {
      const validTab = ["books", "chapters", "reader"].includes(raw.navigation.tab)
        ? raw.navigation.tab
        : "books";
      base.navigation.tab = validTab;
      base.navigation.bookId = typeof raw.navigation.bookId === "string" ? raw.navigation.bookId : base.navigation.bookId;
      base.navigation.chapterId = typeof raw.navigation.chapterId === "string" ? raw.navigation.chapterId : null;
    }

    if (raw.books && typeof raw.books === "object") {
      for (const [bookId, bookEntry] of Object.entries(raw.books)) {
        if (!bookEntry || typeof bookEntry !== "object" || typeof bookEntry.chapters !== "object") continue;
        const chaptersOut = {};
        for (const [chId, chEntry] of Object.entries(bookEntry.chapters)) {
          if (!chEntry || typeof chEntry !== "object") continue;
          chaptersOut[chId] = normalizeChapterState(chEntry);
        }
        base.books[bookId] = { chapters: chaptersOut };
      }
    }

    return base;
  }

  function loadState() {
    try {
      const rawV2 = localStorage.getItem(STORAGE_KEY);
      if (rawV2) {
        return normalizeState(JSON.parse(rawV2));
      }
      const rawV1 = localStorage.getItem(LEGACY_V1_KEY);
      if (rawV1) {
        const migrated = normalizeState(JSON.parse(rawV1));
        localStorage.setItem(STORAGE_KEY, JSON.stringify(migrated));
        return migrated;
      }
      return defaultState();
    } catch {
      return defaultState();
    }
  }

  function saveState() {
    state.updatedAt = Date.now();
    const bookId = selectedBook ? selectedBook.id : state.navigation.bookId;
    const chapterId = selectedChapter ? selectedChapter.id : state.navigation.chapterId;
    if (bookId && chapterId) {
      const chapterState = getChapterState(bookId, chapterId);
      chapterState.updatedAt = state.updatedAt;
      cloudDirtyChapters.add(`${bookId}::${chapterId}`);
    }
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Ignora erro caso localStorage esteja indisponível
    }
    queueCloudProgressSave();
  }

  function getChapterState(bookId, chapterId) {
    if (!state.books[bookId]) state.books[bookId] = { chapters: {} };
    if (!state.books[bookId].chapters[chapterId]) {
      state.books[bookId].chapters[chapterId] = defaultChapterState();
    }
    return state.books[bookId].chapters[chapterId];
  }

  function reconcileInteractions(chState, posts) {
    const postById = new Map(posts.map((p) => [p.id, p]));
    const orphanEntries = [];
    let changed = false;

    for (const [id, data] of Object.entries(chState.interactions)) {
      if (postById.has(id)) {
        const post = postById.get(id);
        if (data.textSnapshot !== post.text || data.paragraphNumber !== post.paragraphNumber) {
          data.textSnapshot = post.text;
          data.paragraphNumber = post.paragraphNumber;
          changed = true;
        }
      } else {
        orphanEntries.push([id, data]);
      }
    }

    if (orphanEntries.length > 0) {
      const unclaimedPosts = posts.filter((p) => !chState.interactions[p.id]);
      for (const [oldId, data] of orphanEntries) {
        if (!data.textSnapshot) continue;
        let bestPost = null;
        let bestScore = 0;

        for (const candidate of unclaimedPosts) {
          if (chState.interactions[candidate.id]) continue;
          let score = textSimilarity(data.textSnapshot, candidate.text);
          if (score > 0.3 && Number.isFinite(data.paragraphNumber)) {
            if (Math.abs(candidate.paragraphNumber - data.paragraphNumber) <= 3) score += 0.06;
          }
          if (score > bestScore) {
            bestScore = score;
            bestPost = candidate;
          }
        }

        if (bestPost && bestScore >= 0.42) {
          chState.interactions[bestPost.id] = {
            liked: data.liked,
            likes: data.likes,
            comments: data.comments,
            textSnapshot: bestPost.text,
            paragraphNumber: bestPost.paragraphNumber,
          };
          delete chState.interactions[oldId];
          if (chState.readingPosition.postId === oldId) {
            chState.readingPosition.postId = bestPost.id;
          }
          changed = true;
        }
      }
    }

    return changed;
  }

  // =========================================================
  // Estado em memória e referências de DOM
  // =========================================================

  let state = loadState();
  let activeTab = state.navigation.tab || "books";
  let selectedBook = catalog.find((b) => b.id === state.navigation.bookId) || catalog[0] || null;
  let selectedChapter =
    (selectedBook && selectedBook.chapters.find((c) => c.id === state.navigation.chapterId)) || null;

  if (activeTab === "reader" && (!selectedBook || !selectedChapter)) {
    activeTab = selectedBook ? "chapters" : "books";
  }
  if (activeTab === "chapters" && !selectedBook) {
    activeTab = "books";
  }

  let currentChapterData = { timelineItems: [], posts: [], error: null };
  let activeFilter = "all"; // 'all' | 'liked' | 'commented'
  let searchQuery = "";
  let searchScope = "chapter"; // 'chapter' | 'book'
  let filteredItems = [];
  let chapterMatches = [];
  let activeMatchIndex = -1;
  let renderStart = 0;
  let renderEnd = 0;
  let openThreads = new Set();
  let isRestoring = false;
  let scrollSaveTimer = null;
  let toastTimer = null;
  let lastAudioSaveAt = 0;
  let audioLoadedSrc = null;
  let audioHasError = false;
  let cloudSyncReady = false;
  let cloudSaveTimer = null;
  let cloudDataUnsubscribe = null;
  const cloudDirtyChapters = new Set();
  let cloudAuthMode = "email";

  const dom = {
    topHeader: document.getElementById("topHeader"),
    headerTitle: document.getElementById("headerTitle"),
    headerMeta: document.getElementById("headerMeta"),
    headerSearchBtn: document.getElementById("headerSearchBtn"),
    cloudAuthBtn: document.getElementById("cloudAuthBtn"),
    cloudAuthDialog: document.getElementById("cloudAuthDialog"),
    cloudAuthForm: document.getElementById("cloudAuthForm"),
    cloudAuthTitle: document.getElementById("cloudAuthTitle"),
    cloudAuthMessage: document.getElementById("cloudAuthMessage"),
    cloudAuthEmail: document.getElementById("cloudAuthEmail"),
    cloudAuthSubmitBtn: document.getElementById("cloudAuthSubmitBtn"),
    cloudAuthCancelBtn: document.getElementById("cloudAuthCancelBtn"),
    exportBtn: document.getElementById("exportBtn"),
    importBtn: document.getElementById("importBtn"),
    importFileInput: document.getElementById("importFileInput"),
    themeToggleBtn: document.getElementById("themeToggleBtn"),

    navTabBooks: document.getElementById("navTabBooks"),
    navTabChapters: document.getElementById("navTabChapters"),
    navTabReader: document.getElementById("navTabReader"),
    navTabs: Array.from(document.querySelectorAll(".nav-tab")),

    searchSection: document.getElementById("searchSection"),
    searchInput: document.getElementById("searchInput"),
    clearSearchBtn: document.getElementById("clearSearchBtn"),
    searchScopeRow: document.getElementById("searchScopeRow"),
    scopeChapterBtn: document.getElementById("scopeChapterBtn"),
    scopeBookBtn: document.getElementById("scopeBookBtn"),
    searchMatchNav: document.getElementById("searchMatchNav"),
    searchMatchCount: document.getElementById("searchMatchCount"),
    prevMatchBtn: document.getElementById("prevMatchBtn"),
    nextMatchBtn: document.getElementById("nextMatchBtn"),

    filterTabs: document.getElementById("filterTabs"),
    filterTabBtns: Array.from(document.querySelectorAll(".filter-tab")),
    likedCountBadge: document.getElementById("likedCountBadge"),
    commentedCountBadge: document.getElementById("commentedCountBadge"),
    readingProgressTrack: document.getElementById("readingProgressTrack"),
    readingProgressFill: document.getElementById("readingProgressFill"),

    booksView: document.getElementById("booksView"),
    booksGrid: document.getElementById("booksGrid"),

    chaptersView: document.getElementById("chaptersView"),
    selectedBookHero: document.getElementById("selectedBookHero"),
    bookSearchResults: document.getElementById("bookSearchResults"),
    chaptersListContainer: document.getElementById("chaptersListContainer"),

    readerView: document.getElementById("readerView"),
    chapterInfoBanner: document.getElementById("chapterInfoBanner"),
    topSentinel: document.getElementById("topSentinel"),
    loadPrevBtn: document.getElementById("loadPrevBtn"),
    filterStatusBanner: document.getElementById("filterStatusBanner"),
    chapterLoadError: document.getElementById("chapterLoadError"),
    timelineFeed: document.getElementById("timelineFeed"),
    emptyState: document.getElementById("emptyState"),
    emptyTitle: document.getElementById("emptyTitle"),
    emptySubtitle: document.getElementById("emptySubtitle"),
    resetFiltersBtn: document.getElementById("resetFiltersBtn"),
    bottomSentinel: document.getElementById("bottomSentinel"),
    endOfChapterFooter: document.getElementById("endOfChapterFooter"),
    endFooterText: document.getElementById("endFooterText"),
    nextChapterBtn: document.getElementById("nextChapterBtn"),

    audioPlayerBar: document.getElementById("audioPlayerBar"),
    audioElement: document.getElementById("audioElement"),
    audioCurrentTime: document.getElementById("audioCurrentTime"),
    audioSeekSlider: document.getElementById("audioSeekSlider"),
    audioDuration: document.getElementById("audioDuration"),
    audioTrackTitle: document.getElementById("audioTrackTitle"),
    audioTrackStatus: document.getElementById("audioTrackStatus"),
    audioBackBtn: document.getElementById("audioBackBtn"),
    audioPlayBtn: document.getElementById("audioPlayBtn"),
    audioFwdBtn: document.getElementById("audioFwdBtn"),
    audioSpeedBtn: document.getElementById("audioSpeedBtn"),
    playerSearchBtn: document.getElementById("playerSearchBtn"),

    toast: document.getElementById("toast"),
  };

  // =========================================================
  // Tema, Toast e Helpers de Estatística
  // =========================================================

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme === "light" ? "light" : "dark");
  }

  function showToast(message) {
    dom.toast.textContent = message;
    dom.toast.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      dom.toast.classList.add("hidden");
    }, 2600);
  }

  function getCloudProgress() {
    const bookId = selectedBook ? selectedBook.id : state.navigation.bookId;
    const chapterId = selectedChapter ? selectedChapter.id : state.navigation.chapterId;
    if (!bookId || !chapterId) return null;
    const chapterState = getChapterState(bookId, chapterId);
    return {
      bookId,
      chapterId,
      audioTime: Math.max(0, Number(chapterState.audioTime) || 0),
      updatedAt: state.updatedAt,
    };
  }

  function getCloudChapter(bookId, chapterId) {
    const chapterState = getChapterState(bookId, chapterId);
    return {
      bookId,
      chapterId,
      ...JSON.parse(JSON.stringify(chapterState)),
    };
  }

  function getStoredCloudChapters() {
    const chapters = [];
    for (const [bookId, bookState] of Object.entries(state.books)) {
      for (const [chapterId, chapterState] of Object.entries(bookState.chapters)) {
        const hasSavedData =
          chapterState.audioTime > 0 ||
          chapterState.readingPosition.postId ||
          chapterState.readingPosition.index > 0 ||
          Object.keys(chapterState.interactions).length > 0;
        if (hasSavedData) chapters.push(getCloudChapter(bookId, chapterId));
      }
    }
    return chapters;
  }

  function queueCloudProgressSave(force = false) {
    if (!window.FirebaseCloud || !FirebaseCloud.configured || !FirebaseCloud.currentUser || !cloudSyncReady) return;
    if (cloudSaveTimer && !force) return;
    if (cloudSaveTimer) clearTimeout(cloudSaveTimer);
    cloudSaveTimer = setTimeout(() => {
      cloudSaveTimer = null;
      saveCloudData();
    }, force ? 0 : 3500);
  }

  async function saveCloudData() {
    if (cloudSaveTimer) {
      clearTimeout(cloudSaveTimer);
      cloudSaveTimer = null;
    }
    const progress = getCloudProgress();
    if (!FirebaseCloud.currentUser || !cloudSyncReady) return;
    try {
      if (progress) await FirebaseCloud.saveProgress(progress);
      for (const key of [...cloudDirtyChapters]) {
        const [bookId, chapterId] = key.split("::");
        await FirebaseCloud.saveChapter(getCloudChapter(bookId, chapterId));
        cloudDirtyChapters.delete(key);
      }
      setCloudButtonState(FirebaseCloud.currentUser);
    } catch (error) {
      console.error("Falha ao sincronizar dados com Firebase.", error);
      dom.cloudAuthBtn.title = "Falha na sincronização. Clique para tentar novamente.";
      showToast("Não foi possível sincronizar com a nuvem. Seus dados continuam salvos neste dispositivo.");
    }
  }

  function setCloudButtonState(user) {
    if (user) {
      dom.cloudAuthBtn.setAttribute("aria-label", "Desconectar da nuvem");
      dom.cloudAuthBtn.title = `Sincronizado como ${user.email || "usuário Firebase"}. Clique para sair.`;
      return;
    }
    dom.cloudAuthBtn.setAttribute("aria-label", "Conectar à nuvem");
    const cloud = window.FirebaseCloud;
    dom.cloudAuthBtn.title = cloud && cloud.configured
      ? "Conectar à nuvem para sincronizar seu progresso"
      : "Configure Firebase para ativar a sincronização na nuvem";
  }

  function saveLocalStateWithoutChangingTimestamp() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (error) {
      console.error("Falha ao salvar os dados sincronizados neste dispositivo.", error);
    }
  }

  async function applyCloudData(data, initial = false) {
    const localProgress = getCloudProgress();
    const remoteChaptersByKey = new Map();
    let changed = false;
    let activeChapterChanged = false;

    for (const remoteChapter of data.chapters || []) {
      if (
        !remoteChapter ||
        typeof remoteChapter.bookId !== "string" ||
        typeof remoteChapter.chapterId !== "string" ||
        !Number.isFinite(remoteChapter.updatedAt)
      ) {
        continue;
      }
      const book = catalog.find((item) => item.id === remoteChapter.bookId);
      if (!book || !book.chapters.some((item) => item.id === remoteChapter.chapterId)) continue;

      const key = `${remoteChapter.bookId}::${remoteChapter.chapterId}`;
      remoteChaptersByKey.set(key, remoteChapter);
      const localChapter = getChapterState(remoteChapter.bookId, remoteChapter.chapterId);
      if (remoteChapter.updatedAt > localChapter.updatedAt || (initial && remoteChapter.updatedAt >= localChapter.updatedAt)) {
        state.books[remoteChapter.bookId].chapters[remoteChapter.chapterId] =
          normalizeChapterState(remoteChapter);
        changed = true;
        if (
          selectedBook &&
          selectedChapter &&
          selectedBook.id === remoteChapter.bookId &&
          selectedChapter.id === remoteChapter.chapterId
        ) {
          activeChapterChanged = true;
        }
      }
    }

    const remoteProgress = data.progress;
    let progressChanged = false;
    if (
      remoteProgress &&
      typeof remoteProgress.bookId === "string" &&
      typeof remoteProgress.chapterId === "string" &&
      Number.isFinite(remoteProgress.audioTime) &&
      Number.isFinite(remoteProgress.updatedAt) &&
      (remoteProgress.updatedAt > (localProgress ? localProgress.updatedAt : 0) ||
        (initial && (!localProgress || remoteProgress.updatedAt >= localProgress.updatedAt)))
    ) {
      const remoteBook = catalog.find((book) => book.id === remoteProgress.bookId);
      const remoteChapter = remoteBook && remoteBook.chapters.find((chapter) => chapter.id === remoteProgress.chapterId);
      if (remoteBook && remoteChapter) {
        selectedBook = remoteBook;
        selectedChapter = remoteChapter;
        state.navigation.bookId = remoteBook.id;
        state.navigation.chapterId = remoteChapter.id;
        state.navigation.tab = "reader";
        getChapterState(remoteBook.id, remoteChapter.id).audioTime = Math.max(0, remoteProgress.audioTime);
        state.updatedAt = remoteProgress.updatedAt;
        changed = true;
        progressChanged = true;
      }
    }

    if (changed) saveLocalStateWithoutChangingTimestamp();

    if (initial) {
      for (const chapter of getStoredCloudChapters()) {
        const key = `${chapter.bookId}::${chapter.chapterId}`;
        const remoteChapter = remoteChaptersByKey.get(key);
        if (!remoteChapter || chapter.updatedAt > remoteChapter.updatedAt) {
          await FirebaseCloud.saveChapter(chapter);
        }
      }
      const localAfterMerge = getCloudProgress();
      if (
        localAfterMerge &&
        (!remoteProgress || localAfterMerge.updatedAt > remoteProgress.updatedAt)
      ) {
        await FirebaseCloud.saveProgress(localAfterMerge);
      }
    }

    if (progressChanged) {
      await switchTab("reader", { skipSave: true, keepScroll: true });
    } else if (activeChapterChanged && activeTab === "reader") {
      await renderTimeline();
    } else if (changed && activeTab === "chapters" && selectedBook) {
      await renderChaptersView();
    } else if (changed && activeTab === "books") {
      renderBooksView();
    }
  }

  async function synchronizeCloudProgress(user) {
    cloudSyncReady = false;
    if (cloudSaveTimer) {
      clearTimeout(cloudSaveTimer);
      cloudSaveTimer = null;
    }
    if (cloudDataUnsubscribe) {
      cloudDataUnsubscribe();
      cloudDataUnsubscribe = null;
    }
    if (!user) {
      setCloudButtonState(null);
      return;
    }

    dom.cloudAuthBtn.title = "Sincronizando progresso...";
    try {
      const data = await FirebaseCloud.loadData();
      await applyCloudData(data, true);
      cloudSyncReady = true;
      cloudDataUnsubscribe = FirebaseCloud.watchData((updatedData) => {
        applyCloudData(updatedData).catch((error) => {
          console.error("Falha ao aplicar dados recebidos do Firebase.", error);
          showToast("Não foi possível atualizar os dados recebidos da nuvem.");
        });
      }, (error) => {
        console.error("Falha ao acompanhar alterações do Firebase.", error);
        showToast("A sincronização em tempo real foi interrompida.");
      });
      queueCloudProgressSave();
      setCloudButtonState(user);
      showToast("Progresso, curtidas e anotações sincronizados com a nuvem.");
    } catch (error) {
      console.error("Falha ao carregar o progresso do Firebase.", error);
      dom.cloudAuthBtn.title = "Falha ao sincronizar. O progresso local continua disponível.";
      showToast("Falha ao sincronizar. Verifique a conexão e tente novamente.");
    }
  }

  function openCloudAuthDialog(mode = "email", email = "") {
    cloudAuthMode = mode;
    const completingSignIn = mode === "complete";
    dom.cloudAuthTitle.textContent = completingSignIn ? "Confirmar acesso" : "Sincronizar progresso";
    dom.cloudAuthMessage.textContent = completingSignIn
      ? "Informe o mesmo e-mail para concluir o acesso seguro."
      : "Enviaremos um link seguro para seu e-mail. Abra-o neste ou em outro dispositivo.";
    dom.cloudAuthSubmitBtn.textContent = completingSignIn ? "Entrar" : "Enviar link";
    dom.cloudAuthEmail.value = email;
    dom.cloudAuthDialog.showModal();
    dom.cloudAuthEmail.focus();
  }

  async function handleCloudAuthSubmit(event) {
    event.preventDefault();
    const email = dom.cloudAuthEmail.value.trim();
    dom.cloudAuthSubmitBtn.disabled = true;
    try {
      if (cloudAuthMode === "complete") {
        await FirebaseCloud.completeEmailSignIn(email);
        dom.cloudAuthDialog.close();
        showToast("Acesso confirmado. Carregando seu progresso...");
      } else {
        await FirebaseCloud.sendEmailSignInLink(email);
        dom.cloudAuthDialog.close();
        showToast("Link de acesso enviado. Confira seu e-mail.");
      }
    } catch (error) {
      console.error("Falha na autenticação Firebase.", error);
      showToast("Não foi possível concluir. Confira o e-mail e as configurações do Firebase.");
    } finally {
      dom.cloudAuthSubmitBtn.disabled = false;
    }
  }

  function getPostInteraction(bookId, chapterId, postId) {
    const chState = getChapterState(bookId, chapterId);
    return chState.interactions[postId] || { liked: false, likes: 0, comments: [] };
  }

  function summarizeChapterStats(bookId, chapterId) {
    const chState = getChapterState(bookId, chapterId);
    let likes = 0;
    let comments = 0;
    for (const entry of Object.values(chState.interactions)) {
      if (entry.liked || entry.likes > 0) likes++;
      if (entry.comments) comments += entry.comments.length;
    }
    return { likes, comments, audioTime: chState.audioTime || 0 };
  }

  function summarizeBookStats(book) {
    let likes = 0;
    let comments = 0;
    for (const ch of book.chapters) {
      const s = summarizeChapterStats(book.id, ch.id);
      likes += s.likes;
      comments += s.comments;
    }
    return { likes, comments, chapters: book.chapters.length };
  }

  function createCoverElement(book, wrapClass) {
    const wrap = document.createElement("div");
    wrap.className = wrapClass;

    if (book.cover) {
      const img = document.createElement("img");
      img.className = "book-cover-img";
      img.src = book.cover;
      img.alt = `Capa de ${book.title}`;
      img.addEventListener("error", () => {
        wrap.innerHTML = "";
        const fb = document.createElement("div");
        fb.className = "book-cover-fallback";
        fb.textContent = book.title;
        wrap.appendChild(fb);
      });
      wrap.appendChild(img);
    } else {
      const fb = document.createElement("div");
      fb.className = "book-cover-fallback";
      fb.textContent = book.title;
      wrap.appendChild(fb);
    }
    return wrap;
  }

  // =========================================================
  // Navegação entre as 3 Abas: Livros -> Capítulos -> Capítulo
  // =========================================================

  function syncNavUI() {
    dom.navTabChapters.disabled = !selectedBook;
    dom.navTabReader.disabled = !(selectedBook && selectedChapter);
    dom.navTabReader.textContent = selectedChapter ? `Cap. ${selectedChapter.number}` : "Capítulo";

    for (const btn of dom.navTabs) {
      btn.classList.toggle("active", btn.dataset.tab === activeTab);
    }

    dom.booksView.classList.toggle("hidden", activeTab !== "books");
    dom.chaptersView.classList.toggle("hidden", activeTab !== "chapters");
    dom.readerView.classList.toggle("hidden", activeTab !== "reader");

    const showSearch = activeTab === "chapters" || activeTab === "reader";
    dom.headerSearchBtn.classList.toggle("hidden", !showSearch);
    dom.searchSection.classList.toggle("hidden", !showSearch);
    dom.searchScopeRow.classList.toggle("hidden", activeTab !== "reader");
    dom.filterTabs.classList.toggle("hidden", activeTab !== "reader");
    dom.readingProgressTrack.classList.toggle("hidden", activeTab !== "reader");

    if (activeTab === "chapters") {
      dom.searchInput.placeholder = "Buscar termo falado em todo o livro...";
    } else if (activeTab === "reader") {
      dom.searchInput.placeholder =
        searchScope === "book"
          ? "Buscar termo falado em todo o livro..."
          : "Buscar termo falado neste capítulo...";
    }

    const isPlayingAudio = Boolean(audioLoadedSrc && !dom.audioElement.paused && !dom.audioElement.ended);
    const showPlayer = Boolean(selectedBook && selectedChapter && (activeTab === "reader" || isPlayingAudio));
    dom.audioPlayerBar.classList.toggle("hidden", !showPlayer);
    dom.booksView.classList.toggle("has-player-padding", showPlayer && activeTab === "books");
    dom.chaptersView.classList.toggle("has-player-padding", showPlayer && activeTab === "chapters");
    dom.readerView.classList.toggle("has-player-padding", showPlayer && activeTab === "reader");

    if (activeTab === "books") {
      document.title = "Biblioteca — Audiobook Timeline";
      dom.headerTitle.textContent = "Seus Audiobooks";
      dom.headerMeta.textContent = `${catalog.length} ${catalog.length === 1 ? "livro" : "livros"}`;
    } else if (activeTab === "chapters" && selectedBook) {
      document.title = `${selectedBook.title} — Capítulos`;
      dom.headerTitle.textContent = selectedBook.title;
      const stats = summarizeBookStats(selectedBook);
      dom.headerMeta.textContent = `${selectedBook.authorName} · ${stats.chapters} ${stats.chapters === 1 ? "capítulo" : "capítulos"}`;
    } else if (activeTab === "reader" && selectedBook && selectedChapter) {
      document.title = `${selectedChapter.title} — ${selectedBook.title}`;
      dom.headerTitle.textContent = selectedBook.title;
    }
  }

  async function switchTab(tab, options = {}) {
    if (tab === "chapters" && !selectedBook) return;
    if (tab === "reader" && (!selectedBook || !selectedChapter)) return;

    activeTab = tab;
    state.navigation.tab = tab;
    state.navigation.bookId = selectedBook ? selectedBook.id : null;
    state.navigation.chapterId = selectedChapter ? selectedChapter.id : null;
    if (!options.skipSave) saveState();

    syncNavUI();

    if (tab === "books") {
      renderBooksView();
      if (!options.keepScroll) window.scrollTo(0, 0);
    } else if (tab === "chapters") {
      await renderChaptersView();
      if (!options.keepScroll) window.scrollTo(0, 0);
    } else if (tab === "reader") {
      await openChapterReader(selectedBook, selectedChapter, options);
    }
  }

  // =========================================================
  // ABA 1: Renderização dos Livros
  // =========================================================

  function renderBooksView() {
    dom.booksGrid.innerHTML = "";
    if (catalog.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.innerHTML =
        '<p class="empty-title">Nenhum livro cadastrado</p><p class="empty-subtitle">Adicione seus livros e capas no arquivo books.js.</p>';
      dom.booksGrid.appendChild(empty);
      return;
    }

    for (const book of catalog) {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "book-card";
      card.dataset.bookId = book.id;

      const cover = createCoverElement(book, "book-cover-wrap");

      const info = document.createElement("div");
      info.className = "book-card-info";

      const top = document.createElement("div");
      const title = document.createElement("h3");
      title.className = "book-card-title";
      title.textContent = book.title;
      top.appendChild(title);

      if (book.subtitle) {
        const sub = document.createElement("p");
        sub.className = "book-card-subtitle";
        sub.textContent = book.subtitle;
        top.appendChild(sub);
      }

      const author = document.createElement("p");
      author.className = "book-card-author";
      author.textContent = `${book.authorName} ${book.authorHandle || ""}`.trim();
      top.appendChild(author);

      const statsData = summarizeBookStats(book);
      const stats = document.createElement("div");
      stats.className = "book-card-stats";
      stats.textContent = `${statsData.chapters} ${statsData.chapters === 1 ? "capítulo" : "capítulos"} · ${statsData.likes} curtidas · ${statsData.comments} anotações`;

      info.appendChild(top);
      info.appendChild(stats);

      card.appendChild(cover);
      card.appendChild(info);

      card.addEventListener("click", () => {
        selectedBook = book;
        if (!selectedChapter || !book.chapters.some((c) => c.id === selectedChapter.id)) {
          selectedChapter = null;
        }
        searchQuery = "";
        dom.searchInput.value = "";
        dom.clearSearchBtn.classList.add("hidden");
        switchTab("chapters");
      });

      dom.booksGrid.appendChild(card);
    }
  }

  // =========================================================
  // ABA 2: Renderização dos Capítulos + Busca no Livro
  // =========================================================

  async function renderChaptersView() {
    if (!selectedBook) return;

    dom.selectedBookHero.innerHTML = "";
    const cover = createCoverElement(selectedBook, "hero-cover-wrap");
    const heroInfo = document.createElement("div");
    heroInfo.className = "hero-info";

    const hTitle = document.createElement("h2");
    hTitle.className = "hero-title";
    hTitle.textContent = selectedBook.title;

    const hAuthor = document.createElement("p");
    hAuthor.className = "hero-author";
    hAuthor.textContent = `${selectedBook.authorName} · ${selectedBook.chapters.length} ${
      selectedBook.chapters.length === 1 ? "capítulo" : "capítulos"
    }`;

    const heroActions = document.createElement("div");
    heroActions.className = "hero-actions";

    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "ghost-pill-btn";
    backBtn.textContent = "← Trocar livro";
    backBtn.addEventListener("click", () => switchTab("books"));

    heroActions.appendChild(backBtn);
    heroInfo.appendChild(hTitle);
    heroInfo.appendChild(hAuthor);
    heroInfo.appendChild(heroActions);

    dom.selectedBookHero.appendChild(cover);
    dom.selectedBookHero.appendChild(heroInfo);

    const query = searchQuery.trim();
    if (query) {
      dom.chaptersListContainer.classList.add("hidden");
      dom.bookSearchResults.classList.remove("hidden");
      await renderBookWideSearchResults(dom.bookSearchResults, selectedBook, query);
      return;
    }

    dom.bookSearchResults.classList.add("hidden");
    dom.chaptersListContainer.classList.remove("hidden");
    dom.chaptersListContainer.innerHTML = "";

    for (const ch of selectedBook.chapters) {
      const chStats = summarizeChapterStats(selectedBook.id, ch.id);
      const cached = chapterCache.get(chapterCacheKey(selectedBook.id, ch.id));
      const chState = getChapterState(selectedBook.id, ch.id);
      const totalParagraphs = cached ? cached.posts.length : null;
      const currentIdx = chState.readingPosition ? chState.readingPosition.index + 1 : 0;
      const pct =
        totalParagraphs && totalParagraphs > 0
          ? Math.min(100, Math.round((currentIdx / totalParagraphs) * 100))
          : 0;

      const card = document.createElement("button");
      card.type = "button";
      card.className = "chapter-card";

      const topRow = document.createElement("div");
      topRow.className = "chapter-card-top";

      const badge = document.createElement("span");
      badge.className = "chapter-badge";
      badge.textContent = `Cap. ${ch.number}`;

      const audioPill = document.createElement("span");
      audioPill.className = `audio-pill${ch.audioFile ? " has-audio" : ""}`;
      if (ch.audioFile) {
        audioPill.textContent =
          chStats.audioTime > 0 ? `🎧 Ouvido ${formatAudioTime(chStats.audioTime)}` : "🎧 Áudio pronto";
      } else {
        audioPill.textContent = "Sem áudio configurado";
      }

      topRow.appendChild(badge);
      topRow.appendChild(audioPill);

      const title = document.createElement("h3");
      title.className = "chapter-card-title";
      title.textContent = ch.title;

      card.appendChild(topRow);
      card.appendChild(title);

      if (ch.description) {
        const desc = document.createElement("p");
        desc.className = "chapter-card-desc";
        desc.textContent = ch.description;
        card.appendChild(desc);
      }

      const meta = document.createElement("div");
      meta.className = "chapter-card-meta";
      const parts = [];
      if (totalParagraphs !== null) parts.push(`${totalParagraphs} parágrafos`);
      parts.push(`${chStats.likes} curtidas`);
      parts.push(`${chStats.comments} anotações`);
      if (totalParagraphs !== null) parts.push(`${pct}% lido`);
      meta.textContent = parts.join(" · ");
      card.appendChild(meta);

      if (pct > 0) {
        const track = document.createElement("div");
        track.className = "mini-progress-track";
        const fill = document.createElement("div");
        fill.className = "mini-progress-fill";
        fill.style.width = `${pct}%`;
        track.appendChild(fill);
        card.appendChild(track);
      }

      card.addEventListener("click", () => {
        selectedChapter = ch;
        activeFilter = "all";
        updateFilterTabsUI();
        switchTab("reader");
      });

      dom.chaptersListContainer.appendChild(card);
    }
  }

  // =========================================================
  // Busca em todo o livro (usada na aba Capítulos ou Lupa -> Livro todo)
  // =========================================================

  async function renderBookWideSearchResults(container, book, query) {
    container.innerHTML = "";
    const loadingBanner = document.createElement("div");
    loadingBanner.className = "filter-status-banner";
    loadingBanner.textContent = `Buscando "${query}" nos capítulos...`;
    container.appendChild(loadingBanner);

    const results = [];
    for (const ch of book.chapters) {
      const data = await loadChapterData(book, ch);
      for (const post of data.posts) {
        if (matchesSearch(post.text, query)) {
          results.push({ chapter: ch, post });
        }
      }
    }

    container.innerHTML = "";

    const banner = document.createElement("div");
    banner.className = "filter-status-banner";
    const span = document.createElement("span");
    span.textContent = `Livro todo · "${query}" — ${results.length} ${
      results.length === 1 ? "trecho encontrado" : "trechos encontrados"
    }`;
    const clearLink = document.createElement("button");
    clearLink.type = "button";
    clearLink.className = "banner-reset-link";
    clearLink.textContent = "Limpar";
    clearLink.addEventListener("click", () => resetFilters());
    banner.appendChild(span);
    banner.appendChild(clearLink);
    container.appendChild(banner);

    if (results.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.innerHTML = `<p class="empty-title">Nenhum trecho para "${query}"</p><p class="empty-subtitle">Tente buscar outra palavra falada no audiobook.</p>`;
      container.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const { chapter, post } of results) {
      const el = createPostElement(post, { showJumpToContext: true, chapter });
      frag.appendChild(el);
    }
    container.appendChild(frag);
  }

  // =========================================================
  // ABA 3: Dentro do Capítulo (Player de Áudio + Timeline)
  // =========================================================

  async function openChapterReader(book, chapter, options = {}) {
    activeFilter = options.keepFilter ? activeFilter : "all";
    updateFilterTabsUI();

    renderChapterInfoBanner(book, chapter);
    setupAudioForChapter(book, chapter);

    dom.timelineFeed.innerHTML = "";
    dom.chapterLoadError.classList.add("hidden");
    dom.emptyState.classList.add("hidden");
    dom.endOfChapterFooter.classList.add("hidden");

    currentChapterData = await loadChapterData(book, chapter);

    if (currentChapterData.error) {
      dom.chapterLoadError.textContent = currentChapterData.error;
      dom.chapterLoadError.classList.remove("hidden");
      updateCountsAndProgress(0);
      return;
    }

    if (options.targetPostId) {
      jumpToPostInCurrentChapter(options.targetPostId);
    } else {
      restoreReadingPosition({ silent: Boolean(options.silent) });
    }
  }

  function renderChapterInfoBanner(book, chapter) {
    dom.chapterInfoBanner.innerHTML = "";

    const textWrap = document.createElement("div");
    textWrap.className = "chapter-info-text";

    const title = document.createElement("h2");
    title.className = "chapter-info-title";
    title.textContent = chapter.title;

    const sub = document.createElement("p");
    sub.className = "chapter-info-sub";
    sub.textContent = chapter.audioFile
      ? `${book.authorName} · Audiobook + Texto`
      : `${book.authorName} · Texto (sem áudio configurado)`;

    textWrap.appendChild(title);
    textWrap.appendChild(sub);

    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "ghost-pill-btn";
    backBtn.textContent = "Capítulos";
    backBtn.addEventListener("click", () => switchTab("chapters"));

    dom.chapterInfoBanner.appendChild(textWrap);
    dom.chapterInfoBanner.appendChild(backBtn);
  }

  function setupAudioForChapter(book, chapter) {
    const chState = getChapterState(book.id, chapter.id);
    const audio = dom.audioElement;
    const src = chapter.audioFile || "";

    audioHasError = false;
    dom.audioTrackTitle.textContent = chapter.title;
    dom.audioTrackStatus.classList.remove("is-error");

    if (!src) {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      audioLoadedSrc = null;
      dom.audioTrackStatus.textContent = "Nenhum áudio configurado neste capítulo";
      dom.audioCurrentTime.textContent = "00:00";
      dom.audioDuration.textContent = "00:00";
      dom.audioSeekSlider.value = "0";
      setAudioControlsEnabled(false);
      updatePlayPauseIcons();
      return;
    }

    setAudioControlsEnabled(true);
    dom.audioTrackStatus.textContent = `Arquivo: ${src}`;
    dom.audioSpeedBtn.textContent = `${state.playbackRate}x`;

    if (audioLoadedSrc !== src) {
      audio.pause();
      audio.src = src;
      audio.playbackRate = state.playbackRate;
      audioLoadedSrc = src;

      const savedTime = chState.audioTime || 0;
      dom.audioCurrentTime.textContent = formatAudioTime(savedTime);
      dom.audioDuration.textContent = "00:00";
      dom.audioSeekSlider.value = "0";

      const onMeta = () => {
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
          dom.audioDuration.textContent = formatAudioTime(audio.duration);
          dom.audioSeekSlider.max = String(audio.duration);
          if (savedTime > 0 && savedTime < audio.duration - 1) {
            audio.currentTime = savedTime;
            dom.audioSeekSlider.value = String(savedTime);
          }
        }
        audio.removeEventListener("loadedmetadata", onMeta);
      };
      audio.addEventListener("loadedmetadata", onMeta);
    }
    updatePlayPauseIcons();
  }

  function setAudioControlsEnabled(enabled) {
    dom.audioPlayBtn.disabled = !enabled;
    dom.audioBackBtn.disabled = !enabled;
    dom.audioFwdBtn.disabled = !enabled;
    dom.audioSpeedBtn.disabled = !enabled;
    dom.audioSeekSlider.disabled = !enabled;
  }

  function updatePlayPauseIcons() {
    const isPlaying = !dom.audioElement.paused && !dom.audioElement.ended;
    const playIcon = dom.audioPlayBtn.querySelector(".icon-play");
    const pauseIcon = dom.audioPlayBtn.querySelector(".icon-pause");
    if (playIcon) playIcon.classList.toggle("hidden", isPlaying);
    if (pauseIcon) pauseIcon.classList.toggle("hidden", !isPlaying);
  }

  function persistAudioTime(force = false) {
    if (!selectedBook || !selectedChapter || audioHasError || !audioLoadedSrc) return;
    const now = Date.now();
    if (!force && now - lastAudioSaveAt < 1500) return;
    lastAudioSaveAt = now;

    const chState = getChapterState(selectedBook.id, selectedChapter.id);
    chState.audioTime = Math.floor(dom.audioElement.currentTime || 0);
    saveState();
    if (force) queueCloudProgressSave(true);
  }

  function seekAndPlayAudio(seconds) {
    if (!selectedBook || !selectedChapter) return;
    if (!audioLoadedSrc || audioHasError) {
      showToast("Áudio indisponível para este capítulo.");
      return;
    }
    const audio = dom.audioElement;
    const target = Math.max(0, Number.isFinite(audio.duration) ? Math.min(audio.duration, seconds) : seconds);
    audio.currentTime = target;
    dom.audioCurrentTime.textContent = formatAudioTime(target);
    dom.audioSeekSlider.value = String(target);
    persistAudioTime(true);
    audio.play().catch(() => {
      showToast("Toque em Play para iniciar o áudio.");
    });
  }

  // =========================================================
  // Contadores, Filtros e Busca dentro do Capítulo
  // =========================================================

  function updateCountsAndProgress(currentParagraphNumber) {
    if (!selectedBook || !selectedChapter) return;
    const chState = getChapterState(selectedBook.id, selectedChapter.id);

    let likedCount = 0;
    let commentedCount = 0;
    for (const post of currentChapterData.posts) {
      const entry = chState.interactions[post.id];
      if (!entry) continue;
      if (entry.liked || entry.likes > 0) likedCount++;
      if (entry.comments && entry.comments.length > 0) commentedCount++;
    }

    dom.likedCountBadge.textContent = String(likedCount);
    dom.commentedCountBadge.textContent = String(commentedCount);

    const total = currentChapterData.posts.length;
    const current = Number.isFinite(currentParagraphNumber)
      ? Math.min(total, Math.max(0, currentParagraphNumber))
      : Math.min(total, (chState.readingPosition.index || 0) + (total > 0 ? 1 : 0));

    const pct = total > 0 ? Math.round((current / total) * 100) : 0;
    dom.readingProgressFill.style.width = `${pct}%`;
    dom.readingProgressTrack.setAttribute("aria-valuenow", String(pct));
    dom.headerMeta.textContent = `Cap. ${selectedChapter.number} · ${total} parágrafos · ${pct}% lido`;
  }

  function computeFilteredItems() {
    if (activeFilter === "all") {
      return currentChapterData.timelineItems.slice();
    }

    const result = [];
    let pendingSection = null;

    for (const item of currentChapterData.timelineItems) {
      if (item.type === "chapter") {
        pendingSection = item;
        continue;
      }

      const interaction = getPostInteraction(item.bookId, item.chapterId, item.id);
      if (activeFilter === "liked" && !(interaction.liked || interaction.likes > 0)) continue;
      if (activeFilter === "commented" && (!interaction.comments || interaction.comments.length === 0)) continue;

      if (pendingSection) {
        result.push(pendingSection);
        pendingSection = null;
      }
      result.push(item);
    }
    return result;
  }

  function computeChapterMatches(query) {
    chapterMatches = [];
    const trimmed = query.trim();
    if (!trimmed) {
      activeMatchIndex = -1;
      return;
    }

    for (let i = 0; i < filteredItems.length; i++) {
      const item = filteredItems[i];
      if (item.type === "post" && matchesSearch(item.text, trimmed)) {
        chapterMatches.push({
          postId: item.id,
          itemIndex: i,
          paragraphNumber: item.paragraphNumber,
        });
      }
    }
    if (chapterMatches.length === 0) {
      activeMatchIndex = -1;
    } else if (activeMatchIndex < 0 || activeMatchIndex >= chapterMatches.length) {
      activeMatchIndex = 0;
    }
  }

  // =========================================================
  // Construção dos Cards (Seção, Post e Thread com Timestamp)
  // =========================================================

  const ICONS = {
    comment:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M1.751 10c0-4.42 3.584-8 8.005-8h4.366c4.49 0 8.129 3.64 8.129 8.13 0 2.96-1.607 5.68-4.196 7.11l-8.054 4.46v-3.69h-.067c-4.49.1-8.183-3.51-8.183-8.01zm8.005-6c-3.317 0-6.005 2.69-6.005 6 0 3.37 2.77 6.08 6.138 6.01l.351-.01h1.761v2.3l5.087-2.81c1.951-1.08 3.163-3.13 3.163-5.36 0-3.39-2.744-6.13-6.129-6.13H9.756z"/></svg>',
    heartOutline:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16.697 5.5c-1.222-.06-2.679.51-3.89 2.16l-.805 1.09-.806-1.09C9.984 6.01 8.526 5.44 7.304 5.5c-1.243.07-2.349.78-2.91 1.91-.552 1.12-.633 2.78.479 4.82 1.074 1.97 3.257 4.27 7.129 6.61 3.87-2.34 6.052-4.64 7.126-6.61 1.111-2.04 1.03-3.7.477-4.82-.561-1.13-1.666-1.84-2.908-1.91zm4.187 7.69c-1.351 2.48-4.001 5.12-8.379 7.67l-.503.3-.504-.3c-4.379-2.55-7.029-5.19-8.382-7.67-1.36-2.5-1.41-4.86-.514-6.67.887-1.79 2.647-2.91 4.601-3.01 1.651-.09 3.368.56 4.798 2.01 1.429-1.45 3.146-2.1 4.796-2.01 1.954.1 3.714 1.22 4.601 3.01.896 1.81.846 4.17-.514 6.67z"/></svg>',
    heartFilled:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.884 13.19c-1.351 2.48-4.001 5.12-8.379 7.67l-.503.3-.504-.3c-4.379-2.55-7.029-5.19-8.382-7.67-1.36-2.5-1.41-4.86-.514-6.67.887-1.79 2.647-2.91 4.601-3.01 1.651-.09 3.368.56 4.798 2.01 1.429-1.45 3.146-2.1 4.796-2.01 1.954.1 3.714 1.22 4.601 3.01.896 1.81.846 4.17-.514 6.67z"/></svg>',
    share:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.59l5.7 5.7-1.41 1.42L13 6.41V16h-2V6.41l-3.3 3.3-1.41-1.42L12 2.59zM21 15l-.02 3.51c0 1.38-1.12 2.49-2.5 2.49H5.5C4.11 21 3 19.88 3 18.5V15h2v3.5c0 .28.22.5.5.5h12.98c.28 0 .5-.22.5-.5L19 15h2z"/></svg>',
    check:
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.64 18.952l-5.55-4.861 1.317-1.504 3.951 3.459 8.459-10.948L19.4 6.32 9.64 18.952z"/></svg>',
  };

  function postCompositeKey(post) {
    return `${post.bookId}::${post.chapterId}::${post.id}`;
  }

  function createChapterElement(section) {
    const el = document.createElement("div");
    el.className = "chapter-divider";

    const badge = document.createElement("span");
    badge.className = "chapter-badge";
    badge.textContent = section.shortLabel;

    const heading = document.createElement("h3");
    heading.className = "chapter-title";
    heading.textContent = section.title;

    el.appendChild(badge);
    el.appendChild(heading);
    return el;
  }

  function buildThreadElement(post, interaction) {
    const thread = document.createElement("div");
    thread.className = "thread-section";

    const comments = interaction.comments || [];
    for (const comment of comments) {
      const replyItem = document.createElement("div");
      replyItem.className = "reply-item";
      replyItem.dataset.commentId = comment.id;

      const avatarCol = document.createElement("div");
      avatarCol.className = "reply-avatar-col";
      avatarCol.innerHTML = `<div class="reply-top-line"></div><div class="avatar-circle small">${post.authorInitials}</div><div class="reply-bottom-line"></div>`;

      const bodyCol = document.createElement("div");
      bodyCol.className = "reply-body-col";

      const replyHeader = document.createElement("div");
      replyHeader.className = "reply-header";

      const meta = document.createElement("div");
      meta.className = "reply-author-meta";

      const authorSpan = document.createElement("span");
      authorSpan.className = "reply-author";
      authorSpan.textContent = post.authorName;

      const dotSpan = document.createElement("span");
      dotSpan.className = "post-dot";
      dotSpan.textContent = "·";

      const dateSpan = document.createElement("span");
      dateSpan.className = "reply-date";
      dateSpan.textContent = formatDateTime(comment.createdAt);

      meta.appendChild(authorSpan);
      meta.appendChild(dotSpan);
      meta.appendChild(dateSpan);

      if (Number.isFinite(comment.audioTime)) {
        const stampBtn = document.createElement("button");
        stampBtn.type = "button";
        stampBtn.className = "audio-stamp-badge";
        stampBtn.textContent = `▶ ${formatAudioTime(comment.audioTime)}`;
        stampBtn.title = "Ouvir áudio neste ponto";
        stampBtn.addEventListener("click", async () => {
          if (selectedChapter && selectedChapter.id === post.chapterId) {
            seekAndPlayAudio(comment.audioTime);
          } else {
            const book = catalog.find((b) => b.id === post.bookId);
            const ch = book && book.chapters.find((c) => c.id === post.chapterId);
            if (book && ch) {
              selectedBook = book;
              selectedChapter = ch;
              await switchTab("reader", { targetPostId: post.id, silent: true });
              seekAndPlayAudio(comment.audioTime);
            }
          }
        });
        meta.appendChild(stampBtn);
      }

      const deleteBtn = document.createElement("button");
      deleteBtn.type = "button";
      deleteBtn.className = "delete-reply-btn";
      deleteBtn.dataset.action = "delete-comment";
      deleteBtn.dataset.bookId = post.bookId;
      deleteBtn.dataset.chapterId = post.chapterId;
      deleteBtn.dataset.postId = post.id;
      deleteBtn.dataset.commentId = comment.id;
      deleteBtn.textContent = "Excluir";

      replyHeader.appendChild(meta);
      replyHeader.appendChild(deleteBtn);

      const textP = document.createElement("p");
      textP.className = "reply-text";
      textP.textContent = comment.text;

      bodyCol.appendChild(replyHeader);
      bodyCol.appendChild(textP);

      replyItem.appendChild(avatarCol);
      replyItem.appendChild(bodyCol);
      thread.appendChild(replyItem);
    }

    // Composer
    const composer = document.createElement("div");
    composer.className = "reply-composer";

    const composerAvatarCol = document.createElement("div");
    composerAvatarCol.className = "composer-avatar-col";
    composerAvatarCol.innerHTML = `<div class="reply-top-line"></div><div class="avatar-circle small">${post.authorInitials}</div>`;

    const form = document.createElement("form");
    form.className = "composer-form";

    const textarea = document.createElement("textarea");
    textarea.className = "composer-textarea";
    textarea.placeholder = "Escreva uma nota ou anotação sobre este trecho...";
    textarea.rows = 2;

    const footer = document.createElement("div");
    footer.className = "composer-footer";

    const leftControls = document.createElement("div");
    leftControls.className = "composer-left-controls";

    let attachTimestamp = false;
    let stampBtn = null;
    const hasAudioReady =
      selectedChapter &&
      selectedChapter.id === post.chapterId &&
      Boolean(audioLoadedSrc) &&
      !audioHasError;

    if (hasAudioReady) {
      const currentSec = Math.floor(dom.audioElement.currentTime || 0);
      attachTimestamp = currentSec > 0 || !dom.audioElement.paused;
      stampBtn = document.createElement("button");
      stampBtn.type = "button";
      stampBtn.className = `stamp-toggle-btn${attachTimestamp ? " active" : ""}`;
      stampBtn.textContent = `⏱ Marcar ${formatAudioTime(currentSec)}`;
      stampBtn.addEventListener("click", () => {
        attachTimestamp = !attachTimestamp;
        stampBtn.classList.toggle("active", attachTimestamp);
        stampBtn.textContent = `⏱ Marcar ${formatAudioTime(dom.audioElement.currentTime || 0)}`;
      });
      leftControls.appendChild(stampBtn);
    } else {
      const hint = document.createElement("span");
      hint.className = "composer-hint";
      hint.textContent = "Ctrl/Cmd + Enter";
      leftControls.appendChild(hint);
    }

    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "reply-submit-btn";
    submitBtn.textContent = "Anotar";
    submitBtn.disabled = true;

    const sendNow = () => {
      if (!textarea.value.trim()) return;
      const audioTimeToSave =
        attachTimestamp && hasAudioReady ? Math.floor(dom.audioElement.currentTime || 0) : null;
      submitComment(post, textarea.value, audioTimeToSave);
    };

    textarea.addEventListener("input", () => {
      submitBtn.disabled = textarea.value.trim().length === 0;
    });

    textarea.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        sendNow();
      }
    });

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      sendNow();
    });

    footer.appendChild(leftControls);
    footer.appendChild(submitBtn);
    form.appendChild(textarea);
    form.appendChild(footer);

    composer.appendChild(composerAvatarCol);
    composer.appendChild(form);
    thread.appendChild(composer);

    return thread;
  }

  function createPostElement(post, options = {}) {
    const interaction = getPostInteraction(post.bookId, post.chapterId, post.id);
    const threadKey = postCompositeKey(post);
    const isThreadOpen = openThreads.has(threadKey);
    const commentCount = interaction.comments ? interaction.comments.length : 0;
    const isLiked = Boolean(interaction.liked);
    const likeCount = interaction.likes || 0;

    const article = document.createElement("article");
    const isActiveMatch =
      activeTab === "reader" &&
      searchScope === "chapter" &&
      activeMatchIndex >= 0 &&
      chapterMatches[activeMatchIndex] &&
      chapterMatches[activeMatchIndex].postId === post.id;
    article.className = `post-card${isActiveMatch ? " is-active-match" : ""}`;
    article.dataset.bookId = post.bookId;
    article.dataset.chapterId = post.chapterId;
    article.dataset.postId = post.id;
    article.dataset.paragraphNumber = String(post.paragraphNumber);

    const row = document.createElement("div");
    row.className = "post-row";

    const avatarCol = document.createElement("div");
    avatarCol.className = "avatar-column";

    const avatar = document.createElement("div");
    avatar.className = "avatar-circle";
    avatar.textContent = post.authorInitials;
    avatarCol.appendChild(avatar);

    if (isThreadOpen) {
      const connector = document.createElement("div");
      connector.className = "thread-connector";
      avatarCol.appendChild(connector);
    }

    const contentCol = document.createElement("div");
    contentCol.className = "post-content-col";

    const header = document.createElement("div");
    header.className = "post-header";

    const nameSpan = document.createElement("span");
    nameSpan.className = "author-name";
    nameSpan.textContent = post.authorName;

    const handleSpan = document.createElement("span");
    handleSpan.className = "author-handle";
    handleSpan.textContent = post.authorHandle;

    const dotSpan = document.createElement("span");
    dotSpan.className = "post-dot";
    dotSpan.textContent = "·";

    const locSpan = document.createElement("span");
    locSpan.className = "post-location";
    locSpan.textContent = `${post.chapterLabel} · §${post.paragraphNumber}`;

    header.appendChild(nameSpan);
    header.appendChild(handleSpan);
    header.appendChild(dotSpan);
    header.appendChild(locSpan);

    const body = document.createElement("p");
    body.className = "post-body";
    body.appendChild(highlightTextFragment(post.text, searchQuery));

    const actions = document.createElement("div");
    actions.className = "post-actions";

    const commentBtn = document.createElement("button");
    commentBtn.type = "button";
    commentBtn.className = `action-btn comment-btn${commentCount > 0 || isThreadOpen ? " has-comments" : ""}`;
    commentBtn.dataset.action = "toggle-comments";
    commentBtn.dataset.bookId = post.bookId;
    commentBtn.dataset.chapterId = post.chapterId;
    commentBtn.dataset.postId = post.id;
    commentBtn.setAttribute("aria-expanded", String(isThreadOpen));
    commentBtn.innerHTML = `<span class="action-icon-wrap">${ICONS.comment}</span><span class="action-count">${commentCount > 0 ? commentCount : ""}</span>`;

    const likeBtn = document.createElement("button");
    likeBtn.type = "button";
    likeBtn.className = `action-btn like-btn${isLiked ? " liked" : ""}`;
    likeBtn.dataset.action = "toggle-like";
    likeBtn.dataset.bookId = post.bookId;
    likeBtn.dataset.chapterId = post.chapterId;
    likeBtn.dataset.postId = post.id;
    likeBtn.setAttribute("aria-pressed", String(isLiked));
    likeBtn.innerHTML = `<span class="action-icon-wrap">${isLiked ? ICONS.heartFilled : ICONS.heartOutline}</span><span class="action-count">${likeCount > 0 ? likeCount : ""}</span>`;

    const shareBtn = document.createElement("button");
    shareBtn.type = "button";
    shareBtn.className = "action-btn share-btn";
    shareBtn.dataset.action = "share-post";
    shareBtn.dataset.bookId = post.bookId;
    shareBtn.dataset.chapterId = post.chapterId;
    shareBtn.dataset.postId = post.id;
    shareBtn.innerHTML = `<span class="action-icon-wrap">${ICONS.share}</span><span class="action-count"></span>`;

    actions.appendChild(commentBtn);
    actions.appendChild(likeBtn);
    actions.appendChild(shareBtn);

    contentCol.appendChild(header);
    contentCol.appendChild(body);

    if (options.showJumpToContext) {
      const jumpRow = document.createElement("div");
      jumpRow.className = "jump-context-row";
      const jumpBtn = document.createElement("button");
      jumpBtn.type = "button";
      jumpBtn.className = "jump-context-btn";
      jumpBtn.textContent = `Ver no ${post.chapterLabel} (§${post.paragraphNumber}) →`;
      jumpBtn.addEventListener("click", async () => {
        const book = catalog.find((b) => b.id === post.bookId);
        const ch = book && book.chapters.find((c) => c.id === post.chapterId);
        if (!book || !ch) return;
        selectedBook = book;
        selectedChapter = ch;
        searchQuery = "";
        searchScope = "chapter";
        dom.searchInput.value = "";
        dom.clearSearchBtn.classList.add("hidden");
        updateSearchScopeUI();
        await switchTab("reader", { targetPostId: post.id, silent: true });
      });
      jumpRow.appendChild(jumpBtn);
      contentCol.appendChild(jumpRow);
    }

    contentCol.appendChild(actions);

    row.appendChild(avatarCol);
    row.appendChild(contentCol);
    article.appendChild(row);

    if (isThreadOpen) {
      article.appendChild(buildThreadElement(post, interaction));
    }

    return article;
  }

  function renderItem(item) {
    return item.type === "chapter" ? createChapterElement(item) : createPostElement(item);
  }

  async function findPostByCoords(bookId, chapterId, postId) {
    const book = catalog.find((b) => b.id === bookId);
    const ch = book && book.chapters.find((c) => c.id === chapterId);
    if (!book || !ch) return null;
    const data = await loadChapterData(book, ch);
    return data.posts.find((p) => p.id === postId) || null;
  }

  async function refreshSinglePost(bookId, chapterId, postId, options = {}) {
    const selector = `[data-book-id="${CSS.escape(bookId)}"][data-chapter-id="${CSS.escape(chapterId)}"][data-post-id="${CSS.escape(postId)}"]`;
    const containers = [dom.timelineFeed, dom.bookSearchResults];

    const post = await findPostByCoords(bookId, chapterId, postId);
    if (!post) return;

    for (const container of containers) {
      const existingEl = container.querySelector(selector);
      if (!existingEl) continue;

      const freshEl = createPostElement(post, {
        showJumpToContext: container === dom.bookSearchResults || searchScope === "book",
      });
      if (options.justLiked) {
        const likeBtn = freshEl.querySelector(".like-btn");
        if (likeBtn) likeBtn.classList.add("just-liked");
      }
      existingEl.replaceWith(freshEl);

      if (options.focusComposer) {
        const textarea = freshEl.querySelector(".composer-textarea");
        if (textarea) textarea.focus();
      }
    }
  }

  // =========================================================
  // Renderização gradual no Capítulo
  // =========================================================

  function updateSentinelsAndFooter() {
    const hasPrev = renderStart > 0;
    dom.topSentinel.classList.toggle("hidden", !hasPrev);

    const hasMore = renderEnd < filteredItems.length;
    dom.bottomSentinel.classList.toggle("hidden", !hasMore);

    const isEmpty = filteredItems.length === 0;
    dom.emptyState.classList.toggle("hidden", !isEmpty);

    if (isEmpty) {
      if (searchQuery.trim()) {
        dom.emptyTitle.textContent = `Nenhum resultado para "${searchQuery.trim()}"`;
        dom.emptySubtitle.textContent = "Tente outra palavra ou mude a busca para 'Livro todo'.";
      } else if (activeFilter === "liked") {
        dom.emptyTitle.textContent = "Nenhum parágrafo curtido neste capítulo";
        dom.emptySubtitle.textContent = "Toque no coração em qualquer trecho para destacá-lo aqui.";
      } else if (activeFilter === "commented") {
        dom.emptyTitle.textContent = "Nenhuma anotação neste capítulo";
        dom.emptySubtitle.textContent = "Abra qualquer parágrafo para anotar pensamentos ou marcar trechos do áudio.";
      } else {
        dom.emptyTitle.textContent = "Capítulo sem parágrafos";
        dom.emptySubtitle.textContent = "Adicione texto no arquivo do capítulo.";
      }
      dom.endOfChapterFooter.classList.add("hidden");
      return;
    }

    const showEndFooter = !hasMore && filteredItems.length > 0;
    dom.endOfChapterFooter.classList.toggle("hidden", !showEndFooter);
    if (showEndFooter && selectedBook && selectedChapter) {
      const postCount = filteredItems.filter((i) => i.type === "post").length;
      dom.endFooterText.textContent =
        activeFilter === "all" && !searchQuery.trim()
          ? `Fim do ${selectedChapter.title} · ${postCount} parágrafos`
          : `${postCount} ${postCount === 1 ? "trecho exibido" : "trechos exibidos"}`;

      const chIdx = selectedBook.chapters.findIndex((c) => c.id === selectedChapter.id);
      const nextCh = chIdx >= 0 ? selectedBook.chapters[chIdx + 1] : null;
      if (nextCh && activeFilter === "all" && !searchQuery.trim()) {
        dom.nextChapterBtn.textContent = `Próximo: Cap. ${nextCh.number} →`;
        dom.nextChapterBtn.classList.remove("hidden");
      } else {
        dom.nextChapterBtn.classList.add("hidden");
      }
    }
  }

  function updateSearchMatchNav() {
    const showNav = activeTab === "reader" && searchScope === "chapter" && searchQuery.trim() !== "";
    dom.searchMatchNav.classList.toggle("hidden", !showNav);
    if (!showNav) return;

    if (chapterMatches.length === 0) {
      dom.searchMatchCount.textContent = "0/0";
      dom.prevMatchBtn.disabled = true;
      dom.nextMatchBtn.disabled = true;
    } else {
      dom.searchMatchCount.textContent = `${activeMatchIndex + 1}/${chapterMatches.length}`;
      dom.prevMatchBtn.disabled = chapterMatches.length <= 1;
      dom.nextMatchBtn.disabled = chapterMatches.length <= 1;
    }
  }

  function updateFilterBanner() {
    const query = searchQuery.trim();
    if (activeFilter === "all" && !query) {
      dom.filterStatusBanner.classList.add("hidden");
      return;
    }

    dom.filterStatusBanner.innerHTML = "";
    const label = document.createElement("span");

    if (query && searchScope === "chapter") {
      if (chapterMatches.length === 0) {
        label.textContent = `Nenhum trecho para "${query}" neste capítulo`;
      } else {
        label.textContent = `"${query}" — ${chapterMatches.length} ${
          chapterMatches.length === 1 ? "trecho encontrado" : "trechos encontrados"
        } (acompanhe a leitura abaixo)`;
      }
    } else {
      const postCount = filteredItems.filter((i) => i.type === "post").length;
      const parts = [];
      if (activeFilter === "liked") parts.push("Só curtidos");
      if (activeFilter === "commented") parts.push("Só com comentários");
      label.textContent = `${parts.join(" · ")} — ${postCount} ${postCount === 1 ? "trecho" : "trechos"}`;
    }

    const actionsWrap = document.createElement("div");
    actionsWrap.style.display = "flex";
    actionsWrap.style.gap = "10px";
    actionsWrap.style.flexShrink = "0";

    if (query && searchScope === "chapter" && chapterMatches.length === 0) {
      const bookScopeBtn = document.createElement("button");
      bookScopeBtn.type = "button";
      bookScopeBtn.className = "banner-reset-link";
      bookScopeBtn.textContent = "Buscar no livro todo";
      bookScopeBtn.addEventListener("click", () => {
        searchScope = "book";
        updateSearchScopeUI();
        renderTimeline();
      });
      actionsWrap.appendChild(bookScopeBtn);
    }

    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "banner-reset-link";
    resetBtn.textContent = "Limpar";
    resetBtn.addEventListener("click", () => resetFilters({ preserveScroll: Boolean(query && activeFilter === "all") }));

    actionsWrap.appendChild(resetBtn);
    dom.filterStatusBanner.appendChild(label);
    dom.filterStatusBanner.appendChild(actionsWrap);
    dom.filterStatusBanner.classList.remove("hidden");
  }

  async function jumpToMatch(matchIdx, options = {}) {
    if (chapterMatches.length === 0) {
      updateSearchMatchNav();
      return;
    }

    activeMatchIndex = ((matchIdx % chapterMatches.length) + chapterMatches.length) % chapterMatches.length;
    const match = chapterMatches[activeMatchIndex];

    if (match.itemIndex < renderStart || match.itemIndex >= renderEnd) {
      await renderTimeline({ focusIndex: match.itemIndex, skipAutoJump: true });
    }

    updateSearchMatchNav();

    const prevActive = dom.timelineFeed.querySelector(".post-card.is-active-match");
    if (prevActive) prevActive.classList.remove("is-active-match");

    requestAnimationFrame(() => {
      const el = dom.timelineFeed.querySelector(`[data-post-id="${CSS.escape(match.postId)}"]`);
      if (!el) return;
      el.classList.add("is-active-match");
      el.classList.remove("is-restored");
      void el.offsetWidth;
      el.classList.add("is-restored");

      const headerHeight = dom.topHeader.getBoundingClientRect().height;
      const targetY = window.scrollY + el.getBoundingClientRect().top - headerHeight - 10;
      window.scrollTo({
        top: Math.max(0, targetY),
        behavior: options.smooth ? "smooth" : "auto",
      });
      updateCountsAndProgress(match.paragraphNumber);
    });
  }

  async function renderTimeline(options = {}) {
    if (activeTab !== "reader") return;

    if (searchQuery.trim() && searchScope === "book" && selectedBook) {
      chapterMatches = [];
      activeMatchIndex = -1;
      updateSearchMatchNav();
      dom.topSentinel.classList.add("hidden");
      dom.bottomSentinel.classList.add("hidden");
      dom.emptyState.classList.add("hidden");
      dom.endOfChapterFooter.classList.add("hidden");
      dom.filterStatusBanner.classList.add("hidden");
      await renderBookWideSearchResults(dom.timelineFeed, selectedBook, searchQuery.trim());
      updateCountsAndProgress();
      return;
    }

    filteredItems = computeFilteredItems();
    computeChapterMatches(searchQuery);

    let targetFocusIndex = options.focusIndex;
    if (options.jumpToFirstMatch && chapterMatches.length > 0) {
      activeMatchIndex = 0;
      targetFocusIndex = chapterMatches[0].itemIndex;
    }

    dom.timelineFeed.innerHTML = "";

    const total = filteredItems.length;
    let start = 0;
    let end = Math.min(total, BATCH_SIZE);

    if (Number.isFinite(targetFocusIndex) && targetFocusIndex >= 0) {
      if (targetFocusIndex > 45) {
        start = Math.max(0, targetFocusIndex - 15);
        end = Math.min(total, targetFocusIndex + 25);
      } else {
        end = Math.min(total, Math.max(BATCH_SIZE, targetFocusIndex + 15));
      }
    }

    renderStart = start;
    renderEnd = end;

    const frag = document.createDocumentFragment();
    for (let i = renderStart; i < renderEnd; i++) {
      frag.appendChild(renderItem(filteredItems[i]));
    }
    dom.timelineFeed.appendChild(frag);

    updateSearchMatchNav();
    updateFilterBanner();
    updateSentinelsAndFooter();
    updateCountsAndProgress();

    if (options.jumpToFirstMatch && chapterMatches.length > 0 && !options.skipAutoJump) {
      await jumpToMatch(0, { smooth: true });
    }
  }

  function appendNextBatch() {
    if (activeTab !== "reader" || (searchQuery.trim() && searchScope === "book")) return;
    if (renderEnd >= filteredItems.length) return;
    const nextEnd = Math.min(filteredItems.length, renderEnd + BATCH_SIZE);
    const frag = document.createDocumentFragment();
    for (let i = renderEnd; i < nextEnd; i++) {
      frag.appendChild(renderItem(filteredItems[i]));
    }
    dom.timelineFeed.appendChild(frag);
    renderEnd = nextEnd;
    updateSentinelsAndFooter();
  }

  function prependPreviousBatch() {
    if (renderStart <= 0) return;
    const nextStart = Math.max(0, renderStart - BATCH_SIZE);
    const prevScrollHeight = document.documentElement.scrollHeight;
    const prevScrollY = window.scrollY;

    const frag = document.createDocumentFragment();
    for (let i = nextStart; i < renderStart; i++) {
      frag.appendChild(renderItem(filteredItems[i]));
    }
    dom.timelineFeed.prepend(frag);
    renderStart = nextStart;

    const newScrollHeight = document.documentElement.scrollHeight;
    window.scrollTo(0, prevScrollY + (newScrollHeight - prevScrollHeight));
    updateSentinelsAndFooter();
  }

  // =========================================================
  // Ações do Usuário (Curtir, Anotar, Excluir, Copiar)
  // =========================================================

  function ensureInteractionEntry(post) {
    const chState = getChapterState(post.bookId, post.chapterId);
    if (!chState.interactions[post.id]) {
      chState.interactions[post.id] = {
        liked: false,
        likes: 0,
        comments: [],
        textSnapshot: post.text,
        paragraphNumber: post.paragraphNumber,
      };
    }
    return chState.interactions[post.id];
  }

  function pruneInteractionIfEmpty(bookId, chapterId, postId) {
    const chState = getChapterState(bookId, chapterId);
    const entry = chState.interactions[postId];
    if (!entry) return;
    if (!entry.liked && (!entry.likes || entry.likes <= 0) && (!entry.comments || entry.comments.length === 0)) {
      delete chState.interactions[postId];
    }
  }

  async function toggleLike(bookId, chapterId, postId) {
    const post = await findPostByCoords(bookId, chapterId, postId);
    if (!post) return;

    const entry = ensureInteractionEntry(post);
    if (entry.liked) {
      entry.liked = false;
      entry.likes = Math.max(0, (entry.likes || 1) - 1);
    } else {
      entry.liked = true;
      entry.likes = (entry.likes || 0) + 1;
    }

    const becameLiked = entry.liked;
    pruneInteractionIfEmpty(bookId, chapterId, postId);
    saveState();
    updateCountsAndProgress();

    if (activeTab === "reader" && activeFilter === "liked" && !becameLiked) {
      renderTimeline();
    } else {
      await refreshSinglePost(bookId, chapterId, postId, { justLiked: becameLiked });
    }
  }

  async function toggleComments(bookId, chapterId, postId) {
    const key = `${bookId}::${chapterId}::${postId}`;
    if (openThreads.has(key)) {
      openThreads.delete(key);
      await refreshSinglePost(bookId, chapterId, postId);
    } else {
      openThreads.add(key);
      await refreshSinglePost(bookId, chapterId, postId, { focusComposer: true });
    }
  }

  async function submitComment(post, rawText, audioTime) {
    const text = rawText.trim();
    if (!text) return;

    const entry = ensureInteractionEntry(post);
    entry.comments.push({
      id: `c_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      text,
      createdAt: new Date().toISOString(),
      audioTime: Number.isFinite(audioTime) ? audioTime : null,
    });
    openThreads.add(postCompositeKey(post));
    saveState();
    updateCountsAndProgress();
    await refreshSinglePost(post.bookId, post.chapterId, post.id, { focusComposer: true });
  }

  async function deleteComment(bookId, chapterId, postId, commentId) {
    const chState = getChapterState(bookId, chapterId);
    const entry = chState.interactions[postId];
    if (!entry || !Array.isArray(entry.comments)) return;

    entry.comments = entry.comments.filter((c) => c.id !== commentId);
    pruneInteractionIfEmpty(bookId, chapterId, postId);
    saveState();
    updateCountsAndProgress();

    if (activeTab === "reader" && activeFilter === "commented" && (!entry.comments || entry.comments.length === 0)) {
      renderTimeline();
    } else {
      await refreshSinglePost(bookId, chapterId, postId);
    }
    showToast("Anotação excluída");
  }

  async function copyParagraph(bookId, chapterId, postId) {
    const post = await findPostByCoords(bookId, chapterId, postId);
    if (!post) return;

    let copied = false;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(post.text);
        copied = true;
      } catch {
        copied = false;
      }
    }

    if (!copied) {
      const temp = document.createElement("textarea");
      temp.value = post.text;
      temp.setAttribute("readonly", "");
      temp.style.position = "fixed";
      temp.style.opacity = "0";
      document.body.appendChild(temp);
      temp.select();
      try {
        copied = document.execCommand("copy");
      } catch {
        copied = false;
      }
      temp.remove();
    }

    if (copied) {
      const btn = document.querySelector(
        `.share-btn[data-book-id="${CSS.escape(bookId)}"][data-chapter-id="${CSS.escape(chapterId)}"][data-post-id="${CSS.escape(postId)}"]`
      );
      if (btn) {
        btn.classList.add("copied");
        btn.innerHTML = `<span class="action-icon-wrap">${ICONS.check}</span><span class="action-count">Copiado</span>`;
        setTimeout(() => {
          if (document.body.contains(btn)) {
            btn.classList.remove("copied");
            btn.innerHTML = `<span class="action-icon-wrap">${ICONS.share}</span><span class="action-count"></span>`;
          }
        }, 1600);
      }
      showToast("Parágrafo copiado!");
    } else {
      showToast("Não foi possível copiar.");
    }
  }

  // =========================================================
  // Posição de Leitura e Salto para Trecho
  // =========================================================

  function captureCurrentReadingPosition() {
    if (
      isRestoring ||
      activeTab !== "reader" ||
      !selectedBook ||
      !selectedChapter ||
      activeFilter !== "all" ||
      searchQuery.trim() !== ""
    ) {
      return;
    }

    const headerHeight = dom.topHeader.getBoundingClientRect().height;
    const postEls = dom.timelineFeed.querySelectorAll(".post-card");
    if (postEls.length === 0) return;

    let activeEl = postEls[0];
    for (const el of postEls) {
      const rect = el.getBoundingClientRect();
      if (rect.bottom > headerHeight + 12) {
        activeEl = el;
        break;
      }
      activeEl = el;
    }

    const postId = activeEl.dataset.postId;
    const paragraphNumber = Number(activeEl.dataset.paragraphNumber) || 1;
    const rect = activeEl.getBoundingClientRect();
    const offset = Math.round(rect.top - headerHeight);

    const isAtBottom =
      window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 24;
    const effectiveParagraph = isAtBottom ? currentChapterData.posts.length : paragraphNumber;

    const chState = getChapterState(selectedBook.id, selectedChapter.id);
    chState.readingPosition = {
      postId,
      index: Math.max(0, paragraphNumber - 1),
      offset,
    };

    updateCountsAndProgress(effectiveParagraph);

    clearTimeout(scrollSaveTimer);
    scrollSaveTimer = setTimeout(() => {
      saveState();
    }, 180);
  }

  function jumpToPostInCurrentChapter(targetPostId) {
    isRestoring = true;
    const targetPost = currentChapterData.posts.find((p) => p.id === targetPostId);
    if (!targetPost) {
      restoreReadingPosition({ silent: true });
      return;
    }

    const itemIndex = currentChapterData.timelineItems.findIndex(
      (item) => item.type === "post" && item.id === targetPost.id
    );

    renderTimeline({ focusIndex: itemIndex });

    requestAnimationFrame(() => {
      const el = dom.timelineFeed.querySelector(`[data-post-id="${CSS.escape(targetPost.id)}"]`);
      if (el) {
        const headerHeight = dom.topHeader.getBoundingClientRect().height;
        const targetY = window.scrollY + el.getBoundingClientRect().top - headerHeight - 12;
        window.scrollTo(0, Math.max(0, targetY));
        el.classList.add("is-restored");
        updateCountsAndProgress(targetPost.paragraphNumber);
      }
      setTimeout(() => {
        isRestoring = false;
      }, 120);
    });
  }

  function restoreReadingPosition(options = {}) {
    if (!selectedBook || !selectedChapter) return;
    isRestoring = true;
    const chState = getChapterState(selectedBook.id, selectedChapter.id);
    const pos = chState.readingPosition;

    let targetPostIndex = -1;
    if (pos && pos.postId) {
      targetPostIndex = currentChapterData.posts.findIndex((p) => p.id === pos.postId);
    }
    if (targetPostIndex === -1 && pos && Number.isFinite(pos.index) && pos.index > 0) {
      targetPostIndex = Math.min(currentChapterData.posts.length - 1, pos.index);
    }

    if (targetPostIndex <= 0) {
      renderTimeline();
      window.scrollTo(0, 0);
      updateCountsAndProgress(currentChapterData.posts.length > 0 ? 1 : 0);
      isRestoring = false;
      return;
    }

    const targetPost = currentChapterData.posts[targetPostIndex];
    const itemIndex = currentChapterData.timelineItems.findIndex(
      (item) => item.type === "post" && item.id === targetPost.id
    );

    renderTimeline({ focusIndex: itemIndex });

    requestAnimationFrame(() => {
      const el = dom.timelineFeed.querySelector(`[data-post-id="${CSS.escape(targetPost.id)}"]`);
      if (el) {
        const headerHeight = dom.topHeader.getBoundingClientRect().height;
        const desiredOffset = Number.isFinite(pos.offset) ? pos.offset : 0;
        const targetY = window.scrollY + el.getBoundingClientRect().top - headerHeight - desiredOffset;
        window.scrollTo(0, Math.max(0, targetY));
        el.classList.add("is-restored");
        updateCountsAndProgress(targetPost.paragraphNumber);
        if (!options.silent) {
          showToast(`Retomando: Cap. ${selectedChapter.number} · §${targetPost.paragraphNumber}`);
        }
      }
      setTimeout(() => {
        isRestoring = false;
      }, 120);
    });
  }

  // =========================================================
  // Exportar e Importar Backup (.json)
  // =========================================================

  function exportBackup() {
    const payload = {
      app: "audiobook-timeline",
      version: 2,
      exportedAt: new Date().toISOString(),
      theme: state.theme,
      playbackRate: state.playbackRate,
      navigation: state.navigation,
      books: state.books,
    };

    const json = JSON.stringify(payload, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);

    const today = new Date().toISOString().slice(0, 10);
    const link = document.createElement("a");
    link.href = url;
    link.download = `backup-audiobooks-${today}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);

    showToast("Backup exportado!");
  }

  function importBackupFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onerror = () => {
      showToast("Não foi possível ler o arquivo selecionado.");
      dom.importFileInput.value = "";
    };
    reader.onload = async () => {
      try {
        const parsed = JSON.parse(String(reader.result || ""));
        if (!parsed || typeof parsed !== "object" || (!parsed.books && !parsed.interactions)) {
          throw new Error("Formato inválido");
        }

        state = normalizeState(parsed);
        chapterCache.clear();
        applyTheme(state.theme);

        selectedBook = catalog.find((b) => b.id === state.navigation.bookId) || catalog[0] || null;
        selectedChapter =
          (selectedBook && selectedBook.chapters.find((c) => c.id === state.navigation.chapterId)) || null;
        const importedAt = Date.now();
        state.updatedAt = importedAt;
        for (const [bookId, bookState] of Object.entries(state.books)) {
          for (const [chapterId, chapterState] of Object.entries(bookState.chapters)) {
            if (
              chapterState.audioTime > 0 ||
              chapterState.readingPosition.postId ||
              chapterState.readingPosition.index > 0 ||
              Object.keys(chapterState.interactions).length > 0
            ) {
              chapterState.updatedAt = importedAt;
              cloudDirtyChapters.add(`${bookId}::${chapterId}`);
            }
          }
        }
        saveState();

        let targetTab = state.navigation.tab || "books";
        if (targetTab === "reader" && (!selectedBook || !selectedChapter)) targetTab = "chapters";
        if (targetTab === "chapters" && !selectedBook) targetTab = "books";

        await switchTab(targetTab, { silent: true });

        let likesTotal = 0;
        let commentsTotal = 0;
        for (const bookEntry of Object.values(state.books)) {
          for (const chEntry of Object.values(bookEntry.chapters || {})) {
            for (const inter of Object.values(chEntry.interactions || {})) {
              if (inter.liked || inter.likes > 0) likesTotal++;
              if (inter.comments) commentsTotal += inter.comments.length;
            }
          }
        }
        showToast(`Backup importado (${likesTotal} curtidas, ${commentsTotal} anotações)`);
      } catch {
        const isTxt = file.name && file.name.toLowerCase().endsWith(".txt");
        showToast(
          isTxt
            ? "Esse botão importa backup (.json). Para adicionar capítulos, cadastre o .txt em books.js."
            : "Arquivo de backup inválido."
        );
      } finally {
        dom.importFileInput.value = "";
      }
    };
    reader.readAsText(file, "utf-8");
  }

  // =========================================================
  // Eventos da Interface
  // =========================================================

  function updateFilterTabsUI() {
    for (const tab of dom.filterTabBtns) {
      tab.classList.toggle("active", tab.dataset.filter === activeFilter);
    }
  }

  function updateSearchScopeUI() {
    dom.scopeChapterBtn.classList.toggle("active", searchScope === "chapter");
    dom.scopeBookBtn.classList.toggle("active", searchScope === "book");
    if (activeTab === "reader") {
      dom.searchInput.placeholder =
        searchScope === "book"
          ? "Buscar termo falado em todo o livro..."
          : "Buscar termo falado neste capítulo...";
    }
  }

  async function resetFilters(options = {}) {
    activeFilter = "all";
    searchQuery = "";
    dom.searchInput.value = "";
    dom.clearSearchBtn.classList.add("hidden");
    updateFilterTabsUI();

    if (options.skipRender) return;
    if (activeTab === "chapters") {
      await renderChaptersView();
    } else if (activeTab === "reader") {
      await renderTimeline();
      window.scrollTo(0, 0);
    }
  }

  function focusSearchLupa() {
    if (activeTab === "books") {
      if (selectedBook) {
        switchTab("chapters").then(() => {
          dom.searchInput.focus();
          dom.searchInput.select();
        });
      }
      return;
    }
    dom.searchInput.focus();
    dom.searchInput.select();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function handleFeedActionClick(e) {
    const btn = e.target.closest("[data-action]");
    if (!btn) return;

    const { action, bookId, chapterId, postId, commentId } = btn.dataset;
    if (action === "toggle-like") {
      toggleLike(bookId, chapterId, postId);
    } else if (action === "toggle-comments") {
      toggleComments(bookId, chapterId, postId);
    } else if (action === "delete-comment") {
      deleteComment(bookId, chapterId, postId, commentId);
    } else if (action === "share-post") {
      copyParagraph(bookId, chapterId, postId);
    }
  }

  function setupEvents() {
    dom.cloudAuthBtn.addEventListener("click", async () => {
      const cloud = window.FirebaseCloud;
      if (!cloud || !cloud.configured) {
        showToast((cloud && cloud.error) || "Configure o Firebase seguindo o arquivo FIREBASE_SETUP.md.");
        return;
      }
      if (FirebaseCloud.currentUser) {
        if (!cloudSyncReady) {
          await synchronizeCloudProgress(FirebaseCloud.currentUser);
          return;
        }
        try {
          await FirebaseCloud.signOut();
          cloudSyncReady = false;
          showToast("Você saiu da sincronização na nuvem.");
        } catch (error) {
          console.error("Falha ao sair da conta Firebase.", error);
          showToast("Não foi possível sair da conta.");
        }
        return;
      }
      openCloudAuthDialog();
    });

    dom.cloudAuthForm.addEventListener("submit", handleCloudAuthSubmit);
    dom.cloudAuthCancelBtn.addEventListener("click", () => dom.cloudAuthDialog.close());

    // Abas principais
    for (const tabBtn of dom.navTabs) {
      tabBtn.addEventListener("click", () => {
        if (!tabBtn.disabled) {
          switchTab(tabBtn.dataset.tab);
        }
      });
    }

    // Delegação nos feeds
    dom.timelineFeed.addEventListener("click", handleFeedActionClick);
    dom.bookSearchResults.addEventListener("click", handleFeedActionClick);

    // Lupa no cabeçalho e no player
    dom.headerSearchBtn.addEventListener("click", focusSearchLupa);
    dom.playerSearchBtn.addEventListener("click", focusSearchLupa);

    // Busca em tempo real
    let searchDebounce = null;
    dom.searchInput.addEventListener("input", () => {
      searchQuery = dom.searchInput.value;
      dom.clearSearchBtn.classList.toggle("hidden", searchQuery.trim().length === 0);
      clearTimeout(searchDebounce);
      searchDebounce = setTimeout(async () => {
        if (activeTab === "chapters") {
          await renderChaptersView();
        } else if (activeTab === "reader") {
          await renderTimeline();
          window.scrollTo(0, 0);
        }
      }, 120);
    });

    dom.clearSearchBtn.addEventListener("click", async () => {
      await resetFilters();
      dom.searchInput.focus();
    });

    // Escopo da busca (Neste capítulo vs Livro todo)
    dom.scopeChapterBtn.addEventListener("click", () => {
      if (searchScope === "chapter") return;
      searchScope = "chapter";
      updateSearchScopeUI();
      if (activeTab === "reader") renderTimeline();
    });

    dom.scopeBookBtn.addEventListener("click", () => {
      if (searchScope === "book") return;
      searchScope = "book";
      updateSearchScopeUI();
      if (activeTab === "reader") renderTimeline();
    });

    // Filtros dentro do capítulo
    for (const tab of dom.filterTabBtns) {
      tab.addEventListener("click", () => {
        const nextFilter = tab.dataset.filter;
        if (nextFilter === activeFilter) return;
        activeFilter = nextFilter;
        updateFilterTabsUI();
        renderTimeline();
        window.scrollTo(0, 0);
      });
    }

    dom.resetFiltersBtn.addEventListener("click", () => resetFilters());
    
    // Navegação entre ocorrências da busca
    dom.prevMatchBtn.addEventListener("click", () => {
      jumpToMatch(activeMatchIndex - 1, { smooth: true });
    });
    dom.nextMatchBtn.addEventListener("click", () => {
      jumpToMatch(activeMatchIndex + 1, { smooth: true });
    });
    
    // Teclas de atalho para navegação (Enter e Shift+Enter)
    dom.timelineFeed.addEventListener("keydown", (e) => {
      if (e.target.tagName === "TEXTAREA" || e.target.tagName === "INPUT") return;
      
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        if (chapterMatches.length > 0) {
          jumpToMatch(activeMatchIndex + 1, { smooth: true });
        }
      } else if (e.key === "Enter" && e.shiftKey) {
        e.preventDefault();
        if (chapterMatches.length > 0) {
          jumpToMatch(activeMatchIndex - 1, { smooth: true });
        }
      }
    });
    
    // Próximo capítulo
    dom.nextChapterBtn.addEventListener("click", () => {
      if (!selectedBook || !selectedChapter) return;
      const idx = selectedBook.chapters.findIndex((c) => c.id === selectedChapter.id);
      const nextCh = idx >= 0 ? selectedBook.chapters[idx + 1] : null;
      if (nextCh) {
        selectedChapter = nextCh;
        switchTab("reader");
      }
    });

    // Tema claro/escuro
    dom.themeToggleBtn.addEventListener("click", () => {
      state.theme = state.theme === "dark" ? "light" : "dark";
      applyTheme(state.theme);
      saveState();
      showToast(state.theme === "dark" ? "Tema escuro ativado" : "Tema claro ativado");
    });

    // Exportar / Importar backup
    dom.exportBtn.addEventListener("click", exportBackup);
    dom.importBtn.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        dom.importFileInput.click();
      }
    });
    dom.importFileInput.addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      importBackupFile(file);
    });

    // Player de Audiobook
    const audio = dom.audioElement;
    dom.audioPlayBtn.addEventListener("click", () => {
      if (!audioLoadedSrc || audioHasError) return;
      if (audio.paused) {
        audio.play().catch(() => showToast("Não foi possível reproduzir o áudio."));
      } else {
        audio.pause();
      }
    });

    dom.audioBackBtn.addEventListener("click", () => {
      if (!audioLoadedSrc || audioHasError) return;
      audio.currentTime = Math.max(0, (audio.currentTime || 0) - 15);
      persistAudioTime(true);
    });

    dom.audioFwdBtn.addEventListener("click", () => {
      if (!audioLoadedSrc || audioHasError) return;
      const limit = Number.isFinite(audio.duration) ? audio.duration : (audio.currentTime || 0) + 15;
      audio.currentTime = Math.min(limit, (audio.currentTime || 0) + 15);
      persistAudioTime(true);
    });

    dom.audioSpeedBtn.addEventListener("click", () => {
      const idx = PLAYBACK_RATES.indexOf(state.playbackRate);
      const next = PLAYBACK_RATES[(idx + 1) % PLAYBACK_RATES.length];
      state.playbackRate = next;
      audio.playbackRate = next;
      dom.audioSpeedBtn.textContent = `${next}x`;
      saveState();
    });

    dom.audioSeekSlider.addEventListener("input", () => {
      if (!audioLoadedSrc || audioHasError) return;
      const target = Number(dom.audioSeekSlider.value) || 0;
      audio.currentTime = target;
      dom.audioCurrentTime.textContent = formatAudioTime(target);
    });

    dom.audioSeekSlider.addEventListener("change", () => {
      persistAudioTime(true);
    });

    audio.addEventListener("play", updatePlayPauseIcons);
    audio.addEventListener("pause", () => {
      updatePlayPauseIcons();
      persistAudioTime(true);
    });
    audio.addEventListener("ended", () => {
      updatePlayPauseIcons();
      persistAudioTime(true);
    });
    audio.addEventListener("timeupdate", () => {
      const cur = audio.currentTime || 0;
      dom.audioCurrentTime.textContent = formatAudioTime(cur);
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        dom.audioSeekSlider.max = String(audio.duration);
        dom.audioSeekSlider.value = String(cur);
      }
      persistAudioTime(false);
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") queueCloudProgressSave(true);
    });
    audio.addEventListener("error", () => {
      if (!audioLoadedSrc) return;
      audioHasError = true;
      setAudioControlsEnabled(false);
      updatePlayPauseIcons();
      dom.audioTrackStatus.classList.add("is-error");
      dom.audioTrackStatus.textContent = `Áudio não encontrado: ${audioLoadedSrc}`;
    });

    // Carregamento gradual
    dom.loadPrevBtn.addEventListener("click", prependPreviousBatch);

    if ("IntersectionObserver" in window) {
      const bottomObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) {
              appendNextBatch();
            }
          }
        },
        { rootMargin: "420px 0px" }
      );
      bottomObserver.observe(dom.bottomSentinel);
    }

    // Rastreio da posição de leitura
    let ticking = false;
    window.addEventListener(
      "scroll",
      () => {
        if (ticking) return;
        ticking = true;
        requestAnimationFrame(() => {
          captureCurrentReadingPosition();
          ticking = false;
        });
      },
      { passive: true }
    );
  }

  // =========================================================
  // Boot
  // =========================================================

  async function init() {
    applyTheme(state.theme);
    setupEvents();
    updateSearchScopeUI();
    await switchTab(activeTab, { skipSave: true });

    if (!window.FirebaseCloud) {
      setCloudButtonState(null);
      return;
    }
    if (!FirebaseCloud.configured) {
      setCloudButtonState(null);
      return;
    }

    FirebaseCloud.onAuthStateChanged(synchronizeCloudProgress);
    if (FirebaseCloud.isEmailSignInLink()) {
      const pendingEmail = FirebaseCloud.getPendingEmail();
      if (pendingEmail) {
        try {
          await FirebaseCloud.completeEmailSignIn(pendingEmail);
          showToast("Acesso confirmado. Carregando seu progresso...");
        } catch (error) {
          console.error("Falha ao confirmar o link de acesso.", error);
          openCloudAuthDialog("complete", pendingEmail);
        }
      } else {
        openCloudAuthDialog("complete");
      }
    }
  }

  init();
})();
