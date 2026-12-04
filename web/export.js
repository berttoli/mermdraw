// Local SVG → raster export. No screenshot service or runtime dependencies.

const NS = 'http://www.w3.org/2000/svg';
const XLINK = 'http://www.w3.org/1999/xlink';
const MAX_SIDE = 2048;
const LOCAL_IMAGE_LIMIT = 16 * 1024 * 1024;

export function exportSize(width, height) {
  if (!(width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height))) {
    throw new Error('Nothing to export');
  }
  // 2× for small artwork; cap both sides to keep large downloads lightweight.
  const scale = Math.min(2, MAX_SIDE / Math.max(width, height));
  return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
}

const CANVAS_CLASSES = /\.(?:cv|node|lbl|s-text|link-badge|icon-name|icon-missing|edge|mkx?|elabel|grp)(?![\w-])/;
const CANVAS_VARS = [
  '--cv-node-fill', '--cv-node-stroke', '--cv-text', '--cv-edge', '--cv-group-fill',
  '--cv-group-stroke', '--cv-label-bg', '--font', '--mono', '--muted',
  '--accent', '--accent-bg', '--group-stroke', '--line', '--paper-edge',
];

export function canvasSnapshot(canvas) {
  if (!canvas?.vp.children.length) throw new Error('Nothing on the canvas yet');
  // getBBox is in diagram coordinates, before the pan/zoom transform.
  const { x, y, width, height } = canvas.vp.getBBox();
  const svg = canvas.svg.cloneNode(true);
  svg.querySelector('.vp').removeAttribute('transform');
  svg.querySelectorAll('.ov, .bg, #grid, .hd, .ehit').forEach((node) => node.remove());
  svg.querySelectorAll('.sel, .drop').forEach((node) => node.classList.remove('sel', 'drop'));
  svg.querySelectorAll('[marker-start], [marker-end]').forEach((node) => {
    for (const name of ['marker-start', 'marker-end']) {
      if (node.hasAttribute(name)) node.setAttribute(name, node.getAttribute(name).replace('-sel)', ')'));
    }
  });
  const css = document.querySelector('link[href="/app.css"]').sheet;
  const style = document.createElementNS(NS, 'style');
  style.textContent = Array.from(css.cssRules)
    .filter((rule) => rule.selectorText && CANVAS_CLASSES.test(rule.selectorText))
    .map((rule) => rule.cssText).join('\n');
  svg.prepend(style);
  const computed = getComputedStyle(canvas.root);
  for (const key of CANVAS_VARS) svg.style.setProperty(key, computed.getPropertyValue(key));
  return { svg, bounds: [x, y, width, height], background: computed.getPropertyValue('--bg').trim() };
}

export function previewSnapshot(source, host) {
  const svg = source.cloneNode(true);
  const box = source.viewBox.baseVal;
  const bounds = box.width && box.height
    ? [box.x, box.y, box.width, box.height]
    : [0, 0, source.width.baseVal.value, source.height.baseVal.value];
  return { svg, bounds, background: getComputedStyle(host).backgroundColor };
}

function asDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Could not read an image'));
    reader.readAsDataURL(blob);
  });
}

async function embedImages(svg) {
  const assets = new Map();
  await Promise.all([...svg.querySelectorAll('image, img')].map(async (image) => {
    const attr = image.localName === 'img' ? 'src' : 'href';
    const src = image.getAttribute(attr) || image.getAttributeNS(XLINK, 'href');
    if (!src || src.startsWith('#') || /^data:image\//i.test(src)) return;
    const url = new URL(src, location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith('/raw/')) {
      throw new Error('Save linked images alongside the diagram before exporting');
    }
    if (!assets.has(url.href)) {
      assets.set(url.href, (async () => {
        const response = await fetch(url, { redirect: 'error' });
        if (!response.ok) throw new Error('Could not load a diagram image');
        const blob = await response.blob();
        if (!blob.type.startsWith('image/') || blob.size > LOCAL_IMAGE_LIMIT) {
          throw new Error('A diagram image is unsupported or too large');
        }
        return asDataURL(blob);
      })());
    }
    image.removeAttributeNS(XLINK, 'href');
    image.setAttribute(attr, await assets.get(url.href));
  }));
}

export async function rasterize({ svg, bounds, background }, type) {
  const [x, y, width, height] = bounds;
  if (![x, y, width, height].every(Number.isFinite) || width < 0 || height < 0) {
    throw new Error('Nothing to export');
  }
  const pad = 24;
  const [w, h] = exportSize(width + 2 * pad, height + 2 * pad);
  svg.setAttribute('viewBox', [x - pad, y - pad, width + 2 * pad, height + 2 * pad].join(' '));
  svg.setAttribute('width', w);
  svg.setAttribute('height', h);
  svg.style.removeProperty('max-width');
  svg.style.removeProperty('width');
  svg.style.removeProperty('height');
  await embedImages(svg);
  const markup = new XMLSerializer().serializeToString(svg);
  // Chromium treats blob SVGs containing Mermaid HTML labels as tainted.
  // A data URL keeps the self-contained SVG readable by the raster canvas.
  const image = new Image();
  image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(markup);
  await image.decode();
  const bitmap = document.createElement('canvas');
  bitmap.width = w;
  bitmap.height = h;
  const ctx = bitmap.getContext('2d');
  ctx.fillStyle = background || '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(image, 0, 0, w, h);
  const blob = await new Promise((resolve) => bitmap.toBlob(resolve, type, 0.86));
  if (blob?.type !== type) throw new Error('This browser could not encode that image format');
  return blob;
}

export function downloadBlob(blob, name) {
  const link = document.createElement('a');
  const url = URL.createObjectURL(blob);
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
