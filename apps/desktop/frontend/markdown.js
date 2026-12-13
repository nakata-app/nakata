import { t } from "./i18n.js";
import { latexToMathML } from "./mathml.js";
// Lightweight Markdown -> DOM renderer for the Workbench chat column.
// No framework, no external deps: a small line-based block parser plus a
// regex-based inline parser and a regex-based syntax highlighter for fenced
// code blocks. Returns real DOM nodes (not innerHTML strings) so callers can
// append safely without re-parsing or XSS risk from untrusted assistant text.

const ESCAPE_MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ESCAPE_MAP[c]);
}

const el = (tag, cls) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  return n;
};

let markdownImageDialog;
let markdownImageDialogImg;
function showMarkdownImage(src, alt) {
  if (!document.body) return;
  if (!markdownImageDialog) {
    markdownImageDialog = el("dialog", "md-image-dialog");
    markdownImageDialogImg = el("img", "md-image-dialog__image");
    const close = el("button", "md-image-dialog__close");
    close.type = "button";
    close.textContent = "×";
    close.title = "Close image";
    close.onclick = () => markdownImageDialog.close();
    markdownImageDialog.onclick = (event) => {
      if (event.target === markdownImageDialog) markdownImageDialog.close();
    };
    markdownImageDialog.append(close, markdownImageDialogImg);
    document.body.append(markdownImageDialog);
  }
  markdownImageDialogImg.src = src;
  markdownImageDialogImg.alt = alt || "";
  markdownImageDialog.showModal?.();
}

// ── inline parsing ──────────────────────────────────────────────────────────
// Handles: `code`, **bold**, *italic*/_italic_, [text](url), and bare
// autolinks (http(s)://…). Returns an array of DOM nodes/strings appended
// into a parent element.
function renderInline(text, parent) {
  const re = /(!\[[^\]]*\]\(https:\/\/[^)\s]+\))|(`[^`]+`)|(\$\$[^$\n]+?\$\$|\$(?!\$)[^$\n]+?\$(?!\$)|\\\([^\n]*?\\\))|(\*\*[^*]+\*\*)|(__[^_]+__)|(~~[^~]+~~)|(\*[^*]+\*)|(_[^_]+_)|(\[[^\]]+\]\([^)]+\))|(https?:\/\/[^\s<>()]+)/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) parent.append(document.createTextNode(text.slice(last, m.index)));
    const token = m[0];
    if (token.startsWith("![")) {
      const imageMatch = token.match(/^!\[([^\]]*)\]\((https:\/\/[^)\s]+)\)$/);
      if (imageMatch) {
        try {
          const url = new URL(imageMatch[2]);
          if (url.protocol === "https:" && ["refs.nakata.app", "nakata.app", "upload.wikimedia.org", "thumb.wikimedia.org"].includes(url.hostname.toLowerCase())) {
            const img = el("img", "md-image");
            img.src = url.href;
            img.alt = imageMatch[1];
            img.loading = "lazy";
            img.referrerPolicy = "no-referrer";
            img.title = "Open full-size image";
            img.tabIndex = 0;
            img.onclick = () => showMarkdownImage(url.href, img.alt);
            img.onkeydown = (event) => {
              if (event.key === "Enter" || event.key === " ") { event.preventDefault(); showMarkdownImage(url.href, img.alt); }
            };
            parent.append(img);
          } else parent.append(document.createTextNode(token));
        } catch { parent.append(document.createTextNode(token)); }
      } else parent.append(document.createTextNode(token));
    } else if (token.charCodeAt(0) === 96) {
      const code = el("code", "md-inline-code");
      code.textContent = token.slice(1, -1);
      parent.append(code);
    } else if (token.startsWith("$") || token.startsWith("\\(")) {
      const expression = token.startsWith("\\(") ? token.slice(2, -2) : token.startsWith("$$") ? token.slice(2, -2) : token.slice(1, -1);
      const math = el("span", "md-math-inline");
      math.innerHTML = latexToMathML(expression);
      parent.append(math);
    } else if (token.startsWith("**") || token.startsWith("__")) {
      const b = el("strong");
      b.textContent = token.slice(2, -2);
      parent.append(b);
    } else if (token.startsWith("~~")) {
      const del = el("del", "md-strike");
      del.textContent = token.slice(2, -2);
      parent.append(del);
    } else if (token.startsWith("[")) {
      const linkMatch = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      const a = el("a", "md-link");
      a.textContent = linkMatch?.[1] ?? token;
      a.href = "#";
      a.dataset.href = linkMatch?.[2] ?? "";
      a.title = linkMatch?.[2] ?? "";
      parent.append(a);
    } else if (token.startsWith("http")) {
      const a = el("a", "md-link");
      a.textContent = token;
      a.href = "#";
      a.dataset.href = token;
      a.title = token;
      parent.append(a);
    } else {
      // *italic* or _italic_
      const i = el("em");
      i.textContent = token.slice(1, -1);
      parent.append(i);
    }
    last = re.lastIndex;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

// ── syntax highlighting (regex-based, intentionally simple) ────────────────
const KEYWORDS = new Set([
  "function", "const", "let", "var", "return", "if", "else", "for", "while", "do",
  "switch", "case", "break", "continue", "class", "extends", "new", "this", "super",
  "import", "export", "from", "default", "async", "await", "try", "catch", "finally",
  "throw", "typeof", "instanceof", "in", "of", "yield", "static", "get", "set",
  "interface", "type", "enum", "implements", "public", "private", "protected",
  "readonly", "namespace", "declare", "as", "is", "fn", "impl", "struct", "trait",
  "pub", "mut", "let", "use", "mod", "match", "loop", "def", "elif", "None", "True",
  "False", "self", "None", "lambda", "with", "pass", "raise", "except",
]);

export function highlightLine(line, lang) {
  const frag = document.createDocumentFragment();
  // Order matters: strings/comments first (so keywords inside them are not
  // matched), then numbers, then keywords via word-boundary token scan.
  const tokenRe = /("(?:[^"\\]|\\.)*")|('(?:[^'\\]|\\.)*')|(`(?:[^`\\]|\\.)*`)|(\/\/.*$)|(#.*$)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_$][A-Za-z0-9_$]*)/g;
  let last = 0;
  let m;
  while ((m = tokenRe.exec(line))) {
    if (m.index > last) frag.append(document.createTextNode(line.slice(last, m.index)));
    const [full, dq, sq, bq, lineComment, hashComment, num, word] = m;
    if (dq || sq || bq) {
      const s = el("span", "tok-str");
      s.textContent = full;
      frag.append(s);
    } else if (lineComment || (hashComment && (lang === "python" || lang === "py" || lang === "bash" || lang === "sh" || lang === "yaml" || lang === "yml"))) {
      const s = el("span", "tok-comment");
      s.textContent = full;
      frag.append(s);
      last = line.length;
      break;
    } else if (num) {
      const s = el("span", "tok-num");
      s.textContent = full;
      frag.append(s);
    } else if (word && KEYWORDS.has(word)) {
      const s = el("span", "tok-kw");
      s.textContent = full;
      frag.append(s);
    } else {
      frag.append(document.createTextNode(full));
    }
    last = m.index + full.length;
  }
  if (last < line.length) frag.append(document.createTextNode(line.slice(last)));
  return frag;
}

function renderCodeSource(code, lang) {
  const pre = el("pre", "md-code-pre");
  const codeEl = el("code", "md-code");
  const lines = code.replace(/\n$/, "").split("\n");
  lines.forEach((line, i) => {
    const row = el("div", "md-code-line");
    const gutter = el("span", "md-code-gutter");
    gutter.textContent = String(i + 1);
    row.append(gutter);
    const content = el("span", "md-code-content");
    content.append(highlightLine(line, (lang || "").toLowerCase()));
    row.append(content);
    codeEl.append(row);
  });
  pre.append(codeEl);
  return pre;
}

function copyButton(code, cls = "md-code-copy") {
  const copyBtn = el("button", cls);
  copyBtn.type = "button";
  copyBtn.textContent = t("copy");
  copyBtn.onclick = () => {
    navigator.clipboard?.writeText(code).catch(() => {});
    copyBtn.textContent = t("copied");
    setTimeout(() => { copyBtn.textContent = t("copy"); }, 1200);
  };
  return copyBtn;
}

function renderCodeBlock(code, lang) {
  const wrap = el("div", "md-code-block");
  const head = el("div", "md-code-head");
  const langEl = el("span", "md-code-lang");
  langEl.textContent = lang || "text";
  head.append(langEl, copyButton(code));
  wrap.append(head, renderCodeSource(code, lang));
  return wrap;
}

// ── SVG / HTML artifacts ────────────────────────────────────────────────────
// A model that answers with a drawing should show the drawing, not a wall of
// code. Fenced ```svg / ```html blocks get a sandboxed preview with a Source
// tab; the source stays one click away (and copyable).
const PREVIEW_CSP =
  "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; " +
  "font-src data:; media-src data: blob:;";

/** Wrap model HTML in a scriptless document: opaque-origin iframe + CSP. */
export function safeHtmlPreviewDoc(html) {
  const source = String(html ?? "");
  const meta = `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}">`;
  if (/<head[\s>]/i.test(source)) return source.replace(/<head([^>]*)>/i, `<head$1>${meta}`);
  return (
    "<!doctype html><html><head>" + meta +
    "<style>html,body{margin:0;padding:12px;background:#fff;color:#111;font:14px/1.5 system-ui,sans-serif}" +
    "img,svg,video{max-width:100%;height:auto}</style></head><body>" + source + "</body></html>"
  );
}

/** "svg" | "html" | null for a fenced block. Unlabelled fences only preview a
 *  complete document, so a stray `<div>` snippet stays code. */
export function artifactKind(lang, source) {
  const language = String(lang ?? "").toLowerCase();
  const text = String(source ?? "").trim();
  if (language === "svg") return /<svg[\s>]/i.test(text) ? "svg" : null;
  if (language === "html" || language === "htm") return text ? "html" : null;
  if (!language) {
    if (/^(?:<\?xml[^>]*>\s*)?<svg[\s>][\s\S]*<\/svg>\s*$/i.test(text)) return "svg";
    if (/^(?:<!doctype\s+html[^>]*>\s*)?<html[\s>][\s\S]*<\/html>\s*$/i.test(text)) return "html";
  }
  return null;
}

function renderArtifactBlock(source, lang, kind) {
  const wrap = el("div", "md-artifact");
  const head = el("div", "md-artifact-head");
  const label = el("span", "md-artifact-lang");
  label.textContent = kind === "svg" ? "SVG" : "HTML";
  const tabs = el("div", "md-artifact-tabs");
  const previewTab = el("button", "md-artifact-tab active");
  previewTab.type = "button";
  previewTab.textContent = "Preview";
  previewTab.setAttribute("aria-pressed", "true");
  const sourceTab = el("button", "md-artifact-tab");
  sourceTab.type = "button";
  sourceTab.textContent = "Source";
  sourceTab.setAttribute("aria-pressed", "false");
  tabs.append(previewTab, sourceTab);
  head.append(label, tabs, copyButton(source));
  const preview = el("div", "md-artifact-preview");
  if (kind === "svg") {
    const image = el("img", "md-artifact-image");
    image.alt = "SVG preview";
    image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(source);
    preview.append(image);
  } else {
    const frame = el("iframe", "md-artifact-frame");
    frame.setAttribute("sandbox", "");
    frame.setAttribute("referrerpolicy", "no-referrer");
    frame.setAttribute("title", "HTML preview");
    frame.srcdoc = safeHtmlPreviewDoc(source);
    preview.append(frame);
  }
  const sourceView = el("div", "md-artifact-source");
  sourceView.hidden = true;
  sourceView.append(renderCodeSource(source, lang));
  const setMode = (showSource) => {
    preview.hidden = showSource;
    sourceView.hidden = !showSource;
    previewTab.classList.toggle("active", !showSource);
    sourceTab.classList.toggle("active", showSource);
    previewTab.setAttribute("aria-pressed", String(!showSource));
    sourceTab.setAttribute("aria-pressed", String(showSource));
  };
  previewTab.onclick = () => setMode(false);
  sourceTab.onclick = () => setMode(true);
  wrap.append(head, preview, sourceView);
  return wrap;
}

// ── tables (GFM) ─────────────────────────────────────────────────────────────
// A pipe row directly followed by a `|---|:--:|` separator with the same number
// of cells is a table; without the separator the line stays a paragraph.
const splitRow = (row) => row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
const SEP_CELL = /^:?-+:?$/;
function tableAlignments(header, sep) {
  if (!header.includes("|")) return null;
  const sepCells = splitRow(sep);
  if (!sepCells.every((c) => SEP_CELL.test(c))) return null;
  if (sepCells.length !== splitRow(header).length) return null;
  return sepCells.map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : ""));
}
function renderTable(header, rows, aligns) {
  const wrap = el("div", "md-table-wrap");
  const table = el("table", "md-table");
  const cell = (tag, text, k) => {
    const c = el(tag, aligns[k] ? "md-align-" + aligns[k] : "");
    renderInline(text ?? "", c);
    return c;
  };
  const thead = el("thead");
  const headRow = el("tr");
  splitRow(header).forEach((text, k) => headRow.append(cell("th", text, k)));
  thead.append(headRow);
  const tbody = el("tbody");
  for (const row of rows) {
    const tr = el("tr");
    const cells = splitRow(row);
    aligns.forEach((_, k) => tr.append(cell("td", cells[k], k)));
    tbody.append(tr);
  }
  table.append(thead, tbody);
  wrap.append(table);
  return wrap;
}


// ── structured visual blocks ─────────────────────────────────────────────────
// The model may return a chart JSON block or a deliberately small Mermaid
// flowchart subset. Both render to real DOM nodes; no model HTML is executed.
function renderChartBlock(source) {
  let spec;
  try { spec = JSON.parse(source); } catch { return null; }
  if (!spec || !Array.isArray(spec.data) || !spec.data.length) return null;
  if (!["bar", "column"].includes(String(spec.chartType || "bar").toLowerCase())) return null;
  const xKey = typeof spec.xKey === "string" ? spec.xKey : "label";
  const series = Array.isArray(spec.series)
    ? spec.series.filter((item) => item && typeof item.dataKey === "string").slice(0, 3)
    : [];
  if (!series.length) return null;
  const rows = spec.data.slice(0, 12).map((item) => ({
    label: String(item?.[xKey] ?? ""),
    values: series.map((entry) => Number(item?.[entry.dataKey])),
  }));
  const values = rows.flatMap((row) => row.values).filter(Number.isFinite);
  if (!values.length) return null;
  const max = Math.max(1, ...values.map((value) => Math.abs(value)));
  const figure = el("figure", "md-chart");
  const caption = el("figcaption", "md-chart-caption");
  const heading = el("strong", "md-chart-title");
  heading.textContent = String(spec.title || "Chart");
  caption.append(heading);
  const legend = el("div", "md-chart-legend");
  series.forEach((entry, index) => {
    const item = el("span", "md-chart-legend-item");
    const swatch = el("i", "md-chart-swatch md-chart-swatch-" + index);
    const label = el("span");
    label.textContent = String(entry.label || entry.dataKey);
    item.append(swatch, label);
    legend.append(item);
  });
  caption.append(legend);
  figure.append(caption);
  const plot = el("div", "md-chart-plot");
  for (const rowData of rows) {
    const row = el("div", "md-chart-row");
    const category = el("div", "md-chart-category");
    category.textContent = rowData.label;
    const seriesHost = el("div", "md-chart-values");
    rowData.values.forEach((value, index) => {
      if (!Number.isFinite(value)) return;
      const line = el("div", "md-chart-series");
      const name = el("span", "md-chart-series-name");
      name.textContent = String(series[index].label || series[index].dataKey);
      const track = el("span", "md-chart-track");
      const bar = el("span", "md-chart-bar md-chart-bar-" + index);
      const percent = Math.max(0, Math.min(100, (Math.abs(value) / max) * 100));
      bar.dataset.percent = percent.toFixed(2);
      if (bar.style) bar.style.width = percent.toFixed(2) + "%";
      track.append(bar);
      const valueNode = el("strong", "md-chart-value");
      valueNode.textContent = value.toLocaleString(undefined, { maximumFractionDigits: 2 });
      line.append(name, track, valueNode);
      seriesHost.append(line);
    });
    row.append(category, seriesHost);
    plot.append(row);
  }
  figure.append(plot);
  const note = el("small", "md-chart-note");
  note.textContent = "Values shown from supplied data";
  figure.append(note);
  return figure;
}

function renderDiagramBlock(source) {
  const lines = String(source).split("\n").map((line) => line.trim()).filter(Boolean);
  let direction = "LR";
  if (/^(flowchart|graph)\s+(LR|RL|TB|TD|BT)$/i.test(lines[0] || "")) {
    direction = lines.shift().split(/\s+/).pop().toUpperCase();
  } else if (/^(flowchart|graph)\b/i.test(lines[0] || "")) {
    return null;
  }
  if (!lines.length || lines.length > 12) return null;
  const nodePattern = /^([A-Za-z0-9_-]+)(?:\[\[([^\]]+)\]\]|\(\(([^)]+)\)\)|\[([^\]]+)\]|\{([^}]+)\})?$/;
  const figure = el("figure", "md-diagram");
  const caption = el("figcaption", "md-diagram-caption");
  caption.textContent = "Flow";
  figure.append(caption);
  const flow = el("div", "md-diagram-flow " + (direction === "TD" || direction === "TB" ? "vertical" : "horizontal"));
  let count = 0;
  for (const line of lines) {
    if (line.startsWith("%%")) continue;
    const parts = line.split(/\s*(?:-->|---|==>|-\.->)\s*/);
    if (parts.length < 2 || parts.length > 6) return null;
    const row = el("div", "md-diagram-row");
    parts.forEach((part, index) => {
      const match = nodePattern.exec(part.trim());
      if (!match) return;
      const label = match[2] || match[3] || match[4] || match[5] || match[1];
      const shape = match[5] ? "diamond" : match[3] ? "circle" : match[2] ? "double" : "box";
      const node = el("span", "md-diagram-node shape-" + shape);
      node.textContent = label;
      row.append(node);
      count += 1;
      if (index < parts.length - 1) {
        const arrow = el("span", "md-diagram-arrow");
        arrow.textContent = "→";
        row.append(arrow);
      }
    });
    if (row.childNodes.length !== parts.length * 2 - 1) return null;
    flow.append(row);
  }
  if (!count) return null;
  figure.append(flow);
  return figure;
}

// ── block parsing ────────────────────────────────────────────────────────────
export function renderMarkdown(text) {
  const root = el("div", "md-root");
  const lines = String(text ?? "").split("\n");
  let i = 0;
  let paraBuf = [];
  let listBuf = null; // { ordered, items: [] }

  const flushPara = () => {
    if (!paraBuf.length) return;
    const p = el("p", "md-p");
    renderInline(paraBuf.join("\n"), p);
    root.append(p);
    paraBuf = [];
  };
  const flushList = () => {
    if (!listBuf) return;
    const listEl = el(listBuf.ordered ? "ol" : "ul", "md-list");
    for (const item of listBuf.items) {
      if (item && typeof item === "object" && item.task) {
        const li = el("li", "md-task-item");
        const checkbox = el("input", "md-task-checkbox");
        checkbox.type = "checkbox";
        checkbox.disabled = true;
        checkbox.checked = !!item.checked;
        const label = el("span", "md-task-label");
        renderInline(item.text, label);
        li.append(checkbox, label);
        listEl.append(li);
      } else {
        const li = el("li");
        renderInline(String(item), li);
        listEl.append(li);
      }
    }
    root.append(listEl);
    listBuf = null;
  };

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block.
    const fence = line.match(/^```\s*([A-Za-z0-9_+-]*)\s*$/);
    if (fence) {
      flushPara(); flushList();
      const lang = fence[1];
      const buf = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) { buf.push(lines[i]); i++; }
      i++; // skip closing fence
      const source = buf.join("\n");
      const lower = lang.toLowerCase();
      const artifact = artifactKind(lang, source);
      const visual = artifact
        ? renderArtifactBlock(source, lang, artifact)
        : lower === "chart"
          ? renderChartBlock(source)
          : (["mermaid", "diagram", "flowchart"].includes(lower) ? renderDiagramBlock(source) : null);
      root.append(visual || renderCodeBlock(source, lang));
      continue;
    }

    // Display math (TeX $$...$$ or \[...\]).
    const trimmedLine = line.trim();
    const dollarOpen = trimmedLine === "$$" || trimmedLine.startsWith("$$");
    const bracketOpen = trimmedLine === "\\[" || trimmedLine.startsWith("\\[");
    if (dollarOpen || bracketOpen) {
      flushPara(); flushList();
      const delimiter = dollarOpen ? "$$" : "\\[";
      const close = dollarOpen ? "$$" : "\\]";
      let expression = "";
      const sameLine = trimmedLine.length > 2 && trimmedLine.endsWith(close) && trimmedLine !== delimiter;
      if (sameLine) expression = trimmedLine.slice(2, -2);
      else {
        expression = trimmedLine.slice(2);
        i++;
        while (i < lines.length && lines[i].trim() !== close) expression += (expression ? "\n" : "") + lines[i++];
      }
      if (!sameLine && i < lines.length && lines[i].trim() === close) i++;
      else if (sameLine) i++;
      const block = el("div", "md-math-display");
      block.innerHTML = latexToMathML(expression, true);
      root.append(block);
      continue;
    }

    // Heading.
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushPara(); flushList();
      const h = el("h" + heading[1].length, "md-h md-h" + heading[1].length);
      renderInline(heading[2], h);
      root.append(h);
      i++;
      continue;
    }

    // Blockquote.
    if (/^>\s?/.test(line)) {
      flushPara(); flushList();
      const buf = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^>\s?/, "")); i++; }
      const bq = el("blockquote", "md-quote");
      renderInline(buf.join("\n"), bq);
      root.append(bq);
      continue;
    }

    // Horizontal rule.
    if (/^(---+|\*\*\*+|___+)\s*$/.test(line.trim()) && line.trim().length >= 3) {
      flushPara(); flushList();
      root.append(el("hr", "md-hr"));
      i++;
      continue;
    }

    // List item (unordered or ordered).
    const task = line.match(/^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/);
    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (task || ul || ol) {
      flushPara();
      const ordered = !!ol;
      if (!listBuf || listBuf.ordered !== ordered) { flushList(); listBuf = { ordered, items: [] }; }
      listBuf.items.push(task
        ? { task: true, checked: task[1].toLowerCase() === "x", text: task[2] }
        : (ul || ol)[1]);
      i++;
      continue;
    }
    flushList();

    // Table: header row + separator row, then pipe rows until a blank line.
    const aligns = i + 1 < lines.length ? tableAlignments(line, lines[i + 1]) : null;
    if (aligns) {
      flushPara();
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) { rows.push(lines[i]); i++; }
      root.append(renderTable(line, rows, aligns));
      continue;
    }

    // Blank line: paragraph break.
    if (!line.trim()) { flushPara(); i++; continue; }

    paraBuf.push(line);
    i++;
  }
  flushPara();
  flushList();
  return root;
}

/**
 * Length of the prefix of `text` whose rendered blocks can no longer change as
 * more characters stream in: the end of the last blank line that is outside a
 * fenced code block.
 *
 * Blocks are separated by blank lines (see renderMarkdown), so everything up to
 * that boundary parses identically no matter what follows. Streaming callers
 * render that prefix once and re-parse only the tail, which turns per-token
 * re-rendering from O(reply²) into O(reply).
 */
export function markdownStableBoundary(text) {
  const s = String(text ?? "");
  let boundary = 0;
  let inFence = false;
  let inMath = null;
  let start = 0;
  while (start < s.length) {
    const nl = s.indexOf("\n", start);
    const end = nl === -1 ? s.length : nl;
    const line = s.slice(start, end);
    if (inFence) {
      // Inside a fence a blank line is content; only the closing fence ends it.
      if (/^```\s*$/.test(line)) inFence = false;
    } else if (inMath) {
      if (line.trim() === inMath) inMath = null;
    } else if (line.trim() === "$$" || line.trim() === "\\[") {
      inMath = line.trim() === "$$" ? "$$" : "\\]";
    } else if (/^```\s*[A-Za-z0-9_+-]*\s*$/.test(line)) {
      inFence = true;
    } else if (nl !== -1 && !line.trim()) {
      // A terminated blank line closes every open block; never split there
      // while a fence is open (indented code blocks are not supported).
      boundary = end + 1;
    }
    if (nl === -1) break;
    start = end + 1;
  }
  return boundary;
}

/**
 * Incremental renderer for one streamed assistant message.
 *
 * `node` is a constant `.md-root` element the caller mounts once. Each update
 * appends the newly-completed blocks and re-parses only the unstable tail, so
 * the DOM produced is identical to `renderMarkdown(fullText)` while the work
 * per token stays proportional to the tail instead of the whole reply.
 */
export function createStreamingMarkdown() {
  const root = el("div", "md-root");
  let stableChars = 0; // characters already materialized as stable blocks
  let stableNodes = 0; // child count owned by those blocks (everything else is tail)
  let lastText = "";

  const truncateTo = (count) => {
    while (root.childNodes.length > count) {
      const last = root.childNodes[root.childNodes.length - 1];
      if (typeof root.removeChild === "function") root.removeChild(last);
      else root.childNodes.pop();
    }
  };
  const appendBlocks = (fragment) => {
    // renderMarkdown returns a .md-root wrapper; its children are the blocks.
    for (const child of [...fragment.childNodes]) root.append(child);
  };

  return {
    node: root,
    update(text) {
      const s = String(text ?? "");
      if (s === lastText) return;
      lastText = s;
      const boundary = markdownStableBoundary(s);
      if (boundary > stableChars) {
        truncateTo(stableNodes);
        appendBlocks(renderMarkdown(s.slice(stableChars, boundary)));
        stableChars = boundary;
        stableNodes = root.childNodes.length;
      }
      truncateTo(stableNodes);
      appendBlocks(renderMarkdown(s.slice(stableChars)));
    },
  };
}

/** Only http(s) links may leave the app. The Rust `open_url` command validates
 *  again; this keeps `javascript:`/`file:` hrefs from even reaching it. */
export function isOpenableUrl(href) {
  try {
    const u = new URL(String(href ?? ""));
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}
