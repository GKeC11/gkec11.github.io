import { escapeHtml, renderAnnotationMarkdown } from "./markdown.js";
import {
  extractSelectionAnchor,
  highlightActiveAnchor,
  clearActiveHighlight,
} from "./anchoring.js";
import {
  readRepoSyncConfig,
  saveRepoSyncConfig,
  hasRepoSyncToken,
  loadBookAnnotations,
  upsertBookAnnotation,
  removeBookAnnotation,
  pushAnnotationsToRepo,
} from "./annotation-store.js";

export async function loadChapterOrderMap() {
  const orderMap = new Map();
  try {
    const response = await fetch("./book.json", { cache: "no-cache" });
    if (!response.ok) {
      return orderMap;
    }
    const bookData = await response.json();
    const chapters = Array.isArray(bookData?.chapters) ? bookData.chapters : [];
    chapters.forEach((ch, idx) => {
      if (ch && typeof ch.id === "string" && ch.id) {
        orderMap.set(ch.id, {
          index: Number.isFinite(Number(ch.index)) ? Number(ch.index) : idx,
          title: typeof ch.title === "string" && ch.title ? ch.title : ch.id,
          fileName:
            typeof ch.fileName === "string" && ch.fileName
              ? ch.fileName
              : `${ch.id}.html`,
        });
      }
    });
  } catch {
    // Fall back to lexical chapterId ordering when book.json is unavailable
  }
  return orderMap;
}

export function mountAnnotationsPanelAndModals(isIndexPage = false) {
  let panel = document.getElementById("reader-annotations-panel");
  if (!panel) {
    panel = document.createElement("aside");
    panel.className = "reader-annotations-panel";
    panel.id = "reader-annotations-panel";
    panel.setAttribute("data-pagefind-ignore", "all");
    panel.setAttribute("data-annotation-ignore", "true");
    panel.setAttribute("aria-label", "阅读批注面板");

    const chapterTabHtml = isIndexPage
      ? ""
      : `<button type="button" class="annotations-tab-btn active" data-ann-tab="chapter">本章 (0)</button>`;
    const bookTabActiveCls = isIndexPage ? " active" : "";

    panel.innerHTML = `
      <div class="annotations-header">
        <div class="annotations-tabs" role="tablist">
          ${chapterTabHtml}
          <button type="button" class="annotations-tab-btn${bookTabActiveCls}" data-ann-tab="book">全书 (0)</button>
        </div>
        <div class="annotations-header-actions">
          <button type="button" class="annotations-icon-btn" id="reader-annotations-refresh" title="从仓库刷新同步">↻</button>
          <button type="button" class="annotations-icon-btn" id="reader-annotations-close" aria-label="收起批注栏" title="收起批注栏">✕</button>
        </div>
      </div>
      <div class="annotations-sync-bar" id="reader-annotations-sync-bar" data-sync-state="local_only">
        <span class="annotations-sync-status" id="reader-annotations-sync-status" data-sync-state="local_only">本地模式（未配仓库同步）</span>
        <button type="button" class="annotations-sync-config-btn" id="reader-repo-sync-open">⚙ 仓库同步</button>
      </div>
      <div class="annotations-body" id="reader-annotations-body"></div>
    `;

    const layout = document.querySelector(".reader-layout");
    if (layout) {
      layout.appendChild(panel);
    } else {
      document.body.appendChild(panel);
    }
  }

  let selectionBar = document.getElementById("reader-selection-bar");
  if (!selectionBar) {
    selectionBar = document.createElement("div");
    selectionBar.className = "selection-action-bar";
    selectionBar.id = "reader-selection-bar";
    selectionBar.setAttribute("data-pagefind-ignore", "all");
    selectionBar.setAttribute("data-annotation-ignore", "true");
    selectionBar.innerHTML = `
      <button type="button" class="selection-annotate-btn" id="reader-selection-annotate-btn">批注</button>
    `;
    document.body.appendChild(selectionBar);
  }

  let syncModal = document.getElementById("reader-repo-sync-modal");
  if (!syncModal) {
    syncModal = document.createElement("div");
    syncModal.className = "repo-sync-modal";
    syncModal.id = "reader-repo-sync-modal";
    syncModal.setAttribute("data-pagefind-ignore", "all");
    syncModal.setAttribute("data-annotation-ignore", "true");
    syncModal.innerHTML = `
      <div class="repo-sync-dialog" role="dialog" aria-modal="true" aria-labelledby="repo-sync-title">
        <div class="repo-sync-header">
          <strong id="repo-sync-title">GitHub 仓库批注同步设置</strong>
          <button type="button" class="reader-btn" id="reader-repo-sync-close">关闭</button>
        </div>
        <form class="repo-sync-form" id="reader-repo-sync-form">
          <div class="repo-sync-field">
            <label class="repo-sync-label" for="repo-sync-token">Personal Access Token (Fine-grained PAT)</label>
            <input type="password" class="repo-sync-input" id="repo-sync-token" autocomplete="off" placeholder="github_pat_... 或 ghp_..." />
            <p class="repo-sync-help">仅保存在当前浏览器 localStorage 中。Fine-grained Token 只需授予目标仓库的 <code>Contents: Read and write</code> 权限，批注将同步至主仓 <code>annotations/&lt;bookSlug&gt;.json</code>。</p>
          </div>
          <div class="repo-sync-field">
            <label class="repo-sync-label" for="repo-sync-owner">仓库所有者 (Owner)</label>
            <input type="text" class="repo-sync-input" id="repo-sync-owner" placeholder="GKeC11" />
          </div>
          <div class="repo-sync-field">
            <label class="repo-sync-label" for="repo-sync-repo">仓库名称 (Repository)</label>
            <input type="text" class="repo-sync-input" id="repo-sync-repo" placeholder="gkec11.github.io" />
          </div>
          <div class="repo-sync-field">
            <label class="repo-sync-label" for="repo-sync-branch">目标分支 (Branch)</label>
            <input type="text" class="repo-sync-input" id="repo-sync-branch" placeholder="main" />
          </div>
          <div class="repo-sync-feedback" id="reader-repo-sync-feedback"></div>
          <div class="repo-sync-footer">
            <button type="button" class="annotation-btn-ghost" id="reader-repo-sync-clear">清除本地 Token</button>
            <button type="submit" class="annotation-btn-primary" id="reader-repo-sync-save">保存并同步</button>
          </div>
        </form>
      </div>
    `;
    document.body.appendChild(syncModal);
  }

  return { panel, selectionBar, syncModal };
}

function formatSyncStatusLabel(syncState, errorMessage, tokenConfigured) {
  if (syncState === "syncing") {
    return "正在与 GitHub 仓库同步…";
  }
  if (syncState === "synced") {
    return "已与 GitHub 仓库同步";
  }
  if (syncState === "error") {
    return errorMessage || "仓库同步失败，已保存在本地";
  }
  return tokenConfigured ? "待同步至仓库" : "仅本地缓存（未配仓库 Token）";
}

function sortAnnotationsForView(annotations, activeTab, chapterId, chapterOrderMap) {
  const filtered =
    activeTab === "chapter"
      ? annotations.filter((item) => item.chapterId === chapterId)
      : [...annotations];

  return filtered.sort((a, b) => {
    if (activeTab === "book" && a.chapterId !== b.chapterId) {
      const idxA = chapterOrderMap.has(a.chapterId)
        ? chapterOrderMap.get(a.chapterId).index
        : Number.MAX_SAFE_INTEGER;
      const idxB = chapterOrderMap.has(b.chapterId)
        ? chapterOrderMap.get(b.chapterId).index
        : Number.MAX_SAFE_INTEGER;
      if (idxA !== idxB) {
        return idxA - idxB;
      }
      const chCmp = String(a.chapterId || "").localeCompare(String(b.chapterId || ""));
      if (chCmp !== 0) {
        return chCmp;
      }
    }
    const offsetDiff = (a.anchor?.startOffset ?? 0) - (b.anchor?.startOffset ?? 0);
    if (offsetDiff !== 0) {
      return offsetDiff;
    }
    return (a.createdAt || 0) - (b.createdAt || 0);
  });
}

function setAnnotationsPanelOpen(articleElement, state, shouldOpen) {
  document.body.classList.toggle("annotations-open", shouldOpen);
  const toolbarBtn = document.getElementById("reader-annotations-btn");
  if (toolbarBtn) {
    toolbarBtn.classList.toggle("active", shouldOpen);
  }
  if (!shouldOpen) {
    state.activeAnnotationId = null;
    state.confirmDeleteId = null;
    if (!state.editingDraft) {
      clearActiveHighlight(articleElement);
    } else {
      state.editingDraft = null;
      clearActiveHighlight(articleElement);
    }
    renderAnnotationsPanel(articleElement, state);
  }
}

function updateToolbarAndTabCounts(state) {
  const totalCount = state.annotations.length;
  const chapterCount = state.annotations.filter(
    (item) => item.chapterId === state.chapterId,
  ).length;

  const toolbarBtn = document.getElementById("reader-annotations-btn");
  if (toolbarBtn) {
    toolbarBtn.textContent = totalCount > 0 ? `📝 批注 (${totalCount})` : "📝 批注";
  }

  const chapterTab = document.querySelector('[data-ann-tab="chapter"]');
  if (chapterTab) {
    chapterTab.textContent = `本章 (${chapterCount})`;
    chapterTab.classList.toggle("active", state.activeTab === "chapter");
  }

  const bookTab = document.querySelector('[data-ann-tab="book"]');
  if (bookTab) {
    bookTab.textContent = `全书 (${totalCount})`;
    bookTab.classList.toggle("active", state.activeTab === "book");
  }
}

function updateSyncStatusBar(state) {
  const bar = document.getElementById("reader-annotations-sync-bar");
  const statusEl = document.getElementById("reader-annotations-sync-status");
  if (!bar || !statusEl) return;

  const tokenConfigured = hasRepoSyncToken();
  const effectiveState = state.syncState || (tokenConfigured ? "synced" : "local_only");
  bar.setAttribute("data-sync-state", effectiveState);
  statusEl.setAttribute("data-sync-state", effectiveState);
  const text = formatSyncStatusLabel(effectiveState, state.syncError, tokenConfigured);
  statusEl.textContent = text;
  statusEl.title = text;
}

function renderEditorCardHtml(draft) {
  const pageTag =
    draft.anchor && Number.isInteger(draft.anchor.bookPage)
      ? `<span class="annotation-page-badge">P.${draft.anchor.bookPage}</span> `
      : "";
  const quoteText = escapeHtml(draft.anchor?.exact || "");
  const bodyValue = escapeHtml(draft.bodyMarkdown || "");
  const submitLabel = draft.id ? "更新批注" : "保存批注";

  return `
    <div class="annotation-editor-card" id="reader-annotation-editor">
      <blockquote class="annotation-editor-quote">${pageTag}${quoteText}</blockquote>
      <textarea class="annotation-textarea" id="reader-annotation-textarea" placeholder="记录你的理解或笔记（支持 Markdown，如 **加粗**、列表、\`代码\`）…">${bodyValue}</textarea>
      <div class="annotation-editor-footer">
        <span class="annotation-editor-hint">支持 Markdown · Ctrl+Enter 保存</span>
        <div class="annotation-editor-actions">
          <button type="button" class="annotation-btn-ghost" id="reader-annotation-cancel-btn">取消</button>
          <button type="button" class="annotation-btn-primary" id="reader-annotation-save-btn">${submitLabel}</button>
        </div>
      </div>
    </div>
  `;
}

function renderAnnotationCardHtml(annotation, state) {
  const isActive = state.activeAnnotationId === annotation.id;
  const isConfirmingDelete = state.confirmDeleteId === annotation.id;
  const activeClass = isActive ? " active" : "";

  const metaBadges = [];
  if (state.activeTab === "book") {
    const chInfo = state.chapterOrderMap.get(annotation.chapterId);
    const chLabel = chInfo?.title || annotation.chapterTitle || annotation.chapterId;
    if (chLabel) {
      metaBadges.push(`<span>${escapeHtml(chLabel)}</span>`);
    }
  } else if (annotation.anchor?.sectionTitle) {
    metaBadges.push(`<span>${escapeHtml(annotation.anchor.sectionTitle)}</span>`);
  }

  if (Number.isInteger(annotation.anchor?.bookPage)) {
    metaBadges.unshift(
      `<span class="annotation-page-badge">P.${annotation.anchor.bookPage}</span>`,
    );
  }

  const quoteHtml = annotation.anchor?.exact
    ? `<blockquote class="annotation-card-quote">${escapeHtml(annotation.anchor.exact)}</blockquote>`
    : "";
  const renderedBody = renderAnnotationMarkdown(annotation.bodyMarkdown || "");
  const deleteLabel = isConfirmingDelete ? "确认删除" : "删除";

  return `
    <article class="annotation-card${activeClass}" data-card-id="${escapeHtml(annotation.id)}">
      <div class="annotation-card-header">
        <div class="annotation-card-meta">${metaBadges.join("")}</div>
        <div class="annotation-card-actions">
          <button type="button" class="annotation-action-btn" data-card-action="edit" data-card-id="${escapeHtml(annotation.id)}">编辑</button>
          <button type="button" class="annotation-action-btn danger" data-card-action="delete" data-card-id="${escapeHtml(annotation.id)}">${deleteLabel}</button>
        </div>
      </div>
      ${quoteHtml}
      <div class="annotation-markdown-body">${renderedBody}</div>
    </article>
  `;
}

function renderAnnotationsPanel(articleElement, state) {
  updateToolbarAndTabCounts(state);
  updateSyncStatusBar(state);

  const container = document.getElementById("reader-annotations-body");
  if (!container) return;

  const visibleItems = sortAnnotationsForView(
    state.annotations,
    state.activeTab,
    state.chapterId,
    state.chapterOrderMap,
  );

  const parts = [];
  if (state.editingDraft) {
    parts.push(renderEditorCardHtml(state.editingDraft));
  }

  if (visibleItems.length === 0 && !state.editingDraft) {
    const emptyHint =
      state.isIndexPage || state.activeTab === "book"
        ? "本书暂无批注。<br/>在任意章节正文中划选文字，点击弹出的「批注」即可记录。"
        : "本章暂无批注。<br/>在正文中划选文字，点击弹出的「批注」即可记录笔记。";
    parts.push(`<div class="annotations-empty">${emptyHint}</div>`);
  } else {
    for (const item of visibleItems) {
      if (state.editingDraft && state.editingDraft.id === item.id) {
        continue;
      }
      parts.push(renderAnnotationCardHtml(item, state));
    }
  }

  container.innerHTML = parts.join("");

  if (state.editingDraft) {
    bindDraftEditorEvents(articleElement, state);
  }
}

function handleAsyncPushCompletion(state, articleElement, pushPromise) {
  if (!pushPromise) return;
  pushPromise.then((res) => {
    if (!res) return;
    state.syncState = res.syncState;
    state.syncError = res.errorMessage || "";
    if (Array.isArray(res.annotations)) {
      state.annotations = res.annotations;
    }
    updateToolbarAndTabCounts(state);
    updateSyncStatusBar(state);
  });
}

function bindDraftEditorEvents(articleElement, state) {
  const textarea = document.getElementById("reader-annotation-textarea");
  const saveBtn = document.getElementById("reader-annotation-save-btn");
  const cancelBtn = document.getElementById("reader-annotation-cancel-btn");

  const commitSave = () => {
    if (!state.editingDraft || !textarea) return;
    const rawMarkdown = textarea.value;
    if (!rawMarkdown.trim()) {
      textarea.focus();
      return;
    }

    const draft = state.editingDraft;
    const result = upsertBookAnnotation(state.bookSlug, {
      id: draft.id || undefined,
      bookSlug: state.bookSlug,
      chapterId: draft.chapterId,
      chapterTitle: draft.chapterTitle,
      anchor: draft.anchor,
      bodyMarkdown: rawMarkdown.trim(),
      createdAt: draft.createdAt,
    });

    state.annotations = result.annotations;
    state.editingDraft = null;
    state.activeAnnotationId = result.annotation.id;
    state.syncState = result.syncState;
    state.syncError = "";

    if (result.annotation.chapterId === state.chapterId) {
      highlightActiveAnchor(articleElement, result.annotation.anchor, result.annotation.id);
    } else {
      clearActiveHighlight(articleElement);
    }

    renderAnnotationsPanel(articleElement, state);
    handleAsyncPushCompletion(state, articleElement, result.pushPromise);
  };

  const cancelEdit = () => {
    state.editingDraft = null;
    state.activeAnnotationId = null;
    clearActiveHighlight(articleElement);
    renderAnnotationsPanel(articleElement, state);
  };

  if (saveBtn) {
    saveBtn.addEventListener("click", commitSave);
  }
  if (cancelBtn) {
    cancelBtn.addEventListener("click", cancelEdit);
  }
  if (textarea) {
    textarea.addEventListener("input", () => {
      if (state.editingDraft) {
        state.editingDraft.bodyMarkdown = textarea.value;
      }
    });
    textarea.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        event.preventDefault();
        commitSave();
      }
    });
  }
}

function syncActiveCardClasses(activeId) {
  document.querySelectorAll(".annotation-card[data-card-id]").forEach((el) => {
    el.classList.toggle("active", Boolean(activeId) && el.getAttribute("data-card-id") === activeId);
  });
}

export function activateAnnotationItem(articleElement, state, annotation) {
  if (!annotation) return;

  if (annotation.chapterId !== state.chapterId) {
    const chInfo = state.chapterOrderMap.get(annotation.chapterId);
    const targetFile = chInfo?.fileName || `${annotation.chapterId}.html`;
    window.location.href = `./${targetFile}#note-${encodeURIComponent(annotation.id)}`;
    return;
  }

  if (state.activeAnnotationId === annotation.id) {
    state.activeAnnotationId = null;
    clearActiveHighlight(articleElement);
    if (window.location.hash === `#note-${encodeURIComponent(annotation.id)}`) {
      history.replaceState(null, "", window.location.pathname + window.location.search);
    }
    syncActiveCardClasses(null);
    return;
  }

  state.activeAnnotationId = annotation.id;
  syncActiveCardClasses(annotation.id);
  const firstMark = highlightActiveAnchor(articleElement, annotation.anchor, annotation.id);
  if (firstMark) {
    firstMark.scrollIntoView({ behavior: "smooth", block: "center" });
  }
}

export function restoreHashTargetAnnotation(articleElement, state) {
  const hash = window.location.hash || "";
  if (!hash.startsWith("#note-")) {
    return false;
  }
  const targetId = decodeURIComponent(hash.slice("#note-".length)).trim();
  if (!targetId) {
    return false;
  }

  const targetAnnotation = state.annotations.find((item) => item.id === targetId);
  if (!targetAnnotation || targetAnnotation.chapterId !== state.chapterId) {
    return false;
  }

  state.activeTab = "chapter";
  setAnnotationsPanelOpen(articleElement, state, true);
  state.activeAnnotationId = targetAnnotation.id;
  renderAnnotationsPanel(articleElement, state);

  const firstMark = highlightActiveAnchor(
    articleElement,
    targetAnnotation.anchor,
    targetAnnotation.id,
  );
  if (firstMark) {
    requestAnimationFrame(() => {
      firstMark.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  }

  const cardEl = document.querySelector(
    `.annotation-card[data-card-id="${CSS.escape(targetAnnotation.id)}"]`,
  );
  if (cardEl) {
    cardEl.scrollIntoView({ behavior: "auto", block: "nearest" });
  }
  return true;
}

export function bindSelectionTrigger(articleElement, state) {
  if (state.isIndexPage) return;

  const selectionBar = document.getElementById("reader-selection-bar");
  const annotateBtn = document.getElementById("reader-selection-annotate-btn");
  if (!selectionBar || !annotateBtn) return;

  const hideSelectionBar = () => {
    selectionBar.classList.remove("open");
    state.pendingSelectionAnchor = null;
  };

  const evaluateCurrentSelection = () => {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      hideSelectionBar();
      return;
    }

    const range = selection.getRangeAt(0);
    if (!articleElement.contains(range.commonAncestorContainer)) {
      hideSelectionBar();
      return;
    }

    const anchor = extractSelectionAnchor(articleElement, range);
    if (!anchor) {
      hideSelectionBar();
      return;
    }

    let rect = range.getBoundingClientRect();
    if ((!rect || (rect.width === 0 && rect.height === 0)) && range.getClientRects) {
      const rects = range.getClientRects();
      if (rects.length > 0) {
        rect = rects[0];
      }
    }
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      hideSelectionBar();
      return;
    }

    state.pendingSelectionAnchor = anchor;
    const clampedX = Math.min(
      window.innerWidth - 48,
      Math.max(48, rect.left + rect.width / 2),
    );
    if (rect.top > 96) {
      selectionBar.style.left = `${Math.round(clampedX)}px`;
      selectionBar.style.top = `${Math.round(rect.top - 10)}px`;
      selectionBar.style.transform = "translate(-50%, -100%)";
    } else {
      selectionBar.style.left = `${Math.round(clampedX)}px`;
      selectionBar.style.top = `${Math.round(rect.bottom + 10)}px`;
      selectionBar.style.transform = "translate(-50%, 0)";
    }
    selectionBar.classList.add("open");
  };

  let selectionTimer = null;
  const scheduleSelectionCheck = () => {
    if (selectionTimer) clearTimeout(selectionTimer);
    selectionTimer = setTimeout(evaluateCurrentSelection, 30);
  };

  document.addEventListener("mouseup", scheduleSelectionCheck);
  document.addEventListener("touchend", scheduleSelectionCheck, { passive: true });
  document.addEventListener("keyup", (event) => {
    if (event.key.startsWith("Arrow") || event.key === "Shift") {
      scheduleSelectionCheck();
    }
  });
  document.addEventListener("selectionchange", () => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) {
      hideSelectionBar();
    }
  });
  window.addEventListener(
    "scroll",
    () => {
      if (selectionBar.classList.contains("open")) {
        evaluateCurrentSelection();
      }
    },
    { passive: true },
  );

  const preserveSelectionOnPress = (event) => {
    event.preventDefault();
    event.stopPropagation();
  };
  annotateBtn.addEventListener("mousedown", preserveSelectionOnPress);
  annotateBtn.addEventListener("pointerdown", preserveSelectionOnPress);

  annotateBtn.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();

    let anchor = state.pendingSelectionAnchor;
    if (!anchor) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
        anchor = extractSelectionAnchor(articleElement, sel.getRangeAt(0));
      }
    }
    hideSelectionBar();
    if (!anchor) return;

    const sel = window.getSelection();
    if (sel) {
      sel.removeAllRanges();
    }

    state.activeTab = "chapter";
    state.activeAnnotationId = null;
    state.confirmDeleteId = null;
    state.editingDraft = {
      id: null,
      chapterId: state.chapterId,
      chapterTitle: state.chapterTitle,
      anchor,
      bodyMarkdown: "",
      createdAt: 0,
    };

    setAnnotationsPanelOpen(articleElement, state, true);
    highlightActiveAnchor(articleElement, anchor, "draft");
    renderAnnotationsPanel(articleElement, state);

    const panelBody = document.getElementById("reader-annotations-body");
    if (panelBody) {
      panelBody.scrollTop = 0;
    }
    const textarea = document.getElementById("reader-annotation-textarea");
    if (textarea) {
      textarea.focus();
    }
  });
}

export function bindRepoSyncDialog(articleElement, state) {
  const modal = document.getElementById("reader-repo-sync-modal");
  const openBtn = document.getElementById("reader-repo-sync-open");
  const closeBtn = document.getElementById("reader-repo-sync-close");
  const clearBtn = document.getElementById("reader-repo-sync-clear");
  const form = document.getElementById("reader-repo-sync-form");
  const feedbackEl = document.getElementById("reader-repo-sync-feedback");
  const tokenInput = document.getElementById("repo-sync-token");
  const ownerInput = document.getElementById("repo-sync-owner");
  const repoInput = document.getElementById("repo-sync-repo");
  const branchInput = document.getElementById("repo-sync-branch");
  const saveBtn = document.getElementById("reader-repo-sync-save");

  if (!modal || !form) return;

  const setFeedback = (message, status = "") => {
    if (!feedbackEl) return;
    feedbackEl.textContent = message || "";
    if (status) {
      feedbackEl.setAttribute("data-status", status);
    } else {
      feedbackEl.removeAttribute("data-status");
    }
  };

  const openModal = () => {
    const cfg = readRepoSyncConfig();
    if (tokenInput) tokenInput.value = cfg.token || "";
    if (ownerInput) ownerInput.value = cfg.owner || "GKeC11";
    if (repoInput) repoInput.value = cfg.repo || "gkec11.github.io";
    if (branchInput) branchInput.value = cfg.branch || "main";
    setFeedback("");
    modal.classList.add("open");
    if (tokenInput) tokenInput.focus();
  };

  const closeModal = () => {
    modal.classList.remove("open");
  };

  if (openBtn) openBtn.addEventListener("click", openModal);
  if (closeBtn) closeBtn.addEventListener("click", closeModal);
  modal.addEventListener("click", (event) => {
    if (event.target === modal) closeModal();
  });

  if (clearBtn) {
    clearBtn.addEventListener("click", () => {
      const current = readRepoSyncConfig();
      saveRepoSyncConfig({ ...current, token: "" });
      if (tokenInput) tokenInput.value = "";
      state.syncState = "local_only";
      state.syncError = "";
      updateSyncStatusBar(state);
      setFeedback("已清除本地 GitHub Token，当前切换为仅本地缓存模式。", "success");
    });
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const saved = saveRepoSyncConfig({
      owner: ownerInput ? ownerInput.value : "",
      repo: repoInput ? repoInput.value : "",
      branch: branchInput ? branchInput.value : "",
      token: tokenInput ? tokenInput.value : "",
    });

    if (!hasRepoSyncToken(saved)) {
      state.syncState = "local_only";
      state.syncError = "";
      updateSyncStatusBar(state);
      setFeedback("未填写 Token，批注将仅保存在当前浏览器本地。", "");
      return;
    }

    if (saveBtn) saveBtn.disabled = true;
    state.syncState = "syncing";
    state.syncError = "";
    updateSyncStatusBar(state);
    setFeedback("正在连接 GitHub 仓库同步批注…", "");

    try {
      const loaded = await loadBookAnnotations(state.bookSlug);
      state.annotations = loaded.annotations;
      state.syncState = loaded.syncState;
      state.syncError = loaded.errorMessage || "";
      renderAnnotationsPanel(articleElement, state);

      if (loaded.syncState === "error") {
        setFeedback(loaded.errorMessage || "同步失败，请检查配置。", "error");
      } else {
        setFeedback(
          `同步成功：${saved.owner}/${saved.repo} (${saved.branch})，当前共 ${loaded.annotations.length} 条批注。`,
          "success",
        );
      }
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  });
}

export async function initAnnotations(articleElement) {
  if (!articleElement) return;

  const bookSlug = articleElement.getAttribute("data-book-slug") || "";
  const chapterId = articleElement.getAttribute("data-chapter-id") || "";
  const chapterTitle =
    articleElement.getAttribute("data-chapter-title") ||
    (articleElement.querySelector("h1") && articleElement.querySelector("h1").textContent.trim()) ||
    chapterId;
  if (!bookSlug) return;

  const isIndexPage = !chapterId || chapterId === "index";
  mountAnnotationsPanelAndModals(isIndexPage);

  // Enforce zero permanent highlight on initial load
  clearActiveHighlight(articleElement);

  const state = {
    bookSlug,
    chapterId,
    chapterTitle,
    isIndexPage,
    activeTab: isIndexPage ? "book" : "chapter",
    annotations: [],
    activeAnnotationId: null,
    editingDraft: null,
    pendingSelectionAnchor: null,
    confirmDeleteId: null,
    confirmDeleteTimer: null,
    chapterOrderMap: new Map(),
    syncState: hasRepoSyncToken() ? "syncing" : "local_only",
    syncError: "",
  };

  const toolbarBtn = document.getElementById("reader-annotations-btn");
  if (toolbarBtn) {
    toolbarBtn.addEventListener("click", () => {
      const nextOpen = !document.body.classList.contains("annotations-open");
      setAnnotationsPanelOpen(articleElement, state, nextOpen);
    });
  }

  const closePanelBtn = document.getElementById("reader-annotations-close");
  if (closePanelBtn) {
    closePanelBtn.addEventListener("click", () => {
      setAnnotationsPanelOpen(articleElement, state, false);
    });
  }

  const refreshBtn = document.getElementById("reader-annotations-refresh");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", async () => {
      state.syncState = "syncing";
      state.syncError = "";
      updateSyncStatusBar(state);
      if (hasRepoSyncToken()) {
        await pushAnnotationsToRepo(state.bookSlug);
      }
      const loaded = await loadBookAnnotations(state.bookSlug);
      state.annotations = loaded.annotations;
      state.syncState = loaded.syncState;
      state.syncError = loaded.errorMessage || "";
      renderAnnotationsPanel(articleElement, state);
    });
  }

  document.querySelectorAll("[data-ann-tab]").forEach((tabBtn) => {
    tabBtn.addEventListener("click", () => {
      const tab = tabBtn.getAttribute("data-ann-tab");
      if (!tab || tab === state.activeTab) return;
      state.activeTab = tab;
      state.confirmDeleteId = null;
      renderAnnotationsPanel(articleElement, state);
    });
  });

  const panelBody = document.getElementById("reader-annotations-body");
  if (panelBody) {
    panelBody.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;

      if (target.closest(".annotation-editor-card")) {
        return;
      }
      if (target.closest(".annotation-markdown-body a")) {
        return;
      }

      const actionBtn = target.closest("[data-card-action]");
      if (actionBtn) {
        event.stopPropagation();
        const action = actionBtn.getAttribute("data-card-action");
        const cardId = actionBtn.getAttribute("data-card-id");
        const item = state.annotations.find((ann) => ann.id === cardId);
        if (!item) return;

        if (action === "edit") {
          state.confirmDeleteId = null;
          state.activeAnnotationId = null;
          state.editingDraft = {
            id: item.id,
            chapterId: item.chapterId,
            chapterTitle: item.chapterTitle,
            anchor: item.anchor,
            bodyMarkdown: item.bodyMarkdown,
            createdAt: item.createdAt,
          };
          if (item.chapterId === state.chapterId) {
            const mark = highlightActiveAnchor(articleElement, item.anchor, item.id);
            if (mark) {
              mark.scrollIntoView({ behavior: "smooth", block: "center" });
            }
          }
          renderAnnotationsPanel(articleElement, state);
          const textarea = document.getElementById("reader-annotation-textarea");
          if (textarea) {
            textarea.focus();
            textarea.setSelectionRange(textarea.value.length, textarea.value.length);
          }
          return;
        }

        if (action === "delete") {
          if (state.confirmDeleteId !== item.id) {
            state.confirmDeleteId = item.id;
            if (state.confirmDeleteTimer) clearTimeout(state.confirmDeleteTimer);
            state.confirmDeleteTimer = setTimeout(() => {
              if (state.confirmDeleteId === item.id) {
                state.confirmDeleteId = null;
                renderAnnotationsPanel(articleElement, state);
              }
            }, 3000);
            renderAnnotationsPanel(articleElement, state);
            return;
          }

          if (state.confirmDeleteTimer) clearTimeout(state.confirmDeleteTimer);
          state.confirmDeleteId = null;
          if (state.activeAnnotationId === item.id) {
            state.activeAnnotationId = null;
            clearActiveHighlight(articleElement);
          }
          const removed = removeBookAnnotation(state.bookSlug, item.id);
          state.annotations = removed.annotations;
          state.syncState = removed.syncState;
          renderAnnotationsPanel(articleElement, state);
          handleAsyncPushCompletion(state, articleElement, removed.pushPromise);
          return;
        }
      }

      const cardEl = target.closest(".annotation-card[data-card-id]");
      if (cardEl) {
        const cardId = cardEl.getAttribute("data-card-id");
        const item = state.annotations.find((ann) => ann.id === cardId);
        if (item) {
          state.confirmDeleteId = null;
          activateAnnotationItem(articleElement, state, item);
        }
      }
    });
  }

  bindSelectionTrigger(articleElement, state);
  bindRepoSyncDialog(articleElement, state);

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const syncModal = document.getElementById("reader-repo-sync-modal");
    if (syncModal && syncModal.classList.contains("open")) {
      syncModal.classList.remove("open");
      return;
    }
    const selectionBar = document.getElementById("reader-selection-bar");
    if (selectionBar && selectionBar.classList.contains("open")) {
      selectionBar.classList.remove("open");
      state.pendingSelectionAnchor = null;
      return;
    }
    if (state.editingDraft) {
      const textarea = document.getElementById("reader-annotation-textarea");
      if (!textarea || !textarea.value.trim()) {
        state.editingDraft = null;
        clearActiveHighlight(articleElement);
        renderAnnotationsPanel(articleElement, state);
      }
      return;
    }
    if (state.activeAnnotationId) {
      state.activeAnnotationId = null;
      clearActiveHighlight(articleElement);
      renderAnnotationsPanel(articleElement, state);
    }
  });

  window.addEventListener("hashchange", () => {
    restoreHashTargetAnnotation(articleElement, state);
  });

  renderAnnotationsPanel(articleElement, state);

  const [chapterOrderMap, loaded] = await Promise.all([
    loadChapterOrderMap(),
    loadBookAnnotations(bookSlug),
  ]);

  state.chapterOrderMap = chapterOrderMap;
  state.annotations = loaded.annotations;
  state.syncState = loaded.syncState;
  state.syncError = loaded.errorMessage || "";

  renderAnnotationsPanel(articleElement, state);
  restoreHashTargetAnnotation(articleElement, state);
}
