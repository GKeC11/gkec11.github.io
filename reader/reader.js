const PREFS_STORAGE_KEY = "ebook_reader_prefs";

function readPreferences() {
  const defaults = { theme: "sepia", font: "serif", fontSize: 18 };
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    return {
      theme: ["light", "sepia", "coal", "navy"].includes(parsed.theme) ? parsed.theme : defaults.theme,
      font: ["serif", "sans"].includes(parsed.font) ? parsed.font : defaults.font,
      fontSize: Number.isFinite(parsed.fontSize) ? Math.min(24, Math.max(14, parsed.fontSize)) : defaults.fontSize,
    };
  } catch {
    return defaults;
  }
}

function applyReadingPreferences(preferences) {
  const root = document.documentElement;
  root.setAttribute("data-theme", preferences.theme);
  root.setAttribute("data-font", preferences.font);
  root.style.setProperty("--reader-font-size", `${preferences.fontSize}px`);
  try {
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(preferences));
  } catch {
    // Ignore storage quota errors in private browsing mode
  }
  document.querySelectorAll("[data-pref-theme]").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-pref-theme") === preferences.theme);
  });
  document.querySelectorAll("[data-pref-font]").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-pref-font") === preferences.font);
  });
  const sizeLabel = document.getElementById("reader-font-size-label");
  if (sizeLabel) {
    sizeLabel.textContent = `${preferences.fontSize}px`;
  }
}

function saveReadingProgress(bookSlug, chapterId, scrollRatio) {
  if (!bookSlug || !chapterId) return;
  const article = document.querySelector(".chapter-article");
  const chapterTitle =
    (article && article.getAttribute("data-chapter-title")) ||
    (document.querySelector(".chapter-article h1") && document.querySelector(".chapter-article h1").textContent) ||
    document.title;
  const payload = {
    chapterId,
    chapterTitle: chapterTitle.trim(),
    path: window.location.pathname,
    scrollRatio: Math.max(0, Math.min(1, scrollRatio)),
    updatedAt: Date.now(),
  };
  try {
    localStorage.setItem(`ebook_progress_${bookSlug}`, JSON.stringify(payload));
  } catch {
    // Ignore private mode restrictions
  }
}

function restoreReadingProgress(bookSlug, chapterId) {
  if (!bookSlug || !chapterId || window.location.hash) return;
  try {
    const raw = localStorage.getItem(`ebook_progress_${bookSlug}`);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (saved && saved.chapterId === chapterId && saved.scrollRatio > 0.02) {
      const maxScroll = document.documentElement.scrollHeight - window.innerHeight;
      if (maxScroll > 0) {
        window.scrollTo({ top: Math.round(maxScroll * saved.scrollRatio), behavior: "instant" });
      }
    }
  } catch {
    // Ignore malformed saved state
  }
}

function bindChapterKeyboardNav() {
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const tag = event.target && event.target.tagName ? event.target.tagName.toLowerCase() : "";
    if (tag === "input" || tag === "textarea" || tag === "select" || (event.target && event.target.isContentEditable)) {
      return;
    }
    const modalOpen = document.querySelector(".search-modal.open, .figure-lightbox.open, .repo-sync-modal.open");
    if (modalOpen) return;

    if (event.key === "ArrowLeft") {
      const prev = document.querySelector("a[data-nav-prev]");
      if (prev && prev.getAttribute("href")) {
        window.location.href = prev.getAttribute("href");
      }
    } else if (event.key === "ArrowRight") {
      const next = document.querySelector("a[data-nav-next]");
      if (next && next.getAttribute("href")) {
        window.location.href = next.getAttribute("href");
      }
    }
  });
}

function initFigureLightbox() {
  const figures = document.querySelectorAll(".book-figure img, .chapter-article img[data-zoomable]");
  if (!figures.length) return;

  const overlay = document.createElement("div");
  overlay.className = "figure-lightbox";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-label", "插图原图预览");
  const previewImg = document.createElement("img");
  overlay.appendChild(previewImg);
  document.body.appendChild(overlay);

  const closeLightbox = () => {
    overlay.classList.remove("open");
    previewImg.removeAttribute("src");
  };

  figures.forEach((img) => {
    img.addEventListener("click", () => {
      previewImg.src = img.currentSrc || img.src;
      previewImg.alt = img.alt || "";
      overlay.classList.add("open");
    });
  });

  overlay.addEventListener("click", closeLightbox);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && overlay.classList.contains("open")) {
      closeLightbox();
    }
  });
}

let pagefindLoaded = false;

function initBookSearch() {
  const trigger = document.getElementById("reader-search-btn");
  const modal = document.getElementById("reader-search-modal");
  const closeBtn = document.getElementById("reader-search-close");
  const container = document.getElementById("reader-search-mount");
  if (!trigger || !modal || !container) return;

  const openSearch = () => {
    modal.classList.add("open");
    if (!pagefindLoaded) {
      pagefindLoaded = true;
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = "./search/pagefind-ui.css";
      document.head.appendChild(link);

      const script = document.createElement("script");
      script.src = "./search/pagefind-ui.js";
      script.onload = () => {
        if (window.PagefindUI) {
          new window.PagefindUI({
            element: "#reader-search-mount",
            bundlePath: "./search/",
            baseUrl: "./",
            showSubResults: true,
            showImages: false,
            translations: {
              placeholder: "搜索本书全文关键词…",
              zero_results: "未找到匹配“[SEARCH_TERM]”的段落",
            },
          });
          const input = container.querySelector("input");
          if (input) input.focus();
        }
      };
      script.onerror = () => {
        container.textContent = "本书全文搜索索引尚未生成或加载失败。";
      };
      document.head.appendChild(script);
    } else {
      const input = container.querySelector("input");
      if (input) input.focus();
    }
  };

  const closeSearch = () => modal.classList.remove("open");
  trigger.addEventListener("click", openSearch);
  if (closeBtn) closeBtn.addEventListener("click", closeSearch);
  modal.addEventListener("click", (event) => {
    if (event.target === modal) closeSearch();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && modal.classList.contains("open")) {
      closeSearch();
    }
  });
}

function mountToolbarAndOverlays(article) {
  if (document.querySelector(".reader-toolbar")) return;
  const bookTitle = article.getAttribute("data-book-title") || document.title;
  const chapterTitle = article.getAttribute("data-chapter-title") || "";

  const progressTrack = document.createElement("div");
  progressTrack.className = "reader-progress-track";
  progressTrack.innerHTML = `<div class="reader-progress-bar" id="reader-progress-bar"></div>`;

  const toolbar = document.createElement("header");
  toolbar.className = "reader-toolbar";
  toolbar.setAttribute("data-pagefind-ignore", "all");
  toolbar.innerHTML = `
    <div class="reader-toolbar-left">
      <button type="button" class="reader-btn" id="reader-toc-toggle" aria-label="切换目录栏">☰ 目录</button>
      <a class="reader-btn" href="/books/">← 书架</a>
      <span class="reader-toolbar-title">${bookTitle}${chapterTitle ? " · " + chapterTitle : ""}</span>
    </div>
    <div class="reader-toolbar-right">
      <button type="button" class="reader-btn" id="reader-search-btn">🔍 搜索</button>
      <button type="button" class="reader-btn" id="reader-annotations-btn">📝 批注</button>
      <button type="button" class="reader-btn" id="reader-prefs-btn">Aa 排版</button>
    </div>
  `;

  const popover = document.createElement("div");
  popover.className = "prefs-popover";
  popover.id = "reader-prefs-popover";
  popover.setAttribute("data-pagefind-ignore", "all");
  popover.innerHTML = `
    <div class="prefs-group">
      <span class="prefs-label">阅读主题</span>
      <div class="prefs-row">
        <button type="button" data-pref-theme="light">纯净白</button>
        <button type="button" data-pref-theme="sepia">羊皮纸</button>
        <button type="button" data-pref-theme="coal">炭黑</button>
        <button type="button" data-pref-theme="navy">深藏青</button>
      </div>
    </div>
    <div class="prefs-group">
      <span class="prefs-label">正文字体</span>
      <div class="prefs-row">
        <button type="button" data-pref-font="serif">衬线宋体</button>
        <button type="button" data-pref-font="sans">现代黑体</button>
      </div>
    </div>
    <div class="prefs-group">
      <span class="prefs-label">字号大小 (<span id="reader-font-size-label">18px</span>)</span>
      <div class="prefs-row">
        <button type="button" id="reader-font-dec">A-</button>
        <button type="button" id="reader-font-reset">默认</button>
        <button type="button" id="reader-font-inc">A+</button>
      </div>
    </div>
  `;

  const searchModal = document.createElement("div");
  searchModal.className = "search-modal";
  searchModal.id = "reader-search-modal";
  searchModal.setAttribute("data-pagefind-ignore", "all");
  searchModal.innerHTML = `
    <div class="search-dialog">
      <div class="search-dialog-header">
        <strong>搜索本书全文</strong>
        <button type="button" class="reader-btn" id="reader-search-close">关闭</button>
      </div>
      <div id="reader-search-mount"></div>
    </div>
  `;

  document.body.prepend(toolbar);
  document.body.prepend(progressTrack);
  document.body.appendChild(popover);
  document.body.appendChild(searchModal);
}

function initReader() {
  const article = document.querySelector(".chapter-article");
  if (!article) return;

  mountToolbarAndOverlays(article);

  let currentPrefs = readPreferences();
  applyReadingPreferences(currentPrefs);

  const bookSlug = article.getAttribute("data-book-slug") || "";
  const chapterId = article.getAttribute("data-chapter-id") || "";

  const tocToggle = document.getElementById("reader-toc-toggle");
  if (tocToggle) {
    tocToggle.addEventListener("click", () => {
      if (window.innerWidth <= 900) {
        document.body.classList.toggle("mobile-toc-open");
      } else {
        document.body.classList.toggle("sidebar-collapsed");
      }
    });
  }

  const prefsBtn = document.getElementById("reader-prefs-btn");
  const prefsPopover = document.getElementById("reader-prefs-popover");
  if (prefsBtn && prefsPopover) {
    prefsBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      prefsPopover.classList.toggle("open");
    });
    document.addEventListener("click", (e) => {
      if (!prefsPopover.contains(e.target) && e.target !== prefsBtn) {
        prefsPopover.classList.remove("open");
      }
    });
  }

  document.querySelectorAll("[data-pref-theme]").forEach((btn) => {
    btn.addEventListener("click", () => {
      currentPrefs = { ...currentPrefs, theme: btn.getAttribute("data-pref-theme") };
      applyReadingPreferences(currentPrefs);
    });
  });

  document.querySelectorAll("[data-pref-font]").forEach((btn) => {
    btn.addEventListener("click", () => {
      currentPrefs = { ...currentPrefs, font: btn.getAttribute("data-pref-font") };
      applyReadingPreferences(currentPrefs);
    });
  });

  const decBtn = document.getElementById("reader-font-dec");
  const incBtn = document.getElementById("reader-font-inc");
  const resetBtn = document.getElementById("reader-font-reset");
  if (decBtn) {
    decBtn.addEventListener("click", () => {
      currentPrefs = { ...currentPrefs, fontSize: Math.max(14, currentPrefs.fontSize - 1) };
      applyReadingPreferences(currentPrefs);
    });
  }
  if (incBtn) {
    incBtn.addEventListener("click", () => {
      currentPrefs = { ...currentPrefs, fontSize: Math.min(24, currentPrefs.fontSize + 1) };
      applyReadingPreferences(currentPrefs);
    });
  }
  if (resetBtn) {
    resetBtn.addEventListener("click", () => {
      currentPrefs = { ...currentPrefs, fontSize: 18 };
      applyReadingPreferences(currentPrefs);
    });
  }

  restoreReadingProgress(bookSlug, chapterId);

  const progressBar = document.getElementById("reader-progress-bar");
  let scrollTimer = null;
  const onScroll = () => {
    const maxScroll = document.documentElement.scrollHeight - window.innerHeight;
    const ratio = maxScroll > 0 ? Math.min(1, Math.max(0, window.scrollY / maxScroll)) : 0;
    if (progressBar) {
      progressBar.style.width = `${(ratio * 100).toFixed(1)}%`;
    }
    if (scrollTimer) clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      saveReadingProgress(bookSlug, chapterId, ratio);
    }, 220);
  };
  window.addEventListener("scroll", onScroll, { passive: true });
  if (chapterId && chapterId !== "index") {
    saveReadingProgress(bookSlug, chapterId, 0);
  }

  bindChapterKeyboardNav();
  initFigureLightbox();
  initBookSearch();
  import("/reader/annotations.js")
    .then((mod) => {
      if (mod && typeof mod.initAnnotations === "function") {
        return mod.initAnnotations(article);
      }
    })
    .catch((err) => {
      console.error("Failed to initialize reader annotations:", err);
    });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initReader);
} else {
  initReader();
}
