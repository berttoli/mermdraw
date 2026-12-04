// app.js — wires the file, the outline, the canvas, the code pane and the
// mermaid preview together, and keeps the markdown file on disk in sync.

import * as M from './model.js';
import { Canvas, shapeMarkup, labelToEditor, editorToLabel } from './canvas.js';
import { FLAGS, flag, flagSource, inheritedFlag, initFlags, onFlags, setFlag } from './flags.js';
import { IconStore, prettyIconName } from './icons.js';
import { canvasSnapshot, previewSnapshot, rasterize, downloadBlob } from './export.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const enc = encodeURIComponent;
const clientId = Math.random().toString(36).slice(2);
const store = {
  get(k, d) {
    try {
      const v = localStorage.getItem('mermdraw:' + k);
      return v == null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem('mermdraw:' + k, JSON.stringify(v));
    } catch {}
  },
};

const S = {
  info: null,
  files: [],
  path: null,
  text: '',
  version: null,
  scan: null,
  index: 0,
  src: '',
  kind: '',
  model: null,
  view: store.get('view', 'split'),
  autosave: store.get('autosave', true),
  outline: store.get('outline', true),
  panel: store.get('panel', true),
  dirty: false,
  editSeq: 0,
  scope: 'block',
  hist: new Map(),
  layoutToken: 0,
  nav: [], // drill-down history: [{path, index, title}]
};

let canvas;
const iconStore = new IconStore(() => canvas?.render());
const codeTa = $('#code textarea');
const codePre = $('#code pre');
const docTa = $('#doc');

// ------------------------------------------------------------------ boot

async function init() {
  applyTheme(store.get('theme', 'auto'));
  canvas = new Canvas($('#canvas'), {
    change: commitFromCanvas,
    select: () => (renderInspector(), refreshSelTools()),
    render: () => placeSelTools(),
    upload: uploadImage,
    asset: assetUrl,
    openLink: followLink,
    pickImage: (at) => {
      pendingImageAt = at;
      $('#img-input').click();
    },
    pickIcon: (at) => openIconPicker((ref) => canvas.addIcon(ref, at, prettyIconName(ref))),
    icon: (ref) => (flag('icons') ? iconStore.get(ref) : false),
    flag,
    zoom: (k) => ($('#zoom-label').textContent = Math.round(k * 100) + '%'),
    insetLeft: () => {
      const p = $('#palette');
      return p.hidden ? 0 : p.offsetLeft + p.offsetWidth;
    },
  });
  window.mermdraw = { S, canvas }; // handy from the devtools console
  buildPalette();
  new ResizeObserver(fitPalette).observe($('#canvas-wrap'));
  bindUI();
  initTooltips();
  setPane('outline', S.outline);
  setPane('panel', S.panel);
  setView(S.view);
  $('#autosave').checked = S.autosave;
  try {
    S.info = await (await fetch('/api/info')).json();
  } catch {
    return showFatal('Cannot reach the mermdraw server. Is it still running?');
  }
  const config = await fetch('/api/config').then((r) => r.json()).catch(() => ({}));
  initFlags({ project: config?.flags, cli: S.info.flags });
  onFlags(applyFlags);
  await iconStore.refresh();
  iconStore.registerWithMermaid(mermaid);
  buildPalette();
  await refreshFiles();
  const params = new URLSearchParams(location.search);
  const file = params.get('file') || S.info.initial || S.files.find((f) => f.diagrams)?.path || S.files[0]?.path;
  if (!file) return showFatal(`No markdown files under <code>${esc(S.info.root)}</code>.<br>Create one with <code>mermdraw new docs/architecture.md</code>.`);
  const d = +(new URLSearchParams(location.hash.slice(1)).get('d') || 1) - 1;
  await openFile(file, d);
  connectEvents();
}

function showFatal(html) {
  $('#cv-msg').innerHTML = `<div>${html}</div>`;
  $('#cv-msg').hidden = false;
  setView('canvas');
}

async function refreshFiles() {
  try {
    S.files = (await (await fetch('/api/files')).json()).files;
  } catch {
    S.files = [];
  }
}

async function openFile(path, index = 0) {
  if (S.dirty) await saveNow();
  let r;
  try {
    r = await fetch('/api/file?path=' + enc(path));
  } catch {
    return toast('mermdraw server is not reachable');
  }
  if (!r.ok) return toast(`Cannot open ${path}`);
  S.path = path;
  S.text = await r.text();
  S.version = r.headers.get('X-Version');
  S.dirty = false;
  S.scope = 'block';
  setStatus('saved');
  rescan();
  if (!S.files.some((f) => f.path === path)) await refreshFiles();
  renderFileButton();
  document.title = `${path.split('/').pop()} · mermdraw`;
  if (S.view === 'doc') docTa.value = S.text;
  selectBlock(Math.max(0, Math.min(index, S.scan.blocks.length - 1)), { fit: true });
}

function rescan() {
  S.scan = M.scanDoc(S.text, M.isMmdPath(S.path));
  renderOutline();
}

function selectBlock(i, { fit = false } = {}) {
  S.index = i;
  const b = S.scan.blocks[i];
  $('#cv-msg').hidden = true;
  if (!b) {
    S.src = '';
    S.kind = '';
    S.model = null;
    setCode('');
    $('#preview').innerHTML = '';
    $('#cv-msg').innerHTML = `<div><b>No mermaid diagrams in this file yet.</b><br><br><button class="btn primary" id="first-diagram">Add a flowchart</button></div>`;
    $('#cv-msg').hidden = false;
    $('#first-diagram').onclick = () => addDiagram('flowchart', 'Overview');
    renderOutline();
    renderInspector(true);
    updateUrl();
    return;
  }
  if (canvas) for (const k of ['nodes', 'edges', 'groups']) canvas.sel[k].clear();
  const h = S.hist.get(histKey());
  if (!h || h.stack[h.i] !== b.source) S.hist.set(histKey(), { stack: [b.source], i: 0, t: 0, key: '' });
  loadSource(b.source, { fit });
  renderOutline();
  updateUrl();
}

/** Makes `src` the current diagram source and refreshes every view of it. */
function loadSource(src, { fit = false, fromCode = false, keep = false } = {}) {
  const prev = S.model;
  S.src = src;
  S.kind = M.describe(src).kind;
  S.model = M.isFlowchartKind(S.kind) ? M.parseFlowchart(src) : null;
  if (S.model && prev && keep) {
    for (const n of S.model.nodes) if (!S.model.layout[n.id] && prev.layout[n.id]) S.model.layout[n.id] = prev.layout[n.id];
    for (const g of S.model.groups) if (!S.model.layout[g.id] && prev.layout[g.id]) S.model.layout[g.id] = prev.layout[g.id];
  }
  if (!fromCode) setCode(src);
  updateModeUI();
  if (S.model) {
    const m = S.model;
    const token = ++S.layoutToken;
    if (m.nodes.length && m.nodes.every((n) => !m.layout[n.id])) {
      mermaidLayout(src, m).then((pos) => {
        if (token !== S.layoutToken) return;
        // only trust mermaid's layout if it placed (nearly) everything; else lay out from scratch
        const placed = pos ? m.nodes.filter((n) => pos[n.id]).length : 0;
        if (placed >= m.nodes.length * 0.8) for (const [id, p] of Object.entries(pos)) if (M.getNode(m, id)) m.layout[id] = p;
        canvas.setModel(m, { fit: true });
        renderInspector(true);
        refreshSelTools();
      });
    } else canvas.setModel(m, { fit });
  }
  updateCodeInfo();
  schedulePreview();
  renderInspector(true);
  refreshSelTools();
}

function commitFromCanvas(kind) {
  const src = M.serializeFlowchart(S.model);
  if (src === S.src) return;
  S.src = src;
  setCode(src);
  pushHistory(src, kind === 'inspect' || kind === 'move' ? kind : '');
  applyToDoc();
  schedulePreview();
  updateCodeInfo();
  renderInspector();
  refreshSelTools();
}

function applyToDoc() {
  S.text = M.replaceBlock(S.text, S.scan, S.index, S.src);
  S.scan = M.scanDoc(S.text, M.isMmdPath(S.path));
  renderOutline();
  S.scope = 'block';
  markDirty();
}

function updateModeUI() {
  const flow = !!S.model;
  $('#palette').hidden = !flow;
  fitPalette();
  $$('#views button').forEach((b) => (b.disabled = !flow && (b.dataset.view === 'canvas' || b.dataset.view === 'split')));
  setView(S.view);
}

function setView(v) {
  S.view = v;
  store.set('view', v);
  const eff = v === 'doc' ? 'doc' : !S.model && S.scan?.blocks[S.index] ? 'preview' : v;
  const stage = $('#stage');
  stage.className = `stage view-${eff}`;
  $$('#views button').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
  docTa.hidden = eff !== 'doc';
  if (eff === 'doc') {
    docTa.value = S.text;
  } else {
    if (S.view !== 'doc' && docDirty) {
      docDirty = false;
      rescan();
      selectBlock(Math.min(S.index, Math.max(0, S.scan.blocks.length - 1)));
    }
    if (eff === 'preview' || eff === 'split') schedulePreview();
  }
  if (canvas) placeSelTools();
}
let docDirty = false;

const PANES = {
  outline: { pane: '#side', button: '#side-toggle', closed: 'side-closed', name: 'outline' },
  panel: { pane: '#right', button: '#right-toggle', closed: 'right-closed', name: 'inspector and code' },
};

/** Shows or hides a side pane (outline or panel); `animate` slides it (only for user toggles, not on load). */
function setPane(key, open, animate = false) {
  const p = PANES[key];
  S[key] = open;
  store.set(key, open);
  const main = $('.main');
  main.classList.toggle('anim', animate);
  main.classList.toggle(p.closed, !open);
  $(p.pane).inert = !open;
  const b = $(p.button);
  const label = `${open ? 'Hide' : 'Show'} ${p.name}`;
  b.dataset.tip = label;
  b.setAttribute('aria-label', label);
  b.setAttribute('aria-expanded', String(open));
}

// ------------------------------------------------------------------ file picker

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const FOLDER_ICON = '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M1.75 4.25a1 1 0 0 1 1-1h3.1l1.4 1.5h6a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1z"/></svg>';
const DOC_ICON = '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M3.75 1.75h5.5l3 3v9.5h-8.5z"/><path d="M9.25 1.75v3h3"/></svg>';
let fileActive = 0;

/** The top-bar button: the current file's folder (muted) and name. */
function renderFileButton() {
  const p = S.path || '';
  const i = p.lastIndexOf('/');
  $('#file .fb-dir').textContent = i < 0 ? '' : p.slice(0, i).replaceAll('/', ' / ') + ' /';
  $('#file .fb-name').textContent = p.slice(i + 1);
}

/** Files matching the search box: every word must appear in the path or the title. */
function matchingFiles() {
  const words = $('#file-q').value.toLowerCase().split(/\s+/).filter(Boolean);
  const files = [...S.files];
  if (S.path && !files.some((f) => f.path === S.path)) files.unshift({ path: S.path, diagrams: S.scan?.blocks.length ?? 0, title: null });
  return files.filter((f) => words.every((w) => `${f.path} ${f.title || ''}`.toLowerCase().includes(w)));
}

/** The picker list: one group per folder (the root first), each file with its title, name and diagram count. */
function renderFileList() {
  const files = matchingFiles();
  const groups = new Map();
  for (const f of files) {
    const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir).push(f);
  }
  const dirs = [...groups.keys()].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
  let n = 0;
  $('#file-list').innerHTML = dirs.map((dir) => {
    const label = dir ? dir.replaceAll('/', ' / ') : S.info.rootName;
    const items = groups.get(dir).map((f) => {
      const name = f.path.slice(f.path.lastIndexOf('/') + 1);
      const cur = f.path === S.path;
      return `<div class="fo${cur ? ' current' : ''}${f.diagrams ? '' : ' none'}" role="option" id="fo-${n++}" data-path="${esc(f.path)}" aria-selected="${cur}">
        <span class="fo-ico">${DOC_ICON}</span>
        <span class="fo-main"><span class="fo-title">${esc(f.title || name)}</span>${f.title ? `<span class="fo-file">${esc(name)}</span>` : ''}</span>
        <span class="fo-count">${f.diagrams ? plural(f.diagrams, 'diagram') : 'no diagrams'}</span>
      </div>`;
    }).join('');
    return `<div class="fg" role="presentation">${FOLDER_ICON}<span>${esc(label)}</span></div>${items}`;
  }).join('') || `<div class="fl-empty">No files match “${esc($('#file-q').value)}”</div>`;
  $('#file-count').textContent = `${plural(files.length, 'markdown file')} in ${S.info.rootName}`;
}

function setFileActive(i, scroll = true) {
  const opts = $$('#file-list .fo');
  if (!opts.length) return $('#file-q').removeAttribute('aria-activedescendant');
  fileActive = (i + opts.length) % opts.length;
  opts.forEach((o, k) => o.classList.toggle('active', k === fileActive));
  $('#file-q').setAttribute('aria-activedescendant', opts[fileActive].id);
  if (scroll) opts[fileActive].scrollIntoView({ block: 'nearest' });
}

async function openFilePicker() {
  const menu = $('#file-menu');
  if (!menu.hidden) return closeFilePicker();
  await refreshFiles(); // pick up files created since the last look
  $('#file-q').value = '';
  renderFileList();
  menu.hidden = false;
  const r = $('#file').getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(r.left, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${r.bottom + 6}px`;
  $('#file').setAttribute('aria-expanded', 'true');
  setFileActive(Math.max(0, $$('#file-list .fo').findIndex((o) => o.dataset.path === S.path)));
  $('#file-q').focus();
}

function closeFilePicker(refocus = true) {
  if ($('#file-menu').hidden) return;
  $('#file-menu').hidden = true;
  $('#file').setAttribute('aria-expanded', 'false');
  if (refocus) $('#file').focus();
}

function pickFile(path) {
  closeFilePicker(false);
  if (path === S.path) return;
  S.nav = [];
  updateBack();
  openFile(path).then(updateUrl);
}

// ------------------------------------------------------------------ outline

const KIND_ICON = { flowchart: '◇', graph: '◇', sequenceDiagram: '⇄', classDiagram: '▤', 'stateDiagram-v2': '◎', stateDiagram: '◎', erDiagram: '⊞', 'architecture-beta': '☁', gantt: '▭', mindmap: '✺', C4Context: '⬚' };

function renderOutline() {
  const el = $('#outline');
  if (!S.scan) return;
  const items = [];
  for (const h of S.scan.headings) items.push([h.line, `<div class="ol-h l${h.level}">${esc(h.text)}</div>`]);
  for (const b of S.scan.blocks) {
    items.push([b.start, `<div class="ol-d${b.index === S.index ? ' active' : ''}" data-block="${b.index}" title="${esc(b.kind)} · line ${b.start + 2}">
      <span class="ol-ico">${KIND_ICON[b.kind] || '◆'}</span><span class="ol-t">${esc(b.title || `Diagram ${b.index + 1}`)}</span>
      <span class="ol-k">${esc(b.kind.replace(/Diagram.*$|-beta$|-v2$/, ''))}</span>${S.scan.wholeFile ? '' : `<button class="ol-x" data-del="${b.index}" data-tip="Delete diagram" aria-label="Delete diagram">×</button>`}</div>`]);
  }
  items.sort((a, b) => a[0] - b[0]);
  el.innerHTML = items.map((x) => x[1]).join('') || '<div class="ol-empty">No headings or diagrams yet.</div>';
  const b = S.scan.blocks[S.index];
  $('#crumb').textContent = b ? `› ${b.title || `Diagram ${S.index + 1}`}` : '';
}

function addDiagram(type, title) {
  const after = S.scan.blocks.length ? S.index : -1;
  S.text = M.insertBlock(S.text, S.scan, after, M.TEMPLATES[type] || M.TEMPLATES.flowchart, title || '');
  S.scope = 'doc';
  rescan();
  markDirty();
  selectBlock(after + 1, { fit: true });
}

function deleteDiagram(i) {
  const b = S.scan.blocks[i];
  if (!b || !confirm(`Delete "${b.title || `Diagram ${i + 1}`}" from ${S.path}?`)) return;
  S.text = M.deleteBlock(S.text, S.scan, i);
  S.scope = 'doc';
  rescan();
  markDirty();
  selectBlock(Math.max(0, Math.min(i, S.scan.blocks.length - 1)), { fit: true });
}

// ------------------------------------------------------------------ code pane

function setCode(src) {
  if (codeTa.value !== src) {
    const focused = document.activeElement === codeTa;
    const { selectionStart: a, selectionEnd: b, scrollTop } = codeTa;
    codeTa.value = src;
    if (focused) codeTa.setSelectionRange(Math.min(a, src.length), Math.min(b, src.length));
    codeTa.scrollTop = scrollTop;
  }
  highlight();
}

const KW = /^(\s*)(flowchart-elk|flowchart|graph|subgraph|end|direction|classDef|class|style|linkStyle|click|sequenceDiagram|participant|actor|loop|alt|else|opt|par|and|critical|break|rect|Note|note|activate|deactivate|autonumber|box|classDiagram|stateDiagram-v2|stateDiagram|state|erDiagram|gantt|section|title|dateFormat|axisFormat|journey|pie|mindmap|timeline|gitGraph|commit|branch|checkout|merge|architecture-beta|group|service|junction|C4Context|C4Container|C4Component|C4Dynamic|C4Deployment|block-beta|block|columns|quadrantChart|xychart-beta|sankey-beta|requirementDiagram|kanban|packet-beta|radar-beta|accTitle|accDescr)\b/;
const TOKENS = /("[^"\n]*")|(\|[^|\n]*\|)|(<{0,2}[ox*]?(?:-{2,}|={2,}|-\.+-|~{3,}|-{1,2}>{1,2}|-[x)]|-{2}[x)])[>ox*]?(?:\|>)?)/g;

function highlight() {
  const out = codeTa.value.split('\n').map((line) => {
    if (/^\s*%%\s*mermdraw:/.test(line)) return `<span class="hl-m">${esc(line)}</span>`;
    if (/^\s*%%/.test(line)) return `<span class="hl-c">${esc(line)}</span>`;
    let head = '';
    let rest = line;
    const k = KW.exec(line);
    if (k) {
      head = esc(k[1]) + `<span class="hl-k">${esc(k[2])}</span>`;
      rest = line.slice(k[0].length);
    }
    let html = '';
    let last = 0;
    for (const t of rest.matchAll(TOKENS)) {
      html += esc(rest.slice(last, t.index));
      const cls = t[1] ? 'hl-s' : t[2] ? 'hl-l' : 'hl-a';
      html += `<span class="${cls}">${esc(t[0])}</span>`;
      last = t.index + t[0].length;
    }
    return head + html + esc(rest.slice(last));
  });
  codePre.innerHTML = out.join('\n') + '\n';
  codePre.scrollTop = codeTa.scrollTop;
  codePre.scrollLeft = codeTa.scrollLeft;
}

function updateCodeInfo() {
  const m = S.model;
  $('#code-info').textContent = m ? `· ${m.nodes.length} nodes · ${m.edges.length} edges${m.groups.length ? ` · ${m.groups.length} groups` : ''}` : S.kind ? `· ${S.kind}` : '';
}

let codeTimer = 0;
function onCodeInput() {
  highlight();
  clearTimeout(codeTimer);
  codeTimer = setTimeout(() => {
    const src = codeTa.value;
    if (src === S.src || !S.scan?.blocks[S.index]) return;
    loadSource(src, { fromCode: true, keep: true });
    pushHistory(src, 'code');
    applyToDoc();
  }, 160);
}

// ------------------------------------------------------------------ history

const histKey = () => `${S.path}#${S.index}`;

function pushHistory(src, key = '') {
  let h = S.hist.get(histKey());
  if (!h) S.hist.set(histKey(), (h = { stack: [src], i: 0, t: 0, key: '' }));
  if (h.stack[h.i] === src) return;
  const now = Date.now();
  h.stack.splice(h.i + 1);
  // coalesce bursts of typing / nudging into one undo step
  if (key && key === h.key && now - h.t < 900 && h.i > 0) h.stack[h.i] = src;
  else h.stack.push(src);
  if (h.stack.length > 300) h.stack.shift();
  h.i = h.stack.length - 1;
  h.t = now;
  h.key = key;
}

function undo(dir = -1) {
  const h = S.hist.get(histKey());
  if (!h) return;
  const j = h.i + dir;
  if (j < 0 || j >= h.stack.length) return;
  h.i = j;
  h.key = '';
  loadSource(h.stack[j], { keep: false });
  applyToDoc();
}

// ------------------------------------------------------------------ preview + layout

function setupMermaid() {
  mermaid.initialize({ startOnLoad: false, theme: isDark() ? 'dark' : 'default', securityLevel: 'strict' });
}

let pvTimer = 0;
let pvSeq = 0;
let previewJob;
let renderedPreview;
function schedulePreview() {
  clearTimeout(pvTimer);
  pvTimer = setTimeout(renderPreview, 180);
}

function currentPreviewKey() {
  return JSON.stringify([S.path, S.index, S.src, isDark()]);
}

function renderCurrentPreview(key) {
  if (previewJob?.key === key) return previewJob.promise;
  const src = previewSource(S.src);
  const id = `mermdraw-pv-${++pvSeq}`;
  const promise = Promise.resolve().then(() => mermaid.render(id, src)).finally(() => {
    document.getElementById('d' + id)?.remove();
  });
  const job = { key, promise };
  previewJob = job;
  promise.catch(() => { if (previewJob === job) previewJob = null; });
  return promise;
}

async function renderPreview() {
  if (!/view-(split|preview)/.test($('#stage').className)) return;
  const key = currentPreviewKey();
  const host = $('#preview');
  const err = $('#pv-err');
  if (!S.src.trim()) {
    host.replaceChildren();
    renderedPreview = null;
    err.hidden = true;
    return;
  }
  if (renderedPreview?.key === key && host.contains(renderedPreview.svg)) return;
  try {
    const { svg } = await renderCurrentPreview(key);
    if (key !== currentPreviewKey()) return;
    host.innerHTML = svg;
    renderedPreview = { key, svg: host.querySelector('svg') };
    err.hidden = true;
  } catch (e) {
    if (key !== currentPreviewKey()) return;
    host.replaceChildren();
    renderedPreview = null;
    err.textContent = String(e?.message || e).split('\n').slice(0, 6).join('\n');
    err.hidden = false;
  }
}

async function exportImage(button) {
  const { export: extension, target } = button.dataset;
  const buttons = $$('[data-export]');
  if (!S.scan?.blocks[S.index] || !S.src.trim()) return toast('Nothing to export yet');
  if (codeTa.value !== S.src) return toast('Finish applying the Mermaid edit, then export');
  const stem = M.slug(currentTitle().replace(/\.(md|markdown|mmd|mermaid)$/i, '')) || 'diagram';
  const file = `${stem}-${S.index + 1}${target === 'canvas' ? '-canvas' : ''}.${extension}`;
  buttons.forEach((b) => (b.disabled = true));
  try {
    let snapshot;
    if (target === 'canvas') {
      if (!S.model || canvas.m !== S.model) throw new Error('The canvas is still laying out');
      snapshot = canvasSnapshot(canvas);
    } else {
      const key = currentPreviewKey();
      await renderPreview();
      if (key !== currentPreviewKey()) throw new Error('The diagram changed. Export again.');
      if (renderedPreview?.key !== key || !renderedPreview.svg) throw new Error('Fix the Mermaid preview before exporting');
      if (extension === 'svg') {
        downloadBlob(new Blob([renderedPreview.svg.outerHTML], { type: 'image/svg+xml' }), file);
        return;
      }
      snapshot = previewSnapshot(renderedPreview.svg, $('#preview-wrap'));
    }
    downloadBlob(await rasterize(snapshot, extension === 'jpg' ? 'image/jpeg' : 'image/png'), file);
  } catch (error) {
    toast(error?.name === 'Error' ? error.message : 'Could not export this image in this browser');
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}

/** Mermaid resolves image paths against the page URL; point them at /raw/. */
function previewSource(src) {
  return src.replace(/(\bimg:\s*")([^"]+)(")/g, (_, a, p, b) => a + assetUrl(p) + b);
}

/** Mermaid's layout of the diagram as node centres (see mermaidPositions), including what collapsed groups hide. */
async function mermaidLayout(src, m) {
  const laid = await mermaidPositions(src.split('\n').filter((l) => !/^\s*%%\s*mermdraw:layout/.test(l)).join('\n'), m);
  const owners = M.collapsedOwners(m);
  if (!laid || !owners.size) return laid?.pos ?? null;
  const { pos, size } = laid;
  // Mermaid's collapsed box hugs its title, the canvas's carries a readable one: move everything else away
  // from it by the difference, on both axes, so it doesn't overlap its neighbours.
  for (const g of m.groups) {
    const at = pos[g.id];
    if (!at || owners.has(g.id)) continue;
    const want = canvas.collapsedSize(g);
    const dx = Math.max(0, want.w - size[g.id].w) / 2;
    const dy = Math.max(0, want.h - size[g.id].h) / 2;
    for (const [id, p] of Object.entries(pos)) {
      if (id === g.id) continue;
      if (Math.abs(p.x - at.x) > 1) p.x = Math.round(p.x + Math.sign(p.x - at.x) * dx);
      if (Math.abs(p.y - at.y) > 1) p.y = Math.round(p.y + Math.sign(p.y - at.y) * dy);
    }
  }
  // Mermaid leaves a collapsed group's contents out of its SVG. Lay them out as mermaid does with the group
  // expanded, centred on the group's box, which is where the canvas draws the group.
  const open = (await mermaidPositions(M.serializeFlowchart({ ...m, layout: {}, groups: m.groups.map((g) => ({ ...g, view: null })) }), m))?.pos;
  const inside = new Map();
  for (const n of m.nodes) if (owners.has(n.id)) inside.set(owners.get(n.id), [...(inside.get(owners.get(n.id)) || []), n]);
  for (const [gid, nodes] of inside) {
    const at = pos[gid];
    if (!at) continue;
    const local = open && nodes.every((n) => open[n.id]) ? open : M.layeredLayout({ ...m, nodes }, (id) => canvas.sizeOf(M.getNode(m, id)));
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (const n of nodes) {
      const p = local[n.id];
      const s = canvas.sizeOf(n);
      x1 = Math.min(x1, p.x - s.w / 2); y1 = Math.min(y1, p.y - s.h / 2);
      x2 = Math.max(x2, p.x + s.w / 2); y2 = Math.max(y2, p.y + s.h / 2);
    }
    for (const n of nodes) pos[n.id] = { x: Math.round(at.x + local[n.id].x - (x1 + x2) / 2), y: Math.round(at.y + local[n.id].y - (y1 + y2) / 2) };
  }
  return pos;
}

let laySeq = 0;
/**
 * Lets mermaid lay the diagram out and reads back node centres (`pos`) and sizes (`size`) from its SVG,
 * scaled to the canvas's node sizes.
 */
async function mermaidPositions(src, m) {
  const id = `mermdraw-lay-${++laySeq}`;
  const host = $('#layout-host');
  try {
    const { svg } = await mermaid.render(id, previewSource(src));
    host.innerHTML = svg;
    const root = host.querySelector('svg');
    const vb = root.viewBox.baseVal;
    const rect = root.getBoundingClientRect();
    const scale = vb && vb.width && rect.width ? vb.width / rect.width : 1;
    const pos = {};
    const size = {};
    const ratios = [];
    // plain nodes are g.node; icon/image nodes are g.icon-shape / g.image-shape; a collapsed group is a
    // g.node named after the group
    for (const el of root.querySelectorAll('g[id]')) {
      if (/\b(cluster|edge|label)/.test(el.getAttribute('class') || '')) continue;
      const gid = el.id.slice(id.length + 1);
      const key = /(?:^|-)flowchart-(.+)-\d+$/.exec(el.id)?.[1] ?? (M.getGroup(m, gid)?.view === 'collapsed' ? gid : null);
      if (!key) continue;
      const r = el.getBoundingClientRect();
      const n = M.getNode(m, key);
      if (n && r.width) ratios.push(canvas.sizeOf(n).w / (r.width * scale));
      pos[key] = { x: (r.left + r.width / 2 - rect.left) * scale + (vb?.x || 0), y: (r.top + r.height / 2 - rect.top) * scale + (vb?.y || 0) };
      size[key] = { w: r.width * scale, h: r.height * scale };
    }
    if (!ratios.length) return null;
    // Mermaid sizes nodes by its own look and fonts (neo nodes are wider than the canvas's), so scale the
    // layout by the median size ratio, plus some breathing room, to keep the proportions mermaid renders.
    ratios.sort((a, b) => a - b);
    const k = 1.15 * ratios[ratios.length >> 1];
    for (const p of Object.values(pos)) [p.x, p.y] = [Math.round(p.x * k), Math.round(p.y * k)];
    for (const s of Object.values(size)) [s.w, s.h] = [s.w * k, s.h * k];
    return { pos, size };
  } catch {
    return null;
  } finally {
    host.innerHTML = '';
    document.getElementById('d' + id)?.remove();
  }
}

async function autoLayout() {
  if (!S.model) return;
  const m = S.model;
  let pos = await mermaidLayout(S.src, m);
  if (pos && m.nodes.filter((n) => pos[n.id]).length < m.nodes.length * 0.8) pos = null;
  const fallback = !pos;
  const layout = pos || M.layeredLayout(m, (id) => canvas.sizeOf(M.getNode(m, id)));
  for (const n of m.nodes) if (layout[n.id]) m.layout[n.id] = layout[n.id];
  canvas.setModel(m, { fit: true });
  commitFromCanvas('layout');
  toast(fallback ? 'Laid out (built-in)' : 'Laid out like mermaid renders it');
}

// ------------------------------------------------------------------ selection toolbar

/** Miro-style quick actions floating over the selection; the inspector keeps everything else. */
const SWATCHES = {
  fill: ['#FFFFFF', '#F1F3F5', '#FFF3BF', '#FFE8CC', '#FFE3E3', '#FCE4EC', '#EDE7FF', '#E7F0FF', '#E3FAFC', '#E6F7EC'],
  line: ['#1F2937', '#6B7280', '#E03131', '#F76707', '#F59F00', '#2F9E44', '#0C8599', '#1C7ED6', '#7048E8', '#D6336C'],
};
const st = (body) => `<svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">${body}</svg>`;
const ST_ICON = {
  swap: st('<path d="M4 7h11m-3-3 3 3-3 3M16 13H5m3-3-3 3 3 3"/>'),
  label: st('<path d="M3 5h9M7.5 5v11M13 12h5m-2.5-2.5v5"/>'),
  rename: st('<path d="M4 5h12M10 5v11"/>'),
  trash: st('<path d="M4 6h12M8 6V4h4v2M6 6l1 10h6l1-10"/>'),
  more: st('<circle cx="5" cy="10" r="1.2"/><circle cx="10" cy="10" r="1.2"/><circle cx="15" cy="10" r="1.2"/>'),
  connect: st('<rect x="2.5" y="6.5" width="7" height="7" rx="1.5"/><path d="M9.5 10h7m-2.5-2.5L16.5 10 14 12.5"/>'),
  link: st('<path d="M8.5 11.5a3 3 0 0 0 4.2 0l2.6-2.6a3 3 0 0 0-4.2-4.2l-1 1M11.5 8.5a3 3 0 0 0-4.2 0l-2.6 2.6a3 3 0 0 0 4.2 4.2l1-1"/>'),
  group: st('<rect x="2.5" y="3.5" width="15" height="13" rx="2" stroke-dasharray="3 2"/><rect x="6" y="7.5" width="8" height="5" rx="1"/>'),
  ungroup: st('<rect x="2.5" y="3.5" width="15" height="13" rx="2" stroke-dasharray="3 2"/><path d="M7 10h6"/>'),
  dup: st('<rect x="6.5" y="6.5" width="10" height="10" rx="2"/><path d="M4 13.5V5a1.5 1.5 0 0 1 1.5-1.5H13"/>'),
  alignX: st('<path d="M10 2v16"/><rect x="5" y="4.5" width="10" height="4" rx="1"/><rect x="7" y="11.5" width="6" height="4" rx="1"/>'),
  alignY: st('<path d="M2 10h16"/><rect x="4.5" y="5" width="4" height="10" rx="1"/><rect x="11.5" y="7" width="4" height="6" rx="1"/>'),
};
const CAPS = [['', 'None'], ['>', 'Arrow'], ['o', 'Circle'], ['x', 'Cross']];
const STROKES = [['normal', 'Solid'], ['thick', 'Thick'], ['dotted', 'Dotted'], ['invisible', 'Hidden (layout only)']];
const EDGE_CURVES = [['', 'Diagram default'], ['basis', 'Curved'], ['linear', 'Straight'], ['step', 'Elbow']];
const GROUP_DIRS = [['', 'Inherit'], ['TB', '↓ Top to bottom'], ['LR', '→ Left to right'], ['BT', '↑ Bottom to top'], ['RL', '← Right to left']];

/** A line with an end cap at the left (`side` 'start') or right end. */
function capIcon(cap, side) {
  const x = side === 'start' ? 4 : 16;
  const s = side === 'start' ? 1 : -1;
  const head = cap === '>' || cap === '<' ? `<path d="M${x + 5 * s} 6.5 ${x} 10l${5 * s} 3.5" />`
    : cap === 'o' ? `<circle cx="${x + 2.5 * s}" cy="10" r="2.5"/>`
    : cap === 'x' ? `<path d="M${x} 7.5l4 5m0-5-4 5" transform="translate(${s < 0 ? -4 : 0} 0)"/>` : '';
  return st(`<path d="M3 10h14"/>${head}`);
}
const strokeIcon = (s) => st(s === 'invisible' ? '<path d="M3 10h14" stroke-dasharray="1.5 3.5" opacity=".55"/>'
  : `<path d="M3 10h14" stroke-width="${s === 'thick' ? 3.4 : 1.6}"${s === 'dotted' ? ' stroke-dasharray="2 3"' : ''}/>`);
const curveIcon = (c) => st(c === 'linear' ? '<path d="M3 15 17 5"/>' : c?.startsWith('step') ? '<path d="M3 15h7V5h7"/>' : '<path d="M3 15c6 0 8-10 14-10"/>');
const dot = (c) => `<i class="st-dot${c ? '' : ' unset'}" style="${c ? `background:${esc(c)}` : ''}"></i>`;
const shapeIcon = (shape) => `<svg class="shape-ic" viewBox="-17 -13 34 26" width="24" height="18" aria-hidden="true">${shapeMarkup(shape, shape === 'circle' ? 22 : 30, shape === 'circle' ? 22 : 19, '')}</svg>`;
const tbtn = (act, icon, tip, extra = '') => `<button class="st-btn${extra}" data-st="${act}" data-tip="${esc(tip)}" data-tip-side="top" aria-label="${esc(tip)}">${icon}</button>`;
const SEP = '<span class="st-sep" aria-hidden="true"></span>';

/** Rebuilds the toolbar for the current selection (after selection or model changes). */
function refreshSelTools() {
  const el = $('#seltools');
  const m = S.model;
  const sel = canvas?.selection;
  closeStMenu();
  const nodes = m && sel ? sel.nodes.filter((id) => M.getNode(m, id)) : [];
  const edges = m && sel ? sel.edges.filter((i) => m.edges[i]) : [];
  const groups = m && sel ? sel.groups.filter((id) => M.getGroup(m, id)) : [];
  const total = nodes.length + edges.length + groups.length;
  let html = '';
  if (total === 1 && edges.length) {
    const e = m.edges[edges[0]];
    const css = M.parseCss(e.style);
    const cap = (c, side) => (c ? capIcon(c, side) : '<b class="st-txt">None</b>');
    html = tbtn('start', cap(e.start, 'start'), 'Start of line') + tbtn('swap', ST_ICON.swap, 'Swap direction') + tbtn('end', cap(e.end, 'end'), 'End of line')
      + SEP + tbtn('stroke', strokeIcon(e.stroke), 'Line style') + tbtn('curve', curveIcon(canvas.curveOf(e)), 'Line shape') + tbtn('color', dot(toHex(css.get('stroke'))), 'Line color')
      + SEP + tbtn('label', ST_ICON.label, e.label ? 'Edit label' : 'Add label') + SEP + tbtn('delete', ST_ICON.trash, 'Delete line', ' danger');
  } else if (total === 1 && nodes.length) {
    const n = M.getNode(m, nodes[0]);
    const css = M.parseCss(m.styles[n.id]);
    const special = n.shape === 'icon' || n.shape === 'image' || n.shape === 'text';
    html = (special ? '' : tbtn('shape', shapeIcon(n.shape), 'Shape') + tbtn('fill', dot(toHex(css.get('fill'))), 'Fill') + tbtn('border', dot(toHex(css.get('stroke'))), 'Border') + SEP)
      + tbtn('label', ST_ICON.rename, 'Edit label') + tbtn('connect', ST_ICON.connect, 'Add connected node · Tab') + tbtn('link', ST_ICON.link, m.links[n.id]?.url ? 'Edit link' : 'Link to a page or diagram')
      + SEP + tbtn('delete', ST_ICON.trash, 'Delete', ' danger');
  } else if (total === 1 && groups.length) {
    const g = M.getGroup(m, groups[0]);
    const css = M.parseCss(m.styles[g.id]);
    html = tbtn('rename', ST_ICON.rename, 'Rename group') + tbtn('dir', `<b class="st-txt">${g.dir || 'Auto'}</b>`, 'Direction inside the group')
      + (g.implicit ? '' : tbtn('fill', dot(toHex(css.get('fill'))), 'Fill')) + SEP + tbtn('ungroup', ST_ICON.ungroup, 'Ungroup · ⇧⌘G');
  } else if (total > 1) {
    html = (nodes.length > 1 ? tbtn('align-x', ST_ICON.alignX, 'Line up vertically') + tbtn('align-y', ST_ICON.alignY, 'Line up horizontally') + SEP : '')
      + tbtn('group', ST_ICON.group, 'Group · ⌘G') + (nodes.length ? tbtn('fill', dot(''), 'Fill') : '')
      + SEP + tbtn('dup', ST_ICON.dup, 'Duplicate · ⌘D') + tbtn('delete', ST_ICON.trash, 'Delete', ' danger');
  }
  if (!html) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  el.innerHTML = html + SEP + tbtn('more', ST_ICON.more, 'More in the inspector');
  placeSelTools();
}

/** Shows the toolbar above the selection (below it near the top edge), hidden while dragging or editing. */
function placeSelTools() {
  const el = $('#seltools');
  const busy = !el.innerHTML || canvas.editor || canvas.drag?.moved || !/view-(canvas|split)/.test($('#stage').className);
  const r = !busy && canvas.selectionRect();
  el.hidden = !r;
  if (!r) return closeStMenu();
  const wrap = $('#canvas-wrap').getBoundingClientRect();
  const minX = ($('#palette').hidden ? 0 : $('#palette').offsetLeft + $('#palette').offsetWidth) + 8;
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  let x = (r.left + r.right) / 2 - w / 2 - wrap.left;
  let y = r.top - h - 14 - wrap.top;
  if (y < 8) y = r.bottom + 14 - wrap.top;
  x = Math.max(minX, Math.min(wrap.width - w - 8, x));
  y = Math.max(8, Math.min(wrap.height - h - 8, y));
  el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
}

function closeStMenu() {
  const pop = $('#st-pop');
  if (pop.hidden) return;
  pop.hidden = true;
  $$('#seltools [aria-expanded]').forEach((b) => b.removeAttribute('aria-expanded'));
}

/** Opens a popover under toolbar button `btn` with `html`; `onPick(value)` gets clicks on [data-v]. */
function openStMenu(btn, html, onPick) {
  const pop = $('#st-pop');
  const reopen = !pop.hidden && btn.getAttribute('aria-expanded');
  closeStMenu();
  if (reopen) return;
  pop.innerHTML = html;
  pop.hidden = false;
  btn.setAttribute('aria-expanded', 'true');
  const r = btn.getBoundingClientRect();
  const tb = $('#seltools').getBoundingClientRect();
  const below = tb.bottom + 6 + pop.offsetHeight < innerHeight;
  pop.style.left = `${Math.max(8, Math.min(innerWidth - pop.offsetWidth - 8, r.left))}px`;
  pop.style.top = `${below ? tb.bottom + 6 : tb.top - 6 - pop.offsetHeight}px`;
  pop.onclick = (ev) => {
    const b = ev.target.closest('[data-v]');
    if (!b) return;
    closeStMenu();
    onPick(b.dataset.v);
  };
}

const menuList = (items, cur, icon = () => '') => items.map(([v, l]) => `<button class="mi${v === cur ? ' on' : ''}" data-v="${esc(v)}">${icon(v)}<span>${esc(l)}</span></button>`).join('');
const swatchGrid = (colors, cur) => `<div class="sw-grid">${colors.map((c) => `<button class="sw-btn${c.toLowerCase() === (cur || '').toLowerCase() ? ' on' : ''}" data-v="${c}" style="background:${c}" data-tip="${c}" aria-label="${c}"></button>`).join('')}</div>
  <button class="mi" data-v=""><i class="st-dot unset"></i><span>Default</span></button><label class="mi"><input type="color" class="st-custom" value="${cur || '#ffffff'}"><span>Custom…</span></label>`;

/** Opens a color popover; `apply(hex | '')` sets it. */
function openColors(btn, palette, cur, apply) {
  openStMenu(btn, swatchGrid(palette, cur), apply);
  const custom = $('#st-pop .st-custom');
  custom.addEventListener('input', () => apply(custom.value));
}

/** Runs a toolbar change: commit, refresh the inspector and the toolbar, keep keyboard focus on the canvas. */
function stCommit() {
  commitNow();
  renderInspector(true);
  refreshSelTools();
  canvas.root.focus({ preventScroll: true });
}

function onSelTool(btn) {
  const m = S.model;
  const sel = canvas.selection;
  const act = btn.dataset.st;
  const e = sel.edges.length === 1 ? m.edges[sel.edges[0]] : null;
  const n = sel.nodes.length === 1 ? M.getNode(m, sel.nodes[0]) : null;
  const g = sel.groups.length === 1 ? M.getGroup(m, sel.groups[0]) : null;
  const styleOf = (id) => M.parseCss(m.styles[id]);
  const restyle = (id, key, v) => {
    const css = styleOf(id);
    if (v) css.set(key, v);
    else css.delete(key);
    setStyle(id, M.cssString(css));
  };
  switch (act) {
    case 'start':
      return openStMenu(btn, menuList(CAPS, e.start === '<' ? '>' : e.start, (v) => capIcon(v, 'start')), (v) => ((e.start = v === '>' ? '<' : v), stCommit()));
    case 'end':
      return openStMenu(btn, menuList(CAPS, e.end, (v) => capIcon(v, 'end')), (v) => ((e.end = v), stCommit()));
    case 'swap':
      [e.from, e.to] = [e.to, e.from];
      return stCommit();
    case 'stroke':
      return openStMenu(btn, menuList(STROKES, e.stroke, strokeIcon), (v) => ((e.stroke = v), stCommit()));
    case 'curve':
      return openStMenu(btn, menuList(EDGE_CURVES, e.props?.curve || '', (v) => curveIcon(v || canvas.curve)), (v) => (M.setEdgeProp(m, e, 'curve', v), stCommit()));
    case 'color': {
      const css = M.parseCss(e.style);
      return openColors(btn, SWATCHES.line, toHex(css.get('stroke')), (v) => {
        if (v) css.set('stroke', v);
        else css.delete('stroke');
        e.style = M.cssString(css);
        stCommit();
      });
    }
    case 'shape':
      return openStMenu(btn, `<div class="shape-grid">${M.SHAPES.filter(([s]) => !['image', 'icon', 'text'].includes(s)).map(([s, l]) => `<button class="shp${s === n.shape ? ' on' : ''}" data-v="${s}" data-tip="${esc(l)}" aria-label="${esc(l)}">${shapeIcon(s)}</button>`).join('')}</div>`, (v) => (setShape(n, v), stCommit()));
    case 'fill':
      if (n || g) {
        const id = (n || g).id;
        return openColors(btn, SWATCHES.fill, toHex(styleOf(id).get('fill')), (v) => (restyle(id, 'fill', v), stCommit()));
      }
      return openColors(btn, SWATCHES.fill, '', (v) => {
        for (const id of sel.nodes) restyle(id, 'fill', v);
        stCommit();
      });
    case 'border':
      return openColors(btn, SWATCHES.line, toHex(styleOf(n.id).get('stroke')), (v) => (restyle(n.id, 'stroke', v), stCommit()));
    case 'label':
      closeStMenu();
      return e ? canvas.editLabel('edge', sel.edges[0]) : canvas.editLabel('node', n.id);
    case 'rename':
      closeStMenu();
      return canvas.editLabel('group', g.id);
    case 'dir':
      return openStMenu(btn, menuList(GROUP_DIRS, g.dir || ''), (v) => ((g.dir = v || null), stCommit()));
    case 'connect':
      return canvas.addConnected(n.id);
    case 'link':
    case 'more':
      closeStMenu();
      setPane('panel', true, true);
      if (act === 'link') setTimeout(() => $('#inspector [data-k="url"]')?.focus(), 250);
      return;
    case 'ungroup':
      return canvas.ungroupSelection();
    case 'group':
      return canvas.groupSelection();
    case 'align-x':
    case 'align-y':
      return canvas.align(act.slice(-1));
    case 'dup':
      return canvas.duplicateSelection();
    case 'delete':
      return canvas.deleteSelection();
  }
}

// ------------------------------------------------------------------ inspector

let inspKey = '';
let inspTimer = 0;
const inspectCommit = () => {
  canvas.render();
  clearTimeout(inspTimer);
  inspTimer = setTimeout(() => canvas.changed('inspect'), 250);
};
const commitNow = () => {
  clearTimeout(inspTimer);
  canvas.changed('inspect');
};

const row = (label, html) => `<div class="row"><label>${label}</label><div>${html}</div></div>`;
const seg = (name, value, opts) => `<div class="seg" data-seg="${name}">${opts.map(([v, l, t]) => `<button data-v="${esc(v)}" class="${v === value ? 'on' : ''}"${t ? ` data-tip="${esc(t)}"` : ''}>${l}</button>`).join('')}</div>`;

function toHex(c) {
  if (!c) return '';
  c = c.trim().replace(/!important/, '').trim();
  if (/^#[0-9a-f]{6}$/i.test(c)) return c.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(c)) return '#' + [...c.slice(1)].map((x) => x + x).join('').toLowerCase();
  const ctx = document.createElement('canvas').getContext('2d');
  ctx.fillStyle = '#000';
  ctx.fillStyle = c;
  return /^#[0-9a-f]{6}$/i.test(ctx.fillStyle) ? ctx.fillStyle : '';
}

function colorFields(css, keys = [['fill', 'Fill'], ['stroke', 'Stroke'], ['color', 'Text']]) {
  return `<div class="colors">${keys.map(([k, l]) => {
    const v = toHex(css.get(k));
    return `<label class="sw${v ? '' : ' unset'}"><input type="color" data-css="${k}" value="${v || '#ffffff'}"><i style="${v ? `background:${v}` : ''}"></i>${l}${v ? `<button data-clear="${k}" data-tip="Clear ${l.toLowerCase()}" aria-label="Clear">×</button>` : ''}</label>`;
  }).join('')}</div>`;
}

/** Wires color swatches to a css string getter/setter. */
function bindColors(el, get, set) {
  for (const inp of $$('[data-css]', el)) {
    inp.addEventListener('input', () => {
      const css = M.parseCss(get());
      css.set(inp.dataset.css, inp.value);
      set(M.cssString(css));
      const sw = inp.parentElement;
      sw.classList.remove('unset');
      sw.querySelector('i').style.background = inp.value;
      inspectCommit();
    });
    inp.addEventListener('change', () => renderInspector(true));
  }
  for (const b of $$('[data-clear]', el)) {
    b.addEventListener('click', (e) => {
      e.preventDefault();
      const css = M.parseCss(get());
      css.delete(b.dataset.clear);
      set(M.cssString(css));
      commitNow();
      renderInspector(true);
    });
  }
}

function setStyle(id, css) {
  if (css) S.model.styles[id] = css;
  else delete S.model.styles[id];
}

/** Changes a node's shape, adding or dropping the image/icon properties that go with it. */
function setShape(nd, shape) {
  nd.shape = shape;
  if (shape === 'image' && !nd.props.img) Object.assign(nd.props, { img: '', w: '64', h: '64' });
  if (shape === 'icon' && !nd.props.icon) nd.props.icon = 'fa:cube';
  if (shape !== 'image') for (const k of ['img', 'pos', 'w', 'h', 'constraint']) delete nd.props[k];
  if (shape !== 'icon') for (const k of ['icon', 'form']) delete nd.props[k];
  if (!M.BRACKETS[shape]) nd.at = true;
}

function shapeOptions(cur) {
  const known = M.SHAPES.some(([s]) => s === cur);
  return (known ? '' : `<option value="${esc(cur)}" selected>${esc(cur)}</option>`) + M.SHAPES.map(([s, l]) => `<option value="${s}"${s === cur ? ' selected' : ''}>${l} · ${s}</option>`).join('');
}

function groupOptions(cur, exclude = new Set()) {
  return `<option value="">(top level)</option>` + S.model.groups.filter((g) => !exclude.has(g.id)).map((g) => `<option value="${esc(g.id)}"${g.id === cur ? ' selected' : ''}>${esc(g.title)}${g.implicit ? '' : ` · ${esc(g.id)}`}</option>`).join('');
}

function endpointOptions(cur) {
  const m = S.model;
  return m.nodes.map((n) => `<option value="${esc(n.id)}"${n.id === cur ? ' selected' : ''}>${esc(n.id)}</option>`).join('')
    + m.groups.filter((g) => !g.implicit).map((g) => `<option value="${esc(g.id)}"${g.id === cur ? ' selected' : ''}>▢ ${esc(g.id)}</option>`).join('');
}

function renderInspector(force = false) {
  const el = $('#inspector');
  const m = S.model;
  const sel = canvas?.selection || { nodes: [], edges: [], groups: [] };
  const key = JSON.stringify([S.path, S.index, sel]);
  if (!force && key === inspKey && el.contains(document.activeElement)) return;
  inspKey = key;
  if (!S.scan?.blocks[S.index]) {
    el.innerHTML = `<div class="ins-note">Open or create a diagram to start.</div>`;
    return;
  }
  if (!m) {
    el.innerHTML = `<div class="ins-h"><span class="tag">${esc(S.kind || 'diagram')}</span></div>
      <p class="ins-note">The visual canvas edits <b>flowcharts</b> (<code>flowchart</code> / <code>graph</code>). For this diagram type, edit the mermaid below — the preview updates as you type and every change is saved into <code>${esc(S.path)}</code>.</p>`;
    return;
  }
  const nodes = sel.nodes.filter((id) => M.getNode(m, id));
  const edges = sel.edges.filter((i) => m.edges[i]);
  const groups = sel.groups.filter((id) => M.getGroup(m, id));
  const total = nodes.length + edges.length + groups.length;
  if (total === 1 && nodes.length) return nodeInspector(el, M.getNode(m, nodes[0]));
  if (total === 1 && edges.length) return edgeInspector(el, edges[0]);
  if (total === 1 && groups.length) return groupInspector(el, M.getGroup(m, groups[0]));
  if (total > 1) return multiInspector(el, { nodes, edges, groups });
  diagramInspector(el);
}

function nodeInspector(el, n) {
  const m = S.model;
  const link = m.links[n.id] || {};
  const p = n.props || {};
  el.innerHTML = `<div class="ins-h"><span class="tag">Node</span><code>${esc(n.id)}</code></div>
    ${row('ID', `<input data-k="id" value="${esc(n.id)}" spellcheck="false" title="Mermaid identifier (used by edges)">`)}
    ${row('Label', `<textarea data-k="label" rows="2">${esc(labelToEditor(n.label))}</textarea>`)}
    ${row('Shape', `<select data-k="shape">${shapeOptions(n.shape)}</select>`)}
    ${n.shape === 'image' ? row('Image', `<div class="inline"><input data-p="img" value="${esc(p.img || '')}" placeholder="./assets/logo.png or https://…"><button class="btn small" data-act="pick">…</button></div>`)
      + row('Size', `<div class="inline"><input data-p="w" value="${esc(p.w || '')}" placeholder="w"><input data-p="h" value="${esc(p.h || '')}" placeholder="h"></div>`)
      + row('Caption', seg('pos', p.pos || 'b', [['t', 'Top'], ['b', 'Bottom']])) : ''}
    ${n.shape === 'icon' ? row('Icon', `<div class="inline"><span class="icon-prev">${iconPreview(p.icon)}</span><input data-p="icon" value="${esc(p.icon || '')}" placeholder="logos:python" spellcheck="false"><button class="btn small" data-act="pick-icon">Browse…</button></div>`)
      + row('Form', seg('form', p.form || '', [['', 'None'], ['square', 'Square'], ['circle', 'Circle'], ['rounded', 'Rounded']]))
      + row('Size', `<input data-p="h" value="${esc(p.h || '')}" placeholder="48 (height in px)">`)
      + row('Caption', seg('pos', p.pos || 'b', [['t', 'Top'], ['b', 'Bottom']])) : ''}
    ${row('Group', `<select data-k="parent">${groupOptions(n.parent)}</select>`)}
    ${row('Link', `<div class="inline"><input data-k="url" value="${esc(link.url || '')}" placeholder="https://… or ./service.md#2"><button class="btn small" data-act="follow"${link.url ? '' : ' disabled'} data-tip="Open link" data-key="⌘-click" aria-label="Open link">↗</button></div>`)}
    ${link.url ? row('Tooltip', `<input data-k="tooltip" value="${esc(link.tooltip || '')}">`) : ''}
    ${row('Colors', colorFields(M.parseCss(m.styles[n.id])))}
    ${m.classDefs.length || m.classes[n.id] ? row('Classes', `<input data-k="classes" value="${esc((m.classes[n.id] || []).join(', '))}" placeholder="${esc(m.classDefs.map((c) => c.name).join(', '))}">`) : ''}
    <div class="ins-actions"><button class="btn" data-act="connect">+ Connected <kbd>Tab</kbd></button><button class="btn" data-act="dup">Duplicate</button><button class="btn danger" data-act="delete">Delete</button></div>`;
  let id = n.id;
  const node = () => M.getNode(m, id);
  $('[data-k="id"]', el).addEventListener('change', (e) => {
    const v = e.target.value.trim();
    if (v === id) return;
    if (!M.renameId(m, id, v)) {
      toast(M.validId(v) ? `"${v}" is already used` : `"${v}" is not a valid mermaid id`);
      e.target.value = id;
      return;
    }
    canvas.sel.nodes.delete(id);
    canvas.sel.nodes.add(v);
    id = v;
    commitNow();
    renderInspector(true);
  });
  $('[data-k="label"]', el).addEventListener('input', (e) => {
    node().label = editorToLabel(e.target.value);
    inspectCommit();
  });
  $('[data-k="shape"]', el).addEventListener('change', (e) => {
    setShape(node(), e.target.value);
    commitNow();
    renderInspector(true);
  });
  for (const inp of $$('[data-p]', el)) {
    inp.addEventListener('input', () => {
      node().props[inp.dataset.p] = inp.value.trim();
      inspectCommit();
    });
  }
  bindSeg(el, 'pos', (v) => ((node().props.pos = v), commitNow()));
  bindSeg(el, 'form', (v) => {
    if (v) node().props.form = v;
    else delete node().props.form;
    commitNow();
  });
  $('[data-k="parent"]', el).addEventListener('change', (e) => {
    node().parent = e.target.value || null;
    commitNow();
  });
  $('[data-k="url"]', el).addEventListener('change', (e) => {
    const url = e.target.value.trim();
    if (url) m.links[id] = { tooltip: '', target: '', ...m.links[id], url };
    else delete m.links[id];
    commitNow();
    renderInspector(true);
  });
  $('[data-k="tooltip"]', el)?.addEventListener('input', (e) => {
    if (m.links[id]) m.links[id].tooltip = e.target.value;
    inspectCommit();
  });
  $('[data-k="classes"]', el)?.addEventListener('change', (e) => {
    const list = e.target.value.split(/[\s,]+/).filter(Boolean);
    if (list.length) m.classes[id] = list;
    else delete m.classes[id];
    commitNow();
  });
  bindColors(el, () => m.styles[id], (css) => setStyle(id, css));
  bindActions(el, {
    follow: () => m.links[id]?.url && followLink(m.links[id].url),
    pick: () => {
      pendingImageFor = id;
      $('#img-input').click();
    },
    'pick-icon': () =>
      openIconPicker((ref) => {
        const nd = node();
        const auto = !nd.label || nd.label === nd.id || nd.label === prettyIconName(nd.props.icon || '');
        nd.props.icon = ref;
        if (auto) nd.label = prettyIconName(ref);
        commitNow();
        renderInspector(true);
      }, String(p.icon || '').replace(/^[^:]*:/, '')),
    connect: () => canvas.addConnected(id),
    dup: () => canvas.duplicateSelection(),
    delete: () => canvas.deleteSelection(),
  });
}

function edgeInspector(el, i) {
  const m = S.model;
  const e = m.edges[i];
  if (!e) return diagramInspector(el);
  const arrows = [['', 'None'], ['>', 'Arrow'], ['o', 'Circle'], ['x', 'Cross']];
  el.innerHTML = `<div class="ins-h"><span class="tag">Edge</span><code>${esc(e.from)} ${esc(M.linkStr(e))} ${esc(e.to)}</code></div>
    ${row('From', `<div class="inline"><select data-k="from">${endpointOptions(e.from)}</select><button class="btn small" data-act="reverse" data-tip="Reverse direction" aria-label="Reverse direction">⇄</button></div>`)}
    ${row('To', `<select data-k="to">${endpointOptions(e.to)}</select>`)}
    ${row('Label', `<input data-k="label" value="${esc(labelToEditor(e.label))}" placeholder="e.g. HTTPS, publishes">`)}
    ${row('Line', seg('stroke', e.stroke, [['normal', 'Solid'], ['thick', 'Thick'], ['dotted', 'Dotted'], ['invisible', 'Hidden', 'Invisible link (layout only)']]))}
    ${row('Start', seg('start', e.start === '<' ? '>' : e.start, arrows))}
    ${row('End', seg('end', e.end, arrows))}
    ${row('Length', seg('len', String(e.len), [['1', '1'], ['2', '2'], ['3', '3'], ['4', '4']]))}
    ${row('Color', colorFields(M.parseCss(e.style), [['stroke', 'Line'], ['color', 'Label']]))}
    <div class="ins-actions"><button class="btn danger" data-act="delete">Delete edge</button></div>`;
  $('[data-k="from"]', el).addEventListener('change', (ev) => ((e.from = ev.target.value), commitNow(), renderInspector(true)));
  $('[data-k="to"]', el).addEventListener('change', (ev) => ((e.to = ev.target.value), commitNow(), renderInspector(true)));
  $('[data-k="label"]', el).addEventListener('input', (ev) => ((e.label = editorToLabel(ev.target.value)), inspectCommit()));
  bindSeg(el, 'stroke', (v) => ((e.stroke = v), commitNow(), renderInspector(true)));
  bindSeg(el, 'start', (v) => ((e.start = v === '>' ? '<' : v), commitNow(), renderInspector(true)));
  bindSeg(el, 'end', (v) => ((e.end = v), commitNow(), renderInspector(true)));
  bindSeg(el, 'len', (v) => ((e.len = +v), commitNow(), renderInspector(true)));
  bindColors(el, () => e.style, (css) => (e.style = css));
  bindActions(el, {
    reverse: () => {
      [e.from, e.to] = [e.to, e.from];
      commitNow();
      renderInspector(true);
    },
    delete: () => canvas.deleteSelection(),
  });
}

function groupInspector(el, g) {
  const m = S.model;
  if (!g) return diagramInspector(el);
  const d = M.descendants(m, g.id);
  const collapsed = g.view === 'collapsed';
  el.innerHTML = `<div class="ins-h"><span class="tag">Group</span><code>subgraph ${esc(g.implicit ? g.title : g.id)}</code></div>
    ${row('ID', `<input data-k="id" value="${esc(g.implicit ? '' : g.id)}" placeholder="(none — title only)" spellcheck="false">`)}
    ${row('Title', `<input data-k="title" value="${esc(labelToEditor(g.title))}">`)}
    ${row('Direction', seg('dir', g.dir || '', [['', 'Inherit'], ['TB', 'TB'], ['LR', 'LR'], ['BT', 'BT'], ['RL', 'RL']]))}
    ${g.implicit ? '' : row('View', seg('view', collapsed ? 'collapsed' : '', [['', 'Expanded'], ['collapsed', 'Collapsed', 'Show the group as one box (view: collapsed)']]))}
    ${row('Parent', `<select data-k="parent">${groupOptions(g.parent, new Set([g.id, ...d.groups]))}</select>`)}
    ${g.implicit ? '' : row('Colors', colorFields(M.parseCss(m.styles[g.id])))}
    <p class="ins-note">${d.nodes.size} node${d.nodes.size === 1 ? '' : 's'} inside. ${collapsed ? 'Expand the group to see and edit them.' : 'Drag nodes onto the box to add them, or out of it to remove them.'}</p>
    <div class="ins-actions"><button class="btn" data-act="ungroup">Ungroup <kbd>⇧⌘G</kbd></button><button class="btn danger" data-act="delete-all">Delete with contents</button></div>`;
  let id = g.id;
  $('[data-k="id"]', el).addEventListener('change', (e) => {
    const v = e.target.value.trim();
    if (!v || v === id) return;
    if (!M.renameId(m, id, v)) {
      toast(`"${v}" is not a valid, unused id`);
      e.target.value = g.implicit ? '' : id;
      return;
    }
    canvas.sel.groups.delete(id);
    canvas.sel.groups.add(v);
    id = v;
    commitNow();
    renderInspector(true);
  });
  $('[data-k="title"]', el).addEventListener('input', (e) => {
    const grp = M.getGroup(m, id);
    grp.title = editorToLabel(e.target.value) || grp.title;
    inspectCommit();
  });
  bindSeg(el, 'dir', (v) => ((M.getGroup(m, id).dir = v || null), commitNow()));
  bindSeg(el, 'view', (v) => {
    M.getGroup(m, id).view = v || null;
    commitNow();
    renderInspector(true);
  });
  $('[data-k="parent"]', el).addEventListener('change', (e) => {
    M.setGroupParent(m, id, e.target.value || null);
    commitNow();
  });
  bindColors(el, () => m.styles[id], (css) => setStyle(id, css));
  bindActions(el, {
    ungroup: () => canvas.ungroupSelection(),
    'delete-all': () => {
      if (!confirm(`Delete "${g.title}" and everything inside it?`)) return;
      M.removeGroup(m, id, true);
      canvas.select({});
      canvas.changed('delete');
    },
  });
}

function multiInspector(el, sel) {
  const m = S.model;
  const n = sel.nodes.length;
  el.innerHTML = `<div class="ins-h"><span class="tag">Selection</span><code>${n} nodes · ${sel.edges.length} edges · ${sel.groups.length} groups</code></div>
    ${n ? row('Fill', colorFields(new Map(), [['fill', 'Fill'], ['stroke', 'Stroke'], ['color', 'Text']])) : ''}
    ${n > 1 ? row('Align', `<div class="seg"><button data-act="align-x" data-tip="Line up vertically">│ center</button><button data-act="align-y" data-tip="Line up horizontally">— middle</button></div>`) : ''}
    ${n > 2 ? row('Spread', `<div class="seg"><button data-act="dist-x">↔ evenly</button><button data-act="dist-y">↕ evenly</button></div>`) : ''}
    ${n ? row('Move to', `<select data-k="parent"><option value="__keep">…</option>${groupOptions(undefined)}</select>`) : ''}
    <div class="ins-actions"><button class="btn" data-act="group">Group <kbd>⌘G</kbd></button>${n ? '<button class="btn" data-act="dup">Duplicate</button>' : ''}<button class="btn danger" data-act="delete">Delete</button></div>`;
  for (const inp of $$('[data-css]', el)) {
    inp.addEventListener('input', () => {
      for (const id of sel.nodes) {
        const css = M.parseCss(m.styles[id]);
        css.set(inp.dataset.css, inp.value);
        setStyle(id, M.cssString(css));
      }
      inp.parentElement.classList.remove('unset');
      inp.parentElement.querySelector('i').style.background = inp.value;
      inspectCommit();
    });
  }
  $('[data-k="parent"]', el)?.addEventListener('change', (e) => {
    if (e.target.value === '__keep') return;
    for (const id of sel.nodes) M.getNode(m, id).parent = e.target.value || null;
    commitNow();
  });
  bindActions(el, {
    'align-x': () => canvas.align('x'),
    'align-y': () => canvas.align('y'),
    'dist-x': () => canvas.align('dist-x'),
    'dist-y': () => canvas.align('dist-y'),
    group: () => canvas.groupSelection(),
    dup: () => canvas.duplicateSelection(),
    delete: () => canvas.deleteSelection(),
  });
}

function styleSection(m) {
  if (!flag('themes')) return '';
  const style = M.readStyle(m);
  const preset = M.presetOf(style);
  const curve = style.curve.startsWith('step') ? 'step' : style.curve === 'linear' ? 'linear' : '';
  return `<div class="ins-sub">Style <span class="stage-chip experimental">labs</span></div>
    ${row('Theme', `<select data-k="preset">${Object.entries(M.STYLE_PRESETS).map(([id, p]) => `<option value="${id}"${id === preset ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}${preset === 'custom' ? '<option value="custom" selected>Custom</option>' : ''}</select>`)}
    ${row('Look', seg('look', ['classic', 'handDrawn'].includes(style.look) ? style.look : '', [['', 'Neo', "mermaid's default look, as GitHub shows it"], ['classic', 'Classic', 'The look before mermaid 12'], ['handDrawn', 'Hand-drawn']]))}
    ${row('Lines', seg('curve', curve, Object.entries(M.CURVES)))}
    ${style.editable ? '' : '<p class="warn">This diagram\'s frontmatter uses YAML mermdraw can\'t rewrite safely — edit the style in the code.</p>'}`;
}

function bindStyleSection(el, m) {
  const write = (patch) => {
    if (!M.writeStyle(m, patch)) return toast('Frontmatter is too complex to edit here');
    commitNow();
    renderInspector(true);
  };
  $('[data-k="preset"]', el)?.addEventListener('change', (e) => {
    const p = M.STYLE_PRESETS[e.target.value];
    if (p) write({ theme: p.theme || '', vars: p.vars || null });
  });
  bindSeg(el, 'look', (v) => write({ look: v }));
  bindSeg(el, 'curve', (v) => write({ curve: v }));
}

function diagramInspector(el) {
  const m = S.model;
  el.innerHTML = `<div class="ins-h"><span class="tag">Diagram</span><code>${esc(m.keyword)} ${esc(m.dir)}</code></div>
    ${row('Direction', seg('dir', m.dir === 'TB' ? 'TD' : m.dir, [['TD', '↓ TD'], ['LR', '→ LR'], ['BT', '↑ BT'], ['RL', '← RL']]))}
    ${row('Keyword', seg('kw', m.keyword, [['flowchart', 'flowchart'], ['graph', 'graph']]))}
    ${styleSection(m)}
    <div class="ins-actions"><button class="btn" data-act="layout" data-tip="Arrange like mermaid's own layout">Auto-layout</button><button class="btn" data-act="fit">Fit view <kbd>0</kbd></button></div>
    ${m.warnings.length ? `<div class="warn">Kept verbatim (not editable on the canvas):<ul>${m.warnings.slice(0, 8).map((w) => `<li>${esc(w.replace(/^kept verbatim: /, ''))}</li>`).join('')}</ul></div>` : ''}
    <p class="ins-note">Double-click the canvas to add a node, drag from a node's ● handle to connect, drop images from Finder, press <kbd>?</kbd> for all shortcuts.</p>`;
  bindSeg(el, 'dir', (v) => ((m.dir = v), commitNow(), renderInspector(true)));
  bindSeg(el, 'kw', (v) => ((m.keyword = v), commitNow(), renderInspector(true)));
  bindStyleSection(el, m);
  bindActions(el, { layout: autoLayout, fit: () => canvas.fit() });
}

function bindSeg(el, name, fn) {
  const s = $(`[data-seg="${name}"]`, el);
  if (!s) return;
  for (const b of $$('button', s)) {
    b.addEventListener('click', (e) => {
      e.preventDefault();
      $$('button', s).forEach((x) => x.classList.toggle('on', x === b));
      fn(b.dataset.v);
    });
  }
}

function bindActions(el, map) {
  for (const b of $$('[data-act]', el)) {
    b.addEventListener('click', (e) => {
      e.preventDefault();
      map[b.dataset.act]?.();
    });
  }
}

// ------------------------------------------------------------------ saving + sync

let saveTimer = 0;
let saving = null;
let saveAgain = false;

function markDirty() {
  S.dirty = true;
  S.editSeq++;
  setStatus('unsaved');
  clearTimeout(saveTimer);
  if (S.autosave) saveTimer = setTimeout(saveNow, 450);
}

function saveNow() {
  clearTimeout(saveTimer);
  if (!S.dirty || !S.path) return Promise.resolve();
  if (saving) {
    saveAgain = true;
    return saving;
  }
  const seq = S.editSeq;
  const path = S.path;
  setStatus('saving');
  saving = (async () => {
    let text = S.text;
    for (let attempt = 0; attempt < 3; attempt++) {
      const headers = { 'X-Client': clientId };
      if (S.version) headers['X-Base-Version'] = S.version;
      const r = await fetch('/api/file?path=' + enc(path), { method: 'PUT', headers, body: text });
      if (r.ok) {
        S.version = r.headers.get('X-Version');
        if (S.editSeq === seq) S.dirty = false;
        setStatus(S.dirty ? 'unsaved' : 'saved');
        return;
      }
      if (r.status !== 409) throw new Error(await r.text());
      // Someone else changed the file: re-apply our diagram onto their version.
      const disk = await r.text();
      S.version = r.headers.get('X-Version');
      text = rebase(disk);
      S.text = text;
      rescan();
      toast('Merged with changes made outside mermdraw');
    }
    throw new Error('file keeps changing on disk');
  })()
    .catch((e) => setStatus('error', e.message || String(e)))
    .finally(() => {
      saving = null;
      if (saveAgain) {
        saveAgain = false;
        if (S.dirty) saveNow();
      }
    });
  return saving;
}

function rebase(disk) {
  if (S.scope === 'doc') return S.text;
  const scan = M.scanDoc(disk, M.isMmdPath(S.path));
  return scan.blocks[S.index] ? M.replaceBlock(disk, scan, S.index, S.src) : S.text;
}

function setStatus(kind, detail = '') {
  const el = $('#status');
  el.className = `status ${kind}`;
  el.textContent = { saved: '✓ Saved', saving: 'Saving…', unsaved: '● Unsaved', error: '⚠ Not saved', offline: '⚠ Offline' }[kind] || '';
  el.title = detail || (kind === 'saved' ? `Written to ${S.path}` : '');
}

function connectEvents() {
  const es = new EventSource('/api/events');
  es.onopen = () => $('#status').classList.contains('offline') && setStatus(S.dirty ? 'unsaved' : 'saved');
  es.onerror = () => setStatus('offline', 'Lost connection to the mermdraw server');
  es.onmessage = (ev) => {
    let e;
    try {
      e = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (e.type === 'change' && e.path === S.path && e.origin !== clientId && e.version !== S.version) onExternalChange();
  };
}

async function onExternalChange() {
  if (S.dirty) return; // the pending save merges via 409
  const r = await fetch('/api/file?path=' + enc(S.path)).catch(() => null);
  if (!r?.ok || S.dirty) return;
  const text = await r.text();
  S.version = r.headers.get('X-Version');
  if (text === S.text) return;
  S.text = text;
  rescan();
  if (S.view === 'doc' && document.activeElement !== docTa) docTa.value = text;
  const i = Math.min(S.index, S.scan.blocks.length - 1);
  const b = S.scan.blocks[i];
  if (!b) return selectBlock(0);
  if (i !== S.index || b.source !== S.src) {
    S.index = i;
    loadSource(b.source, { keep: true });
    pushHistory(b.source);
  }
  renderOutline();
  toast('Reloaded — file changed on disk');
}

// ------------------------------------------------------------------ assets + links

let pendingImageAt = null;
let pendingImageFor = null;

async function uploadImage(file) {
  const ext = (file.type.split('/')[1] || 'png').replace('svg+xml', 'svg').replace('jpeg', 'jpg');
  const name = file.name && file.name !== 'image.png' ? file.name : `image-${Date.now()}.${ext}`;
  const r = await fetch(`/api/upload?file=${enc(S.path)}&name=${enc(name)}`, {
    method: 'POST', headers: { 'X-Mermdraw-Request': '1' }, body: file,
  }).catch(() => null);
  if (!r?.ok) {
    toast(`Upload failed${r ? ': ' + (await r.text()) : ''}`);
    return null;
  }
  const { path } = await r.json();
  toast(`Saved ${path}`);
  return path;
}

function dirOf(p) {
  return p.split('/').slice(0, -1);
}

function resolveRel(p) {
  const parts = p.startsWith('/') ? [] : dirOf(S.path);
  for (const seg of p.split('/')) {
    if (seg === '..') parts.pop();
    else if (seg && seg !== '.') parts.push(seg);
  }
  return parts.join('/');
}

function assetUrl(p) {
  if (!p || /^([a-z][\w+.-]*:|\/\/)/i.test(p)) return p;
  return '/raw/' + resolveRel(p).split('/').map(enc).join('/');
}

const currentTitle = () => S.scan?.blocks[S.index]?.title || S.path?.split('/').pop() || '';

/** Opens a node link: another diagram (drill-down, with a way back) or an external page. */
function followLink(url) {
  if (/^[a-z][\w+.-]*:/i.test(url)) return window.open(url, '_blank', 'noopener');
  const [p, hash = ''] = url.split('#');
  const n = (parseInt(hash.replace(/^d=?/, ''), 10) || 1) - 1;
  const from = { path: S.path, index: S.index, title: currentTitle() };
  if (!p) {
    S.nav.push(from);
    selectBlock(Math.min(n, S.scan.blocks.length - 1), { fit: true });
    return updateBack();
  }
  const target = resolveRel(p);
  if (!/\.(md|markdown|mmd|mermaid)$/i.test(target)) return window.open(assetUrl(p), '_blank', 'noopener');
  S.nav.push(from);
  return openFile(target, n).then(() => {
    updateUrl();
    updateBack();
  });
}

async function goBack() {
  const prev = S.nav.pop();
  if (!prev) return;
  if (prev.path === S.path) selectBlock(prev.index, { fit: true });
  else await openFile(prev.path, prev.index);
  updateUrl();
  updateBack();
}

function updateBack() {
  const prev = S.nav.at(-1);
  $('#back').hidden = !prev;
  $('#back span').textContent = prev ? prev.title : '';
  fitPalette(); // the palette makes room for the back button
}

function updateUrl() {
  if (!S.path) return;
  history.replaceState(null, '', `?file=${enc(S.path)}#d=${S.index + 1}`);
}

// ------------------------------------------------------------------ UI chrome

const PALETTE = [
  ['rect', 'Process'], ['rounded', 'Rounded'], ['stadium', 'Terminal'], ['diam', 'Decision'], ['cyl', 'Database'],
  ['circle', 'Circle'], ['hex', 'Prepare'], ['fr-rect', 'Subprocess'], ['lean-r', 'Input / output'], ['doc', 'Document'],
  ['cloud', 'Cloud'], ['h-cyl', 'Queue / stream'], ['person', 'Person'], ['browser', 'Browser'], null, ['text', 'Text'],
  ['image', 'Image'], ['group', 'Group', '⌘G'],
];

function paletteItems() {
  const items = [...PALETTE];
  if (flag('icons')) items.splice(items.indexOf(null) + 1, 0, ['icon', 'Icon']);
  if (flag('sticky-notes')) items.push(['sticky', 'Sticky note']);
  return items;
}

function buildPalette() {
  const el = $('#palette');
  el.innerHTML = paletteItems().map((p) => {
    if (!p) return '<div class="sep"></div>';
    const [shape, label, key] = p;
    let icon;
    if (shape === 'text') icon = '<span class="glyph">T</span>';
    else if (shape === 'image') icon = '<svg viewBox="0 0 24 24" width="22" height="22"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M5 17l5-5 4 4 2-2 3 3" style="fill:none"/></svg>';
    else if (shape === 'group') icon = '<svg viewBox="0 0 24 24" width="24" height="22"><rect x="2" y="4" width="20" height="16" rx="3" style="stroke-dasharray:3 2;fill:none"/><rect x="6" y="10" width="7" height="5" rx="1"/></svg>';
    else if (shape === 'icon') icon = '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M12 3l2.6 5.4 5.9.8-4.3 4.1 1 5.9L12 16.4 6.8 19.2l1-5.9-4.3-4.1 5.9-.8z"/></svg>';
    else if (shape === 'sticky') icon = '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M4 4h16v11l-5 5H4z" style="fill:#fff4a3;stroke:#c9ad2c"/><path d="M15 20v-5h5" style="fill:none;stroke:#c9ad2c"/></svg>';
    else {
      const [w, h] = shape === 'circle' ? [22, 22] : shape === 'diam' || shape === 'browser' ? [30, 22] : shape === 'person' ? [20, 24] : [30, 19];
      icon = `<svg viewBox="-17 -13 34 26" width="30" height="24">${shapeMarkup(shape, w, h, '')}</svg>`;
    }
    return `<button class="pi" draggable="true" data-shape="${shape}" data-tip="${label}" data-tip-side="right"${key ? ` data-key="${key}"` : ''} aria-label="${label}">${icon}</button>`;
  }).join('');
  for (const b of $$('.pi', el)) {
    b.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/x-mermdraw-shape', b.dataset.shape);
      e.dataTransfer.effectAllowed = 'copy';
    });
    b.addEventListener('click', () => canvas.addShape(b.dataset.shape, null));
  }
  fitPalette();
}

/** Adds palette columns (up to three) while one column doesn't fit the canvas's height. */
function fitPalette() {
  const el = $('#palette');
  el.classList.remove('cols');
  if (el.hidden) return;
  for (let n = 2; n <= 3 && el.scrollHeight > el.clientHeight + 1; n++) {
    el.classList.add('cols');
    el.style.setProperty('--cols', n);
  }
}

// ------------------------------------------------------------------ tooltips

/**
 * Hover labels for anything with data-tip (plus an optional data-key shortcut chip and
 * data-tip-side: right, top, left or bottom). One fixed element, so nothing clips it.
 */
function initTooltips() {
  const tip = $('#tip');
  const key = $('kbd', tip);
  let target = null;
  let timer = 0;
  const hide = () => {
    clearTimeout(timer);
    target = null;
    tip.hidden = true;
  };
  const show = (el) => {
    if (!el.isConnected || el.disabled) return;
    $('.tip-text', tip).textContent = el.dataset.tip;
    key.textContent = el.dataset.key || '';
    key.hidden = !el.dataset.key;
    const side = el.dataset.tipSide || 'bottom';
    tip.className = `tip tip-${side}`;
    tip.hidden = false;
    const r = el.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    const gap = 9;
    let x = r.left + r.width / 2 - t.width / 2;
    let y = r.bottom + gap;
    if (side === 'right') [x, y] = [r.right + gap, r.top + r.height / 2 - t.height / 2];
    else if (side === 'left') [x, y] = [r.left - gap - t.width, r.top + r.height / 2 - t.height / 2];
    else if (side === 'top') y = r.top - gap - t.height;
    x = Math.max(6, Math.min(innerWidth - t.width - 6, x));
    y = Math.max(6, Math.min(innerHeight - t.height - 6, y));
    tip.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  };
  document.addEventListener('pointerover', (e) => {
    const el = e.target.closest?.('[data-tip]');
    if (el === target) return;
    hide();
    if (!el) return;
    target = el;
    timer = setTimeout(() => show(el), 350);
  });
  document.addEventListener('pointerout', (e) => {
    if (target && !target.contains(e.relatedTarget)) hide();
  });
  document.addEventListener('focusin', (e) => {
    const el = e.target.closest?.('[data-tip]');
    if (el?.matches(':focus-visible')) {
      hide();
      target = el;
      show(el);
    }
  });
  for (const ev of ['pointerdown', 'focusout', 'dragstart', 'keydown']) document.addEventListener(ev, hide, true);
  window.addEventListener('scroll', hide, true);
  window.addEventListener('blur', hide);
}

// ------------------------------------------------------------------ labs (feature flags)

const mdLite = (t) => esc(t).replace(/`([^`]+)`/g, '<code>$1</code>');

function renderLabs() {
  const el = $('#labs-list');
  el.innerHTML = FLAGS.map((f) => {
    const src = flagSource(f.id);
    const from =
      src === 'user' ? `set in this browser · <button data-reset="${f.id}">reset to ${inheritedFlag(f.id) ? 'on' : 'off'}</button>`
      : src === 'cli' ? 'set on the command line'
      : src === 'project' ? 'set by .mermdraw/config.json'
      : `default ${f.default ? 'on' : 'off'}`;
    return `<div class="flag"><h4>${esc(f.name)} <span class="stage-chip ${f.stage}">${f.stage}</span></h4>
      <label class="switch" title="${flag(f.id) ? 'On' : 'Off'}"><input type="checkbox" data-flag="${f.id}"${flag(f.id) ? ' checked' : ''}><i></i></label>
      <p>${mdLite(f.desc)}</p>
      <div class="src">Inspired by ${esc(f.inspiredBy)} · <code>${f.id}</code> · ${from}</div></div>`;
  }).join('');
  for (const inp of $$('[data-flag]', el)) inp.addEventListener('change', () => setFlag(inp.dataset.flag, inp.checked));
  for (const b of $$('[data-reset]', el)) b.addEventListener('click', () => setFlag(b.dataset.reset, undefined));
}

function applyFlags() {
  buildPalette();
  renderInspector(true);
  canvas.render();
  if (!$('#labs-modal').hidden) renderLabs();
}

// ------------------------------------------------------------------ icon picker

let pickerCb = null;
let pickerSeq = 0;

function iconPreview(ref) {
  const ic = ref && flag('icons') ? iconStore.get(ref) : false;
  return ic ? `<svg viewBox="0 0 ${ic.w} ${ic.h}">${ic.body}</svg>` : '<span class="muted">?</span>';
}

function openIconPicker(onPick, query = '') {
  pickerCb = onPick;
  $('#icon-modal').hidden = false;
  $('#icon-packs').textContent = iconStore.packs.size ? `· ${[...iconStore.packs.keys()].join(', ')}` : '';
  const q = $('#icon-q');
  q.value = query;
  q.focus();
  q.select();
  runIconSearch();
}

async function runIconSearch() {
  const grid = $('#icon-grid');
  if (!iconStore.packs.size) {
    grid.innerHTML = `<div class="picker-empty">No icon packs installed yet. In a terminal run<br><br><code>mermdraw icons add logos devicon</code><br><br>and reload this page. Add <code>--vendor</code> to keep the packs in this repository for your team.</div>`;
    return;
  }
  const seq = ++pickerSeq;
  if (!iconStore.data.size) grid.innerHTML = '<div class="picker-empty">Loading icon packs…</div>';
  const results = await iconStore.search($('#icon-q').value);
  if (seq !== pickerSeq) return;
  grid.innerHTML = results.map((r) => {
    const ic = iconStore.get(r.ref);
    return ic ? `<button class="icon-cell" data-ref="${esc(r.ref)}" data-tip="${esc(r.ref)}"><svg viewBox="0 0 ${ic.w} ${ic.h}">${ic.body}</svg><span>${esc(r.name)}</span></button>` : '';
  }).join('') || '<div class="picker-empty">No icons match.</div>';
}

function pickIcon(ref) {
  $('#icon-modal').hidden = true;
  const cb = pickerCb;
  pickerCb = null;
  if (ref && cb) cb(ref);
}

function bindUI() {
  $('#file').addEventListener('click', openFilePicker);
  $('#seltools').addEventListener('click', (e) => {
    const b = e.target.closest('[data-st]');
    if (b) onSelTool(b);
  });
  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('#st-pop, #seltools')) closeStMenu();
  });
  window.addEventListener('pointerup', () => requestAnimationFrame(placeSelTools)); // after a pan or drag ends
  // `mermdraw FILE:LINE` may land in a tab already showing the file, which only changes `#d=N`
  window.addEventListener('hashchange', () => {
    const d = +(new URLSearchParams(location.hash.slice(1)).get('d') || 1) - 1;
    if (S.scan && d !== S.index && d >= 0 && d < S.scan.blocks.length) selectBlock(d, { fit: true });
  });
  $('#file-q').addEventListener('input', () => {
    renderFileList();
    setFileActive(0);
  });
  $('#file-q').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setFileActive(fileActive + (e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const o = $$('#file-list .fo')[fileActive];
      if (o) pickFile(o.dataset.path);
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      closeFilePicker();
    }
  });
  $('#file-list').addEventListener('click', (e) => {
    const o = e.target.closest('.fo');
    if (o) pickFile(o.dataset.path);
  });
  $('#file-list').addEventListener('pointermove', (e) => {
    const o = e.target.closest('.fo');
    if (o && !o.classList.contains('active')) setFileActive($$('#file-list .fo').indexOf(o), false);
  });
  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('#file-menu, #file')) closeFilePicker(false);
  });
  window.addEventListener('resize', () => closeFilePicker(false));
  $('#back').addEventListener('click', goBack);
  $('#labs').addEventListener('click', () => {
    renderLabs();
    $('#labs-modal').hidden = false;
  });
  let iconTimer = 0;
  $('#icon-q').addEventListener('input', () => {
    clearTimeout(iconTimer);
    iconTimer = setTimeout(runIconSearch, 120);
  });
  $('#icon-q').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') pickIcon($('#icon-grid .icon-cell')?.dataset.ref);
  });
  $('#icon-grid').addEventListener('click', (e) => pickIcon(e.target.closest('[data-ref]')?.dataset.ref));
  for (const modal of $$('.modal')) {
    modal.addEventListener('click', (e) => {
      if (e.target === modal || e.target.closest('[data-close]')) modal.hidden = true;
    });
  }
  $$('#views button').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
  $('#autosave').addEventListener('change', (e) => {
    S.autosave = e.target.checked;
    store.set('autosave', S.autosave);
    if (S.autosave && S.dirty) saveNow();
  });
  $('#save').addEventListener('click', () => {
    if (!S.dirty) S.dirty = true;
    saveNow();
  });
  $('#theme').addEventListener('click', () => {
    const order = ['auto', 'light', 'dark'];
    const next = order[(order.indexOf(store.get('theme', 'auto')) + 1) % 3];
    store.set('theme', next);
    applyTheme(next);
  });
  $('#help').addEventListener('click', () => ($('#help-modal').hidden = false));
  $('#side-toggle').addEventListener('click', () => setPane('outline', !S.outline, true));
  $('#right-toggle').addEventListener('click', () => setPane('panel', !S.panel, true));
  $('#add-diagram').addEventListener('click', () => {
    const f = $('#new-form');
    f.hidden = !f.hidden;
    if (!f.hidden) f.title.focus();
  });
  $('#new-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    addDiagram(f.type.value, f.title.value.trim());
    f.title.value = '';
    f.hidden = true;
  });
  $('#outline').addEventListener('click', (e) => {
    const del = e.target.closest('[data-del]');
    if (del) return deleteDiagram(+del.dataset.del);
    const d = e.target.closest('[data-block]');
    if (d) {
      if (S.view === 'doc') setView('split');
      selectBlock(+d.dataset.block, { fit: true });
    }
  });
  codeTa.addEventListener('input', onCodeInput);
  codeTa.addEventListener('scroll', () => {
    codePre.scrollTop = codeTa.scrollTop;
    codePre.scrollLeft = codeTa.scrollLeft;
  });
  codeTa.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      document.execCommand('insertText', false, '    ');
    }
  });
  let docTimer = 0;
  docTa.addEventListener('input', () => {
    S.text = docTa.value;
    S.scope = 'doc';
    docDirty = true;
    markDirty();
    clearTimeout(docTimer);
    docTimer = setTimeout(() => {
      S.scan = M.scanDoc(S.text, M.isMmdPath(S.path));
      renderOutline();
    }, 250);
  });
  $('#copy-src').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(S.src);
      toast('Mermaid source copied');
    } catch {
      codeTa.select();
      document.execCommand('copy');
    }
  });
  $$('[data-export]').forEach((button) => button.addEventListener('click', () => exportImage(button)));
  $$('.zoom button').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.z === 'fit') canvas.fit();
    else canvas.zoomAt(b.dataset.z === 'in' ? 1.2 : 1 / 1.2);
    $('#zoom-label').textContent = Math.round(canvas.view.k * 100) + '%';
  }));
  $('#img-input').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    const path = await uploadImage(f);
    if (!path) return;
    if (pendingImageFor && M.getNode(S.model, pendingImageFor)) {
      M.getNode(S.model, pendingImageFor).props.img = path;
      commitNow();
      renderInspector(true);
    } else canvas.addImage(path, pendingImageAt, f.name.replace(/\.[^.]+$/, ''));
    pendingImageAt = pendingImageFor = null;
  });

  const typing = (t) => t && (t.closest?.('input, textarea, select, [contenteditable]') || false);
  document.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (!S.dirty) S.dirty = true;
      return saveNow();
    }
    if (e.altKey && !mod && /^Digit[1-4]$/.test(e.code)) {
      e.preventDefault();
      return setView(['canvas', 'split', 'preview', 'doc'][+e.code.slice(5) - 1]);
    }
    if (mod && (e.key === '\\' || e.code === 'Backslash')) {
      // ⌘\ outline, ⌥⌘\ inspector and code (on a Mac ⌥ changes e.key, so the physical key counts too)
      e.preventDefault();
      return e.altKey ? setPane('panel', !S.panel, true) : setPane('outline', !S.outline, true);
    }
    if (mod && !e.shiftKey && e.key.toLowerCase() === 'p') {
      e.preventDefault();
      return openFilePicker();
    }
    if (e.key === 'Escape') {
      $$('.modal').forEach((m) => (m.hidden = true));
      closeFilePicker(false);
      closeStMenu();
    }
    if (typing(e.target)) return;
    if (mod && e.key === '[') {
      e.preventDefault();
      return goBack();
    }
    if (mod && (e.key.toLowerCase() === 'z' || e.key.toLowerCase() === 'y')) {
      e.preventDefault();
      return undo(e.key.toLowerCase() === 'y' || e.shiftKey ? 1 : -1);
    }
    if (e.key === '?') $('#help-modal').hidden = !$('#help-modal').hidden;
    if (e.key === 'Escape') $('#help-modal').hidden = true;
  });
  const canvasActive = () => document.activeElement === $('#canvas') && S.model;
  document.addEventListener('copy', (e) => {
    if (!canvasActive()) return;
    const t = canvas.copySelection();
    if (!t) return;
    e.clipboardData.setData('text/plain', t);
    e.preventDefault();
    toast('Copied as mermaid');
  });
  document.addEventListener('cut', (e) => {
    if (!canvasActive()) return;
    const t = canvas.copySelection();
    if (!t) return;
    e.clipboardData.setData('text/plain', t);
    e.preventDefault();
    canvas.deleteSelection();
  });
  document.addEventListener('paste', async (e) => {
    if (!canvasActive()) return;
    const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
    if (files.length) {
      e.preventDefault();
      for (const f of files) {
        const p = await uploadImage(f);
        if (p) canvas.addImage(p, null, '');
      }
      return;
    }
    const text = e.clipboardData.getData('text/plain');
    if (text && canvas.paste(text)) e.preventDefault();
    else if (text) toast('Clipboard is not mermaid flowchart text');
  });
  window.addEventListener('beforeunload', (e) => {
    if (!S.dirty) return;
    fetch('/api/file?path=' + enc(S.path), { method: 'PUT', keepalive: true, headers: { 'X-Client': clientId, ...(S.version ? { 'X-Base-Version': S.version } : {}) }, body: S.text });
    e.preventDefault();
  });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme(store.get('theme', 'auto')));
}

function isDark() {
  const t = document.documentElement.dataset.theme;
  return t === 'dark' || (t !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
}

function applyTheme(t) {
  if (t === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  $('#theme').textContent = { auto: '◐', light: '☀', dark: '☾' }[t];
  $('#theme').dataset.tip = `Theme: ${t}`;
  $('#theme').setAttribute('aria-label', `Theme: ${t}`);
  setupMermaid();
  if (S.scan) schedulePreview();
}

let toastTimer = 0;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2200);
}

init();
