// Caustica Lite: connects the controls to the physics (sie.js) and the pictures
// (renderer.js). Wording, slider ranges and starting values are in index.html,
// except for START and START_CRITICAL below.
//
// Two modes, held in <body data-mode>:
//   lens     The source sits at (0, 0) and the user's lens bends it. A second view
//            with the source itself can be opened.
//   delens   A random hidden lens bends a random galaxy. The second view traces that
//            image back through the user's lens; it is a clean galaxy when they match.
//
// Syntax is kept to ES2017 so that older school and library machines can run it.

import {
  makeLens, criticalAxes, caustics, directionTable, findImages, magnification, einsteinRadius,
} from './sie.js';
import { createRenderer } from './renderer.js';

const IMAGE_FIELD  = 3.5;    // arcsec from the centre to the nearest edge of the image view
const SOURCE_FIELD = 2.2;    // the same for the source view, which is zoomed in
const START        = { x: 0.25, y: 0.1 };   // where the lens starts, arcsec from the centre
const START_CRITICAL = { lens: false, delens: true };   // critical curves shown at first, by mode
const EDGE_MARGIN  = 0.35;   // how close the lens can get to any edge, arcsec
const DOT_RADIUS   = 10;     // a point source's dot unlensed, including its glow, pixels
const MASS_UNIT    = 1e11;   // solar masses per unit of the mass slider
const TEXTURE_SIZE = 1024;   // must be a power of two (WebGL 1 mipmaps)

const $ = id => document.getElementById(id);
const form = $('controls'), stage = $('stage'), imageView = $('image-view'), sourceView = $('source-view');
const sliders = Array.from(form.querySelectorAll('input[type=range]'));
const value   = id => Number($(id).value);
const checked = id => $(id).checked;
const clamp   = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Sky positions are in arcseconds from the centre of a view, y up.
const position = Object.assign({}, START);   // the user's lens
let mass = value('mass');          // its mass in MASS_UNIT, not rounded to a slider step
const showCritical = Object.assign({}, START_CRITICAL);   // each mode remembers its own choice
let bending = 1;                   // 1 = lensing shown, 0 = hidden, in between while switching
let lensPicture = null;            // the source picture for lens mode, blank for a point source
let pointSource = false;           // lens mode has a point source
let upload = null;                 // the user's own picture before edge blending, from loadPicture()
let blended = 0;                   // the edge blend now in lensPicture
let mystery = null;                // delens mode: { picture, lens, source: [x, y] }

const delensing = () => document.body.dataset.mode === 'delens';

// ── Drawing ────────────────────────────────────────────────────────────────

const renderer = createRenderer($('sky'), requestDraw);
const field = view => (view === sourceView ? SOURCE_FIELD : IMAGE_FIELD);
[imageView, sourceView].forEach(view => {
  const f = field(view);
  view.querySelector('.overlay').setAttribute('viewBox', [-f, -f, 2 * f, 2 * f].join(' '));
});

let drawPending = false;
function requestDraw() {
  if (drawPending) return;
  drawPending = true;
  requestAnimationFrame(() => { drawPending = false; draw(); });
}

// Delens mode hides the source's size and the redshifts, and uses the defaults: what has
// been observed must not change with a slider.
const sceneValue = id => (delensing() ? Number($(id).defaultValue) : value(id));

const radiusFor = m => einsteinRadius(m * MASS_UNIT, sceneValue('z-lens'), sceneValue('z-source'));

// The lens the sliders describe, with its deflection scaled by strength.
function userLens(strength) {
  return makeLens(position.x, position.y, radiusFor(mass) * strength, 1 - value('ellipticity'), value('angle') * Math.PI / 180);
}

function draw() {
  const lens = userLens(1), shown = delensing() ? lens : userLens(bending);
  const none = makeLens(0, 0, 0, 1, 0), panes = [];
  const image  = { rect: rects.image,  halfField: IMAGE_FIELD };
  const source = { rect: rects.source, halfField: SOURCE_FIELD };
  if (!delensing()) {
    panes.push(Object.assign(image, { light: shown }));
    if (source.rect) panes.push(Object.assign(source, { light: none }));
  } else if (mystery) {
    panes.push(Object.assign(image, { light: mystery.lens }));
    if (source.rect) panes.push(Object.assign(source, { light: mystery.lens, model: lens }));
  }
  renderer.draw({
    panes, source: delensing() && mystery ? mystery.source : [0, 0], halfPicture: sceneValue('size') / 2,
  });
  drawOverlays(lens);
  drawPointSource(imageView, shown);
  drawPointSource(sourceView, none);
}

// SVG's y axis points down, hence the minus signs.
function placeEllipse(group, lens) {
  const angle = Math.atan2(lens.sin, lens.cos) * 180 / Math.PI;
  group.setAttribute('transform', `translate(${lens.x} ${-lens.y}) rotate(${-angle})`);
}
function sizeEllipse(ellipse, axes) {
  ellipse.setAttribute('rx', axes[0]);
  ellipse.setAttribute('ry', axes[1]);
}
const toPath = points => 'M' + points.map(p => `${p[0].toFixed(4)} ${(-p[1]).toFixed(4)}`).join('L') + 'Z';

function drawOverlays(lens) {
  const lensed = lens.thetaE > 0;
  placeEllipse($('lens'), lens);
  sizeEllipse($('mass-glow'), criticalAxes(makeLens(0, 0, 0.1 + 0.15 * lens.thetaE, lens.q, 0)));

  $('critical').style.display = checked('show-critical') && lensed ? '' : 'none';
  $('critical').querySelectorAll('ellipse').forEach(e => sizeEllipse(e, criticalAxes(lens)));

  const showCaustics = checked('show-caustics') && lensed;
  const curves = showCaustics && caustics(lens, 360);
  document.querySelectorAll('.caustics').forEach(group => {
    group.style.display = showCaustics ? '' : 'none';
    if (!showCaustics) return;
    group.setAttribute('transform', `translate(${lens.x} ${-lens.y})`);
    group.querySelectorAll('.tangential').forEach(p => p.setAttribute('d', toPath(curves.tangential)));
    group.querySelectorAll('.radial').forEach(p => p.setAttribute('d', toPath(curves.radial)));
    // A circular lens's tangential caustic is a point, so mark it with a dot.
    group.classList.toggle('no-point', lens.q !== 1);
  });

  const answer = delensing() && mystery && checked('show-answer');
  $('answer').style.display = answer ? '' : 'none';
  if (answer) {
    placeEllipse($('answer'), mystery.lens);
    $('answer').querySelectorAll('ellipse').forEach(e => sizeEllipse(e, criticalAxes(mystery.lens)));
  }
}

// A point source is a dot at each of its images as bent by lens, with an area that
// follows the image's brightness (up to a limit, since it is infinite on a caustic).
function drawPointSource(view, lens) {
  const group = view.querySelector('.point-images');
  group.textContent = '';
  const { scale } = viewSize(view);                    // infinite while the view is closed
  if (!pointSource || delensing() || !isFinite(scale)) return;
  const add = (type, attributes) => {
    const shape = document.createElementNS('http://www.w3.org/2000/svg', type);
    Object.keys(attributes).forEach(name => shape.setAttribute(name, attributes[name]));
    group.appendChild(shape);
  };
  const bx = -lens.x, by = -lens.y;                    // the source is at (0, 0)
  if (lens.thetaE > 0 && lens.q === 1 && Math.hypot(bx, by) < 1e-9) {
    // Exactly behind a circular lens, the images join into a ring.
    add('ellipse', { class: 'curve ring', cx: lens.x, cy: -lens.y, rx: lens.thetaE, ry: lens.thetaE });
    return;
  }
  findImages(lens, directionTable(lens, 256), bx, by, 4).forEach(image => {
    const size = Math.min(2.5, Math.sqrt(magnification(lens, image[0], image[1])));
    add('circle', { cx: lens.x + image[0], cy: -(lens.y + image[1]), r: DOT_RADIUS * scale * size });
  });
}

// ── Layout ─────────────────────────────────────────────────────────────────

const rects = { image: [0, 0, 1, 1], source: null };   // fractions of the stage

function layout() {
  const box = stage.getBoundingClientRect();
  if (!box.width || !box.height) return;
  const fraction = view => {
    const v = view.getBoundingClientRect();
    return [(v.left - box.left) / box.width, (v.top - box.top) / box.height, v.width / box.width, v.height / box.height];
  };
  rects.image  = fraction(imageView);
  rects.source = stage.classList.contains('split') ? fraction(sourceView) : null;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  renderer.resize(Math.max(1, Math.round(box.width * dpr)), Math.max(1, Math.round(box.height * dpr)));
  // Dots keep their size in pixels. (SVG's non-scaling strokes cannot do this: WebKit
  // ignores them on zero-length lines.)
  [imageView, sourceView].forEach(view => {
    const { scale } = viewSize(view);
    view.querySelectorAll('.point').forEach(dot => {
      dot.setAttribute('r', isFinite(scale) ? scale * Number(dot.dataset.r) : 0);
    });
  });
  moveLens(position.x, position.y);    // a narrower view may have left it outside
  draw();                              // at once: resizing a canvas blanks it
}
// The image view changes size with the window and when the second view opens.
if ('ResizeObserver' in window) new ResizeObserver(layout).observe(imageView);
else window.addEventListener('resize', layout);

// ── Controls ───────────────────────────────────────────────────────────────

function sync() {
  const mode = document.querySelector('input[name=mode]:checked').value;
  if (mode !== document.body.dataset.mode) {
    showCritical[document.body.dataset.mode] = checked('show-critical');
    document.body.dataset.mode = mode;
    $('show-critical').checked = showCritical[mode];
    if (delensing() && !mystery) newMystery();
    usePicture();
  }

  // The mass and Einstein radius sliders show the same quantity. Both ends match, so the
  // radius slider's range depends on the redshifts. Changing a redshift keeps the mass.
  const largest = radiusFor(Number($('mass').max));
  $('mass').value = mass;
  $('einstein').max = Math.ceil(largest * 100) / 100;
  $('einstein').value = radiusFor(mass);
  $('einstein').disabled = largest === 0;

  sliders.forEach(s => {
    const decimals = (s.step.split('.')[1] || '').length;
    form.querySelector(`output[for="${s.id}"]`).textContent = Number(s.value).toFixed(decimals);
  });
  $('angle').disabled = value('ellipticity') === 0;    // a circle has no angle
  $('size').disabled = pointSource;                    // nor a point a size
  $('no-lensing').hidden = value('z-source') > value('z-lens');

  ['critical', 'caustics', 'answer'].forEach(name => {
    document.body.classList.toggle('with-' + name, checked('show-' + name));
  });
  document.body.classList.toggle('with-upload', upload !== null);
  if (upload && blended !== value('edge')) showUpload();
  const split = delensing() || checked('show-source');
  if (split !== stage.classList.contains('split')) {
    stage.classList.toggle('split', split);
    layout();
  }
  bendTo(checked('show-lensing') ? 1 : 0);
  requestDraw();
}

let bendTarget = 1;
function bendTo(target) {
  if (target === bendTarget) return;
  bendTarget = target;
  const from = bending, start = performance.now();
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const step = now => {
    if (bendTarget !== target) return;                 // switched again meanwhile
    const t = still ? 1 : clamp((now - start) / 500, 0, 1);
    bending = from + (target - from) * t * t * (3 - 2 * t);
    draw();
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// These run before sync, which is further up the page.
$('mass').addEventListener('input', () => { mass = value('mass'); });
$('einstein').addEventListener('input', () => {
  // The mass goes as the square of the radius.
  mass = Math.min(Number($('mass').max), Math.pow(value('einstein') / radiusFor(1), 2));
});
// Listening on the document also catches the switches outside the form element.
document.addEventListener('input', sync);
document.addEventListener('change', sync);
form.addEventListener('submit', e => e.preventDefault());
form.addEventListener('reset', () => {
  Object.assign(position, START);
  mass = Number($('mass').defaultValue);
  setTimeout(() => {                                   // after the browser resets the inputs
    Object.assign(showCritical, START_CRITICAL);
    $('show-critical').checked = showCritical[document.body.dataset.mode];
    sync();
  });
});

const infoButtons = Array.from(document.querySelectorAll('[data-info]'));
function setInfo(button, open) {
  $(button.dataset.info).hidden = !open;
  button.setAttribute('aria-expanded', open);
}
infoButtons.forEach(button => {
  setInfo(button, false);
  button.addEventListener('click', () => setInfo(button, $(button.dataset.info).hidden));
});

// ── Moving the lens ────────────────────────────────────────────────────────

// Half the width and height of a view, and arcseconds per CSS pixel.
function viewSize(view) {
  const box = view.getBoundingClientRect(), scale = 2 * field(view) / Math.min(box.width, box.height);
  return { box, scale, halfX: box.width * scale / 2, halfY: box.height * scale / 2 };
}
function skyPosition(e) {
  const v = viewSize(imageView);
  return [(e.clientX - v.box.left) * v.scale - v.halfX, v.halfY - (e.clientY - v.box.top) * v.scale];
}

function moveLens(x, y) {
  const v = viewSize(imageView), limitX = v.halfX - EDGE_MARGIN, limitY = v.halfY - EDGE_MARGIN;
  position.x = clamp(x, -limitX, limitX);
  position.y = clamp(y, -limitY, limitY);
  requestDraw();
}
const mover = $('mover');
let grab = null;             // { id, dx, dy }: the lens position relative to the pointer
function dragTo(e) {
  if (!grab || e.pointerId !== grab.id) return;
  const p = skyPosition(e);
  $('lens-hint').hidden = true;
  moveLens(p[0] + grab.dx, p[1] + grab.dy);
}
function drop(e) { if (grab && e.pointerId === grab.id) grab = null; }
mover.addEventListener('pointerdown', e => {
  if (e.button !== 0 || grab) return;
  const p = skyPosition(e), dx = position.x - p[0], dy = position.y - p[1];
  // Pressing on the lens picks it up; pressing elsewhere brings it there.
  const onLens = Math.hypot(dx, dy) < 0.6;
  grab = { id: e.pointerId, dx: onLens ? dx : 0, dy: onLens ? dy : 0 };
  mover.setPointerCapture(e.pointerId);
  dragTo(e);
});
mover.addEventListener('pointermove', dragTo);
mover.addEventListener('pointerup', drop);
mover.addEventListener('pointercancel', drop);
$('center-lens').addEventListener('click', () => moveLens(0, 0));

const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
mover.addEventListener('keydown', e => {
  const d = ARROWS[e.key];
  if (!d) return;
  e.preventDefault();
  moveLens(position.x + 0.05 * d[0], position.y + 0.05 * d[1]);
});

// ── Pictures ───────────────────────────────────────────────────────────────

const picker = $('picker');
const galaxies = Array.from($('library').querySelectorAll('button')).filter(b => b.querySelector('img'));
const galaxyUrl = button => button.querySelector('img').src;

function openPicker() {
  $('file-error').hidden = true;
  picker.hidden = false;
  $('app').inert = true;
  $('file').focus();
}
function closePicker() {
  picker.hidden = true;
  $('app').inert = false;
  $('open-picker').focus();
}

function blankPicture() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = TEXTURE_SIZE;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, TEXTURE_SIZE, TEXTURE_SIZE);
  return canvas;
}

// Resolves to { canvas, width, height }: the picture fitted inside a black square, with
// a border so that its edges filter cleanly, and its size there in pixels.
function loadPicture(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onerror = reject;
    img.onload = () => {
      const canvas = blankPicture(), ctx = canvas.getContext('2d');
      // Some SVG files have no size of their own; treat those as square.
      const w = img.naturalWidth || 1, h = img.naturalHeight || 1;
      const scale = (TEXTURE_SIZE - 16) / Math.max(w, h);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, (TEXTURE_SIZE - w * scale) / 2, (TEXTURE_SIZE - h * scale) / 2, w * scale, h * scale);
      resolve({ canvas, width: w * scale, height: h * scale });
    };
    img.src = url;
  });
}

// A copy of a loaded picture that fades to black along its edges. The amount goes from
// 0 (none) to 1, where the fade is 0.4 times the shorter side wide, as in Caustica.
function blendEdges(loaded, amount) {
  const canvas = blankPicture(), ctx = canvas.getContext('2d');
  ctx.drawImage(loaded.canvas, 0, 0);
  if (amount === 0) return canvas;
  const band = 0.4 * amount * Math.min(loaded.width, loaded.height), stops = 16;
  [loaded.width, loaded.height].forEach((length, axis) => {
    const start = (TEXTURE_SIZE - length) / 2, end = start + length;
    const shade = axis === 0 ? ctx.createLinearGradient(start, 0, end, 0) : ctx.createLinearGradient(0, start, 0, end);
    for (let i = 0; i <= stops; i++) {
      const t = i / stops, black = `rgba(0, 0, 0, ${1 - t * t * (3 - 2 * t)})`;
      shade.addColorStop(t * band / length, black);
      shade.addColorStop(1 - t * band / length, black);
    }
    ctx.fillStyle = shade;
    ctx.fillRect(0, 0, TEXTURE_SIZE, TEXTURE_SIZE);
  });
  return canvas;
}

// Hand the current mode's picture to the renderer.
function usePicture() {
  const picture = delensing() ? mystery && mystery.picture : lensPicture;
  if (picture) renderer.setPicture(picture);
  requestDraw();
}

function setSource(picture, isPoint) {
  lensPicture = picture;
  pointSource = isPoint;
  const ctx = $('thumb').getContext('2d');
  ctx.drawImage(picture, 0, 0, 96, 96);
  if (isPoint) {
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.arc(48, 48, 5, 0, 2 * Math.PI);
    ctx.fill();
  }
  usePicture();
  sync();
}
function showUpload() {
  blended = value('edge');
  setSource(blendEdges(upload, blended), false);
}

let latest = 0;              // only the most recent choice may land
function setLensPicture(url, isUpload) {
  const id = ++latest;
  return loadPicture(url).then(loaded => {
    if (id !== latest) return;
    upload = isUpload ? loaded : null;
    if (upload) showUpload();
    else setSource(loaded.canvas, false);
  });
}

function loadFile(file) {
  if (!file || delensing()) return;
  const url = URL.createObjectURL(file);
  setLensPicture(url, true).then(() => {
    if (!picker.hidden) closePicker();
  }, () => {
    if (picker.hidden) openPicker();
    $('file-error').hidden = false;
  }).then(() => URL.revokeObjectURL(url));
}

galaxies.forEach(button => button.addEventListener('click', () => {
  setLensPicture(galaxyUrl(button), false);
  closePicker();
}));
$('point-source').addEventListener('click', () => {
  latest++;                  // drop any picture still loading
  upload = null;
  setSource(blankPicture(), true);
  closePicker();
});
$('open-picker').addEventListener('click', openPicker);
$('close-picker').addEventListener('click', closePicker);
picker.addEventListener('click', e => { if (e.target === picker) closePicker(); });
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (!picker.hidden) closePicker();
  else infoButtons.forEach(button => setInfo(button, false));
});

$('file').addEventListener('change', e => {
  loadFile(e.target.files[0]);
  e.target.value = '';       // so choosing the same file again still counts as a change
});
// Dropping a picture anywhere, or pasting one, also works.
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => { e.preventDefault(); loadFile(e.dataTransfer.files[0]); });
document.addEventListener('paste', e => { if (e.clipboardData) loadFile(e.clipboardData.files[0]); });

// ── The hidden lens of delens mode ─────────────────────────────────────────

const between = (lo, hi) => lo + (hi - lo) * Math.random();
const onStep  = (v, step) => Math.round(v / step) * step;
function offset(lo, hi) {
  const r = between(lo, hi), t = between(0, 2 * Math.PI);
  return [r * Math.cos(t), r * Math.sin(t)];
}

let latestMystery = 0, lastGalaxy = null;
function newMystery() {
  const id = ++latestMystery;
  const others = galaxies.filter(g => g !== lastGalaxy);
  lastGalaxy = others[Math.floor(Math.random() * others.length)];

  // Mass, ellipticity and angle sit on slider steps, so an exact match is possible. The
  // source stays within half an Einstein radius of the lens, which keeps it multiply
  // imaged, and the whole image stays in view.
  const hiddenMass = onStep(between(2, 7), 0.1);
  const thetaE = einsteinRadius(hiddenMass * MASS_UNIT, Number($('z-lens').defaultValue), Number($('z-source').defaultValue));
  const q = 1 - onStep(between(0, 0.5), 0.01), phi = onStep(between(0, 179), 1) * Math.PI / 180;
  const at = offset(0.1, 0.5), away = offset(0.05 * thetaE, 0.5 * thetaE);
  const lens = makeLens(at[0], at[1], thetaE, q, phi);

  loadPicture(galaxyUrl(lastGalaxy)).then(loaded => {
    if (id !== latestMystery) return;
    mystery = { picture: loaded.canvas, lens, source: [at[0] + away[0], at[1] + away[1]] };
    $('show-answer').checked = false;
    if (delensing()) usePicture();
    sync();
  });
}
$('new-image').addEventListener('click', newMystery);

// ── Start ──────────────────────────────────────────────────────────────────

form.reset();                // Firefox restores old slider positions on reload
setLensPicture(galaxyUrl(galaxies[0]), false);
openPicker();
