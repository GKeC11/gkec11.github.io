const REPO_SYNC_CONFIG_KEY = "ebook_repo_sync_config";
const ANNOTATIONS_KEY_PREFIX = "ebook_annotations_";

const DEFAULT_REPO_OWNER = "GKeC11";
const DEFAULT_REPO_NAME = "gkec11.github.io";
const DEFAULT_REPO_BRANCH = "main";
const GITHUB_API_VERSION = "2022-11-28";

const inFlightPushes = new Map();
const localMutationVersions = new Map();

function getMutationVersion(bookSlug) {
  return localMutationVersions.get(bookSlug) || 0;
}

function bumpMutationVersion(bookSlug) {
  const next = getMutationVersion(bookSlug) + 1;
  localMutationVersions.set(bookSlug, next);
  return next;
}

function inferDefaultOwner() {
  try {
    const host =
      globalThis.location && typeof globalThis.location.hostname === "string"
        ? globalThis.location.hostname.trim()
        : "";
    if (host.toLowerCase().endsWith(".github.io")) {
      const prefix = host.slice(0, -".github.io".length).trim();
      if (prefix && !prefix.includes(".")) {
        return prefix.toLowerCase() === DEFAULT_REPO_OWNER.toLowerCase() ? DEFAULT_REPO_OWNER : prefix;
      }
    }
  } catch {
    // Ignore non-browser environment access errors
  }
  return DEFAULT_REPO_OWNER;
}

function normalizeRepoSyncConfig(rawConfig) {
  const raw = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
  const fallbackOwner = inferDefaultOwner();
  const owner = typeof raw.owner === "string" && raw.owner.trim() ? raw.owner.trim() : fallbackOwner;
  const repo = typeof raw.repo === "string" && raw.repo.trim() ? raw.repo.trim() : DEFAULT_REPO_NAME;
  const branch = typeof raw.branch === "string" && raw.branch.trim() ? raw.branch.trim() : DEFAULT_REPO_BRANCH;
  const token = typeof raw.token === "string" ? raw.token.trim() : "";
  return { owner, repo, branch, token };
}

function normalizeAnchor(anchorInput) {
  const raw = anchorInput && typeof anchorInput === "object" ? anchorInput : {};
  const rawBookPage = raw.bookPage;
  const parsedBookPage =
    rawBookPage === null || rawBookPage === undefined || rawBookPage === "" ? null : Number(rawBookPage);
  return {
    exact: typeof raw.exact === "string" ? raw.exact : "",
    prefix: typeof raw.prefix === "string" ? raw.prefix : "",
    suffix: typeof raw.suffix === "string" ? raw.suffix : "",
    startOffset: Number.isFinite(Number(raw.startOffset)) ? Number(raw.startOffset) : 0,
    endOffset: Number.isFinite(Number(raw.endOffset)) ? Number(raw.endOffset) : 0,
    bookPage: Number.isFinite(parsedBookPage) ? parsedBookPage : null,
    sectionId: typeof raw.sectionId === "string" ? raw.sectionId : "",
    sectionTitle: typeof raw.sectionTitle === "string" ? raw.sectionTitle : "",
  };
}

function normalizeStoredAnnotation(item, fallbackBookSlug = "") {
  if (!item || typeof item !== "object") return null;
  const id = typeof item.id === "string" ? item.id.trim() : "";
  if (!id) return null;
  const createdAt = Number.isFinite(Number(item.createdAt)) ? Number(item.createdAt) : 0;
  const updatedAt = Number.isFinite(Number(item.updatedAt)) ? Number(item.updatedAt) : createdAt;
  return {
    id,
    bookSlug: typeof item.bookSlug === "string" && item.bookSlug ? item.bookSlug : fallbackBookSlug,
    chapterId: typeof item.chapterId === "string" ? item.chapterId : "",
    chapterTitle: typeof item.chapterTitle === "string" ? item.chapterTitle : "",
    anchor: normalizeAnchor(item.anchor),
    bodyMarkdown: typeof item.bodyMarkdown === "string" ? item.bodyMarkdown : "",
    createdAt,
    updatedAt,
  };
}

function compareAnnotations(a, b) {
  const chapterOrder = String(a.chapterId || "").localeCompare(String(b.chapterId || ""));
  if (chapterOrder !== 0) return chapterOrder;

  const offsetDiff = (a.anchor?.startOffset ?? 0) - (b.anchor?.startOffset ?? 0);
  if (offsetDiff !== 0) return offsetDiff;

  const createdDiff = (a.createdAt || 0) - (b.createdAt || 0);
  if (createdDiff !== 0) return createdDiff;

  return String(a.id || "").localeCompare(String(b.id || ""));
}

function generateAnnotationId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return `ann_${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  }
  return `ann_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function writeLocalAnnotations(bookSlug, cacheState) {
  if (!bookSlug) return;
  const payload = {
    annotations: Array.isArray(cacheState.annotations) ? cacheState.annotations : [],
    deletedIds: Array.isArray(cacheState.deletedIds) ? cacheState.deletedIds : [],
    hasPendingChanges: Boolean(cacheState.hasPendingChanges),
    remoteSha: typeof cacheState.remoteSha === "string" && cacheState.remoteSha.trim() ? cacheState.remoteSha.trim() : null,
    syncedAt: Number.isFinite(Number(cacheState.syncedAt)) ? Number(cacheState.syncedAt) : 0,
  };
  try {
    localStorage.setItem(`${ANNOTATIONS_KEY_PREFIX}${bookSlug}`, JSON.stringify(payload));
  } catch {
    // Ignore private mode or storage quota failures
  }
}

function buildContentsApiUrl(config, bookSlug, includeRef = false) {
  const base = `https://api.github.com/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(
    config.repo
  )}/contents/annotations/${encodeURIComponent(bookSlug)}.json`;
  return includeRef ? `${base}?ref=${encodeURIComponent(config.branch)}` : base;
}

function buildGitHubHeaders(token, withJsonBody = false) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
    Authorization: `Bearer ${token}`,
  };
  if (withJsonBody) {
    headers["Content-Type"] = "application/json";
  }
  return headers;
}

async function formatGitHubHttpError(response, actionLabel) {
  let apiDetail = "";
  try {
    const errPayload = await response.json();
    if (errPayload && typeof errPayload.message === "string") {
      apiDetail = errPayload.message.trim();
    }
  } catch {
    // Ignore non-JSON error body
  }

  if (response.status === 401) {
    return `${actionLabel}失败：GitHub Token 无效或已过期（HTTP 401），请重新检查令牌。`;
  }
  if (response.status === 403) {
    return `${actionLabel}失败：GitHub 拒绝访问（HTTP 403），请确认 Token 对该仓库拥有 Contents 读写权限。`;
  }
  if (response.status === 404) {
    return `${actionLabel}失败：未找到目标仓库或分支（HTTP 404），请检查仓库名与分支配置。`;
  }
  if (response.status === 409) {
    return `${actionLabel}失败：远端版本冲突（HTTP 409），请稍后重新同步。`;
  }
  if (response.status === 422) {
    return `${actionLabel}失败：请求参数校验未通过（HTTP 422）${apiDetail ? `：${apiDetail}` : ""}。`;
  }
  return `${actionLabel}失败（HTTP ${response.status}）${apiDetail ? `：${apiDetail}` : ""}。`;
}

async function fetchRemoteContentsDocument(config, bookSlug) {
  const response = await fetch(buildContentsApiUrl(config, bookSlug, true), {
    method: "GET",
    headers: buildGitHubHeaders(config.token, false),
    cache: "no-store",
  });

  if (response.status === 404) {
    return { status: 404, exists: false, remoteSha: null, annotations: [], errorMessage: "" };
  }

  if (response.status === 200) {
    const data = await response.json();
    const remoteSha = typeof data?.sha === "string" && data.sha.trim() ? data.sha.trim() : null;
    const rawContent = typeof data?.content === "string" ? data.content : "";
    const decodedText = rawContent ? decodeUtf8Base64(rawContent) : "";
    const parsedDoc = decodedText.trim() ? JSON.parse(decodedText) : {};
    const rawList = Array.isArray(parsedDoc?.annotations) ? parsedDoc.annotations : [];
    const annotations = rawList
      .map((item) => normalizeStoredAnnotation(item, bookSlug))
      .filter(Boolean);
    return { status: 200, exists: true, remoteSha, annotations, errorMessage: "" };
  }

  const errorMessage = await formatGitHubHttpError(response, "读取远端批注");
  return { status: response.status, exists: false, remoteSha: null, annotations: [], errorMessage };
}

export function readRepoSyncConfig() {
  try {
    const raw = localStorage.getItem(REPO_SYNC_CONFIG_KEY);
    if (!raw) return normalizeRepoSyncConfig(null);
    return normalizeRepoSyncConfig(JSON.parse(raw));
  } catch {
    return normalizeRepoSyncConfig(null);
  }
}

export function saveRepoSyncConfig(config) {
  const normalized = normalizeRepoSyncConfig(config);
  try {
    localStorage.setItem(REPO_SYNC_CONFIG_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage write errors in restricted browsing modes
  }
  return normalized;
}

export function hasRepoSyncToken(config = readRepoSyncConfig()) {
  return Boolean(config && typeof config.token === "string" && config.token.trim().length > 0);
}

export function encodeUtf8Base64(text) {
  const input = typeof text === "string" ? text : String(text ?? "");
  if (!input) return "";
  const bytes = new TextEncoder().encode(input);
  const chunkSize = 0x4000;
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const sub = bytes.subarray(offset, offset + chunkSize);
    chunks.push(String.fromCharCode.apply(null, sub));
  }
  return btoa(chunks.join(""));
}

export function decodeUtf8Base64(base64Text) {
  const cleaned = String(base64Text ?? "").replace(/[\r\n\s]+/g, "");
  if (!cleaned) return "";
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder("utf-8").decode(bytes);
}

export function mergeAnnotationLists(localAnnotations, remoteAnnotations, deletedIds = []) {
  const deletedSet = new Set(
    Array.isArray(deletedIds)
      ? deletedIds
          .filter((id) => typeof id === "string" && id.trim().length > 0)
          .map((id) => id.trim())
      : []
  );
  const byId = new Map();

  const collect = (items, preferOnEqualTimestamp) => {
    if (!Array.isArray(items)) return;
    for (const rawItem of items) {
      const normalized = normalizeStoredAnnotation(rawItem);
      if (!normalized || deletedSet.has(normalized.id)) continue;
      const existing = byId.get(normalized.id);
      if (!existing) {
        byId.set(normalized.id, normalized);
        continue;
      }
      const nextTime = Number(normalized.updatedAt || 0);
      const prevTime = Number(existing.updatedAt || 0);
      if (preferOnEqualTimestamp ? nextTime >= prevTime : nextTime > prevTime) {
        byId.set(normalized.id, normalized);
      }
    }
  };

  collect(remoteAnnotations, false);
  collect(localAnnotations, true);

  return Array.from(byId.values()).sort(compareAnnotations);
}

export function readLocalAnnotations(bookSlug) {
  const emptyState = {
    annotations: [],
    deletedIds: [],
    hasPendingChanges: false,
    remoteSha: null,
    syncedAt: 0,
  };
  if (!bookSlug) return emptyState;

  try {
    const raw = localStorage.getItem(`${ANNOTATIONS_KEY_PREFIX}${bookSlug}`);
    if (!raw) return emptyState;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return emptyState;

    const deletedIds = Array.isArray(parsed.deletedIds)
      ? Array.from(
          new Set(
            parsed.deletedIds
              .filter((id) => typeof id === "string" && id.trim().length > 0)
              .map((id) => id.trim())
          )
        )
      : [];
    const deletedSet = new Set(deletedIds);
    const annotations = Array.isArray(parsed.annotations)
      ? parsed.annotations
          .map((item) => normalizeStoredAnnotation(item, bookSlug))
          .filter((item) => item && !deletedSet.has(item.id))
          .sort(compareAnnotations)
      : [];

    return {
      annotations,
      deletedIds,
      hasPendingChanges: Boolean(parsed.hasPendingChanges),
      remoteSha:
        typeof parsed.remoteSha === "string" && parsed.remoteSha.trim() ? parsed.remoteSha.trim() : null,
      syncedAt: Number.isFinite(Number(parsed.syncedAt)) ? Number(parsed.syncedAt) : 0,
    };
  } catch {
    return emptyState;
  }
}

export async function loadBookAnnotations(bookSlug) {
  const config = readRepoSyncConfig();
  const tokenReady = hasRepoSyncToken(config);
  if (!bookSlug) {
    return { annotations: [], syncState: tokenReady ? "synced" : "local_only", errorMessage: "" };
  }

  const initialLocal = readLocalAnnotations(bookSlug);

  if (tokenReady) {
    try {
      const remoteResult = await fetchRemoteContentsDocument(config, bookSlug);
      if (remoteResult.status === 200) {
        const latestLocal = readLocalAnnotations(bookSlug);
        const merged = mergeAnnotationLists(
          latestLocal.annotations,
          remoteResult.annotations,
          latestLocal.deletedIds
        );

        if (latestLocal.hasPendingChanges) {
          writeLocalAnnotations(bookSlug, {
            annotations: merged,
            deletedIds: latestLocal.deletedIds,
            hasPendingChanges: true,
            remoteSha: remoteResult.remoteSha,
            syncedAt: latestLocal.syncedAt,
          });
          const pushResult = await enqueueBookPush(bookSlug);
          return {
            annotations: pushResult.annotations,
            syncState: pushResult.syncState,
            errorMessage: pushResult.errorMessage,
          };
        }

        writeLocalAnnotations(bookSlug, {
          annotations: merged,
          deletedIds: [],
          hasPendingChanges: false,
          remoteSha: remoteResult.remoteSha,
          syncedAt: Date.now(),
        });
        return { annotations: merged, syncState: "synced", errorMessage: "" };
      }

      if (remoteResult.status === 404) {
        const latestLocal = readLocalAnnotations(bookSlug);
        const merged = mergeAnnotationLists(latestLocal.annotations, [], latestLocal.deletedIds);
        if (merged.length > 0) {
          writeLocalAnnotations(bookSlug, {
            annotations: merged,
            deletedIds: latestLocal.deletedIds,
            hasPendingChanges: true,
            remoteSha: null,
            syncedAt: latestLocal.syncedAt,
          });
          const pushResult = await enqueueBookPush(bookSlug, { knownRemoteAbsent: true });
          return {
            annotations: pushResult.annotations,
            syncState: pushResult.syncState,
            errorMessage: pushResult.errorMessage,
          };
        }

        writeLocalAnnotations(bookSlug, {
          annotations: [],
          deletedIds: [],
          hasPendingChanges: false,
          remoteSha: null,
          syncedAt: Date.now(),
        });
        return { annotations: [], syncState: "synced", errorMessage: "" };
      }

      return {
        annotations: readLocalAnnotations(bookSlug).annotations,
        syncState: "error",
        errorMessage: remoteResult.errorMessage || "读取远端批注失败。",
      };
    } catch (err) {
      return {
        annotations: initialLocal.annotations,
        syncState: "error",
        errorMessage: `读取远端批注失败：${err && err.message ? err.message : "网络连接异常"}`,
      };
    }
  }

  try {
    const response = await fetch(`/annotations/${encodeURIComponent(bookSlug)}.json`, {
      cache: "no-cache",
    });
    if (response.status === 200) {
      const staticDoc = await response.json();
      const staticList = Array.isArray(staticDoc?.annotations) ? staticDoc.annotations : [];
      const latestLocal = readLocalAnnotations(bookSlug);
      const merged = mergeAnnotationLists(latestLocal.annotations, staticList, latestLocal.deletedIds);
      writeLocalAnnotations(bookSlug, {
        ...latestLocal,
        annotations: merged,
      });
      return { annotations: merged, syncState: "local_only", errorMessage: "" };
    }
  } catch {
    // Fall back to local cache when static file is absent or offline
  }

  return { annotations: readLocalAnnotations(bookSlug).annotations, syncState: "local_only", errorMessage: "" };
}

export function upsertBookAnnotation(bookSlug, annotationInput) {
  const local = readLocalAnnotations(bookSlug);
  const input = annotationInput && typeof annotationInput === "object" ? annotationInput : {};
  const rawId = typeof input.id === "string" ? input.id.trim() : "";
  const id = rawId || generateAnnotationId();
  const existing = local.annotations.find((item) => item.id === id) || null;
  const now = Date.now();

  const createdAt =
    Number.isFinite(Number(input.createdAt)) && Number(input.createdAt) > 0
      ? Number(input.createdAt)
      : existing
        ? existing.createdAt
        : now;

  let updatedAt;
  if (existing) {
    const candidateUpdated = Number(input.updatedAt);
    updatedAt =
      Number.isFinite(candidateUpdated) && candidateUpdated > Number(existing.updatedAt || 0)
        ? candidateUpdated
        : Math.max(now, Number(existing.updatedAt || 0) + 1);
  } else {
    updatedAt =
      Number.isFinite(Number(input.updatedAt)) && Number(input.updatedAt) > 0 ? Number(input.updatedAt) : now;
  }

  const annotation = {
    id,
    bookSlug: bookSlug || (typeof input.bookSlug === "string" ? input.bookSlug : existing?.bookSlug || ""),
    chapterId: typeof input.chapterId === "string" ? input.chapterId : existing?.chapterId || "",
    chapterTitle: typeof input.chapterTitle === "string" ? input.chapterTitle : existing?.chapterTitle || "",
    anchor: normalizeAnchor(input.anchor !== undefined ? input.anchor : existing?.anchor),
    bodyMarkdown: typeof input.bodyMarkdown === "string" ? input.bodyMarkdown : existing?.bodyMarkdown || "",
    createdAt,
    updatedAt,
  };

  const nextDeletedIds = local.deletedIds.filter((deletedId) => deletedId !== id);
  const rawAnnotations = existing
    ? local.annotations.map((item) => (item.id === id ? annotation : item))
    : [...local.annotations, annotation];
  const annotations = mergeAnnotationLists(rawAnnotations, [], nextDeletedIds);

  bumpMutationVersion(bookSlug);
  writeLocalAnnotations(bookSlug, {
    annotations,
    deletedIds: nextDeletedIds,
    hasPendingChanges: true,
    remoteSha: local.remoteSha,
    syncedAt: local.syncedAt,
  });

  const tokenReady = hasRepoSyncToken();
  const pushPromise = tokenReady
    ? pushAnnotationsToRepo(bookSlug)
    : Promise.resolve({ ok: false, syncState: "local_only", errorMessage: "", annotations });

  return {
    annotation,
    annotations,
    syncState: tokenReady ? "syncing" : "local_only",
    pushPromise,
  };
}

export function removeBookAnnotation(bookSlug, annotationId) {
  const local = readLocalAnnotations(bookSlug);
  const targetId = typeof annotationId === "string" ? annotationId.trim() : "";
  const annotations = targetId ? local.annotations.filter((item) => item.id !== targetId) : local.annotations;
  const deletedIds =
    targetId && !local.deletedIds.includes(targetId) ? [...local.deletedIds, targetId] : [...local.deletedIds];

  bumpMutationVersion(bookSlug);
  writeLocalAnnotations(bookSlug, {
    annotations,
    deletedIds,
    hasPendingChanges: true,
    remoteSha: local.remoteSha,
    syncedAt: local.syncedAt,
  });

  const tokenReady = hasRepoSyncToken();
  const pushPromise = tokenReady
    ? pushAnnotationsToRepo(bookSlug)
    : Promise.resolve({ ok: false, syncState: "local_only", errorMessage: "", annotations });

  return {
    annotations,
    syncState: tokenReady ? "syncing" : "local_only",
    pushPromise,
  };
}

async function sendPutRequest(config, bookSlug, annotations, remoteSha) {
  const payload = {
    version: 1,
    bookSlug,
    updatedAt: Date.now(),
    annotations,
  };
  const jsonText = `${JSON.stringify(payload, null, 2)}\n`;
  const body = {
    message: `docs(annotations): sync ${bookSlug}`,
    content: encodeUtf8Base64(jsonText),
    branch: config.branch,
    ...(remoteSha ? { sha: remoteSha } : {}),
  };

  return fetch(buildContentsApiUrl(config, bookSlug, false), {
    method: "PUT",
    headers: buildGitHubHeaders(config.token, true),
    body: JSON.stringify(body),
  });
}

async function executeSinglePushPass(bookSlug, options, lockEntry) {
  const config = readRepoSyncConfig();
  const initialLocal = readLocalAnnotations(bookSlug);

  if (!hasRepoSyncToken(config)) {
    return {
      ok: false,
      syncState: "local_only",
      errorMessage: "尚未配置 GitHub Token",
      annotations: initialLocal.annotations,
    };
  }

  try {
    let remoteSha = initialLocal.remoteSha;
    if (!remoteSha && !options.knownRemoteAbsent) {
      const preflight = await fetchRemoteContentsDocument(config, bookSlug);
      if (preflight.status === 200) {
        const latestAfterGet = readLocalAnnotations(bookSlug);
        const merged = mergeAnnotationLists(
          latestAfterGet.annotations,
          preflight.annotations,
          latestAfterGet.deletedIds
        );
        remoteSha = preflight.remoteSha;
        writeLocalAnnotations(bookSlug, {
          ...latestAfterGet,
          annotations: merged,
          remoteSha,
          hasPendingChanges: true,
        });
      } else if (preflight.status === 404) {
        remoteSha = null;
      } else {
        return {
          ok: false,
          syncState: "error",
          errorMessage: preflight.errorMessage || "同步前检查远端批注失败。",
          annotations: readLocalAnnotations(bookSlug).annotations,
        };
      }
    }

    let currentLocal = readLocalAnnotations(bookSlug);
    let versionAtPutStart = getMutationVersion(bookSlug);
    let putResponse = await sendPutRequest(config, bookSlug, currentLocal.annotations, remoteSha);

    if (putResponse.status === 409) {
      const conflictRemote = await fetchRemoteContentsDocument(config, bookSlug);
      if (conflictRemote.status !== 200 && conflictRemote.status !== 404) {
        return {
          ok: false,
          syncState: "error",
          errorMessage: conflictRemote.errorMessage || "冲突重拉远端批注失败。",
          annotations: readLocalAnnotations(bookSlug).annotations,
        };
      }

      const latestOnConflict = readLocalAnnotations(bookSlug);
      versionAtPutStart = getMutationVersion(bookSlug);
      const mergedOnConflict = mergeAnnotationLists(
        latestOnConflict.annotations,
        conflictRemote.annotations,
        latestOnConflict.deletedIds
      );
      remoteSha = conflictRemote.status === 200 ? conflictRemote.remoteSha : null;

      writeLocalAnnotations(bookSlug, {
        ...latestOnConflict,
        annotations: mergedOnConflict,
        remoteSha,
        hasPendingChanges: true,
      });

      currentLocal = readLocalAnnotations(bookSlug);
      putResponse = await sendPutRequest(config, bookSlug, currentLocal.annotations, remoteSha);
    }

    if (putResponse.status === 200 || putResponse.status === 201) {
      const putData = await putResponse.json();
      const nextSha =
        typeof putData?.content?.sha === "string" && putData.content.sha.trim()
          ? putData.content.sha.trim()
          : remoteSha;
      const now = Date.now();

      if (getMutationVersion(bookSlug) === versionAtPutStart) {
        writeLocalAnnotations(bookSlug, {
          annotations: currentLocal.annotations,
          deletedIds: [],
          hasPendingChanges: false,
          remoteSha: nextSha,
          syncedAt: now,
        });
        return {
          ok: true,
          syncState: "synced",
          errorMessage: "",
          annotations: currentLocal.annotations,
        };
      }

      const newerLocal = readLocalAnnotations(bookSlug);
      writeLocalAnnotations(bookSlug, {
        ...newerLocal,
        remoteSha: nextSha,
        syncedAt: now,
        hasPendingChanges: true,
      });
      lockEntry.rerunNeeded = true;
      return {
        ok: true,
        syncState: "syncing",
        errorMessage: "",
        annotations: newerLocal.annotations,
      };
    }

    const errorMessage = await formatGitHubHttpError(putResponse, "推送批注至 GitHub");
    const latestOnFailure = readLocalAnnotations(bookSlug);
    writeLocalAnnotations(bookSlug, {
      ...latestOnFailure,
      hasPendingChanges: true,
    });
    return {
      ok: false,
      syncState: "error",
      errorMessage,
      annotations: latestOnFailure.annotations,
    };
  } catch (err) {
    const latestOnError = readLocalAnnotations(bookSlug);
    writeLocalAnnotations(bookSlug, {
      ...latestOnError,
      hasPendingChanges: true,
    });
    return {
      ok: false,
      syncState: "error",
      errorMessage: `推送批注至 GitHub 失败：${err && err.message ? err.message : "网络连接异常"}`,
      annotations: latestOnError.annotations,
    };
  }
}

function enqueueBookPush(bookSlug, initialOptions = {}) {
  if (!bookSlug) {
    return Promise.resolve({
      ok: false,
      syncState: hasRepoSyncToken() ? "error" : "local_only",
      errorMessage: "缺少书籍标识 bookSlug",
      annotations: [],
    });
  }

  const existingLock = inFlightPushes.get(bookSlug);
  if (existingLock) {
    existingLock.rerunNeeded = true;
    return existingLock.promise;
  }

  const lockEntry = {
    rerunNeeded: false,
    promise: null,
  };

  lockEntry.promise = (async () => {
    let passOptions = initialOptions;
    let lastResult = null;
    try {
      while (true) {
        lockEntry.rerunNeeded = false;
        lastResult = await executeSinglePushPass(bookSlug, passOptions, lockEntry);
        passOptions = {};
        if (!lockEntry.rerunNeeded) {
          inFlightPushes.delete(bookSlug);
          return lastResult;
        }
      }
    } catch (unexpectedError) {
      inFlightPushes.delete(bookSlug);
      return {
        ok: false,
        syncState: "error",
        errorMessage: `推送批注异常：${unexpectedError?.message || "未知错误"}`,
        annotations: readLocalAnnotations(bookSlug).annotations,
      };
    }
  })();

  inFlightPushes.set(bookSlug, lockEntry);
  return lockEntry.promise;
}

export async function pushAnnotationsToRepo(bookSlug) {
  return enqueueBookPush(bookSlug);
}
