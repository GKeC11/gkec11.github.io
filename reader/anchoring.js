const IGNORED_SUBTREE_SELECTOR = ".book-page-anchor, [data-annotation-ignore]";
const CONTEXT_RADIUS = 32;
const INTER_BLOCK_CONTAINERS = new Set([
  "ARTICLE",
  "SECTION",
  "UL",
  "OL",
  "BLOCKQUOTE",
  "FIGURE",
  "TABLE",
  "THEAD",
  "TBODY",
  "TFOOT",
  "TR",
]);

function hasIgnoredAncestor(node, boundaryElement) {
  let current = node.parentElement;
  while (current && current !== boundaryElement) {
    if (typeof current.matches === "function" && current.matches(IGNORED_SUBTREE_SELECTOR)) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

function isPrecedingOrContaining(candidateNode, targetNode) {
  if (candidateNode === targetNode) {
    return true;
  }
  const doc = candidateNode.ownerDocument;
  const view = doc && doc.defaultView;
  const followingMask =
    (view && view.Node && view.Node.DOCUMENT_POSITION_FOLLOWING) ||
    (typeof Node !== "undefined" && Node.DOCUMENT_POSITION_FOLLOWING) ||
    4;
  return Boolean(candidateNode.compareDocumentPosition(targetNode) & followingMask);
}

function compareRangePoint(range, node, offset) {
  if (typeof range.comparePoint === "function") {
    return range.comparePoint(node, offset);
  }
  const doc = node.ownerDocument || document;
  const view = doc.defaultView;
  const RangeCtor = (view && view.Range) || (typeof Range !== "undefined" ? Range : null);
  const startToStart = RangeCtor ? RangeCtor.START_TO_START : 0;
  const endToEnd = RangeCtor ? RangeCtor.END_TO_END : 2;

  const pointRange = doc.createRange();
  pointRange.setStart(node, offset);
  pointRange.collapse(true);
  if (range.compareBoundaryPoints(startToStart, pointRange) > 0) {
    return -1;
  }
  if (range.compareBoundaryPoints(endToEnd, pointRange) < 0) {
    return 1;
  }
  return 0;
}

export function collectArticleTextNodes(articleElement) {
  if (!articleElement) {
    return { nodes: [], fullText: "" };
  }

  const doc = articleElement.ownerDocument || document;
  const view = doc.defaultView;
  const NF =
    (view && view.NodeFilter) ||
    (typeof NodeFilter !== "undefined" ? NodeFilter : null) || {
      SHOW_TEXT: 4,
      FILTER_ACCEPT: 1,
      FILTER_REJECT: 2,
      FILTER_SKIP: 3,
    };

  const walker = doc.createTreeWalker(articleElement, NF.SHOW_TEXT, {
    acceptNode(node) {
      if (hasIgnoredAncestor(node, articleElement)) {
        return NF.FILTER_REJECT;
      }
      if (!node.nodeValue || node.nodeValue.length === 0) {
        return NF.FILTER_SKIP;
      }
      return NF.FILTER_ACCEPT;
    },
  });

  const nodes = [];
  const chunks = [];
  let offset = 0;
  let current = walker.nextNode();
  while (current) {
    const text = current.nodeValue;
    const start = offset;
    const end = start + text.length;
    nodes.push({ node: current, start, end });
    chunks.push(text);
    offset = end;
    current = walker.nextNode();
  }

  return {
    nodes,
    fullText: chunks.join(""),
  };
}

export function findNearestContextMeta(articleElement, targetNode) {
  if (!articleElement || !targetNode || !articleElement.contains(targetNode)) {
    return { bookPage: null, sectionId: "", sectionTitle: "" };
  }

  let bookPage = null;
  const pageAnchors = articleElement.querySelectorAll(".book-page-anchor[data-book-page]");
  for (const anchorEl of pageAnchors) {
    if (isPrecedingOrContaining(anchorEl, targetNode)) {
      const rawPage = anchorEl.getAttribute("data-book-page");
      const parsedPage = rawPage !== null ? Number.parseInt(rawPage, 10) : Number.NaN;
      if (Number.isInteger(parsedPage)) {
        bookPage = parsedPage;
      }
    }
  }

  let nearestHeading = null;
  const headings = articleElement.querySelectorAll("h2[id], h3[id]");
  for (const headingEl of headings) {
    if (isPrecedingOrContaining(headingEl, targetNode)) {
      nearestHeading = headingEl;
    }
  }

  let sectionId = "";
  let sectionTitle = "";
  if (nearestHeading) {
    sectionId = nearestHeading.id || "";
    sectionTitle = collectArticleTextNodes(nearestHeading).fullText.replace(/\s+/g, " ").trim();
  }

  return {
    bookPage,
    sectionId,
    sectionTitle,
  };
}

export function extractSelectionAnchor(articleElement, selectionRange) {
  if (!articleElement || !selectionRange || selectionRange.collapsed) {
    return null;
  }
  if (!articleElement.contains(selectionRange.commonAncestorContainer)) {
    return null;
  }

  const { nodes, fullText } = collectArticleTextNodes(articleElement);
  if (!nodes.length || !fullText) {
    return null;
  }

  let startOffset = -1;
  let endOffset = -1;

  for (const entry of nodes) {
    const textNode = entry.node;
    const nodeLength = entry.end - entry.start;

    if (compareRangePoint(selectionRange, textNode, nodeLength) < 0) {
      continue;
    }
    if (compareRangePoint(selectionRange, textNode, 0) > 0) {
      break;
    }

    const localStart =
      selectionRange.startContainer === textNode
        ? Math.max(0, Math.min(nodeLength, selectionRange.startOffset))
        : 0;
    const localEnd =
      selectionRange.endContainer === textNode
        ? Math.max(0, Math.min(nodeLength, selectionRange.endOffset))
        : nodeLength;

    if (localStart >= localEnd) {
      continue;
    }

    const globalStart = entry.start + localStart;
    const globalEnd = entry.start + localEnd;
    if (startOffset === -1 || globalStart < startOffset) {
      startOffset = globalStart;
    }
    if (globalEnd > endOffset) {
      endOffset = globalEnd;
    }
  }

  if (startOffset < 0 || endOffset <= startOffset) {
    return null;
  }

  while (startOffset < endOffset && /\s/.test(fullText[startOffset])) {
    startOffset += 1;
  }
  while (endOffset > startOffset && /\s/.test(fullText[endOffset - 1])) {
    endOffset -= 1;
  }

  if (startOffset >= endOffset) {
    return null;
  }

  const exact = fullText.slice(startOffset, endOffset);
  if (!exact.trim()) {
    return null;
  }

  const prefix = fullText.slice(Math.max(0, startOffset - CONTEXT_RADIUS), startOffset);
  const suffix = fullText.slice(endOffset, Math.min(fullText.length, endOffset + CONTEXT_RADIUS));

  const firstMatchedEntry = nodes.find((entry) => entry.end > startOffset && entry.start < endOffset);
  const { bookPage, sectionId, sectionTitle } = findNearestContextMeta(
    articleElement,
    firstMatchedEntry ? firstMatchedEntry.node : null,
  );

  return {
    exact,
    prefix,
    suffix,
    startOffset,
    endOffset,
    bookPage,
    sectionId,
    sectionTitle,
  };
}

export function resolveTextAnchorOffsets(fullText, anchor) {
  if (typeof fullText !== "string" || !anchor || typeof anchor.exact !== "string" || anchor.exact.length === 0) {
    return null;
  }

  const { exact } = anchor;
  if (
    Number.isInteger(anchor.startOffset) &&
    anchor.startOffset >= 0 &&
    fullText.slice(anchor.startOffset, anchor.startOffset + exact.length) === exact
  ) {
    return {
      startOffset: anchor.startOffset,
      endOffset: anchor.startOffset + exact.length,
    };
  }

  const prefix = typeof anchor.prefix === "string" ? anchor.prefix : "";
  const suffix = typeof anchor.suffix === "string" ? anchor.suffix : "";
  const hintOffset = Number.isFinite(anchor.startOffset) ? anchor.startOffset : 0;

  let bestIndex = -1;
  let bestScore = -1;
  let bestDistance = Number.POSITIVE_INFINITY;

  let searchFrom = 0;
  while (searchFrom <= fullText.length - exact.length) {
    const idx = fullText.indexOf(exact, searchFrom);
    if (idx === -1) {
      break;
    }

    let prefixMatches = 0;
    const maxPrefixLen = Math.min(prefix.length, idx);
    while (
      prefixMatches < maxPrefixLen &&
      fullText.charCodeAt(idx - 1 - prefixMatches) === prefix.charCodeAt(prefix.length - 1 - prefixMatches)
    ) {
      prefixMatches += 1;
    }

    let suffixMatches = 0;
    const candidateEnd = idx + exact.length;
    const maxSuffixLen = Math.min(suffix.length, fullText.length - candidateEnd);
    while (
      suffixMatches < maxSuffixLen &&
      fullText.charCodeAt(candidateEnd + suffixMatches) === suffix.charCodeAt(suffixMatches)
    ) {
      suffixMatches += 1;
    }

    const score = prefixMatches + suffixMatches;
    const distance = Math.abs(idx - hintOffset);

    if (score > bestScore || (score === bestScore && distance < bestDistance)) {
      bestScore = score;
      bestDistance = distance;
      bestIndex = idx;
    }

    searchFrom = idx + 1;
  }

  if (bestIndex === -1) {
    return null;
  }

  return {
    startOffset: bestIndex,
    endOffset: bestIndex + exact.length,
  };
}

export function clearActiveHighlight(articleElement) {
  if (!articleElement) {
    return;
  }

  const marks = articleElement.querySelectorAll("mark.reader-active-highlight");
  if (!marks.length) {
    return;
  }

  const affectedParents = new Set();
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (!parent) {
      continue;
    }
    while (mark.firstChild) {
      parent.insertBefore(mark.firstChild, mark);
    }
    parent.removeChild(mark);
    affectedParents.add(parent);
  }

  for (const parent of affectedParents) {
    if (articleElement.contains(parent)) {
      parent.normalize();
    }
  }
}

export function highlightActiveAnchor(articleElement, anchor, annotationId = "") {
  if (!articleElement) {
    return null;
  }

  clearActiveHighlight(articleElement);

  if (!anchor) {
    return null;
  }

  const { nodes, fullText } = collectArticleTextNodes(articleElement);
  const resolved = resolveTextAnchorOffsets(fullText, anchor);
  if (!resolved || resolved.startOffset >= resolved.endOffset) {
    return null;
  }

  const { startOffset, endOffset } = resolved;
  const matchedEntries = nodes.filter((entry) => entry.end > startOffset && entry.start < endOffset);
  if (!matchedEntries.length) {
    return null;
  }

  const doc = articleElement.ownerDocument || document;
  const normalizedId = String(annotationId ?? "");
  let firstMark = null;

  for (let i = matchedEntries.length - 1; i >= 0; i -= 1) {
    const entry = matchedEntries[i];
    const entryLength = entry.end - entry.start;
    const relStart = Math.max(0, startOffset - entry.start);
    const relEnd = Math.min(entryLength, endOffset - entry.start);
    if (relStart >= relEnd) {
      continue;
    }

    const sliceText = entry.node.nodeValue.slice(relStart, relEnd);
    const parentElement = entry.node.parentElement;
    if (
      !/\S/.test(sliceText) &&
      parentElement &&
      INTER_BLOCK_CONTAINERS.has(parentElement.tagName.toUpperCase())
    ) {
      continue;
    }

    let targetTextNode = entry.node;
    if (relEnd < entryLength) {
      targetTextNode.splitText(relEnd);
    }
    if (relStart > 0) {
      targetTextNode = targetTextNode.splitText(relStart);
    }

    const parent = targetTextNode.parentNode;
    if (!parent) {
      continue;
    }

    const mark = doc.createElement("mark");
    mark.className = "reader-active-highlight";
    mark.setAttribute("data-annotation-id", normalizedId);
    parent.replaceChild(mark, targetTextNode);
    mark.appendChild(targetTextNode);
    firstMark = mark;
  }

  return firstMark;
}
