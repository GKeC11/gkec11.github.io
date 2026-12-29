function readSavedBookProgress(bookSlug) {
  if (!bookSlug) return null;
  try {
    const raw = localStorage.getItem(`ebook_progress_${bookSlug}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.path && parsed.chapterTitle) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function renderBookCard(bookEntry, savedProgress) {
  const article = document.createElement("article");
  article.className = "card card-interactive book-card";

  const coverWrap = document.createElement("a");
  coverWrap.className = "book-cover-wrap";
  coverWrap.href = bookEntry.entryPath;
  const img = document.createElement("img");
  img.src = bookEntry.coverPath;
  img.alt = `${bookEntry.title} 封面`;
  img.loading = "lazy";
  coverWrap.appendChild(img);

  const body = document.createElement("div");

  if (bookEntry.edition) {
    const tag = document.createElement("span");
    tag.className = "tag tag-blue";
    tag.textContent = bookEntry.edition;
    body.appendChild(tag);
  }

  const title = document.createElement("h2");
  title.className = "card-title";
  title.textContent = bookEntry.title;
  body.appendChild(title);

  const metaParts = [];
  if (Array.isArray(bookEntry.authors) && bookEntry.authors.length) {
    metaParts.push(bookEntry.authors.join(" / "));
  }
  if (Array.isArray(bookEntry.translators) && bookEntry.translators.length) {
    metaParts.push(`${bookEntry.translators.join(" · ")} 译`);
  }
  if (bookEntry.chapterCount) {
    metaParts.push(`${bookEntry.chapterCount} 个章节单元`);
  }
  if (bookEntry.sourcePageCount) {
    metaParts.push(`原书扫描 ${bookEntry.sourcePageCount} 页`);
  }

  const metaLine = document.createElement("p");
  metaLine.className = "book-meta-line";
  metaLine.textContent = metaParts.join(" · ");
  body.appendChild(metaLine);

  if (bookEntry.subtitle) {
    const desc = document.createElement("p");
    desc.className = "card-desc";
    desc.textContent = bookEntry.subtitle;
    body.appendChild(desc);
  }

  const actions = document.createElement("div");
  actions.className = "book-actions";

  const primaryBtn = document.createElement("a");
  primaryBtn.className = "btn btn-primary";
  if (savedProgress) {
    primaryBtn.href = savedProgress.path;
    primaryBtn.textContent = `继续阅读：${savedProgress.chapterTitle}`;
  } else {
    primaryBtn.href = bookEntry.entryPath;
    primaryBtn.textContent = "开始阅读";
  }
  actions.appendChild(primaryBtn);

  const tocBtn = document.createElement("a");
  tocBtn.className = "btn";
  tocBtn.href = bookEntry.entryPath;
  tocBtn.textContent = "章节目录";
  actions.appendChild(tocBtn);

  if (bookEntry.fullMarkdownPath) {
    const mdBtn = document.createElement("a");
    mdBtn.className = "btn";
    mdBtn.href = bookEntry.fullMarkdownPath;
    mdBtn.textContent = "AI 全文 (.md)";
    actions.appendChild(mdBtn);
  }

  body.appendChild(actions);
  article.appendChild(coverWrap);
  article.appendChild(body);
  return article;
}

async function loadBookCatalog() {
  const container = document.getElementById("bookshelf-grid");
  if (!container) return;

  try {
    const response = await fetch("./books.json", { cache: "no-cache" });
    if (!response.ok) {
      container.innerHTML = `<div class="empty-state">加载书架清单失败（HTTP ${response.status}）。</div>`;
      return;
    }
    const books = await response.json();
    container.innerHTML = "";
    if (!Array.isArray(books) || books.length === 0) {
      container.innerHTML = `<div class="empty-state">暂无已入库书籍。</div>`;
      return;
    }
    books.forEach((bookEntry) => {
      const saved = readSavedBookProgress(bookEntry.slug);
      container.appendChild(renderBookCard(bookEntry, saved));
    });
  } catch (err) {
    container.innerHTML = `<div class="empty-state">读取书架清单异常：${String(err.message || err)}</div>`;
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", loadBookCatalog);
} else {
  loadBookCatalog();
}
