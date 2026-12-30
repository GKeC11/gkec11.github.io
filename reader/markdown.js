import { Marked } from "./vendor/marked.esm.js";

const HTML_ESCAPE_MAP = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const HTML_ESCAPE_REGEX = /[&<>"']/g;
const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;
const ALLOWED_SCHEME_REGEX = /^(?:https?:\/\/|mailto:).+/i;
const EXTERNAL_HTTP_REGEX = /^https?:\/\//i;

export function escapeHtml(rawText) {
  if (rawText === null || rawText === undefined) {
    return "";
  }
  const str = String(rawText);
  if (!HTML_ESCAPE_REGEX.test(str)) {
    return str;
  }
  HTML_ESCAPE_REGEX.lastIndex = 0;
  return str.replace(HTML_ESCAPE_REGEX, (ch) => HTML_ESCAPE_MAP[ch]);
}

export function sanitizeLinkHref(href) {
  if (typeof href !== "string") {
    return "";
  }
  const trimmed = href.trim();
  if (!trimmed || CONTROL_CHAR_REGEX.test(trimmed)) {
    return "";
  }
  if (ALLOWED_SCHEME_REGEX.test(trimmed)) {
    return trimmed;
  }
  if (
    trimmed.startsWith("#") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../")
  ) {
    return trimmed;
  }
  if (
    trimmed.startsWith("/") &&
    !trimmed.startsWith("//") &&
    !trimmed.startsWith("/\\")
  ) {
    return trimmed;
  }
  return "";
}

const annotationMarked = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    html(token) {
      return escapeHtml(token.raw ?? token.text ?? "");
    },
    link({ href, title, tokens, text }) {
      const innerHtml = Array.isArray(tokens)
        ? this.parser.parseInline(tokens)
        : escapeHtml(text || "");
      const safeHref = sanitizeLinkHref(href);
      if (!safeHref) {
        return innerHtml;
      }
      const escapedHref = escapeHtml(safeHref);
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      const externalAttrs = EXTERNAL_HTTP_REGEX.test(safeHref)
        ? ' target="_blank" rel="noopener noreferrer"'
        : "";
      return `<a href="${escapedHref}"${titleAttr}${externalAttrs}>${innerHtml}</a>`;
    },
    image({ href, title, text }) {
      const safeHref = sanitizeLinkHref(href);
      if (!safeHref) {
        return escapeHtml(text || "");
      }
      const escapedSrc = escapeHtml(safeHref);
      const escapedAlt = escapeHtml(text || "");
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      return `<img src="${escapedSrc}" alt="${escapedAlt}"${titleAttr} loading="lazy" />`;
    },
  },
});

export function renderAnnotationMarkdown(markdownText) {
  if (typeof markdownText !== "string" || !markdownText.trim()) {
    return "";
  }
  const rendered = annotationMarked.parse(markdownText);
  return typeof rendered === "string" ? rendered : "";
}
