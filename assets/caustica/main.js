// Caustica: main.js

import { Renderer, MAX_OBJECTS, MAX_PLANES, MAX_MASKS, MAX_PASTED } from './renderer.js';
import { precomputeDistances,
         computeCriticalCurves,
         computeDiscImageOutlines,
         traceSourceGrid,
         chainSegments,
         chainCurves,
         smoothPolylines,
         angDiamDist,
         angDiamDistBetween,
         deflectEPL,
         setCosmology,
         getCosmology,
         fermatDiffToDays,
         traceRay }                            from './lens.js';

// ── ID generator ──────────────────────────────────────────────────────────────
let _nextId = 1;
function uid() { return _nextId++; }

// ── Type colors: lens = blue/cyan, source = amber ────────────────────────────
function typeColorHex(type) {
  const dark = document.documentElement.getAttribute('data-theme') === 'dark';
  if (type === 'lens')   return dark ? '#7bbfcc' : '#4a7fc8';
  if (type === 'hybrid') return dark ? '#b09ac8' : '#9b7dd4';
  if (type === 'empty')  return dark ? '#484f58' : '#d1d5db';
  if (type === 'mask')   return dark ? '#9ca3af' : '#6b7280';
  return dark ? '#fbbf24' : '#f59e0b';
}

function planeEffectiveType(plane) {
  const hasLens = plane.objects.some(o => o.type === 'lens');
  const hasSrc  = plane.objects.some(o => o.type === 'source');
  if (hasLens && hasSrc) return 'hybrid';
  if (hasLens) return 'lens';
  if (hasSrc)  return 'source';
  return 'empty';
}

// Hybrid objects: a lens + source sharing a hybridId, treated as one in the UI.
function hybridPartner(plane, obj) {
  return obj.hybridId ? plane.objects.find(o => o.hybridId === obj.hybridId && o.id !== obj.id) : null;
}
// Returns the lens half of a hybrid pair (or the object itself if not hybrid).
function hybridLensHalf(plane, obj) {
  if (!obj.hybridId) return obj;
  return plane.objects.find(o => o.hybridId === obj.hybridId && o.type === 'lens') ?? obj;
}

// Per-hybrid panel expansion state; reset when a different hybrid is selected.
let _hybridExpanded   = { lens: false, src: false };
let _lastHybridId     = null;

// Internal object clipboard for copy/paste (Cmd/Ctrl+C then Cmd/Ctrl+V). Separate
// from the system clipboard so it never clashes with the pasted-image workflow.
let _objClipboard     = null;
let _progExpanded     = false;
// View-tab collapsible sections, both closed by default (like Programmatic).
let _cmapExpanded     = false;
let _bgExpanded       = false;
let _instrExpanded    = false;
let _curvesExpanded   = false;
// Sections are collapsible on phones only; the desktop panels show them open.
function _open(flag) { return flag || window.innerWidth > 640; }

// Invert a 6-digit hex colour (#rrggbb → complement).
function invertHexColor(hex) {
  if (!hex || hex.length < 7) return hex;
  return '#' + [1,3,5].map(i =>
    (255 - parseInt(hex.slice(i, i+2), 16)).toString(16).padStart(2,'0')
  ).join('');
}

// ── Curve colors: not white, not the lens/source type colors ──────────────────
// Critical curves: hot pink; Caustics: lime green.
const CRIT_COLOR = 'rgba(248, 113, 196, 0.95)';
const CAUS_COLOR = 'rgba(134, 239, 172, 0.95)';
// Parity-map region fills for image types I (minimum) / II (saddle) / III (maximum).
// Dark: the hero blue #93c5fd mixed into the page background at 4 / 34 / 62%, so depth
// rises I → II → III. Light: hue marks parity, lens blue #4a7fc8 for the positive types
// (I at 6%, III at 48%) and source amber #f59e0b for the saddle (24%).
// Must match renderer.js computeViz() (u_vizMode == 7).
const PARITY_COLORS = {
  dark:  { 1: '#121820', 2: '#3b4e65', 3: '#6081a6' },
  light: { 1: '#f4f7fc', 2: '#fde8c4', 3: '#a8c2e5' },
};
// Parity view: a + or − over an image dot, in black or white, whichever contrasts
// with the dot's own colour. r is the dot radius in CSS px.
function drawParitySign(ctx, x, y, r, sign, dotColor) {
  const arm = r * 0.55;
  ctx.save();
  ctx.strokeStyle = hexLuma(dotColor) > 0.5 ? '#000000' : '#ffffff';
  ctx.lineWidth   = Math.max(1.5, r * 0.26);
  ctx.lineCap     = 'round';
  ctx.beginPath();
  ctx.moveTo(x - arm, y); ctx.lineTo(x + arm, y);
  if (sign > 0) { ctx.moveTo(x, y - arm); ctx.lineTo(x, y + arm); }
  ctx.stroke();
  ctx.restore();
}
// Sign of det A at image-plane point (x, y), tracing to plane index tIdx of `sorted`:
// +1 positive parity (Type I or III), −1 negative (Type II).
function imageParity(x, y, sorted, dist, tIdx) {
  const h = state.fov * 0.002;
  const tr = (u, v) => traceRay(u, v, sorted, dist, tIdx);
  const px = tr(x + h, y), mx = tr(x - h, y), py = tr(x, y + h), my = tr(x, y - h);
  const det = (px[0] - mx[0]) * (py[1] - my[1]) - (py[0] - my[0]) * (px[1] - mx[1]);
  return det < 0 ? -1 : 1;
}
function parityColor(type) {
  const dark = document.documentElement.getAttribute('data-theme') === 'dark';
  return PARITY_COLORS[dark ? 'dark' : 'light'][type];
}

// ── Line-art mode palettes ────────────────────────────────────────────────────
// Flat, minimal schemes for the vector "Line art" View mode. Each maps the scene's
// roles to colors: background, the lensed-image fill/stroke (uniform-disc outlines),
// critical curves, caustics, and point-source dots. These are fixed looks chosen for
// their own sake (NOT tied to the site's light/dark theme); the dropdown order below
// is the order shown to the user. Colors are drawn on the (non-CSS-inverted) overlay,
// so they render as authored in either site theme. The exception is 'default' (the
// palette line art starts on): it borrows the site's own dark-mode background
// (#0d1117, $dm-bg in _sass/_dark-mode.scss) and the homepage hero accent blue
// (#93c5fd, the dark --accent in _layouts/home.html that images/backgrounds/*.svg
// are recolored to), so a fresh line-art view matches the site's own artwork.
const LINE_ART_PALETTES = {
  default:       { name: 'Default',         bg: '#0d1117', imageFill: '#93c5fd', imageStroke: '#93c5fd', critical: '#93c5fd', caustic: '#fbbf24', pointImage: '#93c5fd', lens: '#7bbfcc', source: '#fbbf24', hybrid: '#b09ac8' },
  ink:           { name: 'Ink',             bg: '#0a0a0a', imageFill: '#ebebeb', imageStroke: '#ffffff', critical: '#ffffff', caustic: '#9aa0a6', pointImage: '#ffffff', lens: '#7bbfcc', source: '#fbbf24', hybrid: '#b09ac8' },
  ink_inv:       { name: 'Ink (inv.)',      bg: '#ffffff', imageFill: '#141414', imageStroke: '#000000', critical: '#000000', caustic: '#9aa0a6', pointImage: '#000000', lens: '#4a7fc8', source: '#f59e0b', hybrid: '#9b7dd4' },
  crimson:       { name: 'Crimson',         bg: '#ffffff', imageFill: '#e11d3c', imageStroke: '#8a0f22', critical: '#1a1a1a', caustic: '#f2a6b0', pointImage: '#c8142f', lens: '#4a7fc8', source: '#f59e0b', hybrid: '#9b7dd4' },
  crimson_inv:   { name: 'Crimson (inv.)',  bg: '#c8102e', imageFill: '#ffffff', imageStroke: '#ffffff', critical: '#ffffff', caustic: '#141414', pointImage: '#ffffff', lens: '#7bbfcc', source: '#fbbf24', hybrid: '#e0b7f0' },
  blueprint:     { name: 'Blueprint',       bg: '#0d2847', imageFill: '#cbe8ff', imageStroke: '#ffffff', critical: '#8fd0ff', caustic: '#b8ecc9', pointImage: '#eaf6ff', lens: '#7bbfcc', source: '#fbbf24', hybrid: '#b09ac8' },
  blueprint_inv: { name: 'Blueprint (inv.)',bg: '#dcecfb', imageFill: '#2461a6', imageStroke: '#123f74', critical: '#0f3a68', caustic: '#2f7d57', pointImage: '#2461a6', lens: '#1f5fa8', source: '#b45309', hybrid: '#7c3aed' },
  espresso:      { name: 'Espresso',        bg: '#f2d7b8', imageFill: '#743f16', imageStroke: '#5c3316', critical: '#6b2e00', caustic: '#a3546d', pointImage: '#1e0e00', lens: '#1f5fa8', source: '#a24a00', hybrid: '#6d28d9' },
  mint:          { name: 'Mint',            bg: '#ffffff', imageFill: '#22c9ad', imageStroke: '#0e8f79', critical: '#141414', caustic: '#8a9199', pointImage: '#0e8f79', lens: '#4a7fc8', source: '#f59e0b', hybrid: '#9b7dd4' },
  noir:          { name: 'Noir',            bg: '#0a0a0a', imageFill: '#f5f5f5', imageStroke: '#ffffff', critical: '#ff5ca8', caustic: '#57c7ff', pointImage: '#ffffff', lens: '#7bbfcc', source: '#fbbf24', hybrid: '#b09ac8' },
};
// The customisable color roles (order = the picker layout + config serialisation order).
const LINE_ART_ROLES = [
  ['bg',          'Background'],
  ['imageFill',   'Image fill'],
  ['imageStroke', 'Image line'],
  ['critical',    'Critical'],
  ['caustic',     'Caustic'],
  ['pointImage',  'Point img'],
  ['lens',        'Lens'],
  ['source',      'Source'],
  ['hybrid',      'Hybrid'],
];
// Copy just the color fields of a named palette (dropping the display name).
function paletteColors(key) {
  const p = LINE_ART_PALETTES[key] ?? LINE_ART_PALETTES.default;
  const out = {};
  for (const [role] of LINE_ART_ROLES) out[role] = p[role];
  return out;
}
// Resolved line-art colors: the live set the user sees, seeded from the chosen palette
// (state.lineArtPalette) and then editable per-role via the View-tab color pickers
// (stored in state.lineArtColors).
function lineArtPalette() { return state.lineArtColors ?? paletteColors(state.lineArtPalette); }

// ── Annotation ink ────────────────────────────────────────────────────────────
// One monochrome colour for the overlay furniture that is not tied to an object
// type: scale bar, legend text, ruler lines and their labels, time-delay pills,
// Fermat marker backing. In auto mode (state.annotAuto, the default) it snaps to
// white or black with the page's light / dark theme. Turning auto off pins
// state.annotColor instead, so annotations can be black on a dark page (or white
// on a light one) without touching the site theme.

// Perceived brightness of a #rrggbb colour, 0 (black) to 1 (white).
function hexLuma(hex) {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex ?? '');
  if (!m) return 0;
  const n = parseInt(m[1], 16);
  return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
}
// #rrggbb -> 'rgba(r,g,b,a)'.
function hexRgba(hex, a) {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex ?? '');
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
// The ink auto mode would pick right now: white on a dark page, black on a light one.
function annotAutoInk() {
  return document.documentElement.getAttribute('data-theme') === 'dark' ? '#ffffff' : '#000000';
}
function annotInk() { return state.annotAuto ? annotAutoInk() : state.annotColor; }
// Resolved annotation colours for one overlay pass. `light` says whether the ink
// reads light-on-dark, which is what the halos and pill fills key off. The alphas
// reproduce the pairs the overlay used back when it read the theme directly, so a
// white ink on dark / black ink on light look exactly as before.
function annotColors() {
  const ink   = annotInk();
  const light = hexLuma(ink) > 0.5;
  return {
    ink, light,
    text:  hexRgba(ink, light ? 0.92 : 0.82),                      // ruler lines, pill text
    label: hexRgba(ink, light ? 0.88 : 0.75),                      // legend / marker labels
    halo:  light ? 'rgba(0,0,0,0.55)' : 'rgba(255,255,255,0.7)',   // ruler line halo
    fill:  light ? 'rgba(0,0,0,0.7)'  : 'rgba(255,255,255,0.7)',   // marker backing
    pill:  light ? 'rgba(0,0,0,0.7)'  : 'rgba(255,255,255,0.82)',  // label pill background
  };
}

// Point-source image grid: number of sample points across the field. This is a
// fixed count (not an absolute arcsec spacing) so the cost stays bounded as the
// FOV grows to cluster scale. PS_GRID_MAX is a hard backstop on that count.
const PS_GRID_MAX = 1200;
const PS_GRID_OPTIONS = [150, 300, 600, 1200];

// ── Instrument detector models (View tab → Instrument) ───────────────────────
// px   = detector pixel scale, arcsec/pixel. Published plate scales.
// fwhm = the width of an *approximate Gaussian* stand-in for the PSF, arcsec. Two
//        separate approximations are buried in that number, both documented in
//        §8: the profile is a Gaussian, where the real PSFs are Airy patterns with
//        rings and diffraction spikes (JWST), Moffat-like seeing profiles with much
//        heavier wings (Rubin), or an AO core on a broad halo (ELT); and the width
//        is one mid-band figure, where a diffraction-limited FWHM ≈ 1.03 λ/D grows
//        across each band (note 1.22 λ/D is the first Airy null, not the FWHM) and
//        seeing varies nightly. Orientation, not photometry — see the sourced table
//        in the docs, and use Custom for an exact pair.
const INSTRUMENTS = {
  off:            { name: 'Off (full resolution)' },
  jwst_nircam_sw: { name: 'JWST NIRCam short',  px: 0.031, fwhm: 0.062, group: 'Space' },
  jwst_nircam_lw: { name: 'JWST NIRCam long',   px: 0.063, fwhm: 0.126, group: 'Space' },
  jwst_miri:      { name: 'JWST MIRI',          px: 0.11,  fwhm: 0.22,  group: 'Space' },
  hst_acs:        { name: 'HST ACS/WFC',        px: 0.05,  fwhm: 0.10,  group: 'Space' },
  hst_wfc3ir:     { name: 'HST WFC3/IR',        px: 0.128, fwhm: 0.15,  group: 'Space' },
  euclid_vis:     { name: 'Euclid VIS',         px: 0.10,  fwhm: 0.17,  group: 'Space' },
  euclid_nisp:    { name: 'Euclid NISP',        px: 0.30,  fwhm: 0.45,  group: 'Space' },
  roman_wfi:      { name: 'Roman WFI',          px: 0.11,  fwhm: 0.12,  group: 'Space' },
  rubin_lsst:     { name: 'Rubin / LSST',       px: 0.20,   fwhm: 0.70,  group: 'Ground' },
  subaru_hsc:     { name: 'Subaru HSC',         px: 0.168,  fwhm: 0.60,  group: 'Ground' },
  vlt_muse_nfm:   { name: 'VLT MUSE (NFM)',     px: 0.025,  fwhm: 0.07,  group: 'Ground' },
  keck_nirc2:     { name: 'Keck NIRC2 (narrow)',px: 0.00994,fwhm: 0.055, group: 'Ground' },
  elt_micado:     { name: 'ELT MICADO',         px: 0.004,  fwhm: 0.010, group: 'Ground' },
  custom:         { name: 'Custom…' },
};
const INSTR_PIXEL_MAX = 5.0;    // arcsec/px accepted for Custom
const INSTR_FWHM_MAX  = 10.0;

// Effective { pixel, fwhm } for the current selection, or null when off.
function instrumentSpec() {
  const key = state.instrument;
  if (key === 'off' || !INSTRUMENTS[key]) return null;
  if (key === 'custom') return { pixel: state.instrPixel, fwhm: state.instrPsfFwhm };
  const e = INSTRUMENTS[key];
  return { pixel: e.px, fwhm: e.fwhm };
}

// Geometry of the detector model against the current field and render grid:
// `across` = instrument pixels spanning the field, `samples` = rendered samples
// per instrument pixel per axis (< 2 means the grid is too coarse to bin — see
// Renderer.MIN_SAMPLES), `maxFov` = the widest field this pixel scale can be
// binned at, `minPixel` = the coarsest-needed pixel scale at this field.
//
// `canRaise` is whether a higher Render scale would actually gain anything: it
// only would if the display's own pixel ratio exceeds what the current mode uses
// (Auto caps at 2, so on a 1× or 2× screen Native is the same thing and switching
// it changes nothing). `maxFovBest` is the field limit it would buy.
function detectorStats() {
  const spec = instrumentSpec();
  if (!spec || !(spec.pixel > 0) || !glCanvas) return null;
  const W = Math.min(glCanvas.width, glCanvas.height);
  if (!(W > 0)) return null;
  const raw = window.devicePixelRatio || 1;
  const eff = state.renderScale === '1x' ? 1
            : state.renderScale === 'native' ? raw
            : Math.min(raw, 2);
  const maxFov  = spec.pixel * W / 2;
  const samples = spec.pixel * W / state.fov;
  return {
    ...spec,
    W, samples, maxFov,
    across:     state.fov / spec.pixel,
    ok:         samples >= 2,
    minPixel:   2 * state.fov / W,
    canRaise:   raw > eff * 1.001,
    maxFovBest: maxFov * raw / eff,
  };
}

// Overlay-redraw time (ms) above which the orange performance warning appears.
// Hysteresis (0.6×) prevents the badge flickering on borderline frames.
const PERF_WARN_MS = 120;
let _perfWarnOn = false;
let _perfWarnDismissed = false;  // user closed the warning; stay hidden for the rest of the session

function reportPerf(ms) {
  const badge = document.getElementById('sl-perf-warn');
  if (!badge) return;
  if (_perfWarnDismissed) { badge.style.display = 'none'; return; }
  if      (!_perfWarnOn && ms > PERF_WARN_MS)       _perfWarnOn = true;
  else if ( _perfWarnOn && ms < PERF_WARN_MS * 0.6) _perfWarnOn = false;
  if (_perfWarnOn) {
    badge.style.display = '';
  } else {
    badge.style.display = 'none';
    const pop = document.getElementById('sl-perf-pop');
    if (pop) pop.style.display = 'none';
  }
}

// Objects beyond the shader's per-type cap (some number of lenses and the same
// number of sources) are silently dropped from the GPU render — they still
// appear in the sidebar and as overlay markers, but contribute no light/mass.
// Show a badge whenever the visible count exceeds the cap so the drop isn't
// invisible. The cap is whatever the renderer actually built with (usually
// MAX_OBJECTS, less on a constrained GPU). The × dismisses it for the session,
// exactly like the performance warning.
let _capWarnDismissed = false;   // user closed the warning; stay hidden for the rest of the session
function reportObjectCap() {
  const badge = document.getElementById('sl-cap-warn');
  if (!badge) return;
  const pop = document.getElementById('sl-cap-pop');
  if (_capWarnDismissed) {
    badge.style.display = 'none';
    if (pop) pop.style.display = 'none';
    return;
  }
  const cap = renderer?.maxObjects ?? MAX_OBJECTS;
  let nLens = 0, nSrc = 0, nPaste = 0;
  // Planes in redshift order, as the renderer packs them, so the pasted images
  // counted are those within the source cap, which compete for texture slots.
  for (const pl of [...state.planes].sort((a, b) => a.z - b.z))
    for (const o of pl.objects) {
      if (o.hidden) continue;
      if (o.type === 'lens')        nLens++;
      else if (o.type === 'source') {
        if (nSrc < cap && o.model === 'pastedimage') nPaste++;
        nSrc++;
      }
    }
  const overL = Math.max(0, nLens - cap);
  const overS = Math.max(0, nSrc - cap);
  const overP = Math.max(0, state.planes.length - MAX_PLANES);
  const overI = Math.max(0, nPaste - MAX_PASTED);   // pasted images past the texture slots
  const over  = overL + overS + overP + overI;
  if (over === 0) {
    badge.style.display = 'none';
    if (pop) pop.style.display = 'none';
    return;
  }
  const label = document.getElementById('sl-cap-warn-label');
  if (label) {
    const bits = [];
    if (overL + overS + overI) bits.push(`${overL + overS + overI} object${overL + overS + overI > 1 ? 's' : ''}`);
    if (overP)         bits.push(`${overP} plane${overP > 1 ? 's' : ''}`);
    label.textContent = `${bits.join(' + ')} not shown`;
  }
  const detail = document.getElementById('sl-cap-pop-detail');
  if (detail) {
    const parts = [];
    if (overL) parts.push(`<b>${overL}</b> lens${overL > 1 ? 'es' : ''}`);
    if (overS) parts.push(`<b>${overS}</b> source${overS > 1 ? 's' : ''}`);
    let html = '';
    if (overL + overS) {
      html +=
        `The image can display at most <b>${cap}</b> lenses and <b>${cap}</b> sources. ` +
        `${parts.join(' and ')} beyond that limit ${overL + overS > 1 ? 'are' : 'is'} not rendered — ` +
        `they still appear in the object list and as markers, but add no light or lensing. ` +
        `Hide or delete objects to bring the count under the limit.`;
    }
    if (overI) {
      html += `${html ? '<br><br>' : ''}` +
        `The image can display at most <b>${MAX_PASTED}</b> pasted images. ` +
        `The <b>${overI}</b> farthest (by redshift, then list order) ${overI > 1 ? 'are' : 'is'} not drawn, ` +
        `but still ${overI > 1 ? 'appear' : 'appears'} in the object list and as ${overI > 1 ? 'markers' : 'a marker'}. ` +
        `Hide or delete pasted images to bring the count under the limit.`;
    }
    if (overP) {
      html += `${html ? '<br><br>' : ''}` +
        `The image can include at most <b>${MAX_PLANES}</b> planes (sorted by redshift). ` +
        `The <b>${overP}</b> most distant plane${overP > 1 ? 's are' : ' is'} not rendered — ` +
        `${overP > 1 ? 'their' : 'its'} objects add no light or lensing. ` +
        `Delete planes to bring the count under the limit.`;
    }
    detail.innerHTML = html;
  }
  badge.style.display = '';
}

// ── App state ─────────────────────────────────────────────────────────────────
// Scalar view/visual settings that round-trip through the YAML config. Centralised
// so that loadConfigFromYaml() can fall back to these exact defaults for any field
// that is absent from the file (backwards compatibility with older configs).
const CONFIG_DEFAULTS = {
  fov:                4.0,
  zMax:               3.0,
  vizMode:            0,      // 0=surface brightness, 1=κ, 2=γ, 3=|μ|, 4=signed μ, 5=|α|, 6=φ (Fermat), 7=parity, 8=image number, 9=delensed
  showCritCurves:     false,
  showCaustics:       false,
  curveTypes:         true,   // draw radial curves/caustics dotted and label both types in the legend
  curveTypeShow:      'both', // with curveTypes on: 'both' | 'tangential' | 'radial'
  showStretch:        false,  // stretch whiskers: direction and strength of image distortion
  showShapes:         true,   // draw the outlines of objects whose own Show shape is on (per view)
  showMarkers:        true,
  showLegend:         true,
  legendBg:           false,  // translucent panel behind the legend so overlays under it stay legible
  showColorbar:       true,
  showRuler:          false,  // whether the ruler measurements are shown (the Display toggle; arming the ruler turns it on)
  critGridN:          512,
  fovBuffer:          5,      // arcsec: critical curves are sampled over max(1.3 × FOV, this), so they
                              // aren't cut off when zoomed in on the caustics (Quality & performance)
  psGridN:            300,    // point-source grid: sample points across the field
  renderScale:        'auto', // GL canvas DPR mode: 'auto' (cap 2×) | '1x' | 'native'
  showScaleBar:       true,   // dynamic angular scale bar at the bottom of the image
  critZs:             null,   // null = auto (highest-z source plane)
  fermatUseSourcePos: true,   // when true, use lastFermatSource for Fermat β_s and source plane
  contourSpacing:     1.0,    // Fermat contour spacing multiplier (interval = 0.002·fov²·this)
  contourScale:       0,      // Fermat contour scale: 0=linear, 1=asinh (compress steep skirt)
  imageNumberSpacing: 39,     // image-number grid spacing (screen px); a point sits on the centre
  imageNumberSize:    14,     // image-number font size (screen px)
  H0:                 70,     // Hubble constant (km/s/Mpc); flat ΛCDM
  Omega_m:            0.3,    // matter density; Omega_L = 1 − Omega_m
  showTimeDelays:     false,  // annotate point-source images with relative time delays (days)
  lineArt:            false,  // vector "Line art" render mode (flat palette, no raster)
  lineArtPalette:     'default',  // key into LINE_ART_PALETTES
  lineArtFill:        true,   // fill lensed-image outlines (vs stroke only)
  lineArtFillAlpha:   0.9,    // opacity of that fill (View tab -> "Fill alpha"), 0..1
  lineArtSmooth:      true,   // curvature-aware Chaikin smoothing of the vector curves
  // Annotation ink (View tab -> Annotation color). Auto snaps to white/black with
  // the page theme; off pins annotColor instead.
  annotAuto:          true,
  annotColor:         '#ffffff',
  // Background image framing (View tab → Background). The picture itself is binary
  // data and is not part of the config, only how it is framed.
  bgFit:              'cover',// 'cover' | 'contain' | 'stretch' | 'tile'
  bgZoom:             1.0,    // zoom on top of the fit (>1 magnifies)
  bgOffX:             0.0,    // pan, in half-viewport widths (+ moves the image right)
  bgOffY:             0.0,    // pan, in half-viewport heights (+ moves the image up)
  bgBright:           1.0,    // brightness multiplier
  bgEdgeBlend:        0,      // 0-1: fades the picture into the field along its edges (0 = hard)
  bgColor:            '#000000', // empty-field colour behind everything, stored as
                              // the dark-mode display value (black = the old field)
  bgSkyLock:          false,  // false = fixed to the viewport; true = zooms with the FOV
  bgHidden:           false,  // eye toggle: keep the loaded image but stop drawing it
  // The observation (Observation panel): the observed picture, on the sky at its
  // pixel scale. It is what the Delensed view delenses and what masks cut, and
  // it can be shown over the background behind the lensed image.
  obsPixel:           0,      // arcsec per pixel of the image as supplied (0 until one is loaded)
  obsOffX:            0,      // its centre on the sky, arcsec (+ right)
  obsOffY:            0,      //   ... and (+ up)
  obsBright:          1.0,    // brightness multiplier
  obsEdge:            0,      // 0-1: Edge blend into the field (0 = hard)
  obsShown:           true,   // drawn behind the lensed image (the Delensed view reads it regardless)
  // Detector model (View tab → Instrument). instrPixel / instrPsfFwhm are only
  // consulted for the 'custom' selection; presets carry their own values.
  instrument:         'off',  // key into INSTRUMENTS
  instrPixel:         0.05,   // arcsec per detector pixel (Custom)
  instrPsfFwhm:       0.10,   // PSF FWHM in arcsec (Custom)
  instrPsf:           false,  // convolve with the PSF before binning
  instrHidden:        false,  // eye toggle: keep the selection but stop applying it
};

// Ranges for the background-image controls, shared by the View-tab sliders and
// the config loader so a hand-edited file can't push them out of bounds.
const BG_FITS       = ['cover', 'contain', 'stretch', 'tile'];
const CURVE_TYPE_SHOWS = ['both', 'tangential', 'radial'];
const FOV_BUFFER_MAX   = 60;   // arcsec, for the Quality & performance FOV buffer
// Ranges (screen px) for the image-number controls, shared by the View tab and the loader.
const IMAGE_NUMBER_SPACING = [12, 120];
const IMAGE_NUMBER_SIZE    = [6, 40];
const BG_ZOOM_MIN   = 0.25, BG_ZOOM_MAX = 5;
const BG_OFF_MAX    = 1;
const BG_BRIGHT_MAX = 2;
const OBS_PIXEL_MIN = 1e-4, OBS_PIXEL_MAX = 10;  // arcsec/px
const OBS_OFF_MAX   = 1000;                      // arcsec, the config's sanity bound
// The observation's layer: it holds the masks, which belong to the observed picture
// rather than to any plane. It sits beside state.planes, never in it, so nothing
// that lenses or traces ever sees it.
const OBS_ID = 'obs';

// Numeric config field: finite and clamped into range, else the supplied default.
const _clampNum = (v, lo, hi, d) => isFinite(v) ? Math.min(hi, Math.max(lo, +v)) : d;

const state = {
  ...CONFIG_DEFAULTS,
  planes:          [],
  obs:             { id: OBS_ID, objects: [] },   // the observation's masks (see sceneLayers)
  selectedPlaneId: null,
  selectedObjId:   null,
  multiSel:        new Set(),   // ids of a multi-selection (see selectionIds)
  addMode:         'select', // plane-viewer tool: 'select' | 'lens' | 'source' | 'hybrid' | 'mask' (with an observation)
  rulerActive:     false,    // ruler is the active pointer tool on the image panel (transient)
  rulers:          [],       // committed measurements, each { id, x0, y0, x1, y1 } in arcsec (session-only)
  rulerDraft:      null,     // in-progress ruler drag { x0, y0, x1, y1 } or null (transient)
  hideOverlays:    false,    // View-tab master switch: hide every overlay for a clean plot (transient)
  selectedRulerId: null,     // id of the ruler currently selected for edit/delete (transient)
  // Per-viz-mode colour mapping: { scale, param, min, max }. scale: 0=linear 1=sqrt
  // 2=power 3=asinh 4=log. Modes: 0=surface brightness, 1=κ, 2=γ, 3=|μ|, 5=|α|.
  vizScale:        null,     // initialised from DEFAULT_VIZ_SCALE below
  dist:            null,
  lastFermatSource:null,     // { cx, cy, planeId } of last selected source object
  saddlePhis:      [],       // φ values at Type-II saddle points; kept in sync for restore calls
  // Live line-art colors: seeded from the chosen palette, editable per-role via the
  // View-tab color pickers. Picking a palette resets these to that palette's colors.
  lineArtColors:   paletteColors(CONFIG_DEFAULTS.lineArtPalette),
  // Background image (transient: pixels are not saved in the config, like pasted
  // sources). bgAngSize freezes the FOV at load time so the sky-lock option has a
  // reference scale at which the backdrop matches its viewport-fixed framing.
  bgCanvas:        null,     // decoded image as a canvas, or null
  bgName:          '',       // file name, shown in the View tab
  bgSrc:           '',       // site file name when the image came from a config, else ''
  bgAngSize:       0,        // FOV (arcsec) when the image was loaded
  bgNatW:          0,        // the image's own pixel size, before any downscale on load
  bgNatH:          0,
  // The observation's picture (transient, like the background's).
  obsCanvas:       null,
  obsName:         '',
  obsSrc:          '',       // site file name when it came from a config, else ''
  obsNatW:         0,        // its own pixel size before any downscale: the pixel scale's pixels
  obsNatH:         0,
};

// Line art is a style of the lensed-image view: it draws there while switched on,
// and every other view keeps drawing as usual. Inside a pane's pass (_withPane),
// state.vizMode is that pane's view, so this answers for the pane being drawn.
function lineArtOn() {
  return state.lineArt && state.vizMode === 0;
}

// True when a background image is actually on screen. It replaces the flat field
// of the lensed-image view only: the quantity maps colour every pixel themselves,
// and line art paints its own opaque palette background over the GL canvas. The
// eye toggle keeps the loaded picture but takes it off screen.
function bgImageActive() {
  return !!state.bgCanvas && !state.bgHidden && state.vizMode === 0 && !state.lineArt;
}

// Whether the GL canvas is CSS-inverted right now: in light theme the lensed
// image is inverted so arcs read dark on white, while the quantity maps carry
// their own theming (see style.css). PNG capture and recording replicate the
// inversion, and the shader pre-inverts the background image to cancel it, so
// all three read this one test.
// The views that show light (the lensed image, and the sources with no lensing),
// as against the quantity maps, which carry their own theming.
function isLightView(mode) { return mode === 0 || mode === 11; }
function glCanvasInverted() {
  return isLightView(state.vizMode) &&
         document.documentElement.getAttribute('data-theme') !== 'dark';
}

// Default colour-mapping per viz mode (chosen to reproduce the original hardcoded look).
// scale: 0=linear 1=sqrt 2=power 3=asinh 4=log ; param = γ (power) or a (asinh).
// palette: 0=default 1=viridis 2=inferno 3=plasma 4=turbo 5=grayscale (ignored for mode 0).
const DEFAULT_VIZ_SCALE = {
  0: { scale: 1, param: 0.5, min: 0, max: 1,   palette: 0 },  // surface brightness (sqrt)
  1: { scale: 0, param: 0.5, min: 0, max: 2,   palette: 0 },  // convergence κ
  2: { scale: 0, param: 0.5, min: 0, max: 0.5, palette: 0 },  // shear γ
  3: { scale: 4, param: 0.5, min: 1, max: 30,  palette: 0 },  // magnification |μ| (log)
  5: { scale: 0, param: 0.5, min: 0, max: 2,   palette: 0 },  // deflection |α| (arcsec)
  10: { scale: 4, param: 0.5, min: 1, max: 30, palette: 0 },  // source magnification Σ|μ| (log)
};
const VIZ_PALETTE_NAMES = ['Default', 'Viridis', 'Inferno', 'Plasma', 'Turbo', 'Grayscale'];
// Colour-bar CSS gradients per palette. Index 0 is theme-dependent (see _updateColorbar).
const VIZ_PALETTE_CSS = [
  null, // 0 = default (theme-based)
  'linear-gradient(to right,#440154,#414487,#2a788e,#22a884,#7ad151,#fde725)', // viridis
  'linear-gradient(to right,#000004,#420a68,#932667,#dd513a,#fca50a,#fcffa4)', // inferno
  'linear-gradient(to right,#0d0887,#6a00a8,#b12a90,#e16462,#fca636,#f0f921)', // plasma
  'linear-gradient(to right,#30123b,#4669f2,#1ae4b6,#a4fc3c,#fb7e21,#7a0403)', // turbo
  'linear-gradient(to right,#000000,#ffffff)',                                 // grayscale
];
function _cloneVizScaleDefaults() {
  const o = {};
  for (const k in DEFAULT_VIZ_SCALE) o[k] = { ...DEFAULT_VIZ_SCALE[k] };
  return o;
}
// The viz modes that use the colour-mapping warp (Fermat φ=6 uses contours, not this).
function vizModeHasScale(m) { return m === 0 || m === 1 || m === 2 || m === 3 || m === 5 || m === 10; }
// Settings { scale, param, min, max } for a given mode (defaults if unset).
function vizScaleFor(mode) {
  return (state.vizScale && state.vizScale[mode]) || DEFAULT_VIZ_SCALE[mode] || DEFAULT_VIZ_SCALE[0];
}
state.vizScale = _cloneVizScaleDefaults();

// A sensible increment for a numeric limit, scaled to its magnitude (≈ 1/20 of the
// leading power of ten) — used for both the spinner step and drag-to-scrub sensitivity.
function _numStep(v) {
  const a = Math.abs(v);
  if (!isFinite(a) || a === 0) return 0.01;
  return Math.pow(10, Math.floor(Math.log10(a))) / 20;
}

// Make a number <input> draggable: click-drag left/right scrubs the value (step scaled
// to its magnitude, or fixed if `step` is given), clamped to [lo,hi]; a <2px move is
// treated as a click so typing and the spinner still work. onChange(v) receives each new
// value. Pass `step` for a bounded quantity (e.g. a 0..1 alpha), where the magnitude-
// scaled step would crawl near zero and change feel across the range.
function _attachScrub(inp, { lo = -Infinity, hi = Infinity, step: fixedStep = null, onChange }) {
  if (!inp) return;
  inp.classList.add('sl-scrub');
  let dragging = false, moved = false, startX = 0, startY = 0, startVal = 0, step = 0.01, startSig = null;
  inp.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    startVal = parseFloat(inp.value) || 0;
    step = fixedStep ?? _numStep(startVal || 1);
    startSig = _sceneSig();
    startX = e.clientX; startY = e.clientY; dragging = true; moved = false;
    beginAction();
    inp.setPointerCapture(e.pointerId);
  });
  inp.addEventListener('pointermove', e => {
    if (!dragging) return;
    if (!moved) {
      const dx = Math.abs(e.clientX - startX), dy = Math.abs(e.clientY - startY);
      // On touch, a mostly-vertical start means the user is scrolling, not
      // scrubbing: abandon the drag so the browser can pan (touch-action:
      // pan-y on .sl-scrub permits vertical panning only).
      if (e.pointerType !== 'mouse' && dy > dx && dy > 2) {
        dragging = false;
        _history.pending = null; _history.pendingSig = null;
        startSig = null;
        try { inp.releasePointerCapture(e.pointerId); } catch (_) {}
        return;
      }
      if (dx <= 2) return;
      moved = true;
    }
    const dec = Math.max(0, -Math.floor(Math.log10(step)) + 1);
    const v = parseFloat(Math.min(hi, Math.max(lo, startVal + (e.clientX - startX) * step)).toFixed(dec));
    inp.value = v;
    onChange(v);
  });
  // Some browsers ignore touch-action on form controls and claim any touch drag
  // as a scroll, firing pointercancel and killing the scrub. Consuming touchmove
  // for horizontally-dominant drags keeps the pointer stream alive; vertical
  // drags are left alone so scrolling still works.
  inp.addEventListener('touchmove', e => {
    if (!dragging) return;
    const t = e.touches[0];
    if (moved || (t && Math.abs(t.clientX - startX) >= Math.abs(t.clientY - startY))) e.preventDefault();
  }, { passive: false });
  // A drag that starts on selected text (e.g. after a double-click highlighted
  // the number) becomes a native text drag-and-drop, which pointercancels the
  // scrub and leaves the selection in place, so every retry dies the same way.
  // Blocking dragstart keeps the pointer stream alive; the first value write
  // then collapses the selection.
  inp.addEventListener('dragstart', e => e.preventDefault());
  const end = (e) => {
    if (!dragging) return;
    dragging = false;
    if (moved && startSig !== null && _sceneSig() !== startSig) commitAction();
    else { _history.pending = null; _history.pendingSig = null; }
    startSig = null;
    try { inp.releasePointerCapture(e.pointerId); } catch (_) {}
  };
  inp.addEventListener('pointerup', end);
  inp.addEventListener('pointercancel', end);
}

// Explanation for the Colour Map section's ⓘ button — depends on the active mode/scale.
function cmapInfoHtml(mode) {
  const vs = vizScaleFor(mode);
  const limits = mode === 0
    ? `<b>Black / White</b>: image brightness mapped to the darkest and brightest output. Values below Black clip to the background; values above White saturate.`
    : `<b>Min / Max</b>: the data values mapped to the two ends of the color bar. Values outside this range are clamped.`;
  const scaleDesc = {
    0: `<b>Linear</b>: color varies in direct proportion to the value.`,
    1: `<b>Square root</b>: stretches low values and compresses high ones, revealing faint structure.`,
    2: `<b>Power law</b>: color ∝ (normalized value)<sup>γ</sup>. γ&lt;1 brightens low values; γ&gt;1 emphasizes high values.`,
    3: `<b>Asinh</b>: inverse-hyperbolic-sine stretch — linear near the bottom, logarithmic at the top. Softening <b>a</b> sets where it bends. The standard stretch for astronomical images.`,
    4: `<b>Log</b>: logarithmic mapping, best for large dynamic range (e.g. magnification). Requires Min &gt; 0.`,
  }[vs.scale] ?? '';
  return `${limits}<br><br>${scaleDesc}<br><br><span style="color:var(--muted)">Tip: drag left/right across a value to scrub it, or type a number directly.</span>`;
}

// Explanation for the Fermat Potential section's ⓘ button (arrival-time mode).
function contourInfoHtml() {
  return `<b>Use last selected source</b>: pins the arrival-time surface and image markers to the ` +
    `position and redshift of the most recently selected source, so the contours reflect the source ` +
    `actually being lensed. When off, the source sits at the coordinate origin.<br><br>` +
    `<b>Spacing</b>: scales the arrival-time interval between iso-φ contour lines. ` +
    `The interval is 0.002·fov² (arcsec²) at spacing 1; larger values draw fewer, more widely ` +
    `spaced contours, smaller values pack them more densely. Spacing tracks the field of view, so ` +
    `the contour density stays similar as you zoom.<br><br>` +
    `The contour through each Type II (saddle) image is always drawn thicker and brighter, whatever ` +
    `the spacing.<br><br><span style="color:var(--muted)">Tip: drag left/right to scrub, or type a number directly.</span>`;
}

// Draw a type-specific marker shape centred at (px, py) with circumradius r.
// type: 'lens' = upward triangle, 'source' = downward triangle, 'hybrid' = diamond,
// 'mask' = circle.
const _S3 = Math.sqrt(3);
function drawShapeMarker(ctx, type, px, py, r) {
  ctx.beginPath();
  if (type === 'mask') {
    ctx.arc(px, py, r * 0.8, 0, Math.PI * 2);
  } else if (type === 'lens') {
    ctx.moveTo(px,               py - r);
    ctx.lineTo(px + r * _S3 / 2, py + r / 2);
    ctx.lineTo(px - r * _S3 / 2, py + r / 2);
  } else if (type === 'source') {
    ctx.moveTo(px,               py + r);
    ctx.lineTo(px + r * _S3 / 2, py - r / 2);
    ctx.lineTo(px - r * _S3 / 2, py - r / 2);
  } else {
    ctx.moveTo(px,     py - r);
    ctx.lineTo(px + r, py);
    ctx.lineTo(px,     py + r);
    ctx.lineTo(px - r, py);
  }
  ctx.closePath();
}

// ── Point source image finder ─────────────────────────────────────────────────

function findPointSourceImages(srcObj, srcPlane) {
  // Two-stage approach matching lenstronomy:
  // 1. Coarse grid → starting guesses via sign-change topology
  // 2. Newton-Raphson refinement → exact image positions
  // NR is stable because it either converges to a real image or diverges
  // (which we detect and discard). Near caustics, multiple starting guesses
  // converge to the same image, handled by deduplication.
  if (!state.dist) return [];
  const sorted = [...state.planes].sort((a, b) => a.z - b.z);
  const tIdx   = sorted.findIndex(p => p.id === srcPlane.id);
  if (tIdx < 0) return [];
  return solveImages(imageSearchGrid(sorted, state.dist, tIdx), srcObj.cx, srcObj.cy);
}

// Stage 1's grid of β(θ). It does not depend on the source, so a caller solving for
// many sources (the image-number map) traces it once and reuses it.
// Grid density is a fixed number of points ACROSS the field, not an absolute
// arcsec spacing, so the O(N²) cost cannot blow up as the FOV grows to cluster
// scale. Hard-capped at PS_GRID_MAX as a backstop against pathological configs.
// (Final image positions come from Newton-Raphson refinement, so they don't
// shift with grid density — only the completeness of faint-image detection does.)
// `half` is the half-width of the searched image-plane window; the default covers the
// view, which is enough for the image dots (images outside it are not drawn).
function imageSearchGrid(planes, dist, tIdx, half = Math.max(state.fov * 1.1, 3.0) / 2) {
  const N     = Math.min(Math.max(Math.round(state.psGridN ?? 300), 32), PS_GRID_MAX);
  const step  = 2 * half / (N - 1);
  const BX = new Float64Array(N * N), BY = new Float64Array(N * N);
  for (let iy = 0; iy < N; iy++) {
    for (let ix = 0; ix < N; ix++) {
      const [bx, by] = traceRay(-half + ix * step, -half + iy * step, planes, dist, tIdx);
      BX[iy * N + ix] = bx; BY[iy * N + ix] = by;
    }
  }
  return { planes, dist, tIdx, N, step, half, BX, BY };
}

// Image positions of a point source at (scx, scy), from a grid made by imageSearchGrid.
function solveImages(grid, scx, scy) {
  const { planes, dist, tIdx, N, step, half, BX, BY } = grid;

  // F(θ) = β(θ) − source: the function whose zeros are image positions.
  function evalF(x, y) {
    const [bx, by] = traceRay(x, y, planes, dist, tIdx);
    return [bx - scx, by - scy];
  }

  // ── Stage 1: coarse sign-change grid for starting guesses ──────────────
  const Fx = new Float32Array(N * N);
  const Fy = new Float32Array(N * N);
  const D2 = new Float32Array(N * N);
  for (let i = 0; i < N * N; i++) {
    Fx[i] = BX[i] - scx; Fy[i] = BY[i] - scy;
    D2[i] = Fx[i]*Fx[i] + Fy[i]*Fy[i];
  }
  const gx = i => -half + (i % N) * step;
  const gy = i => -half + Math.floor(i / N) * step;
  const M   = N - 1;
  const hit = new Uint8Array(M * M);
  for (let iy = 0; iy < M; iy++) {
    for (let ix = 0; ix < M; ix++) {
      const a = iy*N+ix, b = iy*N+ix+1, c = (iy+1)*N+ix, d = (iy+1)*N+ix+1;
      const xc = Fx[a]*Fx[b]<0 || Fx[a]*Fx[c]<0 || Fx[b]*Fx[d]<0 || Fx[c]*Fx[d]<0
              || !Fx[a] || !Fx[b] || !Fx[c] || !Fx[d];
      if (!xc) continue;
      const yc = Fy[a]*Fy[b]<0 || Fy[a]*Fy[c]<0 || Fy[b]*Fy[d]<0 || Fy[c]*Fy[d]<0
              || !Fy[a] || !Fy[b] || !Fy[c] || !Fy[d];
      if (yc) hit[iy*M+ix] = 1;
    }
  }

  // One starting guess per connected component (best grid corner per component).
  const label = new Int32Array(M * M).fill(-1);
  const starts = [];
  for (let s = 0; s < M * M; s++) {
    if (!hit[s] || label[s] >= 0) continue;
    const comp = starts.length;
    let bestD = Infinity, bestI = -1;
    const stack = [s];
    label[s] = comp;
    while (stack.length) {
      const cur = stack.pop();
      const cy = Math.floor(cur / M), cx = cur % M;
      for (const [dy, dx] of [[0,0],[0,1],[1,0],[1,1]]) {
        const pi = (cy+dy)*N+(cx+dx);
        if (D2[pi] < bestD) { bestD = D2[pi]; bestI = pi; }
      }
      for (const [dy, dx] of [[-1,0],[1,0],[0,-1],[0,1]]) {
        const ny = cy+dy, nx = cx+dx;
        if (ny<0||ny>=M||nx<0||nx>=M) continue;
        const nc = ny*M+nx;
        if (!hit[nc] || label[nc] >= 0) continue;
        label[nc] = comp; stack.push(nc);
      }
    }
    if (bestI >= 0) starts.push([gx(bestI), gy(bestI)]);
  }

  // ── Stage 2: Newton-Raphson with backtracking line search ──────────────
  const h       = 1e-4;          // fixed finite-difference step (arcsec)
  const maxIter = 60;
  const convTol = 1e-14;         // |F|² convergence (sub-nano-arcsec)
  const diverge = Math.max(state.fov * 3, 2 * half);
  const images  = [];

  for (const [x0, y0] of starts) {
    let x = x0, y = y0, ok = false;
    for (let iter = 0; iter < maxIter; iter++) {
      const [fx, fy] = evalF(x, y);
      const f2 = fx*fx + fy*fy;
      if (f2 < convTol) { ok = true; break; }

      // Numerical Jacobian via central differences.
      const [fxR, fyR] = evalF(x+h, y);
      const [fxL, fyL] = evalF(x-h, y);
      const [fxU, fyU] = evalF(x, y+h);
      const [fxD, fyD] = evalF(x, y-h);
      const Axx = (fxR-fxL)/(2*h), Axy = (fxU-fxD)/(2*h);
      const Ayx = (fyR-fyL)/(2*h), Ayy = (fyU-fyD)/(2*h);
      const det = Axx*Ayy - Axy*Ayx;
      if (Math.abs(det) < 1e-14) break; // on or very near critical curve

      const dx = (-fx*Ayy + fy*Axy) / det;
      const dy = ( fx*Ayx - fy*Axx) / det;

      // Backtracking line search: halve step until |F| decreases.
      let alpha = 1.0;
      for (let ls = 0; ls < 10; ls++) {
        const xn = x + alpha*dx, yn = y + alpha*dy;
        const [fn_x, fn_y] = evalF(xn, yn);
        if (fn_x*fn_x + fn_y*fn_y < f2) { x = xn; y = yn; break; }
        alpha *= 0.5;
      }
      if (Math.abs(x) > diverge || Math.abs(y) > diverge) break;
    }
    if (!ok) continue;

    // Deduplicate: discard if another solution is within 1e-5 arcsec. Convergence is
    // on |F|, so a magnified image's position is only fixed to about |μ|·1e-7″;
    // a tighter test kept the same image twice. Real images are never this close.
    if (images.some(([ix, iy]) => (ix-x)**2+(iy-y)**2 < 1e-10)) continue;
    images.push([x, y]);
  }

  return images;
}

// ── Image number map ──────────────────────────────────────────────────────────
// An n×n grid of source positions over the view, at the reference z_s, each with
// its number of images. Crossing a caustic (a fold) changes the count by two, so
// n(β) = n₀ + 2·k(β), where k is how many caustic loops enclose β. k comes from the
// winding number about each closed loop of the caustics already computed for the
// overlay (|winding|, so a self-overlapping caustic counts twice where it overlaps).
// n₀ is not always 1: a point mass has a second image everywhere, from its
// singularity rather than a caustic. So it is anchored on the point-source solver
// at the four view corners, taking the value most of them agree on.
let _imageNumberCache = { key: '', counts: null };
// The grid points are (i·d, j·d) for i, j = −K…K, so one sits on the centre of the
// view; row 0 of the result is the top row (j = K).
function imageNumberCounts(d, K) {
  const zs  = effectiveCritZs();
  const key = [_sceneSig(), state.fov, zs, state.critGridN, state.fovBuffer, state.psGridN, d, K, state.H0, state.Omega_m].join('|');
  if (_imageNumberCache.key === key) return _imageNumberCache.counts;

  const res = viewCritCurves();   // the overlay's caustics
  // Closed loops only, each with its bounding box: a point outside the box has
  // winding 0 about that loop, which skips most of the grid.
  // Loops are chained along their critical curves (chainCurves), which stays reliable
  // near cusps. A caustic smaller than about a pixel (a point mass's Einstein-ring
  // caustic shrinks to a point) is left out.
  const tiny = state.fov / 1000;
  const loops = chainCurves(res.critSegments, res.causticSegments, res.step / 20)
    .filter(c => c.closed).map(c => c.caus)
    .map(p => ({ p, x0: Math.min(...p.map(q => q[0])), x1: Math.max(...p.map(q => q[0])),
                    y0: Math.min(...p.map(q => q[1])), y1: Math.max(...p.map(q => q[1])) }))
    .filter(l => l.x1 - l.x0 > tiny || l.y1 - l.y0 > tiny);
  const k = (x, y) => {
    let total = 0;
    for (const { p, x0: bx0, x1: bx1, y0: by0, y1: by1 } of loops) {
      if (x < bx0 || x > bx1 || y < by0 || y > by1) continue;
      let w = 0;
      for (let i = 0; i + 1 < p.length; i++) {
        const [x0, y0] = p[i], [x1, y1] = p[i + 1];
        const side = (x1 - x0) * (y - y0) - (x - x0) * (y1 - y0);
        if (y0 <= y) { if (y1 > y && side > 0) w++; }
        else if (y1 <= y && side < 0) w--;
      }
      total += Math.abs(w);
    }
    return total;
  };

  // Anchor n₀ outside every caustic loop, where it is unambiguous. Inside an SIE's
  // radial caustic (its cut) a source also has a faint central image from the
  // lens's tiny numerical core, which the solver finds or misses depending on where
  // its grid points fall, and a miss would shift every count by one. So solve at
  // four sources just beyond the loops' combined extent (the view corners if there
  // are no loops, as for a point mass), and take the value most of them give.
  let anchors;
  if (loops.length) {
    const x0 = Math.min(...loops.map(l => l.x0)), x1 = Math.max(...loops.map(l => l.x1));
    const y0 = Math.min(...loops.map(l => l.y0)), y1 = Math.max(...loops.map(l => l.y1));
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    const m  = 0.1 * Math.max(x1 - x0, y1 - y0, state.fov);
    anchors = [[x1 + m, cy], [x0 - m, cy], [cx, y1 + m], [cx, y0 - m]];
  } else {
    const c = 0.45 * state.fov;
    anchors = [[-c, -c], [c, -c], [-c, c], [c, c]];
  }
  // The solver's search window must hold the anchors' images, which lie up to about
  // one deflection beyond them: size it from the largest deflection on a ring at the
  // anchors' distance, with a margin.
  const t  = planesForZs(state.planes, state.dist, zs);
  const rA = Math.max(state.fov, ...anchors.map(([x, y]) => Math.hypot(x, y)));
  let aMax = 0;
  for (let i = 0; i < 64; i++) {
    const a = 2 * Math.PI * i / 64, x = rA * Math.cos(a), y = rA * Math.sin(a);
    const [bx, by] = traceRay(x, y, t.planes, t.dist, t.idx);
    aMax = Math.max(aMax, Math.hypot(x - bx, y - by));
  }
  const grid = imageSearchGrid(t.planes, t.dist, t.idx, rA + 1.2 * aMax);
  const votes = new Map();
  for (const [x, y] of anchors) {
    const n0 = solveImages(grid, x, y).length - 2 * k(x, y);
    votes.set(n0, (votes.get(n0) ?? 0) + 1);
  }
  const n0 = [...votes.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];

  const m = 2 * K + 1, counts = new Uint8Array(m * m);
  for (let r = 0; r < m; r++)
    for (let q = 0; q < m; q++)
      counts[r * m + q] = Math.max(0, Math.min(255, n0 + 2 * k((q - K) * d, (K - r) * d)));
  _imageNumberCache = { key, counts };
  return counts;
}

// Text colour per image count (index = count, the last entry for 7 or more), on the
// view's plain black (dark) or white (light) field. One image is grey, so single-
// image regions recede; each higher count has its own hue, checked with the dataviz
// palette tests: every pair of counts one or two apart (the pairs that border each
// other across a caustic) separates under normal and colour-blind vision, and every
// colour clears 4.5:1 against its background. Green is left out: the caustics are green.
const IMAGE_NUMBER_COLORS = {
  //       0          1          2 violet   3 orange   4 teal     5 blue     6 amber    7+ magenta
  light: ['#6b6a66', '#6b6a66', '#7c3aed', '#c2410c', '#0f766e', '#1d4ed8', '#a16207', '#be185d'],
  dark:  ['#8b8a84', '#8b8a84', '#a78bfa', '#fb923c', '#2dd4bf', '#60a5fa', '#facc15', '#f472b6'],
};

// Write the image-number grid onto the overlay (CSS-pixel coordinates): one count
// per grid point, coloured by IMAGE_NUMBER_COLORS, at the View tab's spacing and size.
function drawImageNumberGrid(Wl, Hl) {
  const d = state.imageNumberSpacing * state.fov / Math.min(Wl, Hl);    // spacing in arcsec
  const K = Math.floor((state.fov / 2) / d + 1e-9);                     // points within the view
  const counts = imageNumberCounts(d, K), m = 2 * K + 1;
  const ramp   = IMAGE_NUMBER_COLORS[document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'];
  overlayCtx.save();
  overlayCtx.font = `600 ${state.imageNumberSize}px system-ui, -apple-system, sans-serif`;
  overlayCtx.textAlign = 'center';
  overlayCtx.textBaseline = 'middle';
  for (let r = 0; r < m; r++) {
    for (let q = 0; q < m; q++) {
      const c = counts[r * m + q];
      overlayCtx.fillStyle = ramp[Math.min(c, ramp.length - 1)];
      overlayCtx.fillText(String(c), ((q - K) * d / state.fov + 0.5) * Wl, ((r - K) * d / state.fov + 0.5) * Hl);
    }
  }
  overlayCtx.restore();
}

// ── Config YAML ───────────────────────────────────────────────────────────────

function configToYaml() {
  let y = `fov: ${state.fov}\nzMax: ${state.zMax}\n`;
  y += `vizMode: ${state.vizMode}\n`;
  // Per-mode colour mapping: "scale param min max palette".
  for (const m of [0, 1, 2, 3, 5, 10]) {
    const v = vizScaleFor(m);
    y += `vizScale${m}: ${v.scale} ${v.param} ${v.min} ${v.max} ${v.palette ?? 0}\n`;
  }
  y += `showCritCurves: ${state.showCritCurves}\nshowCaustics: ${state.showCaustics}\n`;
  y += `curveTypes: ${state.curveTypes}\ncurveTypeShow: ${state.curveTypeShow}\nshowStretch: ${state.showStretch}\nshowShapes: ${state.showShapes}\n`;
  y += `showMarkers: ${state.showMarkers}\nshowLegend: ${state.showLegend}\nlegendBg: ${state.legendBg}\nshowColorbar: ${state.showColorbar}\n`;
  y += `showScaleBar: ${state.showScaleBar}\n`;
  y += `showRuler: ${state.showRuler}\n`;
  y += `critGridN: ${state.critGridN}\npsGridN: ${state.psGridN}\nfovBuffer: ${state.fovBuffer}\n`;
  y += `renderScale: ${state.renderScale}\n`;
  y += `critZs: ${state.critZs === null ? 'null' : state.critZs}\n`;
  y += `contourSpacing: ${state.contourSpacing}\n`;
  y += `imageNumberSpacing: ${state.imageNumberSpacing}\nimageNumberSize: ${state.imageNumberSize}\n`;
  y += `contourScale: ${state.contourScale === 1 ? 'asinh' : 'linear'}\n`;
  y += `H0: ${state.H0}\nOmega_m: ${state.Omega_m}\n`;
  y += `showTimeDelays: ${state.showTimeDelays}\n`;
  y += `lineArt: ${state.lineArt}\n`;
  y += `lineArtPalette: ${state.lineArtPalette}\n`;
  y += `lineArtColors: ${LINE_ART_ROLES.map(([r]) => state.lineArtColors[r]).join(' ')}\n`;
  y += `lineArtFill: ${state.lineArtFill}\n`;
  y += `lineArtFillAlpha: ${state.lineArtFillAlpha}\n`;
  y += `lineArtSmooth: ${state.lineArtSmooth}\n`;
  y += `annotAuto: ${state.annotAuto}\n`;
  y += `annotColor: ${state.annotColor}\n`;
  // Background framing, plus the image's file name when it came from the site's
  // own images (a user-uploaded picture is binary data with no address to save).
  if (state.bgSrc) y += `bgImage: ${state.bgSrc}\n`;
  y += `bgFit: ${state.bgFit}\n`;
  y += `bgZoom: ${+state.bgZoom.toFixed(4)}\n`;
  y += `bgOffX: ${+state.bgOffX.toFixed(4)}\n`;
  y += `bgOffY: ${+state.bgOffY.toFixed(4)}\n`;
  y += `bgBright: ${+state.bgBright.toFixed(4)}\n`;
  y += `bgEdgeBlend: ${+state.bgEdgeBlend.toFixed(4)}\n`;
  y += `bgColor: ${state.bgColor}\n`;
  y += `bgSkyLock: ${state.bgSkyLock}\n`;
  y += `bgHidden: ${state.bgHidden}\n`;
  // The observation: likewise named only when it is one of the site's own images.
  if (state.obsSrc) y += `obsImage: ${state.obsSrc}\n`;
  y += `obsPixel: ${+state.obsPixel.toPrecision(6)}\n`;
  y += `obsOffX: ${+state.obsOffX.toFixed(5)}\n`;
  y += `obsOffY: ${+state.obsOffY.toFixed(5)}\n`;
  y += `obsBright: ${+state.obsBright.toFixed(4)}\n`;
  y += `obsEdge: ${+state.obsEdge.toFixed(4)}\n`;
  y += `obsShown: ${state.obsShown}\n`;
  y += `instrument: ${state.instrument}\n`;
  y += `instrPixel: ${+state.instrPixel.toFixed(5)}\n`;
  y += `instrPsfFwhm: ${+state.instrPsfFwhm.toFixed(5)}\n`;
  y += `instrPsf: ${state.instrPsf}\n`;
  y += `instrHidden: ${state.instrHidden}\n`;
  y += `fermatUseSourcePos: ${state.fermatUseSourcePos}\n`;
  if (state.lastFermatSource) {
    const fsp = state.planes.find(p => p.id === state.lastFermatSource.planeId);
    if (fsp) {
      y += `fermatBetaX: ${+state.lastFermatSource.cx.toFixed(6)}\n`;
      y += `fermatBetaY: ${+state.lastFermatSource.cy.toFixed(6)}\n`;
      y += `fermatSrcPlaneZ: ${fsp.z.toFixed(4)}\n`;
    }
  }
  y += _paneLayoutYaml();
  y += `planes:\n`;
  for (const plane of state.planes) {
    y += `  - z: ${plane.z.toFixed(3)}\n    objects:\n`;
    for (const obj of plane.objects) {
      y += `      - type: ${obj.type}\n`;
      y += `        model: ${obj.model}\n`;
      y += `        cx: ${+obj.cx.toFixed(5)}\n`;
      y += `        cy: ${+obj.cy.toFixed(5)}\n`;
      y += `        hidden: ${obj.hidden}\n`;
      y += `        showShape: ${obj.showShape === true}\n`;
      if (obj.hybridId) y += `        hybridId: '${obj.hybridId}'\n`;
      // Pasted pixels are never written into a config, but a picture that came
      // from the site's own preset directory can be named so it loads again.
      if (obj.imageSrc) y += `        image: '${obj.imageSrc}'\n`;
      y += `        params:\n`;
      for (const [k, v] of Object.entries(obj.params)) {
        if (typeof v === 'string')       y += `          ${k}: '${v.replace(/'/g, "''")}'\n`;
        else if (typeof v === 'number')  y += `          ${k}: ${+v.toFixed(6)}\n`;
        else if (typeof v === 'boolean') y += `          ${k}: ${v}\n`;
      }
    }
  }
  // The observation's masks (each an ellipse on the observed picture).
  if (state.obs.objects.length) {
    y += `masks:\n`;
    for (const m of state.obs.objects) {
      y += `  - cx: ${+m.cx.toFixed(5)}\n    cy: ${+m.cy.toFixed(5)}\n`;
      y += `    r: ${+(m.params.r ?? 0.3).toFixed(5)}\n    q: ${+(m.params.q ?? 1).toFixed(5)}\n    phi: ${+(m.params.phi ?? 0).toFixed(5)}\n`;
      y += `    hidden: ${m.hidden === true}\n`;
    }
  }
  return y;
}

function parseYamlConfig(yaml) {
  const lines = yaml.split('\n');
  const cfg = { planes: [], masks: [] };
  let plane = null, obj = null, inParams = false, block = null, mask = null;

  function parseVal(s) {
    s = s.trim();
    if (s === 'true')  return true;
    if (s === 'false') return false;
    if (s === 'null')  return null;
    if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"')))
      return s.slice(1,-1).replace(/''/g, "'");
    const n = Number(s);
    return (s !== '' && !isNaN(n)) ? n : s;
  }

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = line.match(/^ */)[0].length;
    const trimmed = line.trim();

    if (indent === 0) {
      const [k, ...rest] = trimmed.split(':');
      const val = rest.join(':').trim();
      if (val !== '') cfg[k.trim()] = parseVal(val);
      // blank value (e.g. 'planes:') means a block key: leave existing array intact
      block = val === '' ? k.trim() : null;
    } else if (block === 'masks') {
      // masks:  - cx: …  (first key on the dash line), then the rest at indent 4
      const item = indent === 2 && trimmed.startsWith('- ');
      if (item) { mask = {}; cfg.masks.push(mask); }
      const kv = item ? trimmed.slice(2) : trimmed;
      const colon = kv.indexOf(':');
      if (mask && colon >= 0) mask[kv.slice(0, colon).trim()] = parseVal(kv.slice(colon + 1));
    } else if (indent === 2 && trimmed.startsWith('- z:')) {
      plane = { z: parseVal(trimmed.slice(4)), objects: [] };
      cfg.planes.push(plane); obj = null; inParams = false;
    } else if (indent === 6 && trimmed.startsWith('- type:')) {
      obj = { type: trimmed.slice(7).trim(), params: {}, showShape: false };
      plane?.objects.push(obj); inParams = false;
    } else if (indent === 8 && obj) {
      const colon = trimmed.indexOf(':');
      if (colon < 0) continue;
      const k = trimmed.slice(0, colon).trim();
      const v = trimmed.slice(colon + 1).trim();
      if (k === 'params') { inParams = true; }
      else { if (v !== '') obj[k] = parseVal(v); inParams = false; }
    } else if (indent === 10 && inParams && obj) {
      const colon = trimmed.indexOf(':');
      if (colon >= 0) obj.params[trimmed.slice(0,colon).trim()] = parseVal(trimmed.slice(colon+1));
    }
  }
  return cfg;
}

function saveConfig() {
  downloadBlob(new Blob([configToYaml()], { type: 'text/yaml' }), 'caustica-config.yaml');
}

// Example scenes shipped with the site. GitHub Pages can't list a directory, so
// the manifest is explicit; files live in /images/caustica-presets/.
const PRESET_BASE = '/images/caustica-presets/';

// A config may name a background image to load with the scene (the presets use
// this; a picture the user uploads has no URL to save). Those images live in the
// preset directory alongside the scenes that reference them, and only a bare file
// name is accepted: resolving against one fixed directory keeps a loaded config
// from making the browser fetch an arbitrary address, and keeps the texture
// same-origin, which matters because a cross-origin image taints the canvas and
// WebGL then refuses to upload it.
const BG_IMAGE_BASE = PRESET_BASE;
const BG_IMAGE_RE   = /^[A-Za-z0-9_.-]+\.(png|jpe?g|webp|gif|avif)$/i;
const isPresetBgName = n => typeof n === 'string' && BG_IMAGE_RE.test(n) && !n.includes('..');
const PRESETS = [
  { file: 'uniform_source.yaml', name: 'Uniform Source' },
  { file: 'point_source.yaml',  name: 'Point Source' },
  { file: 'fermat-demo.yaml',   name: 'Fermat surface' },
  { file: 'parity.yaml',        name: 'Parity' },
  { file: 'zigzag.yaml',        name: 'ZigZag Lens' },
  { file: 'butterfly_caustic.yaml', name: 'Butterfly Caustic' },
  { file: 'group.yaml',         name: 'Galaxy group' },
  { file: 'image_recreation.yaml', name: 'Image recreation' },
  { file: 'delensing.yaml',     name: 'Delensing' },
  { file: 'henrys_arc.yaml',    name: "Henry's arc" },
  { file: 'realistic.yaml',     name: 'Realistic' },
  { file: 'line_art.yaml',      name: 'Line art' },
];

// Name of the preset last loaded from the dropdown, so the box keeps showing it.
let _selectedPreset = '';

// YAML snapshot of the initial scene, captured at startup. The "Presets…" entry
// reloads this so the page default is itself a selectable preset.
let _defaultConfigYaml = '';

// Reload the page-default scene (shown as the "Presets…" entry) via the normal
// config path, so it fully resets view state, planes, and history like any preset.
function loadDefaultScene() {
  _selectedPreset = '';
  if (_defaultConfigYaml) loadConfigFromYaml(_defaultConfigYaml);
  else updatePresetSelect();
}

// Fetch a preset YAML by filename and load it through the normal config path.
// A failure is retried once with the HTTP caches bypassed (cache:'reload' skips the
// browser cache; the throwaway query param skips the CDN cache): a response cached
// mid-deploy (e.g. a 404) otherwise keeps a preset broken on that device until the
// cache entry expires, even though the file on the server is fine.
function loadPreset(file) {
  if (!PRESETS.some(p => p.file === file)) return; // only load known files
  const get = bust => fetch(PRESET_BASE + file + (bust ? `?r=${Date.now()}` : ''),
                            bust ? { cache: 'reload' } : {})
    .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.text(); });
  get(false)
    .catch(() => get(true))
    .then(yaml => { _selectedPreset = file; loadConfigFromYaml(yaml); updatePresetSelect(); })
    .catch(err => {
      alert(`Failed to load preset ${PRESET_BASE + file}: ${err.message}. ` +
            'Check your connection and try again.');
      console.error(err); renderSidebar();
    });
}

function loadConfigFromYaml(yaml) {
  try {
    const cfg = parseYamlConfig(yaml);
    // Any scalar setting absent from the file falls back to its default, so older
    // configs (and hand-written partial ones) load to a well-defined visual state.
    state.fov  = (isFinite(cfg.fov)  && cfg.fov  > 0) ? cfg.fov  : CONFIG_DEFAULTS.fov;
    state.zMax = (isFinite(cfg.zMax) && cfg.zMax > 0) ? cfg.zMax : CONFIG_DEFAULTS.zMax;
    // Clear pasted textures before replacing planes
    for (const p of state.planes)
      p.objects.filter(o => o.model === 'pastedimage').forEach(o => renderer?.clearPastedTexture(o.id));
    const VALID_TYPES  = new Set(['lens', 'source', 'mask']);
    const VALID_MODELS = new Set(['pointmass','sie','nie','epl','shear','convergence','deflection','gaussian','exponential','point','pointsource','pastedimage']);
    const COLOR_RE     = /^#[0-9a-fA-F]{6}$/;
    state.planes = (cfg.planes || []).map(p => ({
      id: uid(), z: isFinite(p.z) ? +p.z : 0,
      objects: (p.objects || []).map(o => {
        const type  = VALID_TYPES.has(o.type)   ? o.type  : 'lens';
        // A mask has a single model of its own, and no other type may claim it.
        const model = type === 'mask'           ? 'mask'
                    : VALID_MODELS.has(o.model) ? o.model : (type === 'lens' ? 'sie' : 'gaussian');
        // Sanitize params: numbers only except color (must be #rrggbb)
        const rawParams = o.params ?? {};
        const params = {};
        for (const [k, v] of Object.entries(rawParams)) {
          if (k === 'color') params[k] = COLOR_RE.test(v) ? v : '#ffffff';
          else if (typeof v === 'number' && isFinite(v)) params[k] = v;
          else if (typeof v === 'boolean') params[k] = v;
        }
        // Legacy configs stored the point-mass strength as thetaE; it is a
        // deflection scale, not an Einstein radius, so it is now called b.
        if (model === 'pointmass' && params.thetaE !== undefined) {
          if (params.b === undefined) params.b = params.thetaE;
          delete params.thetaE;
        }
        return {
          id: uid(), type, model,
          cx:       isFinite(o.cx) ? Math.max(-50, Math.min(50, +o.cx)) : 0,
          cy:       isFinite(o.cy) ? Math.max(-50, Math.min(50, +o.cy)) : 0,
          hidden:   o.hidden === true,
          showShape: o.showShape === true,
          ...(typeof o.hybridId === 'string' && /^[a-z0-9-]+$/.test(o.hybridId) ? { hybridId: o.hybridId } : {}),
          // Same one-directory allowlist as bgImage: a config can only name an
          // image the site itself ships, never an arbitrary address.
          ...(model === 'pastedimage' && isPresetBgName(o.image) ? { imageSrc: o.image } : {}),
          params: Object.keys(params).length ? params : defaultParams(model),
        };
      })
    }));
    state.planes.sort((a, b) => a.z - b.z);
    // Masks belong to the observation. Older configs kept them on planes, as mask
    // objects; those move over too, keeping their place on the sky.
    const _maskOf = m => {
      const num = (v, lo, hi, d) => _clampNum(v, lo, hi, d);
      return { id: uid(), type: 'mask', model: 'mask', showShape: false, hidden: m.hidden === true,
               cx: num(m.cx, -50, 50, 0), cy: num(m.cy, -50, 50, 0),
               params: { r: num(m.r, 0.01, 20, 0.3), q: num(m.q, 0.05, 1, 1), phi: num(m.phi, -10, 10, 0) } };
    };
    state.obs.objects = (cfg.masks || []).map(_maskOf);
    for (const _pl of state.planes) {
      for (const _o of _pl.objects.filter(o => o.type === 'mask'))
        state.obs.objects.push(_maskOf({ cx: _o.cx, cy: _o.cy, hidden: _o.hidden, ..._o.params }));
      _pl.objects = _pl.objects.filter(o => o.type !== 'mask');
    }
    // Freeze pasted-image angular size for legacy configs that predate angSize, so
    // they too stay fixed under FOV zoom (state.fov was set from cfg above).
    for (const _pl of state.planes)
      for (const _o of _pl.objects)
        if (_o.model === 'pastedimage' && !(_o.params.angSize > 0)) _o.params.angSize = state.fov;
    // Fetch the textures for any pasted image the config named (the Realistic
    // preset does). One generation per config load, so images still in flight when
    // the next scene arrives are dropped rather than landing on the wrong objects.
    const _imgGen = ++_pastedLoadGen;
    for (const _pl of state.planes)
      for (const _o of _pl.objects)
        if (_o.imageSrc) _loadPastedFromSite(_o, _imgGen);
    // Prefer a pure (non-hybrid) source as the initial selection. A hybrid lens is a
    // poor default focus, and selecting it would hijack the Fermat β_s through its
    // partner source (see _doRedraw). Fall back to the first object when none exists.
    let _selPlane = state.planes[0] ?? null;
    let _selObj   = _selPlane?.objects[0] ?? null;
    for (const _pl of state.planes) {
      const _src = _pl.objects.find(o => o.type === 'source' && !o.hybridId);
      if (_src) { _selPlane = _pl; _selObj = _src; break; }
    }
    state.selectedPlaneId = _selPlane?.id ?? null;
    state.selectedObjId   = _selObj?.id ?? null;
    state.vizMode = (typeof cfg.vizMode === 'number') ? cfg.vizMode : CONFIG_DEFAULTS.vizMode;
    // Per-mode colour mapping: "scale param min max" strings.
    state.vizScale = _cloneVizScaleDefaults();
    for (const m of [0, 1, 2, 3, 5, 10]) {
      const raw = cfg[`vizScale${m}`];
      if (typeof raw === 'string') {
        const [scale, param, min, max, palette] = raw.trim().split(/\s+/).map(Number);
        if ([scale, param, min, max].every(isFinite))
          state.vizScale[m] = { scale, param, min, max, palette: isFinite(palette) ? palette : 0 };
      }
    }
    // Back-compat: old configs stored a single surface-brightness tone map.
    if (cfg.toneMap !== undefined && cfg.vizScale0 === undefined) {
      const s0 = state.vizScale[0];
      if (typeof cfg.toneMap === 'number') s0.scale = cfg.toneMap;
      if (isFinite(cfg.toneMapPower) && cfg.toneMap === 2) s0.param = cfg.toneMapPower;
      if (isFinite(cfg.toneMapAsinh) && cfg.toneMap === 3) s0.param = cfg.toneMapAsinh;
    }
    // Boolean overlays: present → use the value, absent → default.
    const _bool = (v, d) => (typeof v === 'boolean') ? v : d;
    state.showCritCurves = _bool(cfg.showCritCurves, CONFIG_DEFAULTS.showCritCurves);
    state.showCaustics   = _bool(cfg.showCaustics,   CONFIG_DEFAULTS.showCaustics);
    state.curveTypes     = _bool(cfg.curveTypes,     CONFIG_DEFAULTS.curveTypes);
    state.curveTypeShow  = CURVE_TYPE_SHOWS.includes(cfg.curveTypeShow) ? cfg.curveTypeShow : CONFIG_DEFAULTS.curveTypeShow;
    state.showStretch    = _bool(cfg.showStretch,    CONFIG_DEFAULTS.showStretch);
    state.showShapes     = _bool(cfg.showShapes,     CONFIG_DEFAULTS.showShapes);
    state.showMarkers    = _bool(cfg.showMarkers,    CONFIG_DEFAULTS.showMarkers);
    state.showLegend     = _bool(cfg.showLegend,     CONFIG_DEFAULTS.showLegend);
    state.legendBg       = _bool(cfg.legendBg,       CONFIG_DEFAULTS.legendBg);
    state.showColorbar   = _bool(cfg.showColorbar,   CONFIG_DEFAULTS.showColorbar);
    state.showScaleBar    = _bool(cfg.showScaleBar,    CONFIG_DEFAULTS.showScaleBar);
    state.showRuler      = _bool(cfg.showRuler, CONFIG_DEFAULTS.showRuler);
    state.fermatUseSourcePos = _bool(cfg.fermatUseSourcePos, CONFIG_DEFAULTS.fermatUseSourcePos);
    // Numeric settings, validated against their allowed choices where applicable.
    state.critGridN     = [256, 512, 1024, 2048].includes(cfg.critGridN) ? cfg.critGridN : CONFIG_DEFAULTS.critGridN;
    state.fovBuffer     = _clampNum(cfg.fovBuffer, 0, FOV_BUFFER_MAX, CONFIG_DEFAULTS.fovBuffer);
    state.renderScale   = ['auto', '1x', 'native'].includes(cfg.renderScale) ? cfg.renderScale : CONFIG_DEFAULTS.renderScale;
    if (PS_GRID_OPTIONS.includes(cfg.psGridN)) {
      state.psGridN = cfg.psGridN;
    } else if (isFinite(cfg.psGridStep) && cfg.psGridStep > 0) {
      // Legacy configs stored an absolute grid spacing (arcsec). Map to a point count.
      const s = cfg.psGridStep;
      state.psGridN = s >= 0.075 ? 150 : s >= 0.015 ? 300 : s >= 0.0075 ? 600 : 1200;
    } else {
      state.psGridN = CONFIG_DEFAULTS.psGridN;
    }
    state.critZs        = (isFinite(cfg.critZs) && cfg.critZs > 0) ? cfg.critZs : CONFIG_DEFAULTS.critZs;
    state.contourSpacing = isFinite(cfg.contourSpacing) ? Math.max(0.05, cfg.contourSpacing) : CONFIG_DEFAULTS.contourSpacing;
    state.imageNumberSpacing = _clampNum(cfg.imageNumberSpacing, IMAGE_NUMBER_SPACING[0], IMAGE_NUMBER_SPACING[1], CONFIG_DEFAULTS.imageNumberSpacing);
    state.imageNumberSize    = _clampNum(cfg.imageNumberSize,    IMAGE_NUMBER_SIZE[0],    IMAGE_NUMBER_SIZE[1],    CONFIG_DEFAULTS.imageNumberSize);
    state.contourScale = (cfg.contourScale === 'asinh' || cfg.contourScale === 1) ? 1 : 0;
    // Cosmology (flat ΛCDM): apply before invalidateDistances() below so the distance
    // matrix is built with the loaded values.
    state.H0      = (isFinite(cfg.H0) && cfg.H0 > 0) ? cfg.H0 : CONFIG_DEFAULTS.H0;
    state.Omega_m = (isFinite(cfg.Omega_m) && cfg.Omega_m >= 0 && cfg.Omega_m <= 1) ? cfg.Omega_m : CONFIG_DEFAULTS.Omega_m;
    setCosmology({ H0: state.H0, Omega_m: state.Omega_m });
    state.showTimeDelays = _bool(cfg.showTimeDelays, CONFIG_DEFAULTS.showTimeDelays);
    state.lineArt        = _bool(cfg.lineArt,        CONFIG_DEFAULTS.lineArt);
    state.lineArtPalette = LINE_ART_PALETTES[cfg.lineArtPalette] ? cfg.lineArtPalette : CONFIG_DEFAULTS.lineArtPalette;
    // Per-role color overrides: seed from the chosen palette, then apply any saved
    // custom colors (space-separated hex in LINE_ART_ROLES order; bad/missing → palette).
    state.lineArtColors  = paletteColors(state.lineArtPalette);
    if (typeof cfg.lineArtColors === 'string') {
      const cols = cfg.lineArtColors.trim().split(/\s+/);
      LINE_ART_ROLES.forEach(([role], i) => { if (COLOR_RE.test(cols[i])) state.lineArtColors[role] = cols[i]; });
    }
    state.lineArtFill    = _bool(cfg.lineArtFill,    CONFIG_DEFAULTS.lineArtFill);
    state.lineArtFillAlpha = _clampNum(cfg.lineArtFillAlpha, 0, 1, CONFIG_DEFAULTS.lineArtFillAlpha);
    state.lineArtSmooth  = _bool(cfg.lineArtSmooth,  CONFIG_DEFAULTS.lineArtSmooth);
    state.annotAuto      = _bool(cfg.annotAuto,      CONFIG_DEFAULTS.annotAuto);
    state.annotColor     = COLOR_RE.test(cfg.annotColor) ? cfg.annotColor : CONFIG_DEFAULTS.annotColor;
    // Configs from before the observation existed delensed the background picture:
    // one with a pixel scale was really an observation, so read it as one.
    if (cfg.obsImage === undefined && cfg.bgPixel > 0) {
      Object.assign(cfg, { obsImage: cfg.bgImage, obsPixel: cfg.bgPixel, obsOffX: cfg.bgSkyOffX, obsOffY: cfg.bgSkyOffY,
                           obsShown: cfg.bgHidden !== true, obsBright: cfg.bgBright, obsEdge: cfg.bgEdgeBlend });
      delete cfg.bgImage;
    }
    // Background image. A config may name one of the site's own images (the presets
    // do); anything else is rejected by isPresetBgName. With no name given, an image
    // that itself came from a config is dropped, while a picture the user uploaded
    // by hand is left alone — so loading a preset never silently discards their
    // upload, and never leaves the previous preset's image behind either.
    if (isPresetBgName(cfg.bgImage)) {
      if (cfg.bgImage !== state.bgSrc) _loadBackgroundFromSite(cfg.bgImage);
    } else if (state.bgSrc) {
      clearBackgroundImage();
    }
    // Background framing.
    state.bgFit     = BG_FITS.includes(cfg.bgFit) ? cfg.bgFit : CONFIG_DEFAULTS.bgFit;
    state.bgZoom    = _clampNum(cfg.bgZoom,   BG_ZOOM_MIN, BG_ZOOM_MAX, CONFIG_DEFAULTS.bgZoom);
    state.bgOffX    = _clampNum(cfg.bgOffX,  -BG_OFF_MAX, BG_OFF_MAX, CONFIG_DEFAULTS.bgOffX);
    state.bgOffY    = _clampNum(cfg.bgOffY,  -BG_OFF_MAX, BG_OFF_MAX, CONFIG_DEFAULTS.bgOffY);
    state.bgBright  = _clampNum(cfg.bgBright,  0, BG_BRIGHT_MAX, CONFIG_DEFAULTS.bgBright);
    state.bgEdgeBlend = _clampNum(cfg.bgEdgeBlend, 0, 1, CONFIG_DEFAULTS.bgEdgeBlend);
    state.bgColor   = COLOR_RE.test(cfg.bgColor) ? cfg.bgColor : CONFIG_DEFAULTS.bgColor;
    state.bgSkyLock = _bool(cfg.bgSkyLock, CONFIG_DEFAULTS.bgSkyLock);
    state.bgHidden  = _bool(cfg.bgHidden,  CONFIG_DEFAULTS.bgHidden);
    // The observation, with the same rule for its picture as the background's.
    if (isPresetBgName(cfg.obsImage)) {
      if (cfg.obsImage !== state.obsSrc) _loadObservationFromSite(cfg.obsImage);
    } else if (state.obsSrc) {
      clearObservation();
    }
    state.obsPixel  = cfg.obsPixel > 0 ? _clampNum(cfg.obsPixel, OBS_PIXEL_MIN, OBS_PIXEL_MAX, 0) : 0;
    state.obsOffX   = _clampNum(cfg.obsOffX, -OBS_OFF_MAX, OBS_OFF_MAX, CONFIG_DEFAULTS.obsOffX);
    state.obsOffY   = _clampNum(cfg.obsOffY, -OBS_OFF_MAX, OBS_OFF_MAX, CONFIG_DEFAULTS.obsOffY);
    state.obsBright = _clampNum(cfg.obsBright, 0, BG_BRIGHT_MAX, CONFIG_DEFAULTS.obsBright);
    state.obsEdge   = _clampNum(cfg.obsEdge, 0, 1, CONFIG_DEFAULTS.obsEdge);
    state.obsShown  = _bool(cfg.obsShown, CONFIG_DEFAULTS.obsShown);
    // A picture with no scale (a hand upload kept across the load) gets one.
    if (state.obsCanvas && !(state.obsPixel > 0)) seedObsPixel();
    // Detector model.
    state.instrument   = INSTRUMENTS[cfg.instrument] ? cfg.instrument : CONFIG_DEFAULTS.instrument;
    state.instrPixel   = _clampNum(cfg.instrPixel,   1e-4, INSTR_PIXEL_MAX, CONFIG_DEFAULTS.instrPixel);
    state.instrPsfFwhm = _clampNum(cfg.instrPsfFwhm,     0, INSTR_FWHM_MAX,  CONFIG_DEFAULTS.instrPsfFwhm);
    state.instrPsf     = _bool(cfg.instrPsf,    CONFIG_DEFAULTS.instrPsf);
    state.instrHidden  = _bool(cfg.instrHidden, CONFIG_DEFAULTS.instrHidden);
    if (isFinite(cfg.fermatBetaX) && isFinite(cfg.fermatBetaY) && isFinite(cfg.fermatSrcPlaneZ)) {
      const fsp = state.planes.find(p => Math.abs(p.z - cfg.fermatSrcPlaneZ) < 1e-4);
      state.lastFermatSource = fsp ? { cx: cfg.fermatBetaX, cy: cfg.fermatBetaY, planeId: fsp.id } : null;
    } else {
      state.lastFermatSource = null;
    }
    _applyPaneLayout(cfg);   // last: each pane starts from the settings above
    // A phone shows one view: say where the other one went.
    const _otherMode = _panes[1 - _focusPane] && _paneMode(1 - _focusPane);
    if (!_splitAllowed() && _otherMode != null)
      showToast(`This scene has two views. Use the view menu to switch to ${_VIZ_NAMES[_otherMode]}.`, 5000);
    _obsCardOpen = cfg.obsCard === true;   // hidden unless the config shows it
    const _vizSel = document.getElementById('sl-viz-mode');
    if (_vizSel) _vizSel.value = state.vizMode;
    glCanvas?.classList.toggle('sl-viz-active', !isLightView(state.vizMode));
    invalidateDistances();
    state.rulerActive = false; state.rulers = []; state.rulerDraft = null;  // measurements are not part of a config
    resetHistory();  // a freshly loaded scene is a new document; don't undo into the previous one
    renderTabs(); renderPlaneCard(); renderSidebar(); _updateColorbar(); updateRulerUI(); updateCanvasTools();
    setFov(state.fov);                      // sync the zoom readout + View input
    applyRenderScale(state.renderScale);    // push DPR mode into the renderer
    updatePresetSelect();
    redraw();
  } catch (err) {
    alert('Failed to load config: ' + err.message);
    console.error(err);
  }
}

function defaultParams(model) {
  if (model === 'pointmass')   return { b: 1.0 };
  if (model === 'sie')         return { b: 1.0, q: 0.75, phi: 0 };
  if (model === 'nie')         return { b: 1.0, q: 0.75, phi: 0, rc: 0.2 };
  if (model === 'epl')         return { b: 1.0, q: 0.75, phi: 0, gamma: 2.0 };
  if (model === 'shear')       return { gamma: 0.05, phi: 0 };
  if (model === 'convergence') return { kappa: 0.05 };
  if (model === 'deflection')  return { alpha: 0.1, phi: 0 };
  if (model === 'gaussian')    return { sigma: 0.06, q: 1.0,  phi: 0, amplitude: 1.0,  color: '#ffffff' };
  if (model === 'exponential') return { sigma: 0.05, q: 0.40, phi: 0, amplitude: 2.20, color: '#ffffff' };
  if (model === 'point')       return { sigma: 0.08, q: 1.0, phi: 0, amplitude: 1.0, color: '#ffffff' };
  if (model === 'pointsource') return { sigma: 0.05, amplitude: 1.0, color: '#ffffff' };
  // stretch: false keeps a photograph's supplied tones (the brightness stretch is
  // meant for the analytic sources' faint light and washes a picture out).
  if (model === 'pastedimage') return { sigma: 1.0, amplitude: 1.0, contrast: 1.0, saturation: 1.0, angSize: 0, edgeBlend: 0, stretch: false };
  // Mask (delensed view): r is the semi-major axis, as for the analytic sources.
  if (model === 'mask')        return { r: 0.3, q: 1.0, phi: 0 };
  return {};
}

// Switch an object to another model, carrying over the parameters both models have
// with the same meaning: the axis ratio q and position angle φ, the deflection
// scale b (point mass, SIE, NIE and EPL all use it for the Einstein-radius scale),
// and a source's colour. A model without one of them (a point mass has no q or φ)
// leaves the last value in obj.carried, so switching back restores it. The rest
// start at the new model's defaults, and the position is the object's own.
const CARRY_PARAMS = ['q', 'phi', 'b', 'color'];
function switchModel(obj, model) {
  const fresh = defaultParams(model);
  const known = { ...obj.carried, ...obj.params };
  for (const k of CARRY_PARAMS)
    if (k in fresh && typeof known[k] === typeof fresh[k]) fresh[k] = known[k];
  obj.carried = Object.fromEntries(CARRY_PARAMS.filter(k => k in known).map(k => [k, known[k]]));
  obj.model  = model;
  obj.params = fresh;
}

function makeObject(type, model, cx = 0, cy = 0) {
  return { id: uid(), type, model, cx, cy, params: defaultParams(model), showShape: false, hidden: false };
}

function eyeIcon(hidden) {
  return hidden
    ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:block">
        <path d="M17.94 17.94A10 10 0 0112 20c-7 0-11-8-11-8a18 18 0 015.06-5.94M9.9 4.24A9 9 0 0112 4c7 0 11 8 11 8a18 18 0 01-2.16 3.19m-6.72-1.07a3 3 0 11-4.24-4.24"/>
        <line x1="1" y1="1" x2="23" y2="23"/>
       </svg>`
    : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:block">
        <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
        <circle cx="12" cy="12" r="3"/>
       </svg>`;
}

function trashIcon() {
  return `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:block">
        <polyline points="3 6 5 6 21 6"/>
        <path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/>
       </svg>`;
}

// Per-part show/hide + delete controls for one half of a hybrid object.
// kind: 'lens' | 'src'. Rendered inside the section header, so their click
// handlers must stopPropagation to avoid toggling the section's expansion.
function hybridPartControls(part, kind) {
  const label = kind === 'lens' ? 'lens' : 'source';
  return `<button type="button" class="sl-hybrid-part-btn${part.hidden ? ' sl-obj-hidden' : ''}" id="sl-part-vis-${kind}" title="${part.hidden ? 'Show' : 'Hide'} ${label}">${eyeIcon(part.hidden)}</button>
    <button type="button" class="sl-hybrid-part-btn sl-hybrid-part-del" id="sl-part-del-${kind}" title="Delete ${label} (keeps the other)">${trashIcon()}</button>`;
}

// Brief transient message centered over the image stage; auto-dismisses. Reuses a
// single element so rapid calls just refresh the text and restart the timer.
let _toastTimer = null;
function showToast(msg, ms = 2200) {
  let el = document.getElementById('sl-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'sl-toast';
    el.className = 'sl-toast';
    (document.querySelector('.sl-stage') || document.body).appendChild(el);
  }
  el.textContent = msg;
  el.classList.add('sl-toast-show');
  if (_toastTimer) clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => el.classList.remove('sl-toast-show'), ms);
}

function addPlane(z) {
  // Hard cap: the shader renders at most MAX_PLANES, so refuse to create beyond it
  // rather than silently dropping the excess from the image (see showToast feedback
  // in the interactive callers). Returns null when the scene is already full.
  if (state.planes.length >= MAX_PLANES) return null;
  const plane = { id: uid(), z, objects: [] };
  state.planes.push(plane);
  state.planes.sort((a, b) => a.z - b.z);
  invalidateDistances();
  return plane;
}

function removePlane(id) {
  const i = state.planes.findIndex(p => p.id === id);
  state.planes = state.planes.filter(p => p.id !== id);
  // The selection moves to a neighbour (the next plane out, else the one before),
  // so the drawer keeps a selected card and the placement tools a target plane.
  if (state.selectedPlaneId === id) {
    state.selectedPlaneId = (state.planes[i] ?? state.planes[i - 1])?.id ?? null;
    state.selectedObjId = null;
    state.multiSel = new Set();
  }
  invalidateDistances();
}

function invalidateDistances() { state.dist = precomputeDistances(state.planes); }

// ── Time-delay eligibility ──────────────────────────────────────────────────
// Relative image time delays are annotated whenever there is at least one lens plane.
// They are computed from the full multiplane arrival-time surface (_computeFullFermat),
// so they are correct for one OR several lens planes: the physical delay is
// Δt = Δφ_raw/c and the normalisation constant K cancels (see _fermatDtDist). For a
// single lens plane K equals the time-delay distance D_Δt = (1+z_L)D_L D_S/D_LS exactly.
// Counts distinct lens REDSHIFTS so lenses stacked on separate UI planes at the same z
// count once; this drives display copy but availability only needs one lens plane.
function lensPlaneCount() {
  const zs = new Set();
  for (const p of state.planes)
    if (p.objects.some(o => !o.hidden && o.type === 'lens')) zs.add(Math.round(p.z / 1e-4));
  return zs.size;
}
// Time delays annotate point-source images, so they need a visible point source
// on a plane behind at least one visible lens.
function timeDelaysAvailable() {
  const lensZ = firstLensPlaneZ();
  if (lensZ === null) return false;
  return state.planes.some(p => p.z > lensZ &&
    p.objects.some(o => !o.hidden && o.type === 'source' && o.model === 'pointsource'));
}
// Redshift of the first (lowest-z) plane holding a visible lens; null if none. state.planes
// is kept sorted by z, so find() returns the nearest lens plane to the observer.
function firstLensPlaneZ() {
  const p = state.planes.find(pl => pl.objects.some(o => !o.hidden && o.type === 'lens'));
  return p ? p.z : null;
}

// ── Undo / redo (scene edits only: planes, objects, params — not view settings) ──
// Memento approach: snapshot the scene before a change, restore it on undo. The
// snapshot reuses the deep-clone shape from copySelectedObject; pasted-image
// canvases are kept by reference so images survive undo/redo. View settings (FOV,
// viz mode, colour mapping, overlays) are deliberately excluded.
const _history = { undo: [], redo: [], MAX: 80, pending: null, pendingSig: null };

function _sceneSnapshot() {
  return {
    planes: state.planes.map(p => ({
      id: p.id, z: p.z,
      objects: p.objects.map(o => ({ ...o, params: { ...o.params } })),
    })),
    obs:        state.obs.objects.map(o => ({ ...o, params: { ...o.params } })),
    selPlaneId: state.selectedPlaneId,
    selObjId:   state.selectedObjId,
  };
}
// Signature of just the undoable content (structure, positions, params) — excludes
// view settings, selection and ids — used to decide whether anything really changed.
function _sceneSig() {
  return JSON.stringify([state.planes.map(p =>
    [p.z, p.objects.map(o => [o.type, o.model, o.cx, o.cy, o.hidden, o.showShape, o.hybridId ?? '', o.params])]),
    state.obs.objects.map(o => [o.cx, o.cy, o.hidden, o.params])]);
}
function _pushUndo(snap) {
  _history.undo.push(snap);
  if (_history.undo.length > _history.MAX) _history.undo.shift();
  _history.redo.length = 0;
  updateUndoRedoButtons();
}
// Discrete edit: call immediately BEFORE mutating (keyboard / paste / async paths).
// Clears any open gesture snapshot so it can't later record a stale baseline.
function record() {
  _history.pending = null; _history.pendingSig = null;
  _pushUndo(_sceneSnapshot());
}
// Gesture: snapshot at the start, commit once at the end if the scene changed.
// beginAction is idempotent so continuous events (a drag, a slider) share one snapshot.
function beginAction() {
  if (_history.pending) return;
  _history.pending    = _sceneSnapshot();
  _history.pendingSig = _sceneSig();
}
// Commit fires on pointerup, click AND change, because different controls mutate at
// different moments (drags/sliders before pointerup; buttons on click; selects/
// checkboxes/colours on change — all after pointerup). On a no-op we deliberately
// KEEP the pending snapshot so a later click/change in the same interaction can still
// record it; the scene is unchanged meanwhile, so the held snapshot stays valid.
function commitAction() {
  if (!_history.pending) return;
  if (_sceneSig() !== _history.pendingSig) {
    _pushUndo(_history.pending);
    _history.pending = null; _history.pendingSig = null;
  }
}
function resetHistory() {
  _history.undo.length = 0; _history.redo.length = 0;
  _history.pending = null; _history.pendingSig = null;
  updateUndoRedoButtons();
}
// Attach gesture boundaries to a persistent container: begin before its inner
// handlers mutate (capture), commit after (bubble). Any pointer-driven scene edit
// inside `el` becomes exactly one undo step; non-edits (selection, ruler) are no-ops.
function _attachHistoryBoundary(el) {
  if (!el) return;
  el.addEventListener('pointerdown', beginAction, true);  // capture: before inner handlers mutate
  el.addEventListener('focusin', beginAction);             // keyboard-focused sliders/inputs
  el.addEventListener('pointerup', commitAction);          // drags & sliders
  el.addEventListener('pointercancel', commitAction);
  el.addEventListener('click', commitAction);              // buttons (fire after pointerup)
  el.addEventListener('change', commitAction);             // selects, checkboxes, colours
}
function _applyHistorySnapshot(snap) {
  _history.pending = null; _history.pendingSig = null;  // discard any open gesture snapshot
  const keep = new Set(snap.planes.flatMap(p => p.objects.map(o => o.id)));
  // Drop GPU textures for pasted images that won't exist after the restore.
  for (const p of state.planes)
    for (const o of p.objects)
      if (o.model === 'pastedimage' && !keep.has(o.id)) renderer?.clearPastedTexture(o.id);
  state.planes = snap.planes.map(p => ({
    id: p.id, z: p.z,
    objects: p.objects.map(o => ({ ...o, params: { ...o.params } })),
  }));
  state.obs.objects = (snap.obs ?? []).map(o => ({ ...o, params: { ...o.params } }));
  state.selectedPlaneId = state.planes.some(p => p.id === snap.selPlaneId)
    ? snap.selPlaneId : (state.planes[0]?.id ?? null);
  const selPlane = state.planes.find(p => p.id === state.selectedPlaneId);
  state.selectedObjId = selPlane?.objects.some(o => o.id === snap.selObjId) || state.obs.objects.some(o => o.id === snap.selObjId)
    ? snap.selObjId : (selPlane?.objects[0]?.id ?? null);
  // Re-register pasted textures from the preserved canvases.
  for (const p of state.planes)
    for (const o of p.objects)
      if (o.model === 'pastedimage' && o.pasteCanvas) renderer?.setPastedTexture(o.id, o.pasteCanvas);
  invalidateDistances();
  renderPlaneCard(); renderSidebar(); redraw();
  updateUndoRedoButtons();
}
function undo() {
  if (!_history.undo.length) return;
  _history.redo.push(_sceneSnapshot());
  _applyHistorySnapshot(_history.undo.pop());
}
function redo() {
  if (!_history.redo.length) return;
  _history.undo.push(_sceneSnapshot());
  _applyHistorySnapshot(_history.redo.pop());
}
function updateUndoRedoButtons() {
  const u = document.getElementById('sl-undo'), r = document.getElementById('sl-redo');
  if (u) u.disabled = _history.undo.length === 0;
  if (r) r.disabled = _history.redo.length === 0;
}

function deleteSelectedObject() {
  const pl = selectedLayer();
  if (!pl) return;
  const toDelete = pl.objects.find(o => o.id === state.selectedObjId);
  if (!toDelete) return;
  record();
  // Delete hybrid partner too (both halves always travel together).
  const removeIds = new Set(pl.objects
    .filter(o => o.id === toDelete.id || (toDelete.hybridId && o.hybridId === toDelete.hybridId))
    .map(o => o.id));
  pl.objects.filter(o => removeIds.has(o.id) && o.model === 'pastedimage')
            .forEach(o => renderer?.clearPastedTexture(o.id));
  pl.objects = pl.objects.filter(o => !removeIds.has(o.id));
  state.selectedObjId = isObsLayer(pl) ? null : (pl.objects[0]?.id ?? null);
  renderSidebar(); renderPlaneCard(); redraw();
}

// Delete one half of a hybrid object, leaving its partner as a standalone
// (non-hybrid) object. The partner keeps its params and position.
function deleteHybridPart(plane, partId) {
  const part = plane.objects.find(o => o.id === partId);
  if (!part) return;
  record();  // its buttons stopPropagation, so the container boundary can't see this click
  const partner = hybridPartner(plane, part);
  if (part.model === 'pastedimage') renderer?.clearPastedTexture(part.id);
  plane.objects = plane.objects.filter(o => o.id !== partId);
  if (partner) { delete partner.hybridId; state.selectedObjId = partner.id; }
  else         { state.selectedObjId = plane.objects[0]?.id ?? null; }
  renderSidebar(); renderPlaneCard(); redraw();
}

// Copy the selected object (and its hybrid partner, if any) into the internal
// clipboard. Returns true if something was copied.
function copySelectedObject() {
  const pl = selectedLayer(), obj = selectedObj();
  if (!pl || !obj) return false;
  const partner = hybridPartner(pl, obj);
  const group = partner ? [obj, partner] : [obj];
  _objClipboard = {
    planeId:  pl.id,
    isHybrid: !!partner,
    objects:  group.map(o => ({
      type: o.type, model: o.model, cx: o.cx, cy: o.cy,
      params: { ...o.params }, showShape: o.showShape, hidden: o.hidden,
      pasteCanvas: o.pasteCanvas || null,   // pastedimage: preserve the image
      imageSrc:    o.imageSrc || null,      // ...and where it came from, if named
    })),
  };
  return true;
}

// Paste the copied object(s) into the currently selected plane (falling back to the
// plane they were copied from) at the same position, with fresh ids (and a fresh
// shared hybridId if it was a hybrid). Selects the new object.
function pasteCopiedObject() {
  if (!_objClipboard) return false;
  // Masks go back on the observation; everything else on the selected plane.
  const pl = _objClipboard.objects[0]?.type === 'mask' ? state.obs
           : (selectedPlane() ?? state.planes.find(p => p.id === _objClipboard.planeId));
  if (!pl) return false;
  record();
  const newHybridId = _objClipboard.isHybrid ? uid() : null;
  let firstId = null;
  for (const spec of _objClipboard.objects) {
    const o = {
      id: uid(), type: spec.type, model: spec.model, cx: spec.cx, cy: spec.cy,
      params: { ...spec.params }, showShape: spec.showShape, hidden: spec.hidden,
    };
    if (newHybridId) o.hybridId = newHybridId;
    pl.objects.push(o);
    // A pasted image is stored per-object id, so register a texture for the copy.
    if (spec.model === 'pastedimage' && spec.pasteCanvas) {
      o.pasteCanvas = spec.pasteCanvas;
      if (spec.imageSrc) o.imageSrc = spec.imageSrc;
      renderer?.setPastedTexture(o.id, spec.pasteCanvas);
    }
    if (!firstId) firstId = o.id;
  }
  if (!isObsLayer(pl)) state.selectedPlaneId = pl.id;
  state.selectedObjId   = firstId;
  clearRulerSelectionForObject();  // one selection at a time
  renderPlaneCard(); renderSidebar(); redraw();
  return true;
}

// ── Multi-selection ──
// Cmd/Ctrl+click adds or removes an object, and a drag across empty image space
// selects every object inside it; dragging any selected object then moves them
// all by the same offset. Only moving is shared: the Object panel, Delete and
// every other edit act on the primary selection (state.selectedObjId), the one
// last clicked. state.multiSel holds the selected ids (a hybrid by its lens
// half); it counts only while it contains the primary, so code that selects
// something else on its own quietly returns to a single selection.
function selectionIds() {
  const p = state.selectedObjId;
  if (p == null) return new Set();
  return state.multiSel?.has(p) ? state.multiSel : new Set([p]);
}
function isObjSelected(plane, obj) {
  const ids = selectionIds();
  if (ids.has(obj.id)) return true;
  return !!obj.hybridId && plane.objects.some(o => o.hybridId === obj.hybridId && ids.has(o.id));
}
// The selected objects with their planes (each hybrid once, by its lens half).
function selectionEntries() {
  const ids = selectionIds(), out = [];
  for (const plane of sceneLayers()) for (const obj of plane.objects)
    if (ids.has(obj.id)) out.push({ obj: hybridLensHalf(plane, obj), plane });
  return out.filter((e, i) => out.findIndex(f => f.obj === e.obj) === i);
}
function selectSingle(plane, obj) {
  if (!isObsLayer(plane)) state.selectedPlaneId = plane?.id ?? null;
  state.selectedObjId   = obj?.id ?? null;
  state.multiSel        = new Set(obj ? [obj.id] : []);
}
// Cmd/Ctrl+click: add the object to the selection (making it the primary), or
// take it out. Returns whether it is selected afterwards.
function toggleSelected(plane, obj) {
  obj = hybridLensHalf(plane, obj);
  const ids = new Set(selectionIds());
  const had = isObjSelected(plane, obj);
  if (had) {
    ids.delete(obj.id);
    if (obj.hybridId) for (const o of plane.objects) if (o.hybridId === obj.hybridId) ids.delete(o.id);
    if (state.selectedObjId === obj.id || !ids.has(state.selectedObjId)) {
      const next = [...ids].pop();
      const pl   = next != null ? state.planes.find(p => p.objects.some(o => o.id === next)) : null;
      state.selectedObjId   = next ?? null;
      state.selectedPlaneId = pl?.id ?? state.selectedPlaneId;
    }
  } else {
    ids.add(obj.id);
    state.selectedObjId   = obj.id;
    if (!isObsLayer(plane)) state.selectedPlaneId = plane.id;
  }
  state.multiSel = ids;
  return !had;
}
// Start positions for a group move of the whole selection.
function _groupStart() {
  return selectionEntries().map(({ obj, plane }) => ({ obj, plane, sx: obj.cx, sy: obj.cy }));
}
function _moveGroup(group, dx, dy) {
  for (const g of group) {
    g.obj.cx = g.sx + dx; g.obj.cy = g.sy + dy;
    const partner = hybridPartner(g.plane, g.obj);
    if (partner) { partner.cx = g.obj.cx; partner.cy = g.obj.cy; }
  }
  for (const pl of new Set(group.map(g => g.plane))) redrawPlaneCanvas(pl);
}

function selectedPlane() { return state.planes.find(p => p.id === state.selectedPlaneId) ?? null; }
// Every holder of objects the UI selects and draws: the planes, then the
// observation's layer (its masks). Lensing and tracing use state.planes alone.
function sceneLayers() { return [...state.planes, state.obs]; }
function isObsLayer(layer) { return layer?.id === OBS_ID; }
// The layer holding the selected object: the selected plane, or the observation
// when a mask is selected. The selected plane stays a plane either way, so the
// placement tools and the drawer always have one.
function selectedLayer() {
  const id = state.selectedObjId;
  if (id != null && state.obs.objects.some(o => o.id === id)) return state.obs;
  return selectedPlane();
}
function selectedObj() {
  const pl = selectedLayer();
  return pl ? (pl.objects.find(o => o.id === state.selectedObjId) ?? null) : null;
}

// The pasted-image object the current selection stands for. A hybrid is selected
// through its lens half, so an image paste aimed at a hybrid's source has to look
// across the pair rather than only at the selected object.
function selectedPastedImageObj() {
  const pl = selectedPlane(); if (!pl) return null;
  const sel = pl.objects.find(o => o.id === state.selectedObjId) ?? null;
  if (!sel) return null;
  if (sel.model === 'pastedimage') return sel;
  const partner = hybridPartner(pl, sel);
  return partner?.model === 'pastedimage' ? partner : null;
}

// Pasted images are stored per-object on obj.pasteCanvas (HTMLCanvasElement|null).
let activeTab = 'scene'; // 'scene' | 'view' | 'data' | 'export'

// ── DOM refs ──────────────────────────────────────────────────────────────────
let renderer = null, glCanvas = null, overlayCtx = null;
let axisCanvas = null;
let _planeLevels      = new Map();  // plane.id → bump level, kept in sync with drawAxisCanvas
let _axisBaselineY    = 0;          // axis line y (CSS px); set by drawAxisCanvas, read by nearestMarker
let _axisBumpStep     = 28;         // per-level marker bump (CSS px); adaptive on mobile
let _draggingPlaneId  = null;       // id of the plane currently being axis-dragged
let _arrowKeyStart    = 0;          // timestamp of the first keydown in the current arrow-key hold

// ── Init ──────────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', init)

function init() {
  buildDOM();

  try {
    renderer = new Renderer(glCanvas);
  } catch (err) {
    console.error('Caustica renderer init failed:', err);
    showRendererError(err.message);
  }

  loadDemoState();
  setCosmology({ H0: state.H0, Omega_m: state.Omega_m });  // sync lens.js with state defaults
  invalidateDistances();
  _defaultConfigYaml = configToYaml();  // snapshot the default scene for the "Presets…" entry
  attachHandlers();
  _syncSwitcher();
  renderTabs();
  renderPlaneCard();
  renderSidebar();
  updateCanvasTools();  // highlight the initial (select) viewer tool
  resetHistory();  // the initial demo scene is the baseline, not an undoable edit
  _initTourNudge();

  requestAnimationFrame(() => { renderer?.resize(); redraw(); });

  new ResizeObserver(() => { renderer?.resize(); redraw(); })
    .observe(document.getElementById('sl-image-wrap'));

  new ResizeObserver(() => { drawAxisCanvas(); })
    .observe(document.getElementById('sl-axis-canvas'));

  // Redraw axis when crossing the mobile breakpoint (e.g. wide→narrow→wide).
  window.matchMedia('(max-width: 640px)').addEventListener('change', () => {
    setTimeout(() => { drawAxisCanvas(); renderTabs(); renderDrawer(); renderPlaneCard(); redraw(); }, 150);
  });
}

function applyThemeIcons(theme) {
  document.querySelectorAll('.icon-sun') .forEach(el => { el.style.display = theme === 'dark' ? 'block' : 'none'; });
  document.querySelectorAll('.icon-moon').forEach(el => { el.style.display = theme === 'dark' ? 'none'  : 'block'; });
}

// Flip dark/light and refresh everything theme-dependent (icons, colorbar, canvases).
function toggleTheme() {
  const next = (document.documentElement.getAttribute('data-theme') || 'dark') === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  try { localStorage.setItem('theme', next); } catch {}
  applyThemeIcons(next);
  _updateColorbar();
  renderPlaneCard(); renderSidebar(); redraw();
}

function showRendererError(msg) {
  const wrap = document.getElementById('sl-image-wrap');
  if (!wrap) return;
  const div = document.createElement('div');
  div.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:16px;font-size:13px;color:#f87171;text-align:center;background:#0d1117;flex-direction:column;gap:6px';
  const h = document.createElement('span');
  h.textContent = 'WebGL2 required.';
  const s = document.createElement('small');
  s.style.opacity = '0.7';
  s.textContent = msg;
  const hint = document.createElement('small');
  hint.style.opacity = '0.7';
  hint.textContent = 'Try enabling hardware acceleration in your browser’s settings.';
  div.appendChild(h); div.appendChild(s); div.appendChild(hint);
  wrap.innerHTML = '';
  wrap.appendChild(div);
}

function loadDemoState() {
  const lp = addPlane(0.5);
  const smallLens = { id: uid(), type: 'lens', model: 'sie', cx: 0.86, cy: 0.71, params: { b: 0.3, q: 0.75, phi: 0 }, showShape: false, hidden: false };
  lp.objects = [
    { id: uid(), type: 'lens', model: 'sie', cx: 0, cy: 0, params: { b: 2.3, q: 0.75, phi: 0 }, showShape: false, hidden: false },
    smallLens,
  ];
  const sp = addPlane(1.0);
  sp.objects = [{ id: uid(), type: 'source', model: 'exponential', cx: 0.3, cy: 0.1,
                  params: { sigma: 0.05, q: 0.40, phi: 0, amplitude: 2.20 }, showShape: false, hidden: false }];
  // Pre-select the small off-axis lens so its params appear on load.
  state.selectedPlaneId = lp.id;
  state.selectedObjId   = smallLens.id;
}

// ── DOM ───────────────────────────────────────────────────────────────────────
function buildDOM() {
  document.getElementById('app').innerHTML = `
    <div class="app-inner">
      <div class="sl-topbar">
        <h1>Caustica</h1>
        <div class="sl-undo-group">
          <button class="sl-undo-btn" id="sl-undo" title="Undo (⌘/Ctrl+Z)" aria-label="Undo" disabled>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-4"/>
            </svg>
          </button>
          <button class="sl-undo-btn" id="sl-redo" title="Redo (⌘/Ctrl+Shift+Z)" aria-label="Redo" disabled>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M15 14 20 9l-5-5"/><path d="M20 9H9a5 5 0 0 0 0 10h4"/>
            </svg>
          </button>
        </div>
        <div class="sl-file-group" id="sl-file-group">
          <select class="sl-select sl-topbar-preset" id="sl-preset-select" aria-label="Load a preset scene">
            <option value="" selected>Presets…</option>
            ${PRESETS.map(p => `<option value="${p.file}">${p.name}</option>`).join('')}
            <!-- Parked selection while the menu is open, so re-picking the preset
                 that is already loaded still fires a change event and reloads it.
                 Hidden from the list; its label is set to whatever it stands in
                 for, so the closed box never flickers to blank. -->
            <option value="__reopen__" hidden></option>
          </select>
          <button class="sl-demo-btn sl-topbar-overflow" id="sl-save-config" title="Download the current scene as a YAML file">↓ Save</button>
          <button class="sl-demo-btn sl-topbar-overflow" id="sl-load-config" title="Load a scene from a YAML file">↑ Load</button>
          <input type="file" id="sl-config-file" accept=".yaml,.yml" style="display:none">
        </div>
<a class="sl-demo-btn sl-topbar-overflow" href="/caustica-documentation/" target="_blank" rel="noopener">Docs</a>
        <button class="sl-demo-btn sl-topbar-overflow" id="sl-demo" title="Walk through a tour of the controls">Tour</button>
        <button class="sl-demo-btn sl-topbar-overflow" id="sl-kbd-btn" title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts"><span class="sl-kbd-long">Shortcuts</span><span class="sl-kbd-short">?</span></button>
        <button class="sl-theme-btn" id="sl-present-btn" title="Full screen: only the image (F)" aria-label="Full screen"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3"/></svg></button>
        <button class="sl-theme-btn" id="sl-theme" title="Toggle dark mode (D)" aria-label="Toggle dark mode">
          <svg class="icon-sun" xmlns="http://www.w3.org/2000/svg" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/>
          </svg>
          <svg class="icon-moon" xmlns="http://www.w3.org/2000/svg" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>
          </svg>
        </button>
        <!-- Mobile-only overflow menu: keeps the top bar to one row (undo/redo +
             presets stay visible; everything else moves into this dropdown). -->
        <button class="sl-menu-btn" id="sl-menu-btn" aria-label="More options" aria-haspopup="true" aria-expanded="false" title="More">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><line x1="4" y1="7" x2="20" y2="7"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="17" x2="20" y2="17"/></svg>
        </button>
        <div class="sl-topbar-menu" id="sl-topbar-menu" role="menu" hidden>
          <button class="sl-menu-item" role="menuitem" data-fwd="sl-save-config">Save config</button>
          <button class="sl-menu-item" role="menuitem" data-fwd="sl-load-config">Load config</button>
          <a class="sl-menu-item" role="menuitem" href="/caustica-documentation/" target="_blank" rel="noopener">Docs</a>
          <button class="sl-menu-item" role="menuitem" data-fwd="sl-demo">Tour</button>
          <button class="sl-menu-item sl-keyhint" role="menuitem" data-fwd="sl-kbd-btn">Keyboard shortcuts</button>
          <button class="sl-menu-item" role="menuitem" data-fwd="sl-present-btn">Full screen</button>
        </div>
      </div>
      <button class="sl-present-exit" id="sl-present-exit" type="button" title="Leave full screen (F or Esc)" aria-label="Leave full screen"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8h3a2 2 0 0 0 2-2V3M21 8h-3a2 2 0 0 1-2-2V3M3 16h3a2 2 0 0 1 2 2v3M21 16h-3a2 2 0 0 0-2 2v3"/></svg></button>
      <div class="sl-body" data-tab="scene">
        <!-- Placement tools (desktop): arm one, then click a plane's viewer to place
             on that plane, or the image to place on the selected plane. -->
        <nav class="sl-toolcol" id="sl-toolcol" aria-label="Place objects">
          <button type="button" class="sl-tool-btn" data-tool="lens"   title="Add lens, a mass that bends light (1). Click the image or a plane's viewer to place; click again, or Esc, to stop." aria-label="Add lens">${toolIcon('lens')}</button>
          <button type="button" class="sl-tool-btn" data-tool="source" title="Add source, something that emits light (2). Click the image or a plane's viewer to place; click again, or Esc, to stop." aria-label="Add source">${toolIcon('source')}</button>
          <button type="button" class="sl-tool-btn" data-tool="hybrid" title="Add hybrid, a lens and a source together, like a galaxy (3). Click the image or a plane's viewer to place; click again, or Esc, to stop." aria-label="Add hybrid">${toolIcon('hybrid')}</button>
          <button type="button" class="sl-tool-btn" data-tool="mask"   title="Add mask (4): cuts a patch out of the observation before it is delensed. Click the image or the observation's card to place; click again, or Esc, to stop." aria-label="Add mask">${toolIcon('mask')}</button>
          <button type="button" class="sl-tool-btn sl-tool-del" id="sl-tool-del" title="Delete the selected object or measurement" aria-label="Delete the selected object or measurement"><svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 4h11M4 4l.5 7h5l.5-7M5 4V3h4v1"/></svg></button>
          <span class="sl-toolcol-sep" aria-hidden="true"></span>
          <button type="button" class="sl-tool-btn sl-tool-ruler" id="sl-tool-ruler" title="Ruler: measure distances and angles on the image (L). Click again, or Esc, to stop." aria-label="Ruler" aria-pressed="false"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="5" width="13" height="6" rx="1"/><line x1="4.5" y1="5" x2="4.5" y2="8"/><line x1="8" y1="5" x2="8" y2="8.5"/><line x1="11.5" y1="5" x2="11.5" y2="8"/></svg></button>
        </nav>
        <div class="sl-stage" id="sl-stage">
          <!-- Desktop view panes (see the panes section): each a tab strip over an
               image. The wrappers are layout-neutral on phones. -->
          <div class="sl-panes" id="sl-panes">
          <div class="sl-pane" data-pane="0">
          <div class="sl-tabbar" data-pane="0"></div>
          <div class="sl-image-wrap" id="sl-image-wrap">
            <canvas id="sl-gl-canvas"></canvas>
            <canvas class="sl-overlay" id="sl-overlay"></canvas>
            <div class="sl-rec-dot" id="sl-rec-dot" style="display:none"></div>
            <!-- Encoding notice: shown after recording stops, while the GIF or
                 WebM is still being assembled into a downloadable file. -->
            <div class="sl-rec-status" id="sl-rec-status" role="status" aria-live="polite" style="display:none"></div>
            <button class="sl-perf-warn" id="sl-perf-warn" style="display:none"
                    title="This scene is slow to redraw. Click for options." aria-label="Performance warning">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M12 4.5 L21 19.5 L3 19.5 Z"/>
                <line x1="12" y1="10" x2="12" y2="14"/>
                <line x1="12" y1="16.6" x2="12" y2="16.6"/>
              </svg>
            </button>
            <div class="sl-perf-pop" id="sl-perf-pop" style="display:none">
              <button class="sl-perf-pop-close" id="sl-perf-dismiss" title="Don't show this warning again this session" aria-label="Dismiss warning">
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
                  <line x1="4.5" y1="4.5" x2="11.5" y2="11.5"/>
                  <line x1="11.5" y1="4.5" x2="4.5" y2="11.5"/>
                </svg>
              </button>
              <b style="color:#e8912e">⚠ Slow redraw</b><br>
              If you would like to reduce the time to draw new frames, try the following:<br><br>
              • Turn off critical curves or lower the <b>Critical curves</b> resolution (Settings)<br>
              • If a point source is present, lower the <b>Point source</b> grid density (Settings)<br>
              • Lower the <b>Render scale</b> (Settings)<br>
              • Reduce the number of objects<br>
              • Reduce the field of view
            </div>
            <button class="sl-cap-warn" id="sl-cap-warn" style="display:none"
                    title="Some objects exceed the display limit. Click for details." aria-label="Object display-limit warning">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M12 4.5 L21 19.5 L3 19.5 Z"/>
                <line x1="12" y1="10" x2="12" y2="14"/>
                <line x1="12" y1="16.6" x2="12" y2="16.6"/>
              </svg>
              <span class="sl-cap-warn-label" id="sl-cap-warn-label">objects not shown</span>
            </button>
            <div class="sl-cap-pop" id="sl-cap-pop" style="display:none">
              <button class="sl-perf-pop-close" id="sl-cap-dismiss" title="Don't show this warning again this session" aria-label="Dismiss warning">
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
                  <line x1="4.5" y1="4.5" x2="11.5" y2="11.5"/>
                  <line x1="11.5" y1="4.5" x2="4.5" y2="11.5"/>
                </svg>
              </button>
              <b style="color:#e8912e">⚠ Display limit reached</b><br>
              <span id="sl-cap-pop-detail"></span>
            </div>
            <button class="sl-cap-warn sl-res-warn" id="sl-res-warn" style="display:none"
                    title="The chosen detector is finer than the render grid. Click for details." aria-label="Detector resolution warning">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M12 4.5 L21 19.5 L3 19.5 Z"/>
                <line x1="12" y1="10" x2="12" y2="14"/>
                <line x1="12" y1="16.6" x2="12" y2="16.6"/>
              </svg>
              <span>detector not applied</span>
            </button>
            <div class="sl-cap-pop sl-res-pop" id="sl-res-pop" style="display:none">
              <button class="sl-perf-pop-close" id="sl-res-dismiss" title="Don't show this warning again this session" aria-label="Dismiss warning">
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
                  <line x1="4.5" y1="4.5" x2="11.5" y2="11.5"/>
                  <line x1="11.5" y1="4.5" x2="4.5" y2="11.5"/>
                </svg>
              </button>
              <b style="color:#e8912e">⚠ Detector too high resolution!</b><br>
              <span id="sl-res-pop-detail"></span>
            </div>
            <div class="sl-viz-chip">
              <select id="sl-viz-mode">
                <option value="0">Lensed image</option>
                <option value="1">Convergence κ</option>
                <option value="2">Shear γ</option>
                <option value="3">Magnification |μ|</option>
                <option value="5">Deflection |α|</option>
                <option value="6">Fermat potential φ</option>
                <option value="7">Parity</option>
                <option value="11">Unlensed</option>
                <option value="8">Image number</option>
                <option value="10">Source magnification</option>
                <option value="9">Delensed image</option>
              </select>
            </div>
            <div class="sl-overlay-chips" id="sl-overlay-chips">
              <button data-flag="showCritCurves" title="Critical curves (C)" aria-label="Toggle critical curves" aria-pressed="false">
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/></svg>
              </button>
              <button data-flag="showCaustics" title="Caustics (C)" aria-label="Toggle caustics" aria-pressed="false">
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.5 C 9 6.5, 9.5 7, 13.5 8 C 9.5 9, 9 9.5, 8 13.5 C 7 9.5, 6.5 9, 2.5 8 C 6.5 7, 7 6.5, 8 2.5 Z"/></svg>
              </button>
              <button data-flag="showMarkers" title="Position markers" aria-label="Toggle position markers" aria-pressed="false">
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M8 3.5 L13 12.5 H3 Z"/></svg>
              </button>
            </div>
            <div class="sl-zs-chip" id="sl-zs-chip" style="display:none"></div>
            <div class="sl-colorbar" id="sl-colorbar" style="display:none">
              <div class="sl-colorbar-bar" id="sl-colorbar-bar"></div>
              <div class="sl-colorbar-labels">
                <span id="sl-colorbar-min"></span>
                <span id="sl-colorbar-title"></span>
                <span id="sl-colorbar-max"></span>
              </div>
            </div>
            <div class="sl-ruler-tools" id="sl-ruler-tools" style="display:none">
              <button class="sl-ruler-btn" id="sl-ruler-btn" title="Ruler: measure distance/angle (L)">
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
                  <rect x="1.5" y="5" width="13" height="6" rx="1"/>
                  <line x1="4.5"  y1="5" x2="4.5"  y2="8"/>
                  <line x1="8"    y1="5" x2="8"    y2="8.5"/>
                  <line x1="11.5" y1="5" x2="11.5" y2="8"/>
                </svg>
              </button>
              <!-- Clear-all comes before delete so its horizontal position stays
                   fixed whether or not a ruler is selected (delete appears/disappears
                   at the far right instead of shifting clear-all over). -->
              <button class="sl-ruler-clear" id="sl-ruler-clear" title="Clear all measurements" style="display:none">
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
                  <line x1="4.5" y1="4.5" x2="11.5" y2="11.5"/>
                  <line x1="11.5" y1="4.5" x2="4.5" y2="11.5"/>
                </svg>
              </button>
              <button class="sl-ruler-del" id="sl-ruler-del" title="Delete selected measurement (Backspace)" style="display:none">
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
                  <line x1="3" y1="4.5" x2="13" y2="4.5"/>
                  <path d="M4.5 4.5 L5.1 13 a1 1 0 0 0 1 .9 H9.4 a1 1 0 0 0 1 -.9 L11.5 4.5"/>
                  <path d="M6.3 4.5 V3.3 a0.9 0.9 0 0 1 .9 -.9 H8.8 a0.9 0.9 0 0 1 .9 .9 V4.5"/>
                </svg>
              </button>
            </div>
          </div>
          </div>
          <div class="sl-pane" data-pane="1" hidden>
            <div class="sl-tabbar" data-pane="1"></div>
            <div class="sl-image-wrap sl-image-wrap2" id="sl-image-wrap2">
              <canvas id="sl-gl-canvas2"></canvas>
              <canvas class="sl-overlay" id="sl-overlay2"></canvas>
              <div class="sl-zs-chip" id="sl-zs-chip2" style="display:none"></div>
              <div class="sl-chooser" id="sl-chooser" hidden></div>
            </div>
          </div>
          </div>
          <div class="sl-drop-zone" id="sl-drop-zone" hidden>Drop to open beside</div>
          <button type="button" class="sl-link-btn" id="sl-link-btn" aria-label="Choose what the two views share" hidden>
            <svg class="sl-link-on" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.6 9.4l2.8-2.8"/><path d="M7.4 4.6l1.2-1.2a2.6 2.6 0 013.7 3.7l-1.2 1.2"/><path d="M8.6 11.4l-1.2 1.2a2.6 2.6 0 01-3.7-3.7l1.2-1.2"/></svg>
            <svg class="sl-link-off" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.4 4.6l1.2-1.2a2.6 2.6 0 013.7 3.7l-1.2 1.2"/><path d="M8.6 11.4l-1.2 1.2a2.6 2.6 0 01-3.7-3.7l1.2-1.2"/><path d="M2.5 2.5l2 2M13.5 13.5l-2-2"/></svg>
          </button>
          <div class="sl-tab-menu sl-link-menu" id="sl-link-menu" role="dialog" aria-label="What the two views share" hidden></div>
          <div class="sl-place-hint" id="sl-place-hint" aria-hidden="true" hidden></div>
        </div>
        <div class="sl-timeline" id="sl-timeline">
          <div class="sl-axis-wrap">
            <div class="sl-axis-label">redshift z →</div>
            <canvas class="sl-axis-canvas" id="sl-axis-canvas"></canvas>
            <div class="sl-zmax-ctl">
              <label for="sl-zmax">z<sub>max</sub></label>
              <input type="number" id="sl-zmax" min="0.1" max="10" step="0.1">
            </div>
          </div>
          <div class="sl-timeline-caption" id="sl-timeline-caption">
            <span>redshift z →</span>
            <span>Tap to add a plane</span>
          </div>
        </div>
        <!-- Scene drawer (desktop): one card per plane, sorted by z, plus the
             background image. Replaces the timeline and the plane viewer there;
             phones keep those. Cards are built by renderDrawer(). -->
        <section class="sl-drawer" id="sl-drawer" aria-label="Scene">
          <button class="sl-drawer-handle" id="sl-drawer-handle" type="button" title="Show or tuck away the scene drawer" aria-label="Show or tuck away the scene drawer" aria-expanded="true"></button>
          <div class="sl-drawer-hdr">
            <span class="sl-drawer-title">Scene</span>
            <div class="sl-sight" id="sl-sight" role="img" aria-label="Line of sight: the observer, then each plane at its redshift, and a line at the reference source redshift. Drag a mark to move its plane; click a blank stretch to add a plane there; drag the z_s line to set the reference redshift."></div>
            <label class="sl-sight-zmax" title="Far end of the redshift strip. Type a value, or drag sideways on the box to scrub.">z<sub>max</sub><input type="number" id="sl-drawer-zmax" min="0.1" max="10" step="0.01" aria-label="Maximum redshift of the strip"></label>
            <button class="sl-drawer-btn" id="sl-drawer-add" type="button" title="Add a plane behind the farthest one">+ Plane</button>
            <button class="sl-drawer-toggle" id="sl-drawer-toggle" type="button" title="Show or tuck away the scene drawer" aria-label="Show or tuck away the scene drawer" aria-expanded="true">
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>
            </button>
          </div>
          <div class="sl-drawer-body">
            <section class="sl-dcard sl-dobs" id="sl-dobs" aria-label="Observation" title="The observation: its picture where it sits on the sky, and its masks. Click to open the Observation panel; the eye at the left of the strip hides this card.">
              <div class="sl-dcard-view">
                <canvas class="sl-dcard-canvas" id="sl-dobs-canvas"></canvas>
                <span class="sl-dcard-zlabel" aria-hidden="true">Observation</span>
              </div>
            </section>
            <div class="sl-drawer-cards" id="sl-drawer-cards"></div>
            <div class="sl-dplane" id="sl-dplane" role="group" aria-label="Selected plane" hidden>
              <span class="sl-dplane-type" id="sl-dplane-type"></span>
              <span class="sl-dcard-cap">Redshift</span>
              <input type="number" class="sl-dcard-z-input" id="sl-dplane-z" min="0.01" max="10" step="0.01" aria-label="Redshift of the selected plane" title="Redshift of the selected plane. Drag sideways to scrub.">
              <span class="sl-dcard-gap"></span>
              <button type="button" class="sl-dcard-act" data-act="clear" title="Clear all objects on this plane (O)"><span class="sl-pglyph">○</span> Clear</button>
              <button type="button" class="sl-dcard-act" data-act="delete" title="Delete plane (X)"><span class="sl-pglyph sl-pglyph-x">×</span> Delete</button>
            </div>
          </div>
        </section>
        <div class="sl-rail" id="sl-rail">
          <div class="sl-insp-title" id="sl-insp-title">Object</div>
          <div class="sl-rail-tabs" id="sl-rail-tabs">
            <button class="sl-rail-tab-btn sl-mobile-only-tab" data-tab="object">Object</button>
            <button class="sl-rail-tab-btn active" data-tab="scene"><span class="sl-tablabel-obj">Object</span><span class="sl-tablabel-scene">Scene</span></button>
            <button class="sl-rail-tab-btn" data-tab="view">View</button>
            <button class="sl-rail-tab-btn" data-tab="export">Export</button>
            <button class="sl-rail-tab-btn sl-tab-gear" data-tab="quality" title="Settings" aria-label="Settings"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg></button>
          </div>
          <div class="sl-tab-content active" id="sl-tab-scene">
            <div id="sl-obj-panel"></div>
          </div>
          <div class="sl-tab-content" id="sl-tab-view"></div>
          <div class="sl-tab-content" id="sl-tab-export"></div>
          <div class="sl-tab-content" id="sl-tab-quality"></div>
          <!-- Plane viewer: a direct child of the rail (not a tab), so on desktop
               it stays pinned below whichever tab is open. On mobile it is shown
               only under the Scene tab (see the responsive rules). -->
          <div class="sl-plane-card" id="sl-plane-card" data-effective-type="empty">
              <div class="sl-plane-body" id="sl-plane-body">
                <div class="sl-plane-tools" id="sl-plane-tools">
                  <button class="sl-ctool-btn" data-tool="lens"   title="Add lens, a mass that bends light: tap this panel to place (1). Tap again to stop adding." aria-label="Add lens tool">${toolIcon('lens', 18)}</button>
                  <button class="sl-ctool-btn" data-tool="source" title="Add source, something that emits light: tap this panel to place (2). Tap again to stop adding." aria-label="Add source tool">${toolIcon('source', 18)}</button>
                  <button class="sl-ctool-btn" data-tool="hybrid" title="Add hybrid, a lens and a source together: tap this panel to place (3). Tap again to stop adding." aria-label="Add hybrid tool">${toolIcon('hybrid', 18)}</button>
                  <button class="sl-ctool-btn" data-tool="mask"   title="Add mask: cuts a patch out of the observation before it is delensed. Tap this panel to place (4). Tap again to stop adding." aria-label="Add mask tool">${toolIcon('mask', 18)}</button>
                  <button class="sl-ctool-del" id="sl-card-del-obj" title="Delete selected object" aria-label="Delete selected object"><svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="1.5" y1="4" x2="12.5" y2="4"/><path d="M4 4l.5 7h5l.5-7"/><path d="M5 4V3h4v1"/></svg></button>
                </div>
                <div class="sl-plane-spacer" aria-hidden="true"></div>
                <div class="sl-plane-viewgroup" id="sl-plane-viewgroup">
                  <button class="sl-plane-arrow" id="sl-plane-prev" title="Select the previous plane (lower z)" aria-label="Select previous plane">‹</button>
                  <canvas class="sl-plane-canvas" id="sl-plane-canvas"></canvas>
                  <button class="sl-plane-arrow" id="sl-plane-next" title="Select the next plane (higher z)" aria-label="Select next plane">›</button>
                </div>
                <div class="sl-plane-spacer" aria-hidden="true"></div>
                <div class="sl-plane-side" id="sl-plane-side">
                  <label class="sl-plane-z"><span class="sl-plane-z-label sl-plane-z-label-full">Redshift:</span><span class="sl-plane-z-label sl-plane-z-label-compact">z</span><input type="number" class="sl-plane-z-input" id="sl-plane-z-input" min="0.01" step="0.01" aria-label="Plane redshift"></label>
                  <button class="sl-plane-paste" id="sl-plane-paste" title="Load image from file" style="display:none"><svg width="12" height="11" viewBox="0 0 14 12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M1 3.5V10a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V4.5a1 1 0 0 0-1-1H7L5.5 2H2a1 1 0 0 0-1 1.5z"/></svg> <span class="sl-plane-btn-label">Image</span></button>
                  <div class="sl-plane-side-bottom">
                    <div class="sl-plane-side-label">Plane:</div>
                    <button class="sl-plane-clear" id="sl-plane-clear" title="Clear all objects on this plane (O)"><span class="sl-pglyph">○</span> <span class="sl-plane-btn-label">Clear</span></button>
                    <button class="sl-plane-del" id="sl-plane-del" title="Delete plane (X)"><span class="sl-pglyph sl-pglyph-x">×</span> <span class="sl-plane-btn-label">Delete</span></button>
                  </div>
                </div>
              </div>
              <div class="sl-plane-empty" id="sl-plane-empty" style="display:none">Click the redshift timeline to add a plane, or click a marker to select one.</div>
          </div>
        </div>
        <!-- Inspector categories (desktop): picks what the rail shows. The view
             categories all live in the View tab, filtered by setInspectorCat(). -->
        <nav class="sl-switcher" id="sl-switcher" aria-label="Controls">
          ${INSPECTOR_CATS.map(c => `<button class="sl-cat-btn${c.key === 'object' ? ' active' : ''}" type="button" data-cat="${c.key}" title="${c.label}" aria-label="${c.label}" aria-pressed="${c.key === 'object'}"${c.key === 'settings' ? ' style="margin-top:auto"' : ''}>${c.icon}</button>`).join('')}
        </nav>
      </div>
      <div class="sl-rotate-overlay" id="sl-rotate-overlay" role="alert">
        <svg width="52" height="52" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="7" y="3" width="10" height="18" rx="2" transform="rotate(90 12 12)"/>
          <path d="M4 6 A 9 9 0 0 1 10 2.4" />
          <path d="M10 2.4 L 7.6 2.2 M10 2.4 L 8.9 4.6" />
        </svg>
        <p>This window is too short for Caustica.<br>Rotate your device upright, or make the window taller.</p>
      </div>
    </div>`;

  glCanvas   = document.getElementById('sl-gl-canvas');
  axisCanvas = document.getElementById('sl-axis-canvas');
  overlayCtx = document.getElementById('sl-overlay').getContext('2d');

  // Hidden file input for the plane card's "load image" button (pasted-image objects).
  const planeFile = document.createElement('input');
  planeFile.type = 'file'; planeFile.accept = 'image/*'; planeFile.style.display = 'none';
  planeFile.id = 'sl-plane-file';
  document.getElementById('sl-plane-card').appendChild(planeFile);
}

// ── Handlers ──────────────────────────────────────────────────────────────────
function attachHandlers() {
  document.getElementById('sl-demo').addEventListener('click', startTour);
  document.getElementById('sl-theme').addEventListener('click', toggleTheme);
  document.getElementById('sl-kbd-btn').addEventListener('click', toggleKbdOverlay);
  document.getElementById('sl-present-btn').addEventListener('click', () => setPresenting(!_presenting));
  document.getElementById('sl-present-exit').addEventListener('click', () => setPresenting(false));
  // Leaving the browser's full screen (its own Esc) leaves ours too.
  document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && _presenting) setPresenting(false); });
  applyThemeIcons(document.documentElement.getAttribute('data-theme') || 'dark');

  // Rail tab bar (Scene / View / Export / Quality) — one tab system for desktop and mobile.
  document.getElementById('sl-rail-tabs').addEventListener('click', e => {
    const btn = e.target.closest('.sl-rail-tab-btn');
    if (btn) setRailTab(btn.dataset.tab);
  });

  // Topbar file cluster: presets + YAML save/load (static DOM, wired once).
  document.getElementById('sl-save-config').addEventListener('click', saveConfig);
  document.getElementById('sl-load-config').addEventListener('click', () => {
    document.getElementById('sl-config-file')?.click();
  });
  document.getElementById('sl-config-file').addEventListener('change', e => {
    const file = e.target.files?.[0]; if (!file) return;
    const reader = new FileReader();
    reader.onload = ev => { _selectedPreset = ''; loadConfigFromYaml(ev.target.result); updatePresetSelect(); };
    reader.readAsText(file);
    e.target.value = ''; // reset so same file can be loaded again
  });
  // Preset dropdown. A native select fires no change event when the user picks the
  // option that is already selected, so choosing the loaded preset again would do
  // nothing. Park the selection on a hidden stand-in while the menu is open: every
  // real option then differs from it and reloads, which is what makes re-picking a
  // preset reset the scene. Dismissing the menu puts the original choice back.
  const _presetSel  = document.getElementById('sl-preset-select');
  const _presetPark = _presetSel.querySelector('option[value="__reopen__"]');
  let   _presetHeld = null;   // value parked away, or null when nothing is parked
  const _unparkPreset = () => {
    if (_presetHeld === null) return;
    _presetSel.value = _presetHeld;
    _presetHeld = null;
  };
  // pointerdown (not click) fires before the native menu opens, and covers touch.
  _presetSel.addEventListener('pointerdown', () => {
    const cur = _presetSel.selectedOptions[0];
    if (!cur || cur.value === '__reopen__') return;
    _presetHeld        = _presetSel.value;
    _presetPark.textContent = cur.textContent;
    _presetSel.value   = '__reopen__';
  });
  _presetSel.addEventListener('keydown', e => { if (e.key === 'Escape') _unparkPreset(); });
  _presetSel.addEventListener('focusout', _unparkPreset);
  _presetSel.addEventListener('change', e => {
    _presetHeld = null;   // a real choice was made; nothing left to restore
    // Drop focus so subsequent keystrokes hit the app shortcuts, not the
    // select's native type-ahead (which would silently load another preset).
    e.target.blur();
    const file = e.target.value;
    if (file) loadPreset(file);
    else loadDefaultScene(); // "Presets…" chosen: reload the page-default scene
  });

  // Mobile overflow menu (⋯): a dropdown for the topbar items that don't fit on
  // one phone row. Each item forwards its click to the real (hidden) control, so
  // there is no duplicated logic and the desktop bar is untouched.
  const _menuBtn  = document.getElementById('sl-menu-btn');
  const _menuPop  = document.getElementById('sl-topbar-menu');
  const _closeMenu = () => { _menuPop.hidden = true; _menuBtn.setAttribute('aria-expanded', 'false'); };
  const _openMenu  = () => { _menuPop.hidden = false; _menuBtn.setAttribute('aria-expanded', 'true'); };
  _menuBtn.addEventListener('click', e => {
    e.stopPropagation();
    _menuPop.hidden ? _openMenu() : _closeMenu();
  });
  _menuPop.addEventListener('click', e => {
    const item = e.target.closest('.sl-menu-item');
    if (!item) return;
    const fwd = item.dataset.fwd;
    if (fwd) document.getElementById(fwd)?.click(); // Docs is a plain link, no fwd
    _closeMenu();
  });
  // Dismiss on an outside tap or Escape.
  document.addEventListener('click', e => {
    if (!_menuPop.hidden && !_menuPop.contains(e.target) && !_menuBtn.contains(e.target)) _closeMenu();
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !_menuPop.hidden) _closeMenu(); });

  // Plane-viewer tool column (select / add-lens / add-source / add-hybrid),
  // plus delete-selected-object. The chosen tool decides what a click on the
  // viewer canvas does: select only picks/drags, L/S/H place that type.
  document.getElementById('sl-plane-tools').addEventListener('click', e => {
    const btn = e.target.closest('.sl-ctool-btn');
    if (btn) { setCanvasTool(btn.dataset.tool); return; }
    if (e.target.closest('#sl-card-del-obj')) deleteSelectedObject();
  });

  // Plane card: static header controls + the (single, persistent) plane canvas.
  const _zIn = document.getElementById('sl-plane-z-input');
  const _applyPlaneZ = v => {
    const pl = selectedPlane();
    if (!pl || !isFinite(v)) return;
    pl.z = Math.max(0.01, Math.min(state.zMax, Math.round(v * 100) / 100));
    state.planes.sort((a, b) => a.z - b.z);
    invalidateDistances();
    drawAxisCanvas(); renderPlaneCard(); redraw();
    const zEl = document.querySelector('#sl-obj-panel .sl-params-z');
    if (zEl && selectedPlane()) zEl.textContent = `z: ${selectedPlane().z.toFixed(2)}`;
    updateThetaEReadout();
  };
  _zIn.addEventListener('change', e => { record(); _applyPlaneZ(parseFloat(e.target.value)); });
  _attachScrub(_zIn, { lo: 0.01, hi: 15, onChange: _applyPlaneZ });
  document.getElementById('sl-plane-clear').addEventListener('click', () => {
    const pl = selectedPlane(); if (!pl) return;
    record();
    pl.objects.filter(o => o.model === 'pastedimage').forEach(o => renderer?.clearPastedTexture(o.id));
    pl.objects = [];
    state.selectedObjId = null;
    renderPlaneCard(); renderSidebar(); redraw();
  });
  document.getElementById('sl-plane-del').addEventListener('click', () => {
    const pl = selectedPlane(); if (!pl) return;
    removePlane(pl.id); renderPlaneCard(); renderSidebar(); redraw();
  });
  document.getElementById('sl-plane-paste').addEventListener('click', () => {
    document.getElementById('sl-plane-file')?.click();
  });
  document.getElementById('sl-plane-prev').addEventListener('click', () => selectPlaneOffset(-1));
  document.getElementById('sl-plane-next').addEventListener('click', () => selectPlaneOffset(1));
  document.getElementById('sl-plane-file').addEventListener('change', e => {
    const pl = selectedPlane();
    const target = selectedPastedImageObj() ?? pl?.objects.find(o => o.model === 'pastedimage');
    const file = e.target.files?.[0];
    if (file && target) {
      // Leave a hybrid selected through its lens half; only re-select for a
      // standalone pasted-image object elsewhere on the plane.
      if (!target.hybridId) state.selectedObjId = target.id;
      _applyImageFile(file, target);
    }
    e.target.value = '';
  });
  attachPlaneCardHandlers(document.getElementById('sl-plane-canvas'));
  attachDrawerHandlers();
  // The pasted-image source's Load image button (the Object panel is rebuilt on
  // every render, so this listens on its container).
  document.getElementById('sl-obj-panel')?.addEventListener('click', e => {
    if (e.target.closest('[data-load-image]')) document.getElementById('sl-plane-file')?.click();
  });
  attachPaneHandlers();

  // Timeline z_max control (static DOM, wired once).
  const _zmaxEl = document.getElementById('sl-zmax');
  _zmaxEl.value = state.zMax;
  _zmaxEl.addEventListener('change', e => setZMax(parseFloat(e.target.value)));
  _attachScrub(_zmaxEl, { lo: 0.1, hi: 10, onChange: setZMax });
  const _dzmaxEl = document.getElementById('sl-drawer-zmax');
  if (_dzmaxEl) {
    _dzmaxEl.value = state.zMax.toFixed(2);
    _dzmaxEl.addEventListener('change', e => setZMax(parseFloat(e.target.value)));
    _attachScrub(_dzmaxEl, { lo: 0.1, hi: 10, step: 0.01, onChange: setZMax });
  }

  // Overlay chips: quick canvas-side toggles for the same state as the View tab.
  document.getElementById('sl-overlay-chips').addEventListener('click', e => {
    const btn = e.target.closest('button[data-flag]');
    if (!btn) return;
    const flag = btn.dataset.flag;
    state[flag] = !state[flag];
    updateOverlayChips();
    if (activeTab === 'view') renderSidebar();
    redraw();
  });

  // Zoom cluster + wheel + pinch.
  attachZoomHandlers(document.getElementById('sl-image-wrap'));

  const _VIZ_LABELS ={ '0':'Lensed image','1':'Convergence κ','2':'Shear γ','3':'Magnification |μ|','5':'Deflection |α|','6':'Fermat potential φ','7':'Parity','8':'Image number','9':'Delensed image' };
  const _VIZ_LABELS_SHORT = { '0':'[I] Lensed image','1':'[K] Convergence κ','2':'[G] Shear γ','3':'[M] Magnification |μ|','5':'[A] Deflection |α|','6':'[T] Fermat potential φ','7':'[P] Parity','8':'[N] Image number','9':'[U] Delensed image' };
  function _setVizOptionLabels(withShortcuts) {
    const sel = document.getElementById('sl-viz-mode');
    if (!sel) return;
    const map = withShortcuts ? _VIZ_LABELS_SHORT : _VIZ_LABELS;
    for (const opt of sel.options) if (map[opt.value]) opt.textContent = map[opt.value];
  }
  document.getElementById('sl-viz-mode')?.addEventListener('mousedown', () => _setVizOptionLabels(true));
  document.getElementById('sl-viz-mode')?.addEventListener('change', e => {
    _setVizOptionLabels(false);
    e.target.blur();  // keep letter shortcuts (K/G/M/A/I/T/P/N/U) from hitting the select's type-ahead
    setVizMode(parseInt(e.target.value, 10));
  });
  document.getElementById('sl-viz-mode')?.addEventListener('blur', () => _setVizOptionLabels(false));

  attachAxisHandlers();
  attachImageHandlers(document.getElementById('sl-image-wrap'));

  // Performance warning badge (bottom-right of image). Lives in the persistent
  // #app markup, so wire it once here rather than in the per-render handler block.
  const _perfBtn = document.getElementById('sl-perf-warn');
  const _perfPop = document.getElementById('sl-perf-pop');
  _perfBtn?.addEventListener('pointerdown', e => e.stopPropagation()); // don't start an object drag
  _perfBtn?.addEventListener('click', e => {
    e.stopPropagation();
    if (_perfPop) _perfPop.style.display = _perfPop.style.display === 'none' ? '' : 'none';
  });
  // The × dismisses the warning for the rest of the session: hide the badge and
  // popover now, and reportPerf() will keep them hidden regardless of frame time.
  document.getElementById('sl-perf-dismiss')?.addEventListener('click', e => {
    e.stopPropagation();
    _perfWarnDismissed = true;
    _perfWarnOn = false;
    if (_perfPop) _perfPop.style.display = 'none';
    if (_perfBtn) _perfBtn.style.display = 'none';
  });
  document.addEventListener('click', e => {
    if (_perfPop && _perfPop.style.display !== 'none' &&
        !_perfPop.contains(e.target) && e.target !== _perfBtn) {
      _perfPop.style.display = 'none';
    }
  });

  // Object display-limit warning (top-left of image). Badge is shown/hidden by
  // reportObjectCap() based on live count; clicking it toggles the explanation.
  const _capBtn = document.getElementById('sl-cap-warn');
  const _capPop = document.getElementById('sl-cap-pop');
  _capBtn?.addEventListener('pointerdown', e => e.stopPropagation()); // don't start an object drag
  _capBtn?.addEventListener('click', e => {
    e.stopPropagation();
    if (_capPop) _capPop.style.display = _capPop.style.display === 'none' ? '' : 'none';
  });
  // The × dismisses the warning for the rest of the session: hide the badge and
  // popover now, and reportObjectCap() will keep them hidden regardless of count.
  document.getElementById('sl-cap-dismiss')?.addEventListener('click', e => {
    e.stopPropagation();
    _capWarnDismissed = true;
    if (_capPop) _capPop.style.display = 'none';
    if (_capBtn) _capBtn.style.display = 'none';
  });
  document.addEventListener('click', e => {
    if (_capPop && _capPop.style.display !== 'none' &&
        !_capPop.contains(e.target) && e.target !== _capBtn && !_capBtn?.contains(e.target)) {
      _capPop.style.display = 'none';
    }
  });

  // Detector resolution warning, stacked above the object-cap badge. Same
  // badge / popover / dismiss behaviour; reportDetector() drives visibility.
  const _resBtn = document.getElementById('sl-res-warn');
  const _resPop = document.getElementById('sl-res-pop');
  _resBtn?.addEventListener('pointerdown', e => e.stopPropagation());
  _resBtn?.addEventListener('click', e => {
    e.stopPropagation();
    if (_resPop) _resPop.style.display = _resPop.style.display === 'none' ? '' : 'none';
  });
  document.getElementById('sl-res-dismiss')?.addEventListener('click', e => {
    e.stopPropagation();
    _resWarnDismissed = true;
    if (_resPop) _resPop.style.display = 'none';
    if (_resBtn) _resBtn.style.display = 'none';
  });
  document.addEventListener('click', e => {
    if (_resPop && _resPop.style.display !== 'none' &&
        !_resPop.contains(e.target) && e.target !== _resBtn && !_resBtn?.contains(e.target)) {
      _resPop.style.display = 'none';
    }
  });

  // Ruler tool: toggle activates the crosshair; the × clears all measurements.
  // Handle the tap on the button's own pointerdown and stopPropagation, so the
  // image-wrap beneath never sees it. This is essential on touch: while the ruler
  // is armed, if the wrap sees the pointerdown it calls setPointerCapture and
  // steals the pointer, so the follow-up pointerup/click lands on the wrap and
  // the button never fires — which is why the ruler couldn't be toggled off on
  // mobile. Firing on pointerdown also sidesteps the unreliable synthesized
  // click. Works identically for mouse and touch.
  const _onTap = (id, fn) => {
    const el = document.getElementById(id);
    el?.addEventListener('pointerdown', e => {
      if (e.button != null && e.button !== 0 && e.pointerType === 'mouse') return;
      e.preventDefault();
      e.stopPropagation();
      fn();
    });
  };
  _onTap('sl-ruler-btn', toggleRulerTool);
  _onTap('sl-ruler-del', deleteSelectedRuler);
  _onTap('sl-ruler-clear', () => {
    state.rulers = []; state.rulerDraft = null; state.selectedRulerId = null;
    updateRulerUI(); drawOverlay();
  });
  updateRulerUI();

  // Paste handler, two cases (image-paste takes priority so it never breaks):
  //  1. A pastedimage object is selected AND the clipboard holds an image → load it.
  //  2. Otherwise, paste a copy of the internally-copied object (Cmd/Ctrl+C).
  document.addEventListener('paste', e => {
    const obj = selectedPastedImageObj();
    if (obj) {
      const items = e.clipboardData?.items;
      if (items) {
        for (const item of items) {
          if (item.type.startsWith('image/')) { _applyImageFile(item.getAsFile(), obj); return; }
        }
      }
    }
    // Object paste — but don't hijack a normal text paste into a focused field.
    const tag = document.activeElement?.tagName || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (_objClipboard) { e.preventDefault(); pasteCopiedObject(); }
  });

  // ── Undo / redo wiring ────────────────────────────────────────────────────
  // Gesture boundaries on the persistent containers: any pointer-driven scene
  // edit inside them becomes one undo step; selection/ruler interactions produce
  // no entry (the scene signature is unchanged).
  _attachHistoryBoundary(document.getElementById('sl-image-wrap'));
  _attachHistoryBoundary(document.getElementById('sl-axis-canvas'));
  _attachHistoryBoundary(document.getElementById('sl-planes'));
  _attachHistoryBoundary(document.getElementById('sl-obj-panel'));
  // Arrow-key nudge: beginAction() fired on the first keydown; commit on release.
  document.addEventListener('keyup', e => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' ||
        e.key === 'ArrowUp'   || e.key === 'ArrowDown') commitAction();
  });

  // Arrow keys on a focused linear slider nudge by one count of the last digit its
  // readout shows, not by the step attribute (which stays as the drag quantum).
  // Sliders whose readout has fixed decimals declare them via data-disp-dec; the
  // rest show fmtP(value). Log-position sliders (data-log-range) keep the native
  // step — their 1/1000-of-range position unit already scales with magnitude.
  // Dispatching input+change mirrors the events a native nudge fires, so value
  // listeners and the focusin/change undo boundaries behave identically.
  document.addEventListener('keydown', e => {
    const inp = e.target;
    if (!(inp instanceof HTMLInputElement) || inp.type !== 'range' || inp.dataset.logRange) return;
    const dir = (e.key === 'ArrowRight' || e.key === 'ArrowUp')   ?  1
              : (e.key === 'ArrowLeft'  || e.key === 'ArrowDown') ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    const v   = parseFloat(inp.value);
    const dec = inp.dataset.dispDec !== undefined ? +inp.dataset.dispDec : _fmtPDecimals(v);
    const inc = 10 ** -dec;
    // Snap onto the readout's grid (an off-grid value from a loaded config moves
    // to the adjacent grid point), then clear float dust and clamp to the range.
    let nv = +(Math.round((v + dir * inc) / inc) * inc).toFixed(6);
    nv = Math.min(parseFloat(inp.max), Math.max(parseFloat(inp.min), nv));
    inp.value = String(nv);
    inp.dispatchEvent(new Event('input',  { bubbles: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  });

  // Drag/click quantisation for the same sliders. Their markup uses step="any"
  // because a numeric step would snap fine keyboard-nudged values back onto its
  // grid on every assignment and re-render; the coarse drag feel is preserved by
  // snapping trusted (pointer/native) edits to the declared drag step here, in
  // the capture phase so the value listeners below only ever see snapped values.
  // Synthetic events (the arrow-key nudge above) are untrusted and pass through.
  document.addEventListener('input', e => {
    const inp = e.target;
    if (!e.isTrusted || !(inp instanceof HTMLInputElement) || inp.type !== 'range') return;
    const s = parseFloat(inp.dataset.dragStep || '');
    if (!isFinite(s) || s <= 0) return;
    const min = parseFloat(inp.min);
    const v   = parseFloat(inp.value);
    const snapped = Math.min(parseFloat(inp.max), +(min + Math.round((v - min) / s) * s).toFixed(6));
    if (snapped !== v) inp.value = String(snapped);
  }, true);
  document.getElementById('sl-undo')?.addEventListener('click', undo);
  document.getElementById('sl-redo')?.addEventListener('click', redo);
  updateUndoRedoButtons();

  // Global keyboard: Delete/Backspace removes selected object; Esc deselects.
  document.addEventListener('keydown', e => {
    const tag  = (document.activeElement?.tagName) || '';
    const type = (document.activeElement?.type)    || '';
    // Allow shortcuts when a range slider has focus (range inputs don't consume C/R/etc).
    if ((tag === 'INPUT' && type !== 'checkbox' && type !== 'range') || tag === 'TEXTAREA') return;

    // Cmd/Ctrl+C copies the selected object (whole hybrid if applicable). The
    // matching paste is handled in the 'paste' event so it coexists with the
    // pasted-image workflow. Plain 'c' (no modifier) still toggles critical curves.
    if ((e.metaKey || e.ctrlKey) && (e.key === 'c' || e.key === 'C')) {
      if (selectedObj()) { e.preventDefault(); copySelectedObject(); }
      return;
    }

    // Undo / redo (scene edits). Placed after the input guard above, so while a
    // text field is focused the browser's own text undo still applies.
    if ((e.metaKey || e.ctrlKey) && (e.key === 'z' || e.key === 'Z')) {
      e.preventDefault();
      e.shiftKey ? redo() : undo();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && (e.key === 'y' || e.key === 'Y')) {
      e.preventDefault(); redo(); return;
    }

    // Arrow keys nudge the selected object; skip if any input has focus
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' ||
        e.key === 'ArrowUp'   || e.key === 'ArrowDown') {
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      const obj = selectedObj(), pl = selectedLayer();
      if (!obj || !pl) return;
      e.preventDefault();
      // Reset timer on the first press; use elapsed time to pick speed tier.
      // Snapshot once at the start of a nudge; commitAction() on keyup groups the
      // whole hold (with acceleration) into a single undo step.
      if (!e.repeat) { _arrowKeyStart = Date.now(); beginAction(); }
      const held = Date.now() - _arrowKeyStart;
      const nudge = held < 400 ? 0.01 : held < 1200 ? 0.04 : 0.12;
      if (e.key === 'ArrowLeft')  obj.cx -= nudge;
      if (e.key === 'ArrowRight') obj.cx += nudge;
      if (e.key === 'ArrowUp')    obj.cy += nudge;
      if (e.key === 'ArrowDown')  obj.cy -= nudge;
      const _kp = hybridPartner(pl, obj);
      if (_kp) { _kp.cx = obj.cx; _kp.cy = obj.cy; }
      if (!recState.progInitialPos) {
        const el = document.getElementById('sl-prog-init-val');
        if (el) el.innerHTML = `(${obj.cx.toFixed(2)}, ${obj.cy.toFixed(2)}) <span class="sl-muted-note">(current)</span>`;
      }
      redrawPlaneCanvas(pl);
      renderSidebar();
      redraw();
      return;
    }

    if (e.key === 'h' || e.key === 'H') {
      const obj = selectedObj(), pl = selectedLayer();
      if (!obj || !pl) return;
      record();
      const partner = hybridPartner(pl, obj);
      if (partner) {
        const newHidden = !(obj.hidden && partner.hidden);
        obj.hidden = newHidden; partner.hidden = newHidden;
      } else {
        obj.hidden = !obj.hidden;
      }
      renderSidebar(); redraw();
      return;
    }
    if (e.key === '1' || e.key === '2' || e.key === '3') {
      setCanvasTool(e.key === '1' ? 'lens' : e.key === '2' ? 'source' : 'hybrid');
      return;
    }
    if (e.key === '4' && maskToolAvailable()) {
      setCanvasTool('mask');
      return;
    }
    if (e.key === 'o' || e.key === 'O') {
      const pl = selectedPlane();
      if (!pl) return;
      record();
      pl.objects.filter(o => o.model === 'pastedimage').forEach(o => renderer?.clearPastedTexture(o.id));
      pl.objects = [];
      state.selectedObjId = null;
      renderPlaneCard(); renderSidebar(); redraw();
      return;
    }
    if (e.key === 'x' || e.key === 'X') {
      const pl = selectedPlane();
      if (!pl) return;
      record();
      removePlane(pl.id); renderPlaneCard(); renderSidebar(); redraw();
      return;
    }
    if ((e.key === ',' || e.key === '.') && !e.metaKey && !e.ctrlKey && !e.altKey && _splitAllowed()) {
      // Previous / next panel of the right-hand icon bar, wrapping around.
      const n = INSPECTOR_CATS.length;
      const i = INSPECTOR_CATS.findIndex(c => c.key === activeCat);
      setInspectorCat(INSPECTOR_CATS[(i + (e.key === '.' ? 1 : -1) + n) % n].key);
      return;
    }
    if ((e.key === '[' || e.key === ']') && !e.metaKey && !e.ctrlKey && !e.altKey) {
      selectPlaneOffset(e.key === '[' ? -1 : 1);  // previous / next plane along the z-sorted list
      return;
    }
    if (e.key === 'r' || e.key === 'R') {
      recState.active ? stopRecording() : startRecording();
      return;
    }
    if ((e.key === 'l' || e.key === 'L') && !e.metaKey && !e.ctrlKey && !e.altKey) {
      toggleRulerTool();  // arm/disarm the ruler tool (r is taken by recording)
      return;
    }
    if ((e.key === 'c' || e.key === 'C') && !e.metaKey && !e.ctrlKey) {
      const either = state.showCritCurves || state.showCaustics;
      state.showCritCurves = !either;
      state.showCaustics   = !either;
      renderSidebar(); _syncPaneChips(); redraw();
      return;
    }
    if ((e.key === 'd' || e.key === 'D') && !e.metaKey && !e.ctrlKey && !e.altKey) {
      toggleTheme();
      return;
    }
    if ((e.key === 'f' || e.key === 'F') && !e.metaKey && !e.ctrlKey && !e.altKey) {
      setPresenting(!_presenting);
      return;
    }
    if (e.key === 'Escape' && _presenting) { setPresenting(false); return; }
    if (e.key === '?' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      toggleKbdOverlay();
      return;
    }
    // Visualization mode shortcuts: toggle on/off; pressing the same key again returns to image.
    const VIZ_KEYS = { k: 1, K: 1, g: 2, G: 2, m: 3, M: 3, a: 5, A: 5, i: 0, I: 0, t: 6, T: 6, p: 7, P: 7, n: 8, N: 8, u: 9, U: 9, b: 10, B: 10, s: 11, S: 11 };
    if (e.key in VIZ_KEYS) {
      setVizMode(VIZ_KEYS[e.key]);
      return;
    }
    if (e.key === 'Escape') {
      // 1. Deselect a selected ruler. 2. Else disarm the ruler tool if armed
      // (measurements stay; clear them with the buttons). 3. Else return the
      // plane-viewer tool to select. 4. Else deselect object.
      if (state.selectedRulerId) {
        state.selectedRulerId = null;
        updateRulerUI(); drawOverlay();
        return;
      }
      if (state.rulerActive) {
        toggleRulerTool();  // rulerActive is true here, so this turns it off
        return;
      }
      if (state.addMode !== 'select') {
        setCanvasTool('select');
        return;
      }
      state.selectedObjId = null;
      renderSidebar(); renderPlaneCard(); redraw();
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      // A selected ruler takes priority over the selected object.
      if (state.selectedRulerId) { deleteSelectedRuler(); return; }
      const pl = selectedPlane();
      if (!pl) return;
      deleteSelectedObject();
    }
  });
}

// ── Plane-viewer tools (no-tool / add-lens / add-source / add-hybrid) ─────────
// The chosen tool decides what a click on the VIEWER canvas does: with no tool
// active ('select') clicks only pick and drag objects; L/S/H place an object of
// that type on an empty-space click. There is no explicit select button — the
// L/S/H buttons toggle, so clicking the active tool (or Esc) returns to the
// no-tool state where clicks/taps never create an object. The main image is
// always selection-only; objects there can be dragged but never created.
function setCanvasTool(tool) {
  if (tool === 'mask' && !maskToolAvailable()) return;
  // Clicking the already-active creation tool toggles it back off (no-tool).
  state.addMode = (tool === state.addMode && tool !== 'select') ? 'select' : tool;
  // Placing and measuring both take clicks on the image: one tool at a time.
  if (state.addMode !== 'select' && state.rulerActive) {
    state.rulerActive = false; state.rulerDraft = null;
    updateRulerUI(); drawOverlay();
  }
  updateCanvasTools();
}

// Masks cut the observation, so the mask tool is offered while there is one. Masks
// already placed stay visible and editable in every view (masksShown).
function maskToolAvailable() {
  return !!state.obsCanvas;
}

function updateCanvasTools() {
  if (state.addMode === 'mask' && !maskToolAvailable()) state.addMode = 'select';
  document.querySelectorAll('.sl-ctool-btn[data-tool]').forEach(b => {
    b.classList.toggle('active', state.addMode === b.dataset.tool);
    if (b.dataset.tool === 'mask') b.style.display = maskToolAvailable() ? '' : 'none';
  });
  document.querySelectorAll('.sl-tool-btn[data-tool]').forEach(b => {
    b.classList.toggle('active', state.addMode === b.dataset.tool);
    b.setAttribute('aria-pressed', state.addMode === b.dataset.tool ? 'true' : 'false');
    if (b.dataset.tool === 'mask') b.style.display = maskToolAvailable() ? '' : 'none';
  });
  _updatePlaceHint();
}

// Select the previous/next plane along the z-sorted list (plane-viewer arrows,
// the [ / ] keyboard shortcuts, and the mobile swipe gesture).
function selectPlaneOffset(dir) {
  if (!state.planes.length) return;
  const idx = state.planes.findIndex(p => p.id === state.selectedPlaneId);
  const ni  = idx < 0 ? (dir > 0 ? 0 : state.planes.length - 1)
                      : Math.min(state.planes.length - 1, Math.max(0, idx + dir));
  const pl  = state.planes[ni];
  if (!pl || pl.id === state.selectedPlaneId) return;
  state.selectedPlaneId = pl.id;
  state.selectedObjId   = pl.objects[0]?.id ?? null;
  clearRulerSelectionForObject();
  renderPlaneCard(); renderSidebar(); drawAxisCanvas(); redraw();
}

// ── Rail tabs ─────────────────────────────────────────────────────────────────
// One tab system for desktop and mobile. Sets the active rail tab, shows its
// content container, and stamps .sl-body[data-tab] (the mobile/short-height CSS
// gates the timeline on that attribute).
function setRailTab(tab) {
  activeTab = tab;
  document.querySelectorAll('.sl-rail-tab-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.tab === tab));
  // The mobile-only Object tab shares the Scene container; the mobile CSS gates
  // which of its children (object panel vs plane viewer) is visible via data-tab.
  const container = tab === 'object' ? 'scene' : tab;
  for (const t of ['scene', 'view', 'export', 'quality'])
    document.getElementById(`sl-tab-${t}`)?.classList.toggle('active', t === container);
  const body = document.querySelector('.sl-body');
  if (body) body.dataset.tab = tab;
  // Keep the desktop category switcher in step when a tab is chosen directly
  // (the tour, the mobile tab bar): a category that lives in another tab gives
  // way to that tab's default one.
  const catTab = INSPECTOR_CATS.find(c => c.key === activeCat)?.tab;
  if (catTab !== container) activeCat = INSPECTOR_CATS.find(c => c.tab === container)?.key ?? 'object';
  _syncSwitcher();
  renderSidebar();
  // Hidden canvases can't measure themselves; redraw once the tab reveals them.
  if (container === 'scene') requestAnimationFrame(() => { drawAxisCanvas(); renderPlaneCard(); });
}

// ── Placement-tool icons ─────────────────────────────────────────────────────
// Each is the shape of that object's marker (drawShapeMarker): lens ▲, source ▼,
// hybrid ◆, mask ●.
const _toolIcon = (d, size = 16) => `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const TOOL_ICON_PATHS = {
  lens:   '<path d="M8 2.6l5.4 9.4H2.6z" fill="currentColor" stroke="none"/>',
  source: '<path d="M8 13.4l5.4-9.4H2.6z" fill="currentColor" stroke="none"/>',
  hybrid: '<path d="M8 2.2L13.8 8 8 13.8 2.2 8z" fill="currentColor" stroke="none"/>',
  mask:   '<circle cx="8" cy="8" r="4.6" fill="currentColor" stroke="none"/>',
};
const toolIcon = (tool, size) => _toolIcon(TOOL_ICON_PATHS[tool], size);

// ── Inspector categories (desktop switcher) ──────────────────────────────────
// The right-hand icon bar. Each category shows one rail tab; the five view
// categories share the View tab and filter its sections by their data-cat
// wrappers (.sl-cat), so renderViewPanel() stays a single template. The first
// category of each tab is the one a bare setRailTab(tab) falls back to.
// The observer's eye, as in a ray diagram: a "<" (the lids) with a small arc (the
// eyeball) set inside it, looking right along the line of sight. 16-unit box.
const OBS_EYE_PATHS = '<path d="M12.5 3.2L3 8l9.5 4.8"/><path d="M9 4.97A3.5 3.5 0 0 1 9 11.03"/>';
const _catIcon = d => `<svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const INSPECTOR_CATS = [
  { key: 'object',     tab: 'scene',   label: 'Object',
    icon: _catIcon('<path d="M8 2.5L14 13H2z"/>') },
  { key: 'view',       tab: 'view',    label: 'View: field, overlays and the active view\'s settings',
    icon: _catIcon('<circle cx="8" cy="8" r="6"/><path d="M8 2a6 6 0 010 12z" fill="currentColor"/>') },
  { key: 'colors',     tab: 'view',    label: 'Colors: color map, field, annotations, and line art',
    icon: _catIcon('<path d="M8 2a6 6 0 100 12c.9 0 1.4-.6 1.4-1.3 0-.8-.7-1.1-.7-1.8 0-.7.6-1.2 1.3-1.2H11.4A2.6 2.6 0 0014 7.1C14 4.2 11.3 2 8 2z"/><circle cx="5" cy="7.2" r=".9" fill="currentColor" stroke="none"/><circle cx="7.4" cy="4.8" r=".9" fill="currentColor" stroke="none"/><circle cx="10.4" cy="5.4" r=".9" fill="currentColor" stroke="none"/>') },
  { key: 'background', tab: 'view',    label: 'Background image',
    icon: _catIcon('<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M2 11l4-4 3 3 2-2 3 3"/>') },
  // The observer's eye, as drawn at the start of the scene drawer's strip.
  { key: 'observation', tab: 'view',   label: 'Observation: the observed image, masks and delensing',
    icon: _catIcon(OBS_EYE_PATHS) },
  { key: 'instrument', tab: 'view',    label: 'Instrument',
    icon: _catIcon('<rect x="2.5" y="2.5" width="11" height="11"/><path d="M2.5 6.2h11M2.5 9.8h11M6.2 2.5v11M9.8 2.5v11"/>') },
  { key: 'export',     tab: 'export',  label: 'Export',
    icon: _catIcon('<path d="M8 2v8M4.5 6.5L8 10l3.5-3.5M2.5 13.5h11"/>') },
  // The gear the old rail tab bar used.
  { key: 'settings',   tab: 'quality', label: 'Settings: cosmology and quality',
    icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>' },
];
const _CAT_TITLES = { object: 'Object', view: 'View', colors: 'Colors', background: 'Background image',
                      instrument: 'Instrument', export: 'Export', settings: 'Settings' };
const _VIZ_NAMES  = { 0: 'Lensed image', 1: 'Convergence κ', 2: 'Shear γ', 3: 'Magnification |μ|', 5: 'Deflection |α|',
                      6: 'Fermat potential φ', 7: 'Parity', 8: 'Image number', 9: 'Delensed image',
                      10: 'Source magnification', 11: 'Unlensed' };
let activeCat = 'object';

function setInspectorCat(cat) {
  const c = INSPECTOR_CATS.find(x => x.key === cat);
  if (!c) return;
  activeCat = cat;
  setRailTab(c.tab);   // shows the tab, then _syncSwitcher() stamps the filter
  document.getElementById(`sl-tab-${c.tab}`)?.scrollTo(0, 0);
}

function _syncSwitcher() {
  document.querySelectorAll('#sl-switcher .sl-cat-btn').forEach(b => {
    const on = b.dataset.cat === activeCat;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  const view = document.getElementById('sl-tab-view');
  if (view) view.dataset.cat = INSPECTOR_CATS.find(c => c.key === activeCat)?.tab === 'view' ? activeCat : '';
  const title = document.getElementById('sl-insp-title');
  if (title) title.textContent = _CAT_TITLES[activeCat] ?? '';
  // The desktop CSS keys the panel's title treatment on the category.
  const rail = document.getElementById('sl-rail');
  if (rail) rail.dataset.cat = activeCat;
  document.getElementById('sl-dobs')?.classList.toggle('sl-dcard-sel', activeCat === 'observation');
}

// ── Scene drawer (desktop) ───────────────────────────────────────────────────
// One card per plane in z order, under a line-of-sight strip in the drawer's
// header that marks every plane at its true redshift. Every card is its viewer
// and z; the selected plane's redshift box and actions sit in one fixed panel at
// the drawer's right (#sl-dplane). The placement tools are the column at the left
// of the window (#sl-toolcol), shared by every viewer and the main image. Cards are keyed by
// plane id and updated in place, never rebuilt: each owns a plane-viewer canvas
// whose pointer handlers may be mid-drag when a render comes through.
const _drawerCards = new Map();   // plane id → { el, canvas }
let   _drawerOpen  = true;
try { _drawerOpen = localStorage.getItem('caustica-drawer') !== 'closed'; } catch (_) {}
let   _sightHot    = null;        // plane under the pointer, on the strip or its card
// The observation's card shows only once the strip's eye is clicked, and hides
// again on the next click. It starts hidden every time the app opens.
let   _obsCardOpen = false;
let   _sightDrag   = null;        // { id, top, x0, moved } while a strip mark is dragged
let   _sightAdd    = null;        // { x0, z } while a press on a blank stretch of the strip is held
let   _sightGhost  = null;        // z under the pointer on a blank stretch (a click adds a plane there)
let   _sightZsDrag = null;        // { top, x0, moved } while the z_s ref line is dragged
let   _sightZsHot  = false;       // the pointer is on the z_s ref line

const _PLANE_TITLES = { lens: 'Lens plane', source: 'Source plane', hybrid: 'Lens + source', empty: 'Empty plane' };

// The drawer is display:none on phones and when tucked away; its viewers are
// only worth drawing when they can be seen (a hidden canvas can't measure itself).
function _drawerShown() {
  return _drawerOpen && !!document.getElementById('sl-drawer')?.offsetParent;
}

function _drawerPlaneById(id) { return state.planes.find(p => p.id === id) ?? null; }

function _makeDrawerCard(pl) {
  const el = document.createElement('section');
  el.className = 'sl-dcard';
  el.dataset.planeId = pl.id;
  el.innerHTML = `
    <div class="sl-dcard-view">
      <canvas class="sl-dcard-canvas"></canvas>
      <span class="sl-dcard-zlabel" aria-hidden="true"></span>
    </div>`;
  const canvas = el.querySelector('canvas');
  attachPlaneCardHandlers(canvas, { getPlane: () => _drawerPlaneById(pl.id), swipe: false });
  // Hovering a card lights its mark on the line-of-sight strip.
  el.addEventListener('pointerenter', () => _setSightHot(pl.id));
  el.addEventListener('pointerleave', () => _setSightHot(null));
  return { el, canvas };
}

// The far end of the redshift axis (the drawer strip and the phone timeline).
// It never cuts off a plane: it stays at or above the farthest one.
function setZMax(v) {
  if (!isFinite(v) || v <= 0) return;
  const far = state.planes.reduce((m, p) => Math.max(m, p.z), 0);
  state.zMax = Math.min(10, Math.max(Math.round(v * 100) / 100, Math.ceil(far * 100) / 100, 0.1));
  const zm = document.getElementById('sl-zmax');
  if (zm && document.activeElement !== zm) zm.value = +state.zMax.toFixed(2);
  const dz = document.getElementById('sl-drawer-zmax');
  if (dz && document.activeElement !== dz) dz.value = state.zMax.toFixed(2);
  drawAxisCanvas(); renderSightLine();
}

function _drawerApplyZ(id, v) {
  const pl = _drawerPlaneById(id);
  if (!pl || !isFinite(v)) return;
  const z = Math.max(0.01, Math.min(10, Math.round(v * 100) / 100));
  // A redshift typed past the strip's end carries z_max along rather than being
  // clamped (a drag on the strip stays within it).
  if (z > state.zMax) setZMax(Math.ceil(z));
  pl.z = z;
  state.planes.sort((a, b) => a.z - b.z);
  invalidateDistances();
  drawAxisCanvas(); renderPlaneCard(); redraw();
  if (id === state.selectedPlaneId) {
    const zEl = document.querySelector('#sl-obj-panel .sl-params-z');
    if (zEl) zEl.textContent = `z: ${pl.z.toFixed(2)}`;
    updateThetaEReadout();
  }
}

function renderDrawer() {
  const host = document.getElementById('sl-drawer-cards');
  if (!host) return;
  const drawer = document.getElementById('sl-drawer');
  drawer.classList.toggle('sl-drawer-closed', !_drawerOpen);
  for (const b of [document.getElementById('sl-drawer-handle'), document.getElementById('sl-drawer-toggle')])
    b?.setAttribute('aria-expanded', _drawerOpen ? 'true' : 'false');

  // Drop cards whose plane is gone, then lay the rest out in z order.
  const live = new Set(state.planes.map(p => p.id));
  for (const [id, c] of _drawerCards) if (!live.has(id)) { c.el.remove(); _drawerCards.delete(id); }
  if (_sightHot !== OBS_ID && !live.has(_sightHot)) _sightHot = null;
  const shown = _drawerShown();
  state.planes.forEach((pl, i) => {
    let c = _drawerCards.get(pl.id);
    if (!c) { c = _makeDrawerCard(pl); _drawerCards.set(pl.id, c); }
    // Into z order, moving a card only when it is out of place: a moved node loses
    // the pointer capture of a press in its viewer, and the release with it.
    if (host.children[i] !== c.el) host.insertBefore(c.el, host.children[i] ?? null);
    const sel  = pl.id === state.selectedPlaneId;
    const type = planeEffectiveType(pl);
    c.el.classList.toggle('sl-dcard-sel', sel);
    c.el.classList.toggle('sl-dcard-hot', pl.id === _sightHot);
    c.el.dataset.effectiveType = type;
    c.el.setAttribute('aria-label', `${_PLANE_TITLES[type]} at z ${pl.z.toFixed(2)}${sel ? ', selected' : ''}`);
    c.canvas.setAttribute('aria-label', `Plane viewer: true positions on the ${_PLANE_TITLES[type].toLowerCase()} at z ${pl.z.toFixed(2)}`);
    c.el.querySelector('.sl-dcard-zlabel').textContent = `z ${pl.z.toFixed(2)}`;
    if (shown) drawPlaneCanvas(c.canvas, pl);
  });
  // The observation's card, fixed at the left while shown: outlined while its
  // panel is open.
  const oc = document.getElementById('sl-dobs');
  if (oc) {
    oc.hidden = !_obsCardOpen;
    oc.classList.toggle('sl-dcard-sel', activeCat === 'observation');
    oc.classList.toggle('sl-dcard-hot', _sightHot === OBS_ID);
    if (shown && _obsCardOpen) drawPlaneCanvas(document.getElementById('sl-dobs-canvas'), state.obs);
  }
  // The selected plane's controls sit in one fixed panel at the right, so the
  // cards are all one size and selecting a plane never reflows them.
  const sp = selectedPlane(), panel = document.getElementById('sl-dplane');
  if (panel) {
    panel.hidden = !sp;
    if (sp) {
      const type = planeEffectiveType(sp);
      panel.dataset.effectiveType = type;
      document.getElementById('sl-dplane-type').textContent = _PLANE_TITLES[type];
      const zIn = document.getElementById('sl-dplane-z');
      if (document.activeElement !== zIn) zIn.value = sp.z.toFixed(2);
    }
  }
  let empty = document.getElementById('sl-drawer-empty');
  if (!state.planes.length) {
    if (!empty) {
      empty = document.createElement('div');
      empty.id = 'sl-drawer-empty';
      empty.className = 'sl-drawer-empty';
      empty.innerHTML = 'No planes yet. Add one with <b>+ Plane</b>.';
    }
    host.appendChild(empty);
  } else empty?.remove();
  const dz = document.getElementById('sl-drawer-zmax');
  if (dz && document.activeElement !== dz) dz.value = state.zMax.toFixed(2);
  renderSightLine();
  _updatePlaceHint();
}

// ── Line-of-sight strip (drawer header) ──
// The observer at the left, then a mark per plane at its true redshift, so the
// spacing of the cards below can be read in z. The axis runs to z_max, set in
// the box at its right end (setZMax); it is frozen while a mark is dragged so
// the scale does not move under the pointer.
const _SIGHT_X0 = 22, _SIGHT_PAD_R = 8;
// Marks that would overlap step into a lane above, then below, the axis, with a
// stem down to their true redshift, so every plane stays visible and grabbable
// within the strip's height. _sightLaneY holds each mark's drawn height, which
// the hit test reads, so a click lands on what is drawn.
const _SIGHT_LANE_DY = 10, _SIGHT_LANE_SEP = 10;    // px: lane spacing, closest marks in one lane
let _sightLaneY = new Map();
function _sightAssignLanes(W, top) {
  // In z order, the dragged mark last, so a drag never shuffles the others.
  const dragId = _sightDrag?.id;
  const order  = state.planes.filter(p => p.id !== dragId);
  const dragged = state.planes.find(p => p.id === dragId);
  if (dragged) order.push(dragged);
  const placed = [], lanes = new Map();
  for (const pl of order) {
    const x = _sightX(pl.z, W, top);
    // The first lane with room (axis, above, below); failing that, the roomiest.
    let lane = 0, room = -1;
    for (const l of [0, -1, 1]) {
      const gap = placed.reduce((m, q) => q.lane === l ? Math.min(m, Math.abs(q.x - x)) : m, Infinity);
      if (gap >= _SIGHT_LANE_SEP) { lane = l; break; }
      if (gap > room) { room = gap; lane = l; }
    }
    placed.push({ x, lane });
    lanes.set(pl.id, lane);
  }
  return lanes;
}
function _sightTop() {
  return _sightDrag ? _sightDrag.top : _sightZsDrag ? _sightZsDrag.top : state.zMax;
}
function _sightX(z, W, top) { return _SIGHT_X0 + z / top * (W - _SIGHT_X0 - _SIGHT_PAD_R); }
function _sightZ(x, W, top) { return (x - _SIGHT_X0) / (W - _SIGHT_X0 - _SIGHT_PAD_R) * top; }

function renderSightLine() {
  const el = document.getElementById('sl-sight');
  if (!el || !el.offsetParent) return;
  const W = el.clientWidth, H = 28, y = 14;
  const top  = _sightTop();
  const tick = top <= 2 ? 0.5 : top <= 5 ? 1 : 2;
  const x1   = W - _SIGHT_PAD_R;
  const p = [`<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true">`,
    `<g class="sl-sight-obs${_sightHot === OBS_ID ? ' sl-sight-obs-hot' : ''}${_obsCardOpen ? ' sl-sight-obs-on' : ''}" transform="translate(0 ${y - 8})"><title>Observation (z = 0): click to ${_obsCardOpen ? 'hide' : 'show'} its card in the drawer</title>${OBS_EYE_PATHS}</g>`,
    `<path class="sl-sight-axis" d="M${_SIGHT_X0 - 6} ${y}H${x1}"/>`];
  for (let z = tick; z < top - 1e-9; z += tick) {
    const x = _sightX(z, W, top).toFixed(1);
    p.push(`<path class="sl-sight-tick" d="M${x} ${y - 3}V${y + 3}"/>`);
  }
  // A blank stretch under the pointer: a dashed mark where a click adds a plane.
  if (_sightGhost != null && !_sightDrag) {
    const x = _sightX(_sightGhost, W, top), s = 4;
    const right = x < W - 64;
    p.push(`<g class="sl-sight-ghost"><path d="M${x.toFixed(1)} ${y - s}l${s} ${s}l${-s} ${s}l${-s} ${-s}z"/>` +
      `<text x="${(x + (right ? 9 : -9)).toFixed(1)}" y="${y + 3.5}" text-anchor="${right ? 'start' : 'end'}">+ z ${_sightGhost.toFixed(2)}</text></g>`);
  }
  // The reference source redshift (View → Field, z_s ref): a hairline across the
  // strip under the marks, dashed while Auto. Dragging it sets a custom value.
  const zs = effectiveCritZs();
  if (zs > 0 && zs <= top + 1e-9) {
    const x = _sightX(zs, W, top), auto = state.critZs === null;
    const right = x < W - 30;
    p.push(`<g class="sl-sight-zs${auto ? ' sl-sight-zs-auto' : ''}${_sightZsHot || _sightZsDrag ? ' sl-sight-zs-hot' : ''}">` +
      `<title>z_s ref ${zs.toFixed(2)} (${auto ? 'auto' : 'custom'}): the source redshift the critical curves and caustics are drawn for. Drag to set it; double-click for Auto.</title>` +
      `<path d="M${x.toFixed(1)} 1V${H - 1}"/>` +
      `<text x="${(x + (right ? 3 : -3)).toFixed(1)}" y="8" text-anchor="${right ? 'start' : 'end'}">z<tspan dy="2" font-size="7">s</tspan></text></g>`);
  }
  const lanes = _sightAssignLanes(W, top);
  _sightLaneY = new Map([...lanes].map(([id, l]) => [id, y + l * _SIGHT_LANE_DY]));
  // Stems first, so marks sit over them: from a lane's mark to a dot on the axis
  // at the plane's true redshift.
  for (const pl of state.planes) {
    const ly = _sightLaneY.get(pl.id);
    if (ly === y) continue;
    const x = _sightX(pl.z, W, top).toFixed(1), type = planeEffectiveType(pl);
    const col = type === 'empty' ? 'currentColor' : typeColorHex(type);
    p.push(`<g class="sl-sight-stem" stroke="${col}" fill="${col}"><path d="M${x} ${y}V${(ly + (ly < y ? 3.6 : -3.6)).toFixed(1)}"/><circle cx="${x}" cy="${y}" r="1.6" stroke="none"/></g>`);
  }
  // Selected and hovered marks are drawn last so they sit on top of a neighbour.
  const order = [...state.planes].sort((a, b) =>
    (a.id === state.selectedPlaneId) - (b.id === state.selectedPlaneId) || (a.id === _sightHot) - (b.id === _sightHot));
  for (const pl of order) {
    const x   = _sightX(pl.z, W, top), ly = _sightLaneY.get(pl.id);
    const sel = pl.id === state.selectedPlaneId, hot = pl.id === _sightHot;
    const s   = (hot ? 4.8 : 4) * (ly === y ? 1 : 0.9);   // a little smaller off the axis
    const type = planeEffectiveType(pl);
    const fill = type === 'empty' ? 'none' : typeColorHex(type);
    p.push(`<g><title>${_PLANE_TITLES[type]}, z ${pl.z.toFixed(2)}</title>` +
      (sel ? `<circle class="sl-sight-ring" cx="${x.toFixed(1)}" cy="${ly}" r="${s + 3.4}" stroke="${typeColorHex(type)}"/>` : '') +
      `<path d="M${x.toFixed(1)} ${ly - s}l${s} ${s}l${-s} ${s}l${-s} ${-s}z" fill="${fill}" stroke="${type === 'empty' ? 'currentColor' : fill}" stroke-width="1.2"/></g>`);
  }
  p.push('</svg>');
  el.innerHTML = p.join('');
}

function _setSightHot(id) {
  if (_sightHot === id) return;
  _sightHot = id;
  for (const [pid, c] of _drawerCards) c.el.classList.toggle('sl-dcard-hot', pid === id);
  document.getElementById('sl-dobs')?.classList.toggle('sl-dcard-hot', id === OBS_ID && _obsCardOpen);
  renderSightLine();
}

// The plane whose mark is nearest the pointer, within reach of it.
function _sightHit(e) {
  const el = document.getElementById('sl-sight');
  const r  = el.getBoundingClientRect();
  // The app may be CSS-scaled (1.3× on desktop): work in the strip's own units.
  const k  = el.clientWidth / r.width;
  const mx = (e.clientX - r.left) * k, my = (e.clientY - r.top) * k;
  const top = _sightTop();
  let best = null, bestD = 9;
  for (const pl of state.planes) {
    const d = Math.hypot(mx - _sightX(pl.z, el.clientWidth, top), my - (_sightLaneY.get(pl.id) ?? 14));
    if (d < bestD || (d === bestD && pl.id === state.selectedPlaneId)) { bestD = d; best = pl; }
  }
  return best;
}

// Whether the pointer is on the z_s ref line (within a few pixels of it).
function _sightZsHit(e) {
  const el = document.getElementById('sl-sight');
  const r  = el.getBoundingClientRect();
  const mx = (e.clientX - r.left) * el.clientWidth / r.width;
  const top = _sightTop(), zs = effectiveCritZs();
  return zs > 0 && zs <= top + 1e-9 && Math.abs(mx - _sightX(zs, el.clientWidth, top)) <= 4;
}
// A z_s ref set from the strip: custom from then on. The View panel's controls
// follow in place, so a drag does not rebuild the panel under them.
function _setZsFromSight(z) {
  state.critZs = z;
  const m = document.getElementById('sl-zs-mode');
  if (m) m.value = z === null ? 'auto' : 'custom';
  const g = document.getElementById('sl-crit-zs-gen');
  if (g) { g.value = effectiveCritZs().toFixed(2); g.disabled = z === null; }
  updateZsChip(); updateThetaEReadout(); redraw(); renderSightLine();
}

// Whether the pointer is on the observer's eye, at the strip's left end.
function _sightOnObserver(e) {
  const el = document.getElementById('sl-sight');
  const r  = el.getBoundingClientRect();
  return (e.clientX - r.left) * el.clientWidth / r.width < _SIGHT_X0 - 4;
}
// Open the Observation panel (from its card).
function _openObservationPanel() {
  setInspectorCat('observation');
  renderDrawer();
}
// Show or hide the observation's card (the strip's eye).
function setObsCardOpen(open) {
  _obsCardOpen = open;
  renderDrawer();
}

// The redshift of a blank stretch of the strip under the pointer, or null over a
// mark (_sightHit) or the observer.
function _sightBlankZ(e) {
  const el = document.getElementById('sl-sight');
  const r  = el.getBoundingClientRect();
  const mx = (e.clientX - r.left) * el.clientWidth / r.width;
  if (mx < _SIGHT_X0 - 4 || _sightHit(e)) return null;
  const top = _sightTop();
  return Math.max(0.01, Math.min(top, Math.round(_sightZ(mx, el.clientWidth, top) * 100) / 100));
}
function _setSightGhost(z) {
  if (_sightGhost === z) return;
  _sightGhost = z;
  renderSightLine();
}

// Add a plane at z and select it (+ Plane, and a click on a blank stretch of the strip).
function _drawerAddPlaneAt(z) {
  if (state.planes.length >= MAX_PLANES) { showToast(`Limit reached: at most ${MAX_PLANES} planes.`); return; }
  record();
  if (z > state.zMax) setZMax(Math.ceil(z));
  const pl = addPlane(z);
  state.selectedPlaneId = pl.id;
  state.selectedObjId   = null;
  renderPlaneCard(); renderSidebar(); drawAxisCanvas(); redraw();
  _drawerCards.get(pl.id)?.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function attachSightHandlers() {
  const el = document.getElementById('sl-sight');
  if (!el) return;
  el.addEventListener('pointermove', e => {
    // A release the strip never saw would leave a drag running with no button down.
    if ((_sightDrag || _sightAdd || _sightZsDrag) && e.pointerType === 'mouse' && !(e.buttons & 1)) end();
    if (_sightZsDrag) {
      e.preventDefault();
      if (!_sightZsDrag.moved && Math.abs(e.clientX - _sightZsDrag.x0) < 3) return;
      _sightZsDrag.moved = true;
      const r  = el.getBoundingClientRect();
      const mx = (e.clientX - r.left) * el.clientWidth / r.width;
      const top = _sightZsDrag.top;
      const z = Math.max(0.1, Math.min(top, Math.round(_sightZ(mx, el.clientWidth, top) * 100) / 100));
      if (z !== state.critZs) _setZsFromSight(z);
      return;
    }
    if (_sightAdd) {
      // A press on a blank stretch adds a plane only as a click: moving off cancels.
      if (Math.abs(e.clientX - _sightAdd.x0) >= 4) { _sightAdd = null; _setSightGhost(null); }
      return;
    }
    if (_sightDrag) {
      e.preventDefault();
      const pl = _drawerPlaneById(_sightDrag.id);
      const r  = el.getBoundingClientRect();
      const mx = (e.clientX - r.left) * el.clientWidth / r.width;
      if (!_sightDrag.moved && Math.abs(e.clientX - _sightDrag.x0) < 3) return;
      _sightDrag.moved = true;
      const z = Math.max(0.01, Math.min(_sightDrag.top, Math.round(_sightZ(mx, el.clientWidth, _sightDrag.top) * 100) / 100));
      if (!pl || z === pl.z) return;
      pl.z = z;
      state.planes.sort((a, b) => a.z - b.z);
      invalidateDistances();
      renderPlaneCard(); drawAxisCanvas(); redraw();
      const zEl = document.querySelector('#sl-obj-panel .sl-params-z');
      if (zEl) zEl.textContent = `z: ${z.toFixed(2)}`;
      // An Auto z_s ref follows the farthest source plane, and its readout with it.
      const zsEl = document.getElementById('sl-crit-zs-gen');
      if (zsEl && state.critZs === null) zsEl.value = effectiveCritZs().toFixed(2);
      updateThetaEReadout();
      return;
    }
    const hit = _sightHit(e);
    const zsl = !hit && _sightZsHit(e);
    const eye = !hit && !zsl && _sightOnObserver(e);
    const gz  = hit || zsl || eye ? null : _sightBlankZ(e);
    el.style.cursor = hit ? 'grab' : zsl ? 'ew-resize' : eye ? 'pointer' : gz != null ? 'copy' : '';
    if (zsl !== _sightZsHot) { _sightZsHot = zsl; renderSightLine(); }
    _setSightHot(hit?.id ?? (eye ? OBS_ID : null));
    _setSightGhost(gz);
  });
  el.addEventListener('pointerleave', () => {
    if (!_sightDrag) _setSightHot(null);
    if (!_sightAdd) _setSightGhost(null);
    if (_sightZsHot && !_sightZsDrag) { _sightZsHot = false; renderSightLine(); }
  });
  // Double-click the z_s ref line to return it to Auto.
  el.addEventListener('dblclick', e => {
    if (_sightHit(e) || !_sightZsHit(e) || state.critZs === null) return;
    _setZsFromSight(null);
    renderSidebar();
  });
  el.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const hit = _sightHit(e);
    if (!hit && _sightZsHit(e)) {
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      _sightZsDrag = { top: _sightTop(), x0: e.clientX, moved: false };
      _setSightGhost(null);
      return;
    }
    if (!hit && _sightOnObserver(e)) { setObsCardOpen(!_obsCardOpen); return; }
    if (!hit) {
      const z = _sightBlankZ(e);
      if (z == null) return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      _sightAdd = { x0: e.clientX, z };
      _setSightGhost(z);
      return;
    }
    e.preventDefault();
    _setSightGhost(null);
    el.setPointerCapture(e.pointerId);
    _sightDrag = { id: hit.id, top: _sightTop(), x0: e.clientX, moved: false };
    el.style.cursor = 'grabbing';
    if (hit.id !== state.selectedPlaneId) {
      _drawerSelectPlane(hit);
      updateCanvasTools();
      renderPlaneCard(); renderSidebar(); redraw();
    }
  });
  const end = () => {
    if (_sightZsDrag) {
      const { moved } = _sightZsDrag;
      _sightZsDrag = null;
      if (moved) renderSidebar();   // the panels that quote z_s ref catch up
      renderSightLine();
      return;
    }
    if (_sightAdd) {
      const { z } = _sightAdd;
      _sightAdd = null; _sightGhost = null;
      _drawerAddPlaneAt(z);
      return;
    }
    if (!_sightDrag) return;
    const { id, moved } = _sightDrag;
    _sightDrag = null;
    el.style.cursor = 'grab';
    renderDrawer();   // the axis may rescale now that the drag is over
    if (!moved) _drawerCards.get(id)?.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', () => {
    if (_sightAdd) { _sightAdd = null; _setSightGhost(null); }   // a cancelled press adds nothing
    end();
  });
  new ResizeObserver(() => renderSightLine()).observe(el);
}

function setDrawerOpen(open) {
  _drawerOpen = open;
  try { localStorage.setItem('caustica-drawer', open ? 'open' : 'closed'); } catch (_) {}
  renderDrawer();
  // The stage just changed height; the canvases resize through their observer.
  requestAnimationFrame(() => renderDrawer());
}

// Select a plane from the drawer (its first object comes with it).
function _drawerSelectPlane(pl) {
  if (pl.id === state.selectedPlaneId) return;
  state.selectedPlaneId = pl.id;
  state.selectedObjId   = pl.objects[0]?.id ?? null;
  clearRulerSelectionForObject();
}

function attachDrawerHandlers() {
  const drawer = document.getElementById('sl-drawer');
  if (!drawer) return;
  _attachHistoryBoundary(drawer);
  attachSightHandlers();
  document.getElementById('sl-drawer-handle').addEventListener('click', () => setDrawerOpen(!_drawerOpen));
  document.getElementById('sl-drawer-toggle').addEventListener('click', () => setDrawerOpen(!_drawerOpen));
  document.getElementById('sl-drawer-add').addEventListener('click', () => {
    const top = state.planes.length ? state.planes[state.planes.length - 1].z : 0;
    _drawerAddPlaneAt(Math.min(10, Math.round((top + 0.5) * 100) / 100));
  });

  const _obsCard = document.getElementById('sl-dobs');
  attachPlaneCardHandlers(document.getElementById('sl-dobs-canvas'), { getPlane: () => state.obs, swipe: false });
  _obsCard.addEventListener('pointerenter', () => _setSightHot(OBS_ID));
  _obsCard.addEventListener('pointerleave', () => _setSightHot(null));
  _obsCard.addEventListener('click', e => { if (!e.target.closest('canvas')) _openObservationPanel(); });
  document.getElementById('sl-drawer-cards').addEventListener('click', e => {
    const cardEl = e.target.closest('.sl-dcard[data-plane-id]');
    const pl = cardEl && _drawerPlaneById(+cardEl.dataset.planeId);
    // A click on a card's frame selects its plane (the viewer selects on pointerdown itself).
    if (!pl || e.target.closest('canvas')) return;
    _drawerSelectPlane(pl);
    updateCanvasTools();
    renderPlaneCard(); renderSidebar(); redraw();
  });
  const _dzIn = document.getElementById('sl-dplane-z');
  const _dzApply = v => { if (state.selectedPlaneId != null) _drawerApplyZ(state.selectedPlaneId, v); };
  _dzIn.addEventListener('change', e => { record(); _dzApply(parseFloat(e.target.value)); });
  _attachScrub(_dzIn, { lo: 0.01, hi: 10, onChange: _dzApply });
  document.getElementById('sl-dplane').addEventListener('click', e => {
    const act = e.target.closest('.sl-dcard-act')?.dataset.act;
    const pl  = selectedPlane();
    if (!act || !pl) return;
    record();
    if (act === 'clear') {
      pl.objects.filter(o => o.model === 'pastedimage').forEach(o => renderer?.clearPastedTexture(o.id));
      pl.objects = [];
      state.selectedObjId = null;
    } else if (act === 'delete') {
      removePlane(pl.id);
    }
    renderPlaneCard(); renderSidebar(); drawAxisCanvas(); redraw();
  });

  document.getElementById('sl-switcher')?.addEventListener('click', e => {
    const b = e.target.closest('.sl-cat-btn');
    if (b) setInspectorCat(b.dataset.cat);
  });
  document.getElementById('sl-toolcol')?.addEventListener('click', e => {
    const b = e.target.closest('.sl-tool-btn');
    if (!b) return;
    if (b.id === 'sl-tool-del') { if (!deleteSelectedRuler()) deleteSelectedObject(); }
    else if (b.id === 'sl-tool-ruler') toggleRulerTool();
    else setCanvasTool(b.dataset.tool);
  });
}

// While a placement tool is armed, a small label beside the pointer over the
// image says what a click places and on which plane.
function _updatePlaceHint() {
  const el = document.getElementById('sl-place-hint');
  if (!el) return;
  if (state.addMode === 'select' || !_splitAllowed()) { el.hidden = true; return; }
  const pl   = selectedPlane();
  const what = { lens: 'Lens', source: 'Source', hybrid: 'Hybrid', mask: 'Mask' }[state.addMode] ?? 'Object';
  el.textContent = state.addMode === 'mask' ? 'Mask → observation'
                 : pl ? `${what} → z ${pl.z.toFixed(2)}` : (state.planes.length ? 'Select a plane first' : 'Add a plane first');
  el.dataset.type = state.addMode;
}
function _movePlaceHint(e) {
  const el = document.getElementById('sl-place-hint');
  const stage = document.getElementById('sl-stage');
  if (!el || !stage || state.addMode === 'select' || !_splitAllowed()) { if (el) el.hidden = true; return; }
  const sr = stage.getBoundingClientRect();
  const k  = stage.offsetWidth / sr.width;   // the app may be CSS-scaled
  el.style.left = `${(e.clientX - sr.left) * k + 14}px`;
  el.style.top  = `${(e.clientY - sr.top) * k + 16}px`;
  el.hidden = false;
}

// ── View panes and tabs (desktop) ────────────────────────────────────────────
// The stage shows one view, or two side by side, each pane with a strip of tabs;
// a tab is a view mode. Pane 0 owns the WebGL canvas, the on-image chrome and
// the exports. Pane 1, when open, is drawn by the same renderer: _doRedraw()
// renders pane 1's view first and copies it into that pane's 2D canvas, then
// renders pane 0's, so the WebGL canvas always ends on pane 0. state.vizMode is
// always the FOCUSED pane's view, so every control that reads it (the View and
// Colors panels, the shortcuts, the mask tool) follows whichever pane was last
// clicked; _withView() switches it for the duration of one pane's pass.
const _panes = [{ tabs: [0], active: 0, own: {} }];   // tabs: view modes; active: index into tabs; own: see below
let   _focusPane = 0;
let   _pane1Fermat = null;     // pane 1's Fermat stationary points, for its overlay
let   _overlayCtx2 = null;
let   _dragTab = null;         // { p, i } while a tab is being dragged

const _VIZ_KEY_OF = { 0: 'I', 1: 'K', 2: 'G', 3: 'M', 5: 'A', 6: 'T', 7: 'P', 8: 'N', 9: 'U', 10: 'B', 11: 'S' };
// The views that show the source plane rather than the sky as observed.
const SOURCE_PLANE_VIEWS = [11, 8, 10, 9];   // in menu order: unlensed, image number, source magnification, delensed
function isSourcePlaneView(mode) { return SOURCE_PLANE_VIEWS.includes(mode); }
const _VIEW_GROUPS = [['Image plane', [0, 1, 2, 3, 5, 6, 7]], ['Source plane', SOURCE_PLANE_VIEWS]];

function _paneMode(i) { const p = _panes[i]; return p.tabs[p.active]; }

// ── Per-view settings and the link between the views ──
// Curves, caustics and markers always belong to each view (the toggles at the end
// of its tab strip). The groups below are shared by both views while linked (the
// default) and become per-view when unlinked from the link button between them.
// state always holds the FOCUSED view's values; each pane's `own` holds its copy
// of the per-view keys, refreshed when the focus leaves it (_setFocus) and
// swapped into state while it is drawn (_withPane).
const PANE_OWN_KEYS = ['showCritCurves', 'showCaustics', 'showMarkers'];
const LINK_GROUPS = [
  { key: 'zoom',       label: 'Zoom (field of view)',       keys: ['fov'] },
  { key: 'zsref',      label: 'Reference source redshift',  keys: ['critZs'] },
  { key: 'display',    label: 'Display toggles', hint: 'Legend, legend background, scale bar, object shapes, colorbar, stretch and time delays',
    keys: ['showLegend', 'legendBg', 'showScaleBar', 'showColorbar', 'showStretch', 'showTimeDelays', 'showShapes'] },
  { key: 'instrument', label: 'Instrument',                  keys: ['instrument', 'instrPixel', 'instrPsfFwhm', 'instrPsf', 'instrHidden'] },
  { key: 'lineart',    label: 'Line art',                    keys: ['lineArt', 'lineArtFill', 'lineArtFillAlpha', 'lineArtSmooth'] },
  { key: 'background', label: 'Background image framing',    keys: ['bgHidden', 'bgFit', 'bgZoom', 'bgOffX', 'bgOffY', 'bgBright', 'bgEdgeBlend', 'bgSkyLock', 'bgAngSize'] },
];
const _link = Object.fromEntries(LINK_GROUPS.map(g => [g.key, true]));
function _paneKeys() {
  return PANE_OWN_KEYS.concat(...LINK_GROUPS.filter(g => !_link[g.key]).map(g => g.keys));
}
function _ownSnapshot() { return Object.fromEntries(_paneKeys().map(k => [k, state[k]])); }
// Move the focus to pane i, carrying the per-view settings across.
function _setFocus(i) {
  if (i === _focusPane || !_panes[i]) return;
  const from = _panes[_focusPane];
  if (from) for (const k of _paneKeys()) from.own[k] = state[k];
  _focusPane = i;
  const own = _panes[i].own;
  for (const k of _paneKeys()) if (k in own) state[k] = own[k];
}
// Pane p's value of a per-view setting.
function _paneVal(p, key) {
  if (p === _focusPane) return state[key];
  const own = _panes[p]?.own;
  return own && key in own ? own[key] : state[key];
}
// Run fn as pane i: its view, and its own values of the per-view settings.
function _withPane(i, fn) {
  if (i === _focusPane || !_panes[i]) return _withView(_paneMode(i) ?? state.vizMode, fn);
  const keys = _paneKeys(), keep = {}, own = _panes[i].own;
  for (const k of keys) keep[k] = state[k];
  for (const k of keys) if (k in own) state[k] = own[k];
  try { return _withView(_paneMode(i), fn); }
  finally { for (const k of keys) state[k] = keep[k]; }
}
// Link or unlink a group. Unlinking starts both views from the current values;
// linking makes the focused view's values both views'.
function setLink(group, on) {
  const g = LINK_GROUPS.find(x => x.key === group);
  if (!g || _link[group] === on) return;
  _link[group] = on;
  for (const p of _panes) for (const k of g.keys) {
    if (on) delete p.own[k]; else p.own[k] = state[k];
  }
  renderTabs(); renderSidebar(); redraw();
}
function _splitAllowed() { return window.innerWidth > 640; }
function _isSplit() { return _splitAllowed() && _panes.length > 1; }

// ── The view layout in a config ──
// Each pane's tabs (view codes, '-' for a blank tab) and its active tab, the
// focused pane, the unlinked groups, and the other pane's own values of the
// per-view settings as `key=value` pairs (the top-level keys hold the focused
// pane's). A config without these keys (most presets, older files) gets the
// default layout, one view of its vizMode, like any other missing setting.
function _paneLayoutYaml() {
  let y = '';
  _panes.forEach((p, i) => {
    y += `pane${i}Tabs: ${p.tabs.map(t => t == null ? '-' : t).join(' ')}\n`;
    y += `pane${i}Active: ${p.active}\n`;
  });
  y += `focusPane: ${_focusPane}\n`;
  const unl = LINK_GROUPS.filter(g => !_link[g.key]).map(g => g.key);
  if (unl.length) y += `unlinked: ${unl.join(' ')}\n`;
  const fmt = v => typeof v === 'number' ? +v.toFixed(6) : v === null ? 'null' : String(v);
  _panes.forEach((p, i) => {
    if (i === _focusPane) return;
    y += `pane${i}Own: ${_paneKeys().map(k => `${k}=${fmt(_paneVal(i, k))}`).join(' ')}\n`;
  });
  y += `obsCard: ${_obsCardOpen}\n`;
  return y;
}
function _applyPaneLayout(cfg) {
  if (cfg.pane0Tabs === undefined || cfg.pane0Tabs === null) {
    for (const g of LINK_GROUPS) _link[g.key] = true;
    _panes.length = 0;
    _panes.push({ tabs: [state.vizMode], active: 0, own: Object.fromEntries(_paneKeys().map(k => [k, state[k]])) });
    _focusPane = 0;
    return;
  }
  const valid = new Set(VIZ_CYCLE);
  const panes = [];
  for (const i of [0, 1]) {
    const raw = cfg[`pane${i}Tabs`];
    if (raw === undefined || raw === null) continue;
    const tabs = String(raw).trim().split(/\s+/).map(t => t === '-' ? null : +t)
      .filter((t, j, all) => (t === null || valid.has(t)) && (t === null || all.indexOf(t) === j));
    if (!tabs.length) continue;
    const active = Math.min(tabs.length - 1, Math.max(0, Math.round(+cfg[`pane${i}Active`] || 0)));
    panes.push({ tabs, active, own: {} });
  }
  let focus = cfg.focusPane === 1 && panes.length > 1 ? 1 : 0;
  if (panes[focus] && panes[focus].tabs[panes[focus].active] == null) focus = 1 - focus;   // a blank tab cannot take the focus
  if (!panes[focus] || panes[focus].tabs[panes[focus].active] == null) return;
  for (const g of LINK_GROUPS) _link[g.key] = true;
  for (const k of String(cfg.unlinked ?? '').split(/\s+/)) if (k in _link) _link[k] = false;
  _panes.length = 0;
  _panes.push(...panes);
  _focusPane = focus;
  state.vizMode = _paneMode(focus);
  const keys = _paneKeys();
  const parse = v => v === 'true' ? true : v === 'false' ? false : v === 'null' ? null : (v !== '' && isFinite(+v)) ? +v : v;
  const ok = (k, v) => k === 'critZs' ? v === null || (typeof v === 'number' && v >= 0.1 && v <= 15)
                     : k === 'fov' ? typeof v === 'number' && v >= 0.5 && v <= 300
                     : k === 'instrument' ? !!INSTRUMENTS[v]
                     : k === 'bgFit' ? BG_FITS.includes(v)
                     : CONFIG_DEFAULTS[k] !== undefined && typeof v === typeof CONFIG_DEFAULTS[k];
  panes.forEach((p, i) => {
    p.own = Object.fromEntries(keys.map(k => [k, state[k]]));
    if (i === focus) return;
    for (const pair of String(cfg[`pane${i}Own`] ?? '').split(/\s+/)) {
      const eq = pair.indexOf('=');
      if (eq < 1) continue;
      const k = pair.slice(0, eq), v = parse(pair.slice(eq + 1));
      if (keys.includes(k) && ok(k, v)) p.own[k] = v;
    }
  });
}

// Run fn with state.vizMode set to one pane's view, and return its result.
function _withView(mode, fn) {
  const keep = state.vizMode;
  state.vizMode = mode;
  try { return fn(); } finally { state.vizMode = keep; }
}

// Fold a state.vizMode set from elsewhere (a config load, the phone's view menu)
// into the focused pane: activate that view's tab if the pane has one, else
// retitle the active tab. Phones show pane 0 only, so there the focused pane is
// kept first, and a view the other pane is showing brings that pane forward with
// its own settings (a two-view preset's zoomed, unlinked second view, say).
// Returns whether anything changed.
function _swapPanes() {
  [_panes[0], _panes[1]] = [_panes[1], _panes[0]];
  _focusPane = 1 - _focusPane;
}
function _reconcilePanes() {
  let changed = false;
  if (!_splitAllowed() && _panes.length > 1) {
    if (_focusPane !== 0) { _swapPanes(); changed = true; }
    if (_paneMode(0) !== state.vizMode && _paneMode(1) === state.vizMode) {
      _setFocus(1); _swapPanes(); changed = true;
    }
  }
  const p = _panes[_focusPane];
  if (p.tabs[p.active] === state.vizMode) return changed;
  const i = p.tabs.indexOf(state.vizMode);
  if (i >= 0) p.active = i; else p.tabs[p.active] = state.vizMode;
  return true;
}

// Everything that follows a change of the focused view.
function _afterViewChange() {
  _reconcilePanes();   // the tabs first: what follows reads the focused view
  const mode = state.vizMode;
  const sel = document.getElementById('sl-viz-mode');
  if (sel) sel.value = mode;
  updateCanvasTools();
  _updateColorbar(); renderSidebar(); renderTabs(); redraw();
}

function focusPane(i) {
  // A pane still waiting for its view (a new one, blank) can't take the focus.
  if (i === _focusPane || !_panes[i] || _paneMode(i) == null) return;
  _setFocus(i);
  state.vizMode = _paneMode(i);
  _afterViewChange();
}

function _activateTab(p, i) {
  _panes[p].active = i;
  if (_paneMode(p) == null) { renderTabs(); redraw(); return; }   // a blank tab
  _setFocus(p);
  state.vizMode = _paneMode(p);
  _afterViewChange();
}

// Show view `mode` in tab i of pane p, or switch to the pane's tab that has it.
function _setTabView(p, i, mode) {
  const pane = _panes[p];
  const j = pane.tabs.indexOf(mode);
  if (j >= 0 && j !== i) { _activateTab(p, j); return; }
  pane.tabs[i] = mode;
  _activateTab(p, i);
}

// Open a view in pane p: its tab if it has one, else a new tab.
function _addTab(p, mode) {
  const pane = _panes[p];
  let i = pane.tabs.indexOf(mode);
  if (i < 0 && pane.tabs[pane.active] == null) i = pane.active;   // fill a blank tab
  if (i < 0) { pane.tabs.push(mode); i = pane.tabs.length - 1; }
  pane.tabs[i] = mode;
  _activateTab(p, i);
}

// Take tab i out of pane p, closing the pane if that was its last tab (pane 1
// then moves into pane 0's place). Returns the view it held.
function _takeTab(p, i) {
  const pane = _panes[p];
  const [mode] = pane.tabs.splice(i, 1);
  if (pane.active > i || pane.active >= pane.tabs.length) pane.active = Math.max(0, pane.active - 1);
  if (!pane.tabs.length) {
    const wasFocused = p === _focusPane;
    _panes.splice(p, 1);
    if (wasFocused) {
      // The focused view closed: the remaining one takes the focus, with its settings.
      _focusPane = Math.min(p, _panes.length - 1);
      const own = _panes[_focusPane].own;
      for (const k of _paneKeys()) if (k in own) state[k] = own[k];
    } else if (_focusPane > p) _focusPane--;
  }
  return mode;
}

function _closeTab(p, i) {
  if (_panes.length === 1 && _panes[0].tabs.length === 1) return;   // always keep one view
  _takeTab(p, i);
  state.vizMode = _paneMode(_focusPane);
  _afterViewChange();
}

// Move tab (p, i) into pane q before index j (end when j is undefined).
function _moveTab(p, i, q, j) {
  if (p === q) {
    const pane = _panes[p], mode = pane.tabs[i];
    pane.tabs.splice(i, 1);
    const at = j === undefined ? pane.tabs.length : (j > i ? j - 1 : j);
    pane.tabs.splice(at, 0, mode);
    pane.active = at;
    _setFocus(p);
    state.vizMode = mode;
    _afterViewChange();
    return;
  }
  const target = _panes[q];
  const mode = _takeTab(p, i);
  const qq = _panes.indexOf(target);   // pane indices shift if p closed
  const blank = target.tabs.indexOf(null);
  if (blank >= 0) target.tabs[blank] = mode;   // a dropped view fills a blank tab
  else if (!target.tabs.includes(mode)) target.tabs.splice(j === undefined ? target.tabs.length : j, 0, mode);
  _activateTab(qq, target.tabs.indexOf(mode));
}

// Open a second pane beside the first, showing view `mode`; a tab dragged out of
// pane 0 moves there unless it is that pane's only one. With no view the pane
// opens blank, offering a choice of views (see _chooserHtml).
function _splitWith(mode = null, fromIdx) {
  if (_panes.length > 1) { if (mode != null) _addTab(1, mode); return; }
  if (fromIdx !== undefined && _panes[0].tabs.length > 1) _takeTab(0, fromIdx);
  _panes.push({ tabs: [mode], active: 0, own: _ownSnapshot() });   // starts as a copy of this view
  if (mode == null) { renderTabs(); redraw(); return; }
  _setFocus(1);
  state.vizMode = mode;
  _afterViewChange();
}

// The blank pane's view picker, grouped by the plane each view shows.
function _chooserHtml() {
  return `<div class="sl-chooser-title">Choose a view</div>` + _VIEW_GROUPS.map(([g, ms]) =>
    `<div class="sl-chooser-group${g === 'Source plane' ? ' sl-chooser-src' : ''}"><div class="sl-chooser-hdr">${g}</div>` +
    ms.map(m => `<button type="button" data-mode="${m}">${_VIZ_NAMES[m]}<span class="k">${_VIZ_KEY_OF[m]}</span></button>`).join('') +
    `</div>`).join('');
}

function _tabbarHtml(p) {
  const pane = _panes[p];
  const only = pane.tabs.length === 1 && p === 0 && (_panes.length === 1 || _paneMode(1) == null);
  const tabs = pane.tabs.map((m, i) => {
    const on    = i === pane.active;
    const blank = m == null;
    const name  = blank ? 'New view' : _VIZ_NAMES[m];
    const cls   = `sl-tab${on ? ' active' : ''}${on && p === _focusPane && !blank ? ' focus' : ''}${blank ? ' sl-tab-blank' : ''}${!blank && isSourcePlaneView(m) ? ' sl-tab-src' : ''}`;
    const tip   = blank ? 'Choose a view for this pane'
      : `${name}${isSourcePlaneView(m) ? ', in the source plane' : ''} (${_VIZ_KEY_OF[m]}). ${on ? 'Click to change the view' : 'Click to show'}${_splitAllowed() ? '; drag to move it, or onto the right half of the image to see it beside this one' : ''}.`;
    return `<div class="${cls}" role="tab" aria-selected="${on}" draggable="${!blank}" data-pane="${p}" data-idx="${i}" title="${tip}">` +
      `<span class="sl-tab-name">${name}</span>` +
      (!blank && isSourcePlaneView(m) ? `<span class="sl-tab-tag">source</span>` : '') +
      (on ? `<svg class="sl-tab-caret" width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>` : '') +
      (only ? '' : `<button type="button" class="sl-tab-x" data-act="close" aria-label="Close ${name}" title="Close">×</button>`) +
      `</div>`;
  }).join('');
  const split = p === 0 && _panes.length === 1
    ? `<button type="button" class="sl-tab-split" data-act="split" title="Open a second view beside this one" aria-label="Open a second view beside this one"><svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M8 2.5v11"/></svg></button>` : '';
  const blankPane = _paneMode(p) == null;
  const chip = (flag, label, svg) => `<button type="button" class="sl-pchip" data-act="flag" data-flag="${flag}" aria-pressed="${!!_paneVal(p, flag)}" title="${label} in this view${flag === 'showMarkers' ? '' : ' (C)'}" aria-label="${label} in this view">${svg}</button>`;
  const chips = blankPane ? '' : `<span class="sl-pane-chips">` +
    chip('showCritCurves', 'Critical curves', '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/></svg>') +
    chip('showCaustics', 'Caustics', '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.5C9 6.5 9.5 7 13.5 8 9.5 9 9 9.5 8 13.5 7 9.5 6.5 9 2.5 8 6.5 7 7 6.5 8 2.5z"/></svg>') +
    chip('showMarkers', 'Object markers', '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M8 3.5L13 12.5H3z"/></svg>') +
    `</span>`;
  return `<div class="sl-tabs" role="tablist" aria-label="Views">${tabs}</div>` +
    `<button type="button" class="sl-tab-add" data-act="add" title="Add a view as a tab" aria-label="Add a view as a tab"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg></button>` +
    `<span class="sl-tabbar-gap"></span>${split}${chips}`;
}

function _syncPaneChips() {
  document.querySelectorAll('.sl-pchip').forEach(b => {
    const p = +b.closest('.sl-tabbar').dataset.pane;
    b.setAttribute('aria-pressed', _paneVal(p, b.dataset.flag) ? 'true' : 'false');
  });
}

function renderTabs() {
  _reconcilePanes();
  const stage = document.getElementById('sl-stage');
  if (!stage) return;
  const split = _isSplit();
  stage.classList.toggle('sl-split', split);
  for (const p of [0, 1]) {
    const paneEl = stage.querySelector(`.sl-pane[data-pane="${p}"]`);
    const bar    = stage.querySelector(`.sl-tabbar[data-pane="${p}"]`);
    const shown  = !!_panes[p];
    if (p === 1) paneEl.hidden = !shown;
    paneEl.classList.toggle('sl-pane-focus', shown && p === _focusPane);
    if (shown) bar.innerHTML = _tabbarHtml(p);
  }
  const chooser = document.getElementById('sl-chooser');
  if (chooser) {
    const blank = !!_panes[1] && _paneMode(1) == null;
    chooser.hidden = !blank;
    if (blank && !chooser.childElementCount) chooser.innerHTML = _chooserHtml();
  }
  _renderLink();
}

// ── The link button between the two views, and its menu ──
function _renderLink() {
  const btn = document.getElementById('sl-link-btn');
  if (!btn) return;
  btn.hidden = !_isSplit();
  const n = LINK_GROUPS.filter(g => _link[g.key]).length;
  btn.dataset.state = n === LINK_GROUPS.length ? 'all' : n ? 'some' : 'none';
  btn.title = n === LINK_GROUPS.length ? 'The views share zoom, display, instrument, line art and background. Click to choose.'
    : n ? `The views share ${LINK_GROUPS.filter(g => _link[g.key]).map(g => g.label.toLowerCase()).join(', ')}. Click to choose.`
    : 'The views share nothing but the scene. Click to choose.';
  const menu = document.getElementById('sl-link-menu');
  if (menu && !menu.hidden) menu.querySelectorAll('[data-group]').forEach(i => { i.checked = _link[i.dataset.group]; });
}
function _toggleLinkMenu() {
  const menu = document.getElementById('sl-link-menu');
  if (!menu) return;
  if (!menu.hidden) { menu.hidden = true; return; }
  menu.innerHTML = `<div class="sl-tab-menu-hdr">Shared by both views</div>` +
    LINK_GROUPS.map(g => `<label class="sl-link-row"${g.hint ? ` title="${g.hint}"` : ''}><input type="checkbox" data-group="${g.key}" ${_link[g.key] ? 'checked' : ''}><span>${g.label}</span></label>`).join('') +
    `<div class="sl-link-note">Curves, caustics and markers are per view (the toggles above each).</div>`;
  menu.hidden = false;
}

// ── The add-a-view menu ──
function _closeTabMenu() { document.getElementById('sl-tab-menu')?.remove(); }
// kind: 'add' (a new tab in pane p), 'change' (tab idx of pane p).
function _openTabMenu(anchor, p, kind, idx) {
  _closeTabMenu();
  const stage = document.getElementById('sl-stage');
  const pane  = _panes[p];
  const cur   = kind === 'change' ? pane.tabs[idx] : null;
  const menu  = document.createElement('div');
  menu.id = 'sl-tab-menu';
  menu.className = 'sl-tab-menu';
  menu.setAttribute('role', 'menu');
  menu.innerHTML = `<div class="sl-tab-menu-hdr">${kind === 'change' ? 'Show in this tab' : 'Add a view'}</div>` +
    _VIEW_GROUPS.map(([g, ms]) => `<div class="sl-tab-menu-group${g === 'Source plane' ? ' sl-chooser-src' : ''}">${g}</div>` +
      ms.map(m => `<button type="button" role="menuitem" data-mode="${m}"${m === cur ? ' class="on"' : ''}>${_VIZ_NAMES[m]}<span class="k">${_VIZ_KEY_OF[m]}</span></button>`).join('')).join('');
  stage.appendChild(menu);
  // Place it under its anchor, in the stage's own (unscaled) units.
  const sr = stage.getBoundingClientRect(), ar = anchor.getBoundingClientRect();
  const k  = stage.offsetWidth / sr.width;
  let left = (ar.left - sr.left) * k;
  left = Math.min(left, stage.offsetWidth - menu.offsetWidth - 8);
  menu.style.left = `${Math.max(8, left)}px`;
  menu.style.top  = `${(ar.bottom - sr.top) * k + 4}px`;
  menu.addEventListener('click', e => {
    const b = e.target.closest('[data-mode]');
    if (!b) return;
    _closeTabMenu();
    const mode = +b.dataset.mode;
    if (kind === 'change') _setTabView(p, idx, mode); else _addTab(p, mode);
  });
}

function attachPaneHandlers() {
  const stage = document.getElementById('sl-stage');
  if (!stage) return;
  // Clicking anywhere in a pane focuses it, before its own handlers run (so a
  // drag that starts there hit-tests against that pane's view).
  stage.querySelectorAll('.sl-pane').forEach(el =>
    el.addEventListener('pointerdown', e => {
      // The tab strip's own controls focus on click instead: a refocus here would
      // rebuild the strip under the pointer and swallow the click.
      if (!e.target.closest('.sl-tabbar')) focusPane(+el.dataset.pane);
    }, true));

  stage.addEventListener('click', e => {
    const bar = e.target.closest('.sl-tabbar');
    if (!bar) return;
    const p   = +bar.dataset.pane;
    const act = e.target.closest('[data-act]')?.dataset.act;
    const tab = e.target.closest('.sl-tab');
    if (act === 'close' && tab) { _closeTab(p, +tab.dataset.idx); return; }
    if (act === 'flag') {
      const flag = e.target.closest('[data-flag]').dataset.flag;
      focusPane(p);
      state[flag] = !state[flag];
      updateOverlayChips(); _syncPaneChips();
      if (activeTab === 'view') renderSidebar();
      redraw();
      return;
    }
    if (act === 'add')   { _openTabMenu(e.target.closest('[data-act]'), p, 'add'); return; }
    if (act === 'split') { _closeTabMenu(); _splitWith(); return; }
    if (!tab) return;
    // A click on the showing tab opens its view menu; any other tab is shown.
    const i = +tab.dataset.idx;
    if (i === _panes[p].active) {
      if (document.getElementById('sl-tab-menu')) { _closeTabMenu(); return; }
      _openTabMenu(tab, p, 'change', i);
    } else _activateTab(p, i);
  });
  document.getElementById('sl-link-btn')?.addEventListener('click', e => { e.stopPropagation(); _toggleLinkMenu(); });
  document.getElementById('sl-link-menu')?.addEventListener('change', e => {
    const i = e.target.closest('[data-group]');
    if (i) setLink(i.dataset.group, i.checked);
  });
  document.addEventListener('pointerdown', e => {
    const m = document.getElementById('sl-link-menu');
    if (m && !m.hidden && !e.target.closest('#sl-link-menu, #sl-link-btn')) m.hidden = true;
  });
  document.getElementById('sl-chooser')?.addEventListener('click', e => {
    const b = e.target.closest('[data-mode]');
    if (b && _panes[1]) _setTabView(1, _panes[1].active, +b.dataset.mode);
  });
  document.addEventListener('pointerdown', e => {
    if (!e.target.closest('#sl-tab-menu, .sl-tab-add, .sl-tab-split, .sl-tab.active')) _closeTabMenu();
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    _closeTabMenu();
    if (selectionIds().size > 1) {
      const pl = selectedLayer();
      selectSingle(pl, pl?.objects.find(o => o.id === state.selectedObjId) ?? null);
      renderPlaneCard(); renderSidebar(); redraw();
    }
  });

  // Drag a tab: along a strip to reorder it, onto the other pane's strip or image
  // to move it there, or onto the right half of a single pane to split.
  const zone = document.getElementById('sl-drop-zone');
  const clearMarks = () => {
    stage.querySelectorAll('.sl-tab.drop-before, .sl-tabbar.drop-end, .sl-pane.drop-into').forEach(el =>
      el.classList.remove('drop-before', 'drop-end', 'drop-into'));
    if (zone) zone.hidden = true;
  };
  // Where a drop at this event would land: { kind: 'tab'|'pane'|'split', q, j }.
  const target = e => {
    if (!_dragTab) return null;
    const bar = e.target.closest?.('.sl-tabbar');
    if (bar) {
      const q = +bar.dataset.pane;
      const tabs = [...bar.querySelectorAll('.sl-tab')];
      const j = tabs.findIndex(t => { const r = t.getBoundingClientRect(); return e.clientX < r.left + r.width / 2; });
      return { kind: 'tab', q, j: j < 0 ? undefined : j, el: j < 0 ? bar : tabs[j] };
    }
    const pane = e.target.closest?.('.sl-pane');
    if (_panes.length > 1 && pane && +pane.dataset.pane !== _dragTab.p) return { kind: 'pane', q: +pane.dataset.pane, el: pane };
    if (_panes.length === 1) {
      const pr = document.getElementById('sl-panes').getBoundingClientRect();
      if (e.clientX > pr.left + pr.width / 2) return { kind: 'split' };
    }
    return null;
  };
  stage.addEventListener('dragstart', e => {
    const tab = e.target.closest?.('.sl-tab');
    if (!tab) return;
    _dragTab = { p: +tab.dataset.pane, i: +tab.dataset.idx };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', _VIZ_NAMES[_panes[_dragTab.p].tabs[_dragTab.i]]);
    tab.classList.add('dragging');
    _closeTabMenu();
  });
  stage.addEventListener('dragover', e => {
    const t = target(e);
    clearMarks();
    if (!t) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (t.kind === 'tab')   t.el.classList.add(t.j === undefined ? 'drop-end' : 'drop-before');
    if (t.kind === 'pane')  t.el.classList.add('drop-into');
    if (t.kind === 'split' && zone) zone.hidden = false;
  });
  stage.addEventListener('dragleave', e => { if (!stage.contains(e.relatedTarget)) clearMarks(); });
  stage.addEventListener('drop', e => {
    const t = target(e), d = _dragTab;
    clearMarks();
    if (!t || !d) return;
    e.preventDefault();
    _dragTab = null;
    if (t.kind === 'tab')   _moveTab(d.p, d.i, t.q, t.j);
    if (t.kind === 'pane')  _moveTab(d.p, d.i, t.q);
    if (t.kind === 'split') _splitWith(_panes[0].tabs[d.i], d.i);
  });
  stage.addEventListener('dragend', () => {
    _dragTab = null;
    clearMarks();
    stage.querySelectorAll('.sl-tab.dragging').forEach(el => el.classList.remove('dragging'));
  });

  // Pane 1's image: the same drag, ruler, zoom and undo handling as pane 0's.
  const wrap2 = document.getElementById('sl-image-wrap2');
  if (wrap2) {
    attachImageHandlers(wrap2);
    attachZoomHandlers(wrap2);
    _attachHistoryBoundary(wrap2);
    new ResizeObserver(() => { if (_isSplit()) redraw(); }).observe(wrap2);
  }
}

// Pane 1's frame: what the renderer just drew, copied off the WebGL canvas.
function _copyGLToPane1() {
  const c2 = document.getElementById('sl-gl-canvas2');
  if (!c2 || !glCanvas) return;
  if (c2.width !== glCanvas.width || c2.height !== glCanvas.height) {
    c2.width = glCanvas.width; c2.height = glCanvas.height;
  }
  const ctx = c2.getContext('2d');
  ctx.clearRect(0, 0, c2.width, c2.height);
  if (!lineArtOn()) ctx.drawImage(glCanvas, 0, 0);   // line art paints its own background on the overlay
  c2.classList.toggle('sl-viz-active', !isLightView(state.vizMode));
}

// The overlay of every visible pane: pane 1's first, so pane 0's computed
// curves and image positions are the ones left cached for the CSV export.
function drawOverlay() {
  if (_isSplit() && _paneMode(1) == null) {
    const c = document.getElementById('sl-overlay2');
    c?.getContext('2d').clearRect(0, 0, c.width, c.height);
  } else if (_isSplit()) {
    const keepCtx = overlayCtx, keepF = state.fermatPoints, keepP = state.saddlePhis;
    _overlayCtx2 ??= document.getElementById('sl-overlay2')?.getContext('2d');
    if (_overlayCtx2) _withPane(1, () => {
      overlayCtx = _overlayCtx2;
      if (_pane1Fermat) { state.fermatPoints = _pane1Fermat.points; state.saddlePhis = _pane1Fermat.phis; }
      try {
        _drawOverlayPane();
        if (!state.hideOverlays && !lineArtOn())
          _drawColorbarOnto(overlayCtx, overlayCtx.canvas.width, overlayCtx.canvas.height, true);
        _drawMarquee();
      } finally { overlayCtx = keepCtx; state.fermatPoints = keepF; state.saddlePhis = keepP; }
    });
  }
  _withPane(0, () => { _drawOverlayPane(); _drawMarquee(); });
}

// ── Quality tab ───────────────────────────────────────────────────────────────
function renderQualityPanel() {
  const pop = document.getElementById('sl-tab-quality');
  if (!pop) return;
  pop.innerHTML = `
    <div class="sl-panel">
    <div class="sl-panel-title" style="margin-bottom:6px">Cosmology</div>
    <p class="sl-perf-note" style="margin-bottom:8px">Flat &Lambda;CDM (&Omega;<sub>&Lambda;</sub> = 1 &minus; &Omega;<sub>m</sub>). H<sub>0</sub> sets the absolute distance scale, so it rescales time delays; &Omega;<sub>m</sub> also shifts the distance ratios that set the effective convergence, shear, and critical curves.</p>
    <div class="sl-cosmo-row">
      <label><span class="sl-cosmo-name">H<sub>0</sub></span><span class="sl-cosmo-unit">km/s/Mpc</span><b id="sl-h0-val">${(+state.H0).toFixed(0)}</b></label>
      <input type="range" id="sl-h0" min="50" max="100" step="0.5" value="${state.H0}">
    </div>
    <div class="sl-cosmo-row">
      <label><span class="sl-cosmo-name">&Omega;<sub>m</sub></span><b id="sl-om-val">${(+state.Omega_m).toFixed(2)}</b></label>
      <input type="range" id="sl-om" min="0.05" max="0.6" step="0.01" value="${state.Omega_m}">
    </div>
    <div style="text-align:right;margin-bottom:2px">
      <button class="sl-demo-btn" id="sl-cosmo-reset">Reset (70, 0.3)</button>
    </div>

    <div class="sl-panel-title-row" style="margin:14px 0 6px">
      <span class="sl-panel-title" style="flex:1">Quality &amp; performance</span>
      ${infoSection('sl-perf-info', `
        <b>Critical curves</b>: how finely the field is sampled when tracing the curves and caustics. Higher is smoother, but slower to redraw.
        <a href="/caustica-documentation/critical-curves/" target="_blank" rel="noopener">Details</a><br><br>
        <b>FOV buffer</b>: the smallest field the curves are traced over. Zoomed in on caustics, their critical curves can lie outside the view; this keeps them in range. Larger is coarser when zoomed in; 0 turns it off.<br><br>
        <b>Point source</b>: how finely the field is searched for point-source images. Finer catches faint or closely spaced ones.
        <a href="/caustica-documentation/source-models/#point-source" target="_blank" rel="noopener">Details</a><br><br>
        <b>Render scale</b>: how sharp the plot looks, and how big a saved PNG comes out. Auto suits almost everything; pick Native for a print figure, 1× to keep a heavy scene responsive.
        <a href="/caustica-documentation/recording/#render-scale" target="_blank" rel="noopener">Details</a>`)}
    </div>
    <p class="sl-perf-note" style="margin-bottom:8px">These trade accuracy or sharpness against redraw speed.</p>
    <div class="sl-global-input">
      <label>Critical curves</label>
      <select id="sl-crit-res">
        <option value="256"  ${state.critGridN===256  ?'selected':''}>Low (256)</option>
        <option value="512"  ${state.critGridN===512  ?'selected':''}>Medium (512)</option>
        <option value="1024" ${state.critGridN===1024 ?'selected':''}>High (1024)</option>
        <option value="2048" ${state.critGridN===2048 ?'selected':''}>Very high (2048)</option>
      </select>
    </div>
    <div class="sl-global-input">
      <label>FOV buffer</label>
      <input type="number" id="sl-fov-buffer" min="0" max="${FOV_BUFFER_MAX}" step="0.5" value="${state.fovBuffer}">
      <span class="sl-unit">″</span>
    </div>
    <div class="sl-global-input">
      <label>Point source</label>
      <select id="sl-ps-grid">
        <option value="150"  ${state.psGridN===150  ?'selected':''}>Coarse (150, fastest)</option>
        <option value="300"  ${state.psGridN===300  ?'selected':''}>Medium (300)</option>
        <option value="600"  ${state.psGridN===600  ?'selected':''}>Fine (600)</option>
        <option value="1200" ${state.psGridN===1200 ?'selected':''}>Very fine (1200, slowest)</option>
      </select>
    </div>
    <div class="sl-global-input">
      <label>Render scale</label>
      <select id="sl-render-scale">
        <option value="auto"   ${state.renderScale==='auto'  ?'selected':''}>Auto (max 2×)</option>
        <option value="1x"     ${state.renderScale==='1x'    ?'selected':''}>1× (fastest)</option>
        <option value="native" ${state.renderScale==='native'?'selected':''}>Native (sharpest)</option>
      </select>
    </div>
    </div>`;
  document.getElementById('sl-crit-res')?.addEventListener('change', e => { state.critGridN = parseInt(e.target.value, 10); redraw(); });
  document.getElementById('sl-fov-buffer')?.addEventListener('change', e => {
    const v = parseFloat(e.target.value);
    state.fovBuffer = isFinite(v) ? Math.min(FOV_BUFFER_MAX, Math.max(0, v)) : CONFIG_DEFAULTS.fovBuffer;
    e.target.value = state.fovBuffer;
    redraw();
  });
  document.getElementById('sl-ps-grid')?.addEventListener('change',  e => { state.psGridN = parseInt(e.target.value, 10); redraw(); });
  document.getElementById('sl-render-scale')?.addEventListener('change', e => { applyRenderScale(e.target.value); });

  const h0El = document.getElementById('sl-h0');
  const omEl = document.getElementById('sl-om');
  h0El?.addEventListener('input', e => {
    state.H0 = parseFloat(e.target.value);
    document.getElementById('sl-h0-val').textContent = state.H0.toFixed(0);
    applyCosmology();
  });
  omEl?.addEventListener('input', e => {
    state.Omega_m = parseFloat(e.target.value);
    document.getElementById('sl-om-val').textContent = state.Omega_m.toFixed(2);
    applyCosmology();
  });
  document.getElementById('sl-cosmo-reset')?.addEventListener('click', () => {
    state.H0 = CONFIG_DEFAULTS.H0; state.Omega_m = CONFIG_DEFAULTS.Omega_m;
    if (h0El) h0El.value = state.H0;
    if (omEl) omEl.value = state.Omega_m;
    document.getElementById('sl-h0-val').textContent = state.H0.toFixed(0);
    document.getElementById('sl-om-val').textContent = state.Omega_m.toFixed(2);
    applyCosmology();
  });
}

// Push the current cosmology into lens.js and recompute everything distance-dependent
// (distance matrix → critical curves, effective κ/γ maps, time delays) via redraw().
// Global setting, so (like FOV) it is not part of the scene undo history.
function applyCosmology() {
  setCosmology({ H0: state.H0, Omega_m: state.Omega_m });
  invalidateDistances();
  updateThetaEReadout();
  redraw();
}

// Push the render-scale mode into the renderer and re-derive the canvas size.
function applyRenderScale(mode) {
  if (!['auto', '1x', 'native'].includes(mode)) mode = 'auto';
  state.renderScale = mode;
  if (renderer) { renderer.dprMode = mode; renderer.resize(); }
  redraw();
}

// Sync the topbar preset dropdown with _selectedPreset (static DOM, options fixed).
function updatePresetSelect() {
  const sel = document.getElementById('sl-preset-select');
  if (sel) sel.value = _selectedPreset || '';
}

// Sync the canvas overlay chips (pressed state) with the state flags they mirror.
function updateOverlayChips() {
  document.querySelectorAll('#sl-overlay-chips button[data-flag]').forEach(btn => {
    const on = !!state[btn.dataset.flag];
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

// Reference-plane chip under the viz dropdown: shows which source redshift the
// quantity maps and critical curves refer to. Hidden in plain lensed-image view
// with no curves shown.
// Each pane's reference-redshift chip, for that pane's view.
function updateZsChip() {
  _withPane(0, () => _updateZsChipFor('sl-zs-chip'));
  const two = _isSplit() && _paneMode(1) != null;
  if (two) _withPane(1, () => _updateZsChipFor('sl-zs-chip2'));
  else {
    const c2 = document.getElementById('sl-zs-chip2'); if (c2) c2.style.display = 'none';
  }
}
function _updateZsChipFor(id) {
  const chip = document.getElementById(id);
  if (!chip) return;
  const relevant = state.vizMode !== 0 || state.showCritCurves || state.showCaustics;
  const hasPlane = state.planes.length > 0;
  if (!relevant || !hasPlane || state.hideOverlays) { chip.style.display = 'none'; return; }
  const auto = state.critZs === null;
  chip.style.display = '';
  chip.textContent = `zₛ = ${effectiveCritZs().toFixed(2)}${auto ? ' (auto)' : ''}`;
}

// Set the visualization mode and sync the dropdown, colorbar, and canvas class.
// Single entry point shared by the dropdown, the I/K/G/M/A/T keys, the tour,
// and the mobile image swipe.
// Show view `mode` in the focused pane (its tab if it has one; see _reconcilePanes).
function setVizMode(mode) {
  state.vizMode = mode;
  _afterViewChange();
}

// Step to the previous/next visualization mode, wrapping around. The order
// matches the on-canvas dropdown (image, κ, γ, |μ|, |α|, Fermat φ).
const VIZ_CYCLE = [0, 1, 2, 3, 5, 6, 7, 11, 8, 10, 9];
function cycleVizMode(dir) {
  const i = VIZ_CYCLE.indexOf(state.vizMode);
  setVizMode(VIZ_CYCLE[((i < 0 ? 0 : i) + dir + VIZ_CYCLE.length) % VIZ_CYCLE.length]);
}

// ── Zoom: cluster buttons, wheel, and two-finger pinch ───────────────────────
const FOV_MIN = 0.5, FOV_MAX = 300;

// Single entry point for every FOV change; keeps the View-tab input in sync
// (the on-canvas scale bar redraws with the overlay). redraw() coalesces
// to one frame internally.
function setFov(v) {
  if (!isFinite(v)) return;
  state.fov = Math.max(FOV_MIN, Math.min(FOV_MAX, v));
  const inp = document.getElementById('sl-fov');
  if (inp && document.activeElement !== inp) inp.value = +state.fov.toFixed(2);
  _refreshInstrReadout();   // samples per detector pixel scale with the field
  redraw();
}

function attachZoomHandlers(wrap) {
  // Wheel: scroll up zooms in (narrower FOV). Center-anchored — the view is
  // always centred on the optical axis (the shader has no pan).
  wrap.addEventListener('wheel', e => {
    e.preventDefault();
    setFov(state.fov * Math.pow(1.0015, e.deltaY));
  }, { passive: false });

  // Pinch: while two pointers are down on the image, spreading them zooms in.
  // attachImageHandlers checks _pinch to abort object/ruler drags mid-gesture.
  wrap.addEventListener('pointerdown', e => {
    _pinchPtrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (_pinchPtrs.size === 2) {
      const [a, b] = [..._pinchPtrs.values()];
      _pinch = { d0: Math.hypot(a.x - b.x, a.y - b.y), fov0: state.fov };
    }
  });
  wrap.addEventListener('pointermove', e => {
    if (!_pinchPtrs.has(e.pointerId)) return;
    _pinchPtrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (_pinch && _pinchPtrs.size === 2) {
      const [a, b] = [..._pinchPtrs.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (d > 8) setFov(_pinch.fov0 * _pinch.d0 / d);
    }
  });
  const endPinch = e => {
    _pinchPtrs.delete(e.pointerId);
    if (_pinchPtrs.size < 2) _pinch = null;
  };
  wrap.addEventListener('pointerup', endPinch);
  wrap.addEventListener('pointercancel', endPinch);
}
let _pinch = null;                 // { d0, fov0 } while a two-finger pinch is active
const _pinchPtrs = new Map();      // pointerId → last client position on the image wrap

// ── Keyboard-shortcut overlay (the "?" button) ────────────────────────────────
// ── Full screen (F) ──
// Only the image panes, at the largest square the window allows: the top bar,
// tool column, drawer, panels and tab strips go, while the on-image overlays
// (legend, scale bar, chips) stay and objects can still be dragged. It also asks
// for the browser's own full screen where that is allowed; leaving either leaves
// both. A placement tool or the ruler is switched off on the way in, so a click
// cannot place anything unseen.
let _presenting = false;
function setPresenting(on) {
  if (_presenting === on) return;
  _presenting = on;
  if (on) {
    if (state.addMode !== 'select') { state.addMode = 'select'; updateCanvasTools(); }
    if (state.rulerActive) toggleRulerTool();
  }
  document.querySelector('.app-inner')?.classList.toggle('sl-present', on);
  const btn = document.getElementById('sl-present-btn');
  if (btn) btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  try {
    if (on && !document.fullscreenElement) document.documentElement.requestFullscreen?.()?.catch?.(() => {});
    if (!on && document.fullscreenElement) document.exitFullscreen?.()?.catch?.(() => {});
  } catch (_) {}
  // The canvases follow their boxes through their resize observers; this frame too.
  requestAnimationFrame(() => { renderer?.resize(); redraw(); });
}

const SHORTCUTS = [
  ['1 / 2 / 3', 'Toggle the Lens / Source / Hybrid tool (click a plane viewer or the image to place)'],
  ['C', 'Toggle critical curves and caustics'],
  ['I', 'Show lensed image (exit any quantity map)'],
  ['K / G / M / A', 'Convergence κ / Shear γ / Magnification |μ| / Deflection |α| map'],
  ['T', 'Fermat potential φ contour map'],
  ['P', 'Parity map (image types I / II / III)'],
  ['N', 'Image number map (source plane)'],
  ['U', 'Delensed image: the observation traced back to the source plane'],
  ['S', 'Unlensed: every source as it is, with no lensing'],
  ['B', 'Source magnification: total magnification of a source at each position'],
  ['4', 'Toggle the Mask tool (while there is an observation)'],
  ['H', 'Hide / show the selected object'],
  ['O', 'Clear all objects from the selected plane'],
  ['X', 'Delete the selected plane'],
  ['[ / ]', 'Select the previous / next plane'],
  [', / .', 'Previous / next panel on the right (Object, View, Colors, …)'],
  ['R', 'Start / stop live recording'],
  ['L', 'Toggle ruler mode'],
  ['D', 'Toggle dark / light theme'],
  ['F', 'Full screen: only the image (F or Esc to leave)'],
  ['?', 'Show this shortcut reference'],
  ['⌘/Ctrl + click', 'Add or remove an object from the selection (drag a box on the image to select several)'],
  ['⌘/Ctrl + C / V', 'Copy the selected object / paste a duplicate'],
  ['⌘/Ctrl + Z / ⇧Z', 'Undo / redo the last scene edit'],
  ['↑ ↓ ← →', 'Nudge the selected object (hold to accelerate)'],
  ['Delete / Backspace', 'Delete the selected object or ruler measurement'],
  ['Escape', 'Deselect ruler → disarm ruler → clear the active plane tool → deselect object'],
];
let _kbdOverlay = null;

function toggleKbdOverlay() {
  if (_kbdOverlay) { _kbdOverlay.remove(); _kbdOverlay = null; return; }
  const ov = document.createElement('div');
  ov.className = 'sl-kbd-overlay';
  ov.innerHTML = `
    <div class="sl-kbd-panel" role="dialog" aria-label="Keyboard shortcuts">
      <div class="sl-kbd-hdr">
        <span>Keyboard shortcuts</span>
        <button class="sl-kbd-close" aria-label="Close">×</button>
      </div>
      <table class="sl-kbd-table">
        ${SHORTCUTS.map(([k, d]) => `<tr><td><kbd>${k}</kbd></td><td>${d}</td></tr>`).join('')}
      </table>
    </div>`;
  ov.addEventListener('click', e => {
    if (e.target === ov || e.target.closest('.sl-kbd-close')) toggleKbdOverlay();
  });
  document.body.appendChild(ov);
  _kbdOverlay = ov;
  const onEsc = e => {
    if (e.key === 'Escape' && _kbdOverlay) {
      e.stopPropagation(); toggleKbdOverlay();
      document.removeEventListener('keydown', onEsc, true);
    }
  };
  document.addEventListener('keydown', onEsc, true);
}

// ── Einstein-radius readout ───────────────────────────────────────────────────
// θE for a lens object against the reference source redshift, with w = D_ls/D_s:
// point mass θE = b·√w; SIE/NIE (and EPL at γ' = 2) θE = b·w; EPL at general
// slope θE = b·w^{1/(γ'−1)} (from the circular deflection |α̂| = b^{γ'−1}R^{2−γ'}).
// All are the circular (q = 1) values; a modest overestimate of the effective
// radius for flattened lenses. External shear/convergence/deflection have no
// Einstein radius (returns null). Returns 0 when the reference source is not
// behind the lens (or at the γ' = 1 degeneracy, a uniform-κ sheet with no ring).
function computeThetaE(obj, plane, zs) {
  if (obj.type !== 'lens') return null;
  const model = obj.model;
  if (!['pointmass', 'sie', 'nie', 'epl'].includes(model)) return null;
  if (!(zs > plane.z)) return 0;
  const Ds  = angDiamDist(zs);
  const Dls = angDiamDistBetween(plane.z, zs);
  if (!(Ds > 0) || !(Dls > 0)) return 0;
  const ratio = Dls / Ds;
  const b = obj.params.b ?? 1;
  if (model === 'pointmass') return b * Math.sqrt(ratio);
  if (model === 'epl') {
    const g = obj.params.gamma ?? 2;
    if (Math.abs(g - 1) < 1e-6) return 0;
    return b * Math.pow(ratio, 1 / (g - 1));
  }
  return b * ratio;
}

// Inner HTML for the θE readout line, or null for lens models with no Einstein
// radius. Uses the same reference source redshift as the critical curves and
// quantity maps (View tab z_s ref; auto = highest-z source plane).
function _thetaEHtml(lensObj, pl) {
  const zs = effectiveCritZs();
  const th = computeThetaE(lensObj, pl, zs);
  if (th === null) return null;
  const val = th > 0 ? `${+th.toPrecision(3)}″` : '—';
  return `θ<sub>E</sub> = ${val} &nbsp;at&nbsp; z<sub>s</sub> = ${zs.toFixed(2)}${state.critZs === null ? ' (auto)' : ''}`;
}

// Read-only Einstein-radius line at the bottom of the lens parameter rows (below
// the Show shape / Attach footer), styled like the z / Pos meta text.
function thetaERow(obj) {
  const pl = selectedPlane();
  if (!pl) return '';
  const html = _thetaEHtml(obj, pl);
  if (html === null) return '';
  return `<div class="sl-thetae-row" id="sl-thetae-row" title="Einstein radius this lens alone would have for a source at the reference redshift (View tab). Circular-equivalent value derived from b and the lens-source distance ratio; — means the reference source is not behind the lens.">${html}</div>`;
}

// Refresh the θE readout in place (no panel rebuild), so it stays live during
// slider drags, plane-z scrubs, z_s-ref scrubs, and cosmology changes.
function updateThetaEReadout() {
  const el = document.getElementById('sl-thetae-row');
  if (!el) return;
  const pl = selectedPlane(), obj = selectedObj();
  if (!pl || !obj) return;
  const lens = obj.type === 'lens' ? obj : hybridPartner(pl, obj);
  if (!lens || lens.type !== 'lens') return;
  const html = _thetaEHtml(lens, pl);
  if (html !== null) el.innerHTML = html;
}

// ── Axis interaction ───────────────────────────────────────────────────────────
const AXIS_HIT_PX = 12;

function axisZToX(z, Wl) {
  const PAD = 12;
  return PAD + (z / state.zMax) * (Wl - 2 * PAD);
}
function axisXToZ(x, Wl) {
  const PAD = 12;
  return Math.max(0.01, Math.min(state.zMax, ((x - PAD) / (Wl - 2 * PAD)) * state.zMax));
}

// ── Image-panel drag ─────────────────────────────────────────────────────────
// Converts a pointer event on the image wrap to arcsec coordinates.
function imageWrapToArcsec(wrap, e) {
  const r = wrap.getBoundingClientRect();
  return {
    x:  ((e.clientX - r.left) / r.width  - 0.5) * state.fov,
    y: -((e.clientY - r.top)  / r.height - 0.5) * state.fov,
  };
}

// Hit-test all objects in all planes against an image-space pointer event.
// The SELECTED plane is tested first, so where objects from different planes
// overlap on the image, a click always picks the selected plane's object.
// Whether an object can be grabbed in the current view (as drawn by drawOverlay).
function _grabbable(plane, obj) {
  if (state.vizMode === 8 && obj.type === 'source' && !obj.hybridId) return false;
  if (obj.type === 'mask' && !masksShown()) return false;
  return true;
}

// The box select: every grabbable object whose marker lies in the rectangle.
function _objectsInRect(x0, y0, x1, y1) {
  const lx = Math.min(x0, x1), hx = Math.max(x0, x1), ly = Math.min(y0, y1), hy = Math.max(y0, y1);
  const out = [];
  for (const plane of sceneLayers()) for (const obj of plane.objects) {
    if (!_grabbable(plane, obj) || (obj.hybridId && hybridLensHalf(plane, obj) !== obj)) continue;
    if (obj.cx >= lx && obj.cx <= hx && obj.cy >= ly && obj.cy <= hy) out.push({ obj, plane });
  }
  return out;
}

// The box being dragged out, on the pane it is dragged in.
function _drawMarquee() {
  const mq = state._marquee;
  if (!mq || mq.canvas !== overlayCtx.canvas) return;
  const W = overlayCtx.canvas.width, H = overlayCtx.canvas.height;
  const X = x => (x / state.fov + 0.5) * W, Y = y => (-y / state.fov + 0.5) * H;
  const x = Math.min(X(mq.x0), X(mq.x1)), y = Math.min(Y(mq.y0), Y(mq.y1));
  const w = Math.abs(X(mq.x1) - X(mq.x0)), h = Math.abs(Y(mq.y1) - Y(mq.y0));
  const dpr = window.devicePixelRatio || 1;
  overlayCtx.save();
  overlayCtx.fillStyle   = hexRgba(annotInk(), 0.08);
  overlayCtx.strokeStyle = hexRgba(annotInk(), 0.7);
  overlayCtx.lineWidth   = dpr;
  overlayCtx.setLineDash([4 * dpr, 3 * dpr]);
  overlayCtx.fillRect(x, y, w, h);
  overlayCtx.strokeRect(x + 0.5, y + 0.5, w, h);
  overlayCtx.restore();
}

function hitTestImage(wrap, e) {
  const pos = imageWrapToArcsec(wrap, e);
  const r   = wrap.getBoundingClientRect();
  // Convert pixel hit radius to arcsec, scaled up on mobile.
  const thresh = (hitRadius() * 1.5) / r.width * state.fov;
  const seenHybrids = new Set();
  const selPl   = selectedPlane();
  const ordered = selPl ? [selPl, ...sceneLayers().filter(p => p !== selPl)] : sceneLayers();
  // Hidden objects are drawn greyed and stay selectable, as in the plane viewers.
  for (const plane of ordered) {
    for (const obj of plane.objects) {
      // Sources are hidden on the image-number map (a source-plane view of where a
      // source could be), so they are not draggable there either.
      if (state.vizMode === 8 && obj.type === 'source' && !obj.hybridId) continue;
      // Masks are drawn (and so can be grabbed) wherever markers are, but not in line art.
      if (obj.type === 'mask' && !masksShown()) continue;
      if (obj.hybridId) {
        if (seenHybrids.has(obj.hybridId)) continue;
        seenHybrids.add(obj.hybridId);
      }
      if (Math.hypot(obj.cx - pos.x, obj.cy - pos.y) < thresh)
        return { obj: hybridLensHalf(plane, obj), plane };
    }
  }
  return null;
}

// Sync the ruler tool's DOM chrome with state: container visibility (showRuler),
// active highlight on the toggle button, and the clear button (shown only when
// there are committed measurements).
function updateRulerUI() {
  const tools = document.getElementById('sl-ruler-tools');
  const btn   = document.getElementById('sl-ruler-btn');
  const clr   = document.getElementById('sl-ruler-clear');
  const del   = document.getElementById('sl-ruler-del');
  // Drop a stale selection if that ruler no longer exists.
  if (state.selectedRulerId && !state.rulers.some(r => r.id === state.selectedRulerId))
    state.selectedRulerId = null;
  if (tools) tools.style.display = state.showRuler ? '' : 'none';
  if (btn)   btn.classList.toggle('active', state.rulerActive);
  const col = document.getElementById('sl-tool-ruler');   // the tool column's, always there
  if (col) { col.classList.toggle('active', state.rulerActive); col.setAttribute('aria-pressed', state.rulerActive ? 'true' : 'false'); }
  if (del)   del.style.display = (state.showRuler && state.selectedRulerId) ? '' : 'none';
  if (clr)   clr.style.display = (state.showRuler && state.rulers.length > 0) ? '' : 'none';
}

// Delete the currently selected ruler measurement. Returns true if one was removed.
function deleteSelectedRuler() {
  if (!state.selectedRulerId) return false;
  state.rulers = state.rulers.filter(r => r.id !== state.selectedRulerId);
  state.selectedRulerId = null;
  updateRulerUI(); drawOverlay();
  return true;
}

// Single-selection: selecting a ruler overtakes any object selection (and vice
// versa), so only one thing is ever selected at a time.
function selectRulerExclusive(id) {
  const hadObj = state.selectedObjId != null;
  state.selectedRulerId = id;
  state.selectedObjId   = null;
  updateRulerUI();
  if (hadObj) renderSidebar();  // refresh the object panel to "nothing selected"
  redraw();                     // plane-box highlights + overlay (ruler highlight + marker rings)
}

// Clear a ruler selection because an object is being selected. Callers already
// re-render the sidebar / redraw, so this only updates the ruler tool chrome.
function clearRulerSelectionForObject() {
  if (!state.selectedRulerId) return;
  state.selectedRulerId = null;
  updateRulerUI();
}

// Arm/disarm the ruler drawing tool. Shared by the toolbar button and the "L"
// shortcut. Enables the tool if it was hidden; keeps committed measurements.
// Arm or disarm the ruler (L, or its button in the tool column). Arming shows the
// measurements if the Display toggle had hidden them, since a hidden ruler could
// not show what it draws.
function toggleRulerTool() {
  const wasHidden = !state.showRuler;
  if (wasHidden) state.showRuler = true;
  state.rulerActive = !state.rulerActive;
  if (state.rulerActive && state.addMode !== 'select') { state.addMode = 'select'; updateCanvasTools(); }
  state.rulerDraft  = null;   // cancel any in-progress draw; measurements persist
  updateRulerUI();
  if (wasHidden) renderSidebar();  // sync the "Show ruler" checkbox
  const wrap = document.getElementById('sl-image-wrap');
  if (wrap) wrap.style.cursor = state.rulerActive ? 'crosshair' : '';
  drawOverlay();
}

// Point-to-segment distance (arcsec), used for ruler line hit-testing.
function pointSegDist(px, py, x0, y0, x1, y1) {
  const dx = x1 - x0, dy = y1 - y0;
  const L2 = dx * dx + dy * dy;
  if (L2 === 0) return Math.hypot(px - x0, py - y0);
  let t = ((px - x0) * dx + (py - y0) * dy) / L2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x0 + t * dx), py - (y0 + t * dy));
}

// Hit-test committed rulers against a pointer event. Endpoints win over the line
// so an endpoint near the line can still be grabbed. Returns { ruler, mode, end }.
function hitTestRuler(wrap, e) {
  if (!state.rulers.length) return null;
  const p = imageWrapToArcsec(wrap, e);
  const asPerPx = state.fov / wrap.getBoundingClientRect().width; // square canvas
  const END_HIT  = 10 * asPerPx;
  const LINE_HIT = 7  * asPerPx;
  let best = null, bestD = Infinity;
  for (let i = state.rulers.length - 1; i >= 0; i--) {   // topmost (last drawn) first
    const r = state.rulers[i];
    const d0 = Math.hypot(p.x - r.x0, p.y - r.y0);
    const d1 = Math.hypot(p.x - r.x1, p.y - r.y1);
    if (d0 <= END_HIT && d0 < bestD) { best = { ruler: r, mode: 'endpoint', end: 0 }; bestD = d0; }
    if (d1 <= END_HIT && d1 < bestD) { best = { ruler: r, mode: 'endpoint', end: 1 }; bestD = d1; }
  }
  if (best) return best;
  for (let i = state.rulers.length - 1; i >= 0; i--) {
    const r = state.rulers[i];
    const d = pointSegDist(p.x, p.y, r.x0, r.y0, r.x1, r.y1);
    if (d <= LINE_HIT && d < bestD) { best = { ruler: r, mode: 'line', end: -1 }; bestD = d; }
  }
  return best;
}

function attachImageHandlers(wrap) {
  let imgDrag   = null; // { obj, plane, startCx, startCy, startMx, startMy }
  let rulerDrag = null; // { x0, y0, x1, y1 } while dragging a NEW ruler measurement
  let rulerEdit = null; // { ruler, mode, end, sx0.. , px, py } while editing an existing one
  let marq      = null; // { x0, y0, x1, y1, base, additive, moved, cx, cy } while box-selecting
  // Touch swipe on empty image space cycles the visualization mode (mirrors the
  // plane viewer's swipe-to-switch-planes). { id, x0, y0, dir } from pointerdown;
  // dir is set to 'x' once horizontal movement dominates, and the whole gesture
  // is abandoned on a vertical start so the page scroll (touch-action: pan-y)
  // stays free. Same thresholds as the plane-viewer swipe.
  let vizSwipe = null;
  const SWIPE_SLOP = 10; // px — movement beyond this decides swipe vs scroll
  const SWIPE_MIN  = 36; // px — horizontal travel needed to switch modes

  // On narrow screens the wrap uses touch-action: pan-y so a vertical swipe on
  // the image scrolls the page. Gestures the app owns must opt out of that
  // scrolling here, at touchstart: a second finger (pinch zoom), a touch on an
  // object (drag), a touch on a ruler (edit), or an armed ruler (draw).
  wrap.addEventListener('touchstart', e => {
    if (e.target !== wrap && e.target.tagName !== 'CANVAS') return;
    if (e.touches.length >= 2) { e.preventDefault(); return; }
    const t    = e.touches[0];
    const fake = { clientX: t.clientX, clientY: t.clientY };
    if ((state.showRuler && (state.rulerActive || hitTestRuler(wrap, fake))) ||
        hitTestImage(wrap, fake)) e.preventDefault();
  }, { passive: false });

  wrap.addEventListener('pointerdown', e => {
    // Taps on the ruler toolbar are handled by its own buttons; never let one
    // fall through to start a measurement or object drag on the image beneath.
    // (Replaces the toolbar's old pointerdown stopPropagation, which interfered
    // with reliable tap handling on touch devices.)
    // Ignore presses that start on ANY on-canvas chrome (view chips, dropdown,
    // badges, ruler buttons): only the canvases themselves interact.
    if (e.target !== wrap && e.target.tagName !== 'CANVAS') return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;

    // A second finger starts a pinch zoom: cancel any one-finger gesture in flight.
    if (_pinchPtrs.size >= 2) {
      imgDrag = null;
      rulerDrag = state.rulerDraft = null;
      rulerEdit = null;
      vizSwipe = null;
      return;
    }

    // 1. Edit an existing ruler (drag an endpoint or the whole line). Available
    //    whenever measurements are shown, and takes priority over drawing / objects.
    if (state.showRuler) {
      const rh = hitTestRuler(wrap, e);
      if (rh) {
        e.preventDefault();
        wrap.setPointerCapture(e.pointerId);
        const p = imageWrapToArcsec(wrap, e);
        rulerEdit = { ruler: rh.ruler, mode: rh.mode, end: rh.end,
                      sx0: rh.ruler.x0, sy0: rh.ruler.y0, sx1: rh.ruler.x1, sy1: rh.ruler.y1,
                      px: p.x, py: p.y };
        wrap.style.cursor = rh.mode === 'endpoint' ? 'grabbing' : 'move';
        selectRulerExclusive(rh.ruler.id);  // selecting a ruler deselects any object
        return;
      }
    }

    // 2. Draw a new ruler when the tool is armed. Clicking empty space also clears
    //    any current ruler selection.
    if (state.rulerActive && state.showRuler) {
      e.preventDefault();
      wrap.setPointerCapture(e.pointerId);
      if (state.selectedRulerId) { state.selectedRulerId = null; updateRulerUI(); }
      const p = imageWrapToArcsec(wrap, e);
      rulerDrag = state.rulerDraft = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
      wrap.style.cursor = 'crosshair';
      drawOverlay();
      return;
    }

    // 3. Otherwise: deselect any ruler, then hit-test / drag objects. Objects are
    //    created here only with a placement tool armed (desktop); otherwise
    //    empty-space presses select by box, swipe, or pinch.
    if (state.selectedRulerId) { state.selectedRulerId = null; updateRulerUI(); drawOverlay(); }
    const hit = hitTestImage(wrap, e);
    // With a placement tool armed (desktop), empty space places a new object on
    // the selected plane, at the same angular position the plane viewers use,
    // and it can be dragged into place before release.
    if (!hit && state.addMode !== 'select' && _splitAllowed()) {
      const pl = state.addMode === 'mask' ? state.obs : selectedPlane();
      if (!pl) {
        showToast(state.planes.length ? 'Select a plane first: click its card in the scene drawer.'
                                      : 'Add a plane first: + Plane in the scene drawer.');
        return;
      }
      e.preventDefault();
      wrap.setPointerCapture(e.pointerId);
      record();
      const pos = imageWrapToArcsec(wrap, e);
      const obj = _makeAddObjects(pl, pos.x, pos.y);
      state.selectedObjId = obj.id;
      clearRulerSelectionForObject();
      imgDrag = { obj, plane: pl, startCx: obj.cx, startCy: obj.cy, startMx: pos.x, startMy: pos.y, historyRecorded: true };
      wrap.style.cursor = 'grabbing';
      renderPlaneCard(); renderSidebar(); redraw();
      return;
    }
    const additive = (e.metaKey || e.ctrlKey) && _splitAllowed();
    if (!hit) {
      // Empty space with the mouse (desktop): drag out a box to select what is in
      // it (Cmd/Ctrl adds to the selection); a plain click clears the selection.
      if (e.pointerType === 'mouse' && _splitAllowed()) {
        e.preventDefault();
        wrap.setPointerCapture(e.pointerId);
        const p = imageWrapToArcsec(wrap, e);
        marq = { x0: p.x, y0: p.y, x1: p.x, y1: p.y, additive, moved: false, cx: e.clientX, cy: e.clientY,
                 base: additive ? new Set(selectionIds()) : new Set() };
        return;
      }
      // Empty space: on touch this may become a horizontal swipe that cycles the
      // visualization mode (committed on release). No preventDefault, so a
      // vertical drag still scrolls the page.
      if (e.pointerType === 'touch' || e.pointerType === 'pen')
        vizSwipe = { id: e.pointerId, x0: e.clientX, y0: e.clientY, dir: null };
      return;
    }
    e.preventDefault();
    wrap.setPointerCapture(e.pointerId);
    const pos = imageWrapToArcsec(wrap, e);
    // Cmd/Ctrl+click adds or removes the object; a press on a member of a
    // multi-selection moves them all (and a click without a drag keeps just it).
    let group = null, collapse = false;
    if (additive) {
      if (!toggleSelected(hit.plane, hit.obj)) {
        clearRulerSelectionForObject();
        renderPlaneCard(); renderSidebar(); redraw();
        return;
      }
      group = _groupStart();
    } else if (selectionIds().size > 1 && isObjSelected(hit.plane, hit.obj)) {
      state.selectedObjId   = hit.obj.id;
      state.selectedPlaneId = hit.plane.id;
      group = _groupStart(); collapse = true;
    } else {
      selectSingle(hit.plane, hit.obj);
    }
    imgDrag = { obj: hit.obj, plane: hit.plane,
                startCx: hit.obj.cx, startCy: hit.obj.cy,
                startMx: pos.x,      startMy: pos.y, group, collapse, moved: false };
    clearRulerSelectionForObject();
    wrap.style.cursor = 'grabbing';
    renderPlaneCard(); renderSidebar(); redraw();
  });

  wrap.addEventListener('pointermove', e => {
    if (_pinch) { vizSwipe = null; return; }  // two-finger zoom in progress — suppress drags
    if (vizSwipe && vizSwipe.dir === null && e.pointerId === vizSwipe.id) {
      const dx = Math.abs(e.clientX - vizSwipe.x0), dy = Math.abs(e.clientY - vizSwipe.y0);
      if      (dx > SWIPE_SLOP && dx > dy)  vizSwipe.dir = 'x';
      else if (dy > SWIPE_SLOP && dy >= dx) vizSwipe = null;  // vertical: it's a page scroll
    }
    if (rulerEdit) {
      e.preventDefault();
      const p = imageWrapToArcsec(wrap, e), r = rulerEdit.ruler;
      if (rulerEdit.mode === 'endpoint') {
        if (rulerEdit.end === 0) { r.x0 = p.x; r.y0 = p.y; }
        else                     { r.x1 = p.x; r.y1 = p.y; }
      } else {
        const dx = p.x - rulerEdit.px, dy = p.y - rulerEdit.py;
        r.x0 = rulerEdit.sx0 + dx; r.y0 = rulerEdit.sy0 + dy;
        r.x1 = rulerEdit.sx1 + dx; r.y1 = rulerEdit.sy1 + dy;
      }
      drawOverlay();  // overlay only — the GL scene is unchanged by a ruler edit
      return;
    }
    if (rulerDrag) {
      e.preventDefault();
      const p = imageWrapToArcsec(wrap, e);
      rulerDrag.x1 = p.x; rulerDrag.y1 = p.y;
      drawOverlay();  // overlay only — the GL scene is unchanged by a ruler drag
      return;
    }
    if (marq) {
      e.preventDefault();
      const p = imageWrapToArcsec(wrap, e);
      marq.x1 = p.x; marq.y1 = p.y;
      if (!marq.moved && Math.hypot(e.clientX - marq.cx, e.clientY - marq.cy) < 4) return;
      marq.moved = true;
      state._marquee = { canvas: wrap.querySelector('.sl-overlay'), x0: marq.x0, y0: marq.y0, x1: marq.x1, y1: marq.y1 };
      const inside = _objectsInRect(marq.x0, marq.y0, marq.x1, marq.y1);
      const ids = new Set(marq.base);
      for (const { obj } of inside) ids.add(obj.id);
      if (!ids.has(state.selectedObjId)) {
        const last = inside[inside.length - 1] ?? null;
        state.selectedObjId   = last?.obj.id ?? (ids.size ? [...ids].pop() : null);
        const pl = state.planes.find(q => q.objects.some(o => o.id === state.selectedObjId));
        if (pl) state.selectedPlaneId = pl.id;
      }
      state.multiSel = ids;
      for (const pl of state.planes) redrawPlaneCanvas(pl);
      drawOverlay();
      return;
    }
    if (!imgDrag) {
      // Hovering an existing ruler shows a move/grab cursor (it's editable).
      if (state.showRuler) {
        const rh = hitTestRuler(wrap, e);
        if (rh) { wrap.style.cursor = rh.mode === 'endpoint' ? 'grab' : 'move'; return; }
      }
      // While the ruler tool is armed, keep the crosshair and never show the object grab cursor.
      if (state.rulerActive && state.showRuler) { wrap.style.cursor = 'crosshair'; return; }
      const overObj = hitTestImage(wrap, e);
      wrap.style.cursor = overObj ? 'grab' : (state.addMode !== 'select' && _splitAllowed()) ? 'crosshair' : '';
      if (overObj) { const h = document.getElementById('sl-place-hint'); if (h) h.hidden = true; }
      else _movePlaceHint(e);
      return;
    }
    e.preventDefault();
    const pos = imageWrapToArcsec(wrap, e);
    if (!imgDrag.historyRecorded) {
      record();
      imgDrag.historyRecorded = true;
    }
    imgDrag.moved = true;
    if (imgDrag.group) _moveGroup(imgDrag.group, pos.x - imgDrag.startMx, pos.y - imgDrag.startMy);
    else {
      imgDrag.obj.cx = imgDrag.startCx + (pos.x - imgDrag.startMx);
      imgDrag.obj.cy = imgDrag.startCy + (pos.y - imgDrag.startMy);
      const partner = hybridPartner(imgDrag.plane, imgDrag.obj);
      if (partner) { partner.cx = imgDrag.obj.cx; partner.cy = imgDrag.obj.cy; }
      redrawPlaneCanvas(imgDrag.plane);
    }
    const posEl = document.getElementById('sl-obj-pos');
    if (posEl) posEl.textContent = `Pos: (${imgDrag.obj.cx.toFixed(2)}, ${imgDrag.obj.cy.toFixed(2)})`;
    redraw();
  });

  wrap.addEventListener('pointerup', e => {
    if (vizSwipe && e.pointerId === vizSwipe.id) {
      const dx = e.clientX - vizSwipe.x0, dy = e.clientY - vizSwipe.y0;
      const commit = vizSwipe.dir === 'x' && Math.abs(dx) >= SWIPE_MIN && Math.abs(dx) > Math.abs(dy);
      vizSwipe = null;
      // Swipe left → next mode, right → previous (same sense as the plane swipe).
      if (commit) { cycleVizMode(dx < 0 ? 1 : -1); return; }
    }
    if (rulerEdit) {
      rulerEdit = null;
      wrap.style.cursor = (state.rulerActive && state.showRuler) ? 'crosshair' : '';
      updateRulerUI(); drawOverlay();
      return;
    }
    if (rulerDrag) {
      // Commit only a real drag; ignore near-zero-length taps.
      let newId = null;
      if (Math.hypot(rulerDrag.x1 - rulerDrag.x0, rulerDrag.y1 - rulerDrag.y0) >= state.fov * 0.01) {
        newId = uid();
        state.rulers.push({ id: newId, ...rulerDrag });
      }
      rulerDrag = state.rulerDraft = null;
      wrap.style.cursor = 'crosshair';
      if (newId) selectRulerExclusive(newId);      // new measurement becomes the selection
      else       { updateRulerUI(); drawOverlay(); }
      return;
    }
    if (marq) {
      const { moved, additive } = marq;
      marq = null; state._marquee = null;
      // A plain click on empty space drops the object selection; the plane stays
      // selected, as the drawer's controls and the placement tools work on it.
      if (!moved && !additive) selectSingle(selectedPlane(), null);
      renderPlaneCard(); renderSidebar(); redraw();
      return;
    }
    if (!imgDrag) return;
    if (!imgDrag.moved && imgDrag.collapse) { selectSingle(imgDrag.plane, imgDrag.obj); renderPlaneCard(); renderSidebar(); }
    invalidateDistances();
    redraw();
    wrap.style.cursor = '';
    imgDrag = null;
  });

  wrap.addEventListener('pointerleave', () => { const h = document.getElementById('sl-place-hint'); if (h) h.hidden = true; });

  wrap.addEventListener('pointercancel', () => {
    vizSwipe = null;  // browser claimed the gesture (e.g. a vertical page scroll)
    if (marq) { marq = null; state._marquee = null; drawOverlay(); }
    if (rulerEdit) { rulerEdit = null; drawOverlay(); }
    if (rulerDrag) { rulerDrag = state.rulerDraft = null; updateRulerUI(); drawOverlay(); }
  });
}

function attachAxisHandlers() {
  let dragPlane = null, tapStart = null;
  const TAP_SLOP = 10;  // px — a tap (down+up in ~same spot) adds a plane; a swipe scrolls the page

  function nearestMarker(clientX, clientY) {
    const r   = axisCanvas.getBoundingClientRect();
    const mx  = clientX - r.left;
    const my  = clientY - r.top;
    const Wl  = r.width;
    const Hl  = r.height;
    // Use the baseline + bump the last draw actually used (adaptive on mobile), so
    // the grab targets line up with the diamonds as drawn.
    const axisY = _axisBaselineY || Hl * 0.55;
    const BUMP_STEP = _axisBumpStep;
    const HIT = 14;  // px radius around diamond centre
    let best = null, bestDist = Infinity;
    for (const p of state.planes) {
      const px  = axisZToX(p.z, Wl);
      const lv  = _planeLevels.get(p.id) || 0;
      const py  = axisY - lv * BUMP_STEP;  // diamond centre (on the axis at level 0)
      const d   = Math.hypot(mx - px, my - py);
      if (d < HIT && d < bestDist) { bestDist = d; best = p; }
    }
    // Fallback: x-only hit near the axis tick (for when markers haven't been drawn yet)
    if (!best) {
      for (const p of state.planes) {
        const dx = Math.abs(axisZToX(p.z, Wl) - mx);
        if (dx < AXIS_HIT_PX && dx < bestDist) { bestDist = dx; best = p; }
      }
    }
    return best;
  }

  axisCanvas.addEventListener('pointermove', e => {
    if (dragPlane) {
      e.preventDefault();
      // Cursor locked to grabbing during drag.
      axisCanvas.style.cursor = 'grabbing';
      const r = axisCanvas.getBoundingClientRect();
      const z = Math.round(axisXToZ(e.clientX - r.left, r.width) * 100) / 100;
      dragPlane.z = z;
      state.planes.sort((a, b) => a.z - b.z);
      invalidateDistances();
      renderPlaneCard(); drawAxisCanvas(); redraw();
      // Update z and θE in the params panel without a full sidebar rebuild.
      if (dragPlane.id === state.selectedPlaneId) {
        const zEl = document.querySelector('#sl-obj-panel .sl-params-z');
        if (zEl) zEl.textContent = `z: ${z.toFixed(2)}`;
        updateThetaEReadout();
      }
    } else {
      axisCanvas.style.cursor = nearestMarker(e.clientX, e.clientY) ? 'grab' : 'crosshair';
    }
  });

  axisCanvas.addEventListener('pointerleave', () => { axisCanvas.style.cursor = 'crosshair'; });

  axisCanvas.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;  // only left-click adds/drags planes
    if (dragPlane) return;  // never re-target while a drag is already active
    dragPlane = nearestMarker(e.clientX, e.clientY);
    if (dragPlane) {
      // Started on a marker → drag it along z. Capture so the whole drag stays with us.
      axisCanvas.setPointerCapture(e.pointerId);
      _draggingPlaneId = dragPlane.id;
      axisCanvas.style.cursor = 'grabbing';
      state.selectedPlaneId = dragPlane.id;
      state.selectedObjId   = dragPlane.objects[0]?.id ?? null;
      renderSidebar();
    } else {
      // Started on empty axis → a tap adds a plane; a swipe just scrolls the page
      // (touch-action: pan-y). Don't capture, so vertical scrolling stays free.
      tapStart = { x: e.clientX, y: e.clientY };
    }
  });

  axisCanvas.addEventListener('pointerup', e => {
    // Tap on empty axis (down + up in ~the same spot) adds a plane; a swipe does not
    // (it scrolled the page instead).
    if (!dragPlane && tapStart &&
        Math.hypot(e.clientX - tapStart.x, e.clientY - tapStart.y) <= TAP_SLOP) {
      const r  = axisCanvas.getBoundingClientRect();
      const z  = Math.round(axisXToZ(e.clientX - r.left, r.width) * 100) / 100;
      const pl = addPlane(z);
      if (!pl) {
        showToast(`Limit reached: at most ${MAX_PLANES} planes.`);
      } else {
        state.selectedPlaneId = pl.id;
        state.selectedObjId   = pl.objects[0]?.id ?? null;
        renderPlaneCard(); renderSidebar(); redraw();
      }
    }
    dragPlane = null; tapStart = null;
    _draggingPlaneId = null;
    drawAxisCanvas();  // recalculate settled levels immediately on release
    axisCanvas.style.cursor = nearestMarker(e.clientX, e.clientY) ? 'grab' : 'crosshair';
  });

  axisCanvas.addEventListener('pointercancel', () => {
    // Browser claimed the gesture for scrolling (pan-y) — reset without adding a plane.
    dragPlane = null; tapStart = null; _draggingPlaneId = null;
    axisCanvas.style.cursor = 'crosshair';
    drawAxisCanvas();
  });
}

// ── Selected-plane card (Scene tab) ───────────────────────────────────────────
// The old strip of per-plane boxes is now a single card showing the selected
// plane; the redshift axis is the surface for selecting, adding, and moving
// planes. The card skeleton is static DOM (buildDOM); this just refreshes it.
function renderPlaneCard() {
  renderDrawer();
  const card  = document.getElementById('sl-plane-card');
  if (!card) return;
  const pl    = selectedPlane();
  const body  = document.getElementById('sl-plane-body');
  const empty = document.getElementById('sl-plane-empty');
  const cvs   = document.getElementById('sl-plane-canvas');
  if (!pl) {
    card.dataset.effectiveType = 'empty';
    if (body)  body.style.display = 'none';
    if (empty) empty.style.display = '';
    return;
  }
  if (body)  body.style.display = '';
  if (empty) empty.style.display = 'none';
  // Prev/next plane arrows: grayed out at the ends of the z-sorted plane list.
  const idx  = state.planes.findIndex(p => p.id === pl.id);
  const prev = document.getElementById('sl-plane-prev');
  const next = document.getElementById('sl-plane-next');
  if (prev) prev.disabled = idx <= 0;
  if (next) next.disabled = idx < 0 || idx >= state.planes.length - 1;
  card.dataset.effectiveType = planeEffectiveType(pl);
  const zIn = document.getElementById('sl-plane-z-input');
  if (zIn && document.activeElement !== zIn) zIn.value = pl.z.toFixed(2);
  const paste = document.getElementById('sl-plane-paste');
  if (paste) paste.style.display = pl.objects.some(o => o.model === 'pastedimage') ? '' : 'none';
  if (cvs) drawPlaneCanvas(cvs, pl);
}

// ── Plane canvas interaction ───────────────────────────────────────────────────
const HIT_R = 10; // px desktop
function hitRadius() { return window.innerWidth <= 640 ? 18 : HIT_R; }

function attachPlaneCardHandlers(canvas, { getPlane = selectedPlane, swipe = true } = {}) {
  // 'idle' | 'hit-pending' | 'dragging' | 'add-pending' | 'add-dragging' | 'swiping'
  // The phone card always shows the selected plane; resolve it at pointerdown so
  // one persistent set of listeners serves every plane. A drawer card passes its
  // own plane, and touching it selects that plane; drawer cards don't swipe.
  let istate  = 'idle';
  let hitObj  = null;
  let plane   = null;
  let pStart  = null; // drag/tap start info
  // Empty-space cursor: crosshair while a creation tool is chosen, plain otherwise.
  // On the observation's card only the mask tool places anything.
  const placing   = pl => state.addMode !== 'select' && (!isObsLayer(pl) || state.addMode === 'mask');
  const addCursor = () => placing(getPlane()) ? 'crosshair' : 'default';
  const DRAG_THRESH = 3;  // px — object-drag / create-drag threshold (mouse)
  const SWIPE_SLOP  = 10; // px — touch: moving beyond this becomes a plane swipe
  const SWIPE_MIN   = 36; // px — horizontal travel needed to switch planes
  // End the gesture without its click actions (placing, deselecting), keeping
  // whatever a drag has already moved.
  const finish = () => {
    if (istate === 'dragging' || istate === 'add-dragging') { invalidateDistances(); redraw(); }
    istate = 'idle'; hitObj = null; plane = null;
    canvas.style.cursor = addCursor();
  };

  canvas.addEventListener('pointermove', e => {
    // A release this canvas never saw (its pointer capture was lost) would leave
    // the gesture running, dragging an object with no button down.
    if (istate !== 'idle' && e.pointerType === 'mouse' && !(e.buttons & 1)) finish();
    if (istate === 'idle') {
      const selPl = getPlane();
      canvas.style.cursor = selPl && hitTestPlane(selPl, canvas, e) ? 'grab' : addCursor();
      return;
    }
    e.preventDefault();
    if (!plane) return;

    // Touch swipe that began on empty space switches the selected plane
    // (committed on release); starting on an object still drags the object.
    if (istate === 'add-pending' && pStart.touch && swipe &&
        Math.abs(e.clientX - pStart.clientX) > SWIPE_SLOP) {
      istate = 'swiping';
    }
    if (istate === 'swiping') return;

    const pos = canvasToArcsec(canvas, e);
    const dx  = pos.x - pStart.mx, dy = pos.y - pStart.my;
    const dpx = dx / state.fov * canvas.offsetWidth;

    if (istate === 'hit-pending' && Math.hypot(dpx, dy / state.fov * canvas.offsetHeight) > DRAG_THRESH) {
      istate = 'dragging'; canvas.style.cursor = 'grabbing';
    }
    // Mouse: dragging on empty space creates the object and places it under the
    // pointer, when a creation tool is chosen. (Touch empty-space drags are
    // plane swipes, handled above.)
    if (istate === 'add-pending' && !pStart.touch && placing(plane) &&
        Math.hypot(dpx, dy / state.fov * canvas.offsetHeight) > DRAG_THRESH) {
      hitObj = _makeAddObjects(plane, pStart.mx, pStart.my);
      if (hitObj.type === 'mask') plane = state.obs;   // masks go on the observation
      state.selectedObjId   = hitObj.id;
      clearRulerSelectionForObject();  // one selection at a time
      pStart.cx = pStart.mx; pStart.cy = pStart.my;
      istate = 'add-dragging'; canvas.style.cursor = 'grabbing';
      renderPlaneCard(); renderSidebar();
    }
    if (istate === 'dragging' || istate === 'add-dragging') {
      if (!pStart.historyRecorded) {
        record();
        pStart.historyRecorded = true;
      }
      if (pStart.group) _moveGroup(pStart.group, dx, dy);
      else {
        hitObj.cx = pStart.cx + dx;
        hitObj.cy = pStart.cy + dy;
        // Move hybrid partner in sync.
        const _partner = hybridPartner(plane, hitObj);
        if (_partner) { _partner.cx = hitObj.cx; _partner.cy = hitObj.cy; }
        redrawPlaneCanvas(plane);
      }
      redraw();
      // Keep the "Initial pos (current)" display in sync without a full sidebar rebuild.
      if (hitObj.id === state.selectedObjId) {
        const posEl = document.getElementById('sl-obj-pos');
        if (posEl) posEl.textContent = `Pos: (${hitObj.cx.toFixed(2)}, ${hitObj.cy.toFixed(2)})`;
      }
    }
  });

  canvas.addEventListener('pointerleave', () => { if (istate === 'idle') canvas.style.cursor = addCursor(); });

  canvas.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;  // only left-click creates/drags
    // A second finger (a pinch attempt) must never place an object: cancel
    // whatever gesture the first finger started.
    if (!e.isPrimary) { istate = 'idle'; hitObj = null; plane = null; return; }
    plane = getPlane();
    if (!plane) return;
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    const touch = e.pointerType === 'touch' || e.pointerType === 'pen';
    const pos   = canvasToArcsec(canvas, e);
    hitObj      = hitTestPlane(plane, canvas, e);
    // Cmd/Ctrl+click adds or removes an object; a press on a member of a
    // multi-selection moves them all (a click without a drag keeps just it).
    const additive = (e.metaKey || e.ctrlKey) && state.addMode === 'select';
    let group = null, collapse = false;
    if (hitObj && additive) {
      clearRulerSelectionForObject();
      if (!toggleSelected(plane, hitObj)) {
        istate = 'idle'; hitObj = null;
        renderPlaneCard(); renderSidebar(); redraw();
        return;
      }
      group = _groupStart();
    } else if (hitObj && selectionIds().size > 1 && isObjSelected(plane, hitObj)) {
      state.selectedObjId = hitObj.id; state.selectedPlaneId = plane.id;
      group = _groupStart(); collapse = true;
    } else if (!isObsLayer(plane) && plane.id !== state.selectedPlaneId) {
      state.selectedPlaneId = plane.id;
      state.selectedObjId   = null;
      clearRulerSelectionForObject();
      updateCanvasTools();
      renderPlaneCard(); renderSidebar();
    }
    if (hitObj) {
      // Started on an existing object → drag it (with the rest of a multi-selection).
      istate = 'hit-pending'; canvas.style.cursor = 'grab';
      pStart = { cx: hitObj.cx, cy: hitObj.cy, mx: pos.x, my: pos.y, touch, historyRecorded: false, group, collapse };
      if (!group) selectSingle(plane, hitObj);
      clearRulerSelectionForObject();  // one selection at a time
      renderPlaneCard(); renderSidebar(); redraw();
    } else {
      // Started on empty space → with an L/S/H tool, a tap (down + up in ~same
      // spot) creates an object; with the select tool a tap only deselects. A
      // horizontal touch swipe switches planes either way.
      istate = 'add-pending';
      pStart = { mx: pos.x, my: pos.y, clientX: e.clientX, touch };
    }
  });

  canvas.addEventListener('pointercancel', finish);
  canvas.addEventListener('lostpointercapture', () => { if (istate !== 'idle') finish(); });

  canvas.addEventListener('pointerup', e => {
    if (istate === 'swiping') {
      // Commit the plane switch: swipe left → next (higher z), right → previous.
      const dx = e.clientX - pStart.clientX;
      if (Math.abs(dx) >= SWIPE_MIN) selectPlaneOffset(dx < 0 ? 1 : -1);
    } else if (istate === 'add-pending' && plane) {
      if (isObsLayer(plane) && !placing(plane)) {
        // A plain click on the observation's card opens its panel; a lens or source
        // tool has nothing to place there.
        if (state.addMode !== 'select') showToast('Lenses and sources go on a plane: click a plane\'s card or the image.');
        else { if (state.selectedObjId) state.selectedObjId = null; _openObservationPanel(); renderSidebar(); redraw(); }
      } else if (state.addMode !== 'select') {
        // Down + up with little/no movement → a tap → create an object here.
        const pos = canvasToArcsec(canvas, e);
        const obj = _makeAddObjects(plane, pos.x, pos.y);
        state.selectedObjId   = obj.id;
        clearRulerSelectionForObject();  // one selection at a time
        renderPlaneCard(); renderSidebar(); redraw();
      } else if (state.selectedObjId) {
        // Select tool: a tap on empty space deselects.
        state.selectedObjId = null;
        renderPlaneCard(); renderSidebar(); redraw();
      }
    } else if (istate === 'dragging' || istate === 'add-dragging') {
      invalidateDistances(); redraw();
    } else if (istate === 'hit-pending' && pStart?.collapse && plane && hitObj) {
      selectSingle(plane, hitObj);   // a click on a member of a multi-selection keeps just it
      renderPlaneCard(); renderSidebar(); redraw();
    }
    istate = 'idle'; hitObj = null; plane = null;
    const selPl = getPlane();
    canvas.style.cursor = selPl && hitTestPlane(selPl, canvas, e) ? 'grab' : addCursor();
  });
}

function _applyImageFile(file, obj) {
  if (!file || !obj || obj.model !== 'pastedimage') return;
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    const cvs = document.createElement('canvas');
    cvs.width  = img.naturalWidth  || img.width;
    cvs.height = img.naturalHeight || img.height;
    cvs.getContext('2d').drawImage(img, 0, 0);
    URL.revokeObjectURL(url);
    record();  // async load lands outside any pointer gesture, so snapshot here
    delete obj.imageSrc;   // these pixels are the user's, not the named site image
    // Freeze the source's angular size at the current FOV so later zooming does not
    // rescale it (unlike analytic sources, whose size is an absolute arcsec param).
    obj.params.angSize = state.fov;
    obj.pasteCanvas = cvs;
    renderer?.setPastedTexture(obj.id, cvs);
    renderPlaneCard(); renderSidebar(); redraw();
  };
  img.src = url;
}


// ── Background image (View tab) ───────────────────────────────────────────────
// Largest texture dimension kept: a backdrop is never shown above canvas
// resolution, so a 6000px photo is downscaled rather than filling GPU memory.
const BG_MAX_DIM = 4096;

// Hidden file picker. The View panel is rebuilt with innerHTML on every render,
// so the input lives on <body>: a rebuild while the dialog was open would
// otherwise destroy the element before its change event fired.
let _bgFileInput = null;
function pickBackgroundImage() {
  if (!_bgFileInput) {
    _bgFileInput = document.createElement('input');
    _bgFileInput.type = 'file';
    _bgFileInput.accept = 'image/*';
    _bgFileInput.id = 'sl-bg-file-input';
    _bgFileInput.style.display = 'none';
    _bgFileInput.addEventListener('change', e => {
      const file = e.target.files?.[0];
      e.target.value = '';               // allow re-picking the same file
      if (file) _applyBackgroundFile(file);
    });
    document.body.appendChild(_bgFileInput);
  }
  _bgFileInput.click();
}

// Sequence token: a config-named image loads asynchronously, so a load that is
// still in flight when the next config arrives must not overwrite it.
let _bgLoadSeq = 0;

// Decode a loaded <img> into a size-capped canvas, keeping its own pixel size.
function _capImage(img) {
  const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
  const k  = Math.min(1, BG_MAX_DIM / Math.max(iw, ih));
  const cvs = document.createElement('canvas');
  cvs.width  = Math.max(1, Math.round(iw * k));
  cvs.height = Math.max(1, Math.round(ih * k));
  cvs.getContext('2d').drawImage(img, 0, 0, cvs.width, cvs.height);
  return { cvs, iw, ih };
}

// Install a loaded <img> as the backdrop. `src` is the site file name for a
// config-named image, '' for a user upload (which has no address to write back
// out to a config).
function _installBackground(img, name, src) {
  const { cvs, iw, ih } = _capImage(img);
  state.bgCanvas  = cvs;
  state.bgName    = name || 'image';
  state.bgSrc     = src || '';
  state.bgAngSize = state.fov;   // sky-lock reference: identical framing at this FOV
  state.bgNatW    = iw;
  state.bgNatH    = ih;
  renderer?.setBackdrop(cvs);
  syncBackdrop();
  renderSidebar(); redraw();
}

function _applyBackgroundFile(file) {
  const url = URL.createObjectURL(file);
  const seq = ++_bgLoadSeq;
  const img = new Image();
  img.onload = () => {
    URL.revokeObjectURL(url);
    if (seq !== _bgLoadSeq) return;
    _installBackground(img, file.name, '');
  };
  img.onerror = () => { URL.revokeObjectURL(url); showToast('Could not read that image.'); };
  img.src = url;
}

// ── Observation (Observation panel) ──────────────────────────────────────────
// The observed picture: placed on the sky at its pixel scale, drawn over the
// background behind the lensed image while shown, and the input of the delensed
// view, which reads it whether shown or not. Masks live on its layer (state.obs).
let _obsFileInput = null, _obsLoadSeq = 0;
function pickObservationImage() {
  if (!_obsFileInput) {
    _obsFileInput = document.createElement('input');
    _obsFileInput.type = 'file';
    _obsFileInput.accept = 'image/*';
    _obsFileInput.id = 'sl-obs-file-input';
    _obsFileInput.style.display = 'none';
    _obsFileInput.addEventListener('change', e => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (file) _applyObservationFile(file);
    });
    document.body.appendChild(_obsFileInput);
  }
  _obsFileInput.click();
}

function _installObservation(img, name, src) {
  const { cvs, iw, ih } = _capImage(img);
  state.obsCanvas = cvs;
  state.obsName   = name || 'image';
  state.obsSrc    = src || '';
  state.obsNatW   = iw;
  state.obsNatH   = ih;
  if (!(state.obsPixel > 0)) seedObsPixel();
  renderer?.setObservation(cvs);
  syncBackdrop();
  updateCanvasTools();   // the mask tool comes with an observation
  renderPlaneCard(); renderSidebar(); redraw();
}

function _applyObservationFile(file) {
  const url = URL.createObjectURL(file);
  const seq = ++_obsLoadSeq;
  const img = new Image();
  img.onload = () => {
    URL.revokeObjectURL(url);
    if (seq !== _obsLoadSeq) return;
    // A pixel scale and centre belong to the picture they were set for, so a new
    // one starts fitted to the field, and shown.
    state.obsPixel = 0; state.obsOffX = 0; state.obsOffY = 0; state.obsShown = true;
    _installObservation(img, file.name, '');
  };
  img.onerror = () => { URL.revokeObjectURL(url); showToast('Could not read that image.'); };
  img.src = url;
}

// Load an observation shipped with the site, named by a config file.
function _loadObservationFromSite(fileName) {
  const seq = ++_obsLoadSeq;
  const img = new Image();
  img.onload  = () => { if (seq === _obsLoadSeq) _installObservation(img, fileName, fileName); };
  img.onerror = () => { if (seq === _obsLoadSeq) showToast(`Could not load observation “${fileName}”.`); };
  img.src = BG_IMAGE_BASE + fileName;
}

// Remove the picture. The masks stay on the observation's layer, at their places
// on the sky, ready for the next picture.
function clearObservation() {
  _obsLoadSeq++;
  state.obsCanvas = null;
  state.obsName   = '';
  state.obsSrc    = '';
  state.obsPixel  = 0; state.obsOffX = 0; state.obsOffY = 0;
  state.obsShown  = true;
  renderer?.setObservation(null);
  syncBackdrop();
  updateCanvasTools();
  renderPlaneCard(); renderSidebar(); redraw();
}

// Observation → Use lensed image: the lensed image as it is now becomes the
// observation. It is drawn under the settings of a pane showing the lensed image
// (the focused one if it does; else the focused pane's, in the lensed-image view),
// with the current observation behind the lensed light if it is shown (its
// brightness and blend as on screen) but no background, on a black field, and only
// the WebGL frame is copied, so no overlay comes with it. Its pixel scale is the
// field over the frame's width, centred, so it lies on the sky exactly where the
// light was. Brightness and blend are now part of the picture, so both reset. It
// starts hidden, as behind the lensed image it would double the light; the
// delensed view reads it regardless.
function useLensedAsObservation() {
  if (!renderer || !state.dist || !glCanvas) return;
  const i = !_isSplit() || _paneMode(_focusPane) === 0 ? _focusPane
          : ([0, 1].find(k => _paneMode(k) === 0) ?? _focusPane);
  const sorted = [...state.planes].sort((a, b) => a.z - b.z);
  let frame = null, fov = state.fov;
  const sky = obsSkySize(), withObs = !!(sky && state.obsShown);
  _withPane(i, () => _withView(0, () => {
    syncDetector();
    const keepField = renderer.fieldColor;
    renderer.bgOpts = null;
    // The picture's own tones (no light-theme pre-invert: the frame is read raw).
    renderer.obsOpts = withObs ? { sky, off: [state.obsOffX, state.obsOffY], bright: state.obsBright, edge: state.obsEdge, invert: false } : null;
    renderer.fieldColor = [0, 0, 0];
    try {
      renderer.setScene(sorted, state.dist, state.fov, activeVizSettings(0), 0, 0, 1, [], [0, 0]);
      frame = document.createElement('canvas');
      frame.width = glCanvas.width; frame.height = glCanvas.height;
      frame.getContext('2d').drawImage(glCanvas, 0, 0);
      fov = state.fov;
    } finally { renderer.fieldColor = keepField; }
  }));
  if (!frame?.width) return;
  state.obsPixel = _clampNum(+(fov / frame.width).toPrecision(6), OBS_PIXEL_MIN, OBS_PIXEL_MAX, 0);
  state.obsOffX = 0; state.obsOffY = 0;
  state.obsShown = false; state.obsBright = 1; state.obsEdge = 0;
  _obsLoadSeq++;   // supersedes any picture still loading
  _installObservation(frame, withObs ? 'Lensed image + observation' : 'Lensed image', '');
  showToast(_delensShowing() ? 'The lensed image is now the observation, delensed here.'
                             : 'The lensed image is now the observation. Open the Delensed image view (U) to trace it back.');
}

// Textures for pasted-image sources named by a config (`image:` on the object).
// Pixels are never stored in a config, so this is how a preset arrives with its
// pictures in place; the name resolves against the same fixed preset directory as
// bgImage, which keeps the fetch same-origin (a cross-origin image taints the
// canvas and WebGL then refuses to upload it).
let _pastedLoadGen = 0;

function _loadPastedFromSite(obj, gen) {
  const img = new Image();
  img.onload = () => {
    if (gen !== _pastedLoadGen) return;   // a newer config arrived meanwhile
    const cvs = document.createElement('canvas');
    cvs.width  = img.naturalWidth  || img.width;
    cvs.height = img.naturalHeight || img.height;
    cvs.getContext('2d').drawImage(img, 0, 0);
    obj.pasteCanvas = cvs;
    renderer?.setPastedTexture(obj.id, cvs);
    renderPlaneCard(); renderSidebar(); redraw();
  };
  img.onerror = () => {
    if (gen === _pastedLoadGen) showToast(`Could not load image “${obj.imageSrc}”.`);
  };
  img.src = BG_IMAGE_BASE + obj.imageSrc;
}

// Load a background image shipped with the site, named by a config file.
function _loadBackgroundFromSite(fileName) {
  const seq = ++_bgLoadSeq;
  const img = new Image();
  img.onload  = () => { if (seq === _bgLoadSeq) _installBackground(img, fileName, fileName); };
  img.onerror = () => {
    if (seq !== _bgLoadSeq) return;
    showToast(`Could not load background image “${fileName}”.`);
  };
  img.src = BG_IMAGE_BASE + fileName;
}

function clearBackgroundImage() {
  _bgLoadSeq++;             // abandon any load still in flight
  state.bgCanvas = null;
  state.bgName   = '';
  state.bgSrc    = '';
  state.bgHidden = false;   // so the next upload starts visible
  renderer?.setBackdrop(null);
  syncBackdrop();
  renderSidebar(); redraw();
}

// Push the background and observation controls into the renderer. `invert` tells
// the shader to pre-invert the pictures so the light-theme canvas inversion cancels
// out: they then look the same in both themes while every other plot element still
// flips with the theme as it always did.
function syncBackdrop() {
  if (!renderer) return;
  renderer.bgOpts = (state.bgCanvas && !state.bgHidden) ? {
    fit:     state.bgFit,
    zoom:    state.bgZoom,
    offX:    state.bgOffX,
    offY:    state.bgOffY,
    bright:  state.bgBright,
    edge:    state.bgEdgeBlend,
    skyLock: state.bgSkyLock,
    angSize: state.bgAngSize,
    invert:  glCanvasInverted(),
  } : null;
  const sky = obsSkySize(), off = [state.obsOffX, state.obsOffY];
  renderer.obsOpts = (sky && state.obsShown)
    ? { sky, off, bright: state.obsBright, edge: state.obsEdge, invert: glCanvasInverted() } : null;
  // The delensed view reads the observation whether or not it is shown.
  renderer.delensSky    = sky;
  renderer.delensOff    = off;
  renderer.delensBright = state.obsBright;
  renderer.delensEdge   = state.obsEdge;
  renderer.delensMasks  = activeMasks().map(o =>
    [o.cx, o.cy, o.params.r ?? 0.3, o.params.q ?? 1, o.params.phi ?? 0]);
  // The field colour applies whether or not a picture is loaded, so it lives outside
  // the bgOpts branch. Stored as the dark-mode display value and handed over as-is,
  // exactly like source colours: in light theme the canvas's CSS invert flips it
  // along with everything else. That keeps black meaning "the plain empty field"
  // (which the invert turns white in light theme, as it always has), and it makes a
  // matched field and pasted image agree on screen in either theme, since both take
  // the same as-is path.
  renderer.fieldColor = _hexRgb01(state.bgColor) ?? [0, 0, 0];
}

// Masks: elliptical patches cut out of the observation before it is delensed. They
// live on the observation's layer (state.obs), selected, dragged, undone and saved
// like any object, at an angle on the observed picture. The shader takes MAX_MASKS.
function activeMasks() {
  return state.obs.objects.filter(o => !o.hidden).slice(0, MAX_MASKS);
}

// Masks are drawn, and can be grabbed, in every view but the line-art lensed image.
function masksShown() {
  return !lineArtOn();
}

// The observation's [w, h] on the sky in arcsec, from its pixel scale, or null
// while there is none.
function obsSkySize() {
  return state.obsCanvas && state.obsPixel > 0 && state.obsNatW > 0
    ? [state.obsNatW * state.obsPixel, state.obsNatH * state.obsPixel] : null;
}

// A new observation's starting scale: the whole picture fits the field of view.
function seedObsPixel() {
  if (!state.obsCanvas || !(state.obsNatW > 0)) return;
  const p = state.fov / Math.max(state.obsNatW, state.obsNatH);
  state.obsPixel = _clampNum(+p.toPrecision(4), OBS_PIXEL_MIN, OBS_PIXEL_MAX, 0);
}

// Whether some pane shows the delensed view (on phones, the one view shown).
function _delensShowing() {
  return _isSplit() ? [0, 1].some(i => _paneMode(i) === 9) : state.vizMode === 9;
}

// The offset sliders' reach: the centre can travel half the picture's longer side
// (or as far as it already is) from the axis.
function _obsOffRange() {
  const sky = obsSkySize();
  if (!sky) return 1;
  const r = Math.max(sky[0], sky[1]) / 2, far = Math.max(Math.abs(state.obsOffX), Math.abs(state.obsOffY));
  return +Math.max(r, far).toPrecision(2) || 1;
}

// What the Field color picker should show: the stored value is the dark-mode one, so
// in light theme show its complement, which is what actually appears on screen.
function _bgColorDisplay() {
  return glCanvasInverted() ? invertHexColor(state.bgColor) : state.bgColor;
}

// #rrggbb -> [r,g,b] in 0-1, or null if it isn't a hex colour.
function _hexRgb01(hex) {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex ?? '');
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255];
}

// Average colour of a canvas's outermost ring of pixels, as #rrggbb (null if it
// cannot be read). Backs the Background section's "Match image" button: setting the
// field to the picture's own border colour is what stops the source rectangle's edge
// reading as an edge, since there is then nothing for it to be a step between.
function _borderAverageHex(cvs) {
  const w = cvs?.width, h = cvs?.height;
  if (!w || !h) return null;
  // A ring a few pixels deep rather than the single outermost row: photographs often
  // carry a compression fringe or a stray dark scan line right at the boundary.
  const d = Math.max(1, Math.min(8, Math.floor(Math.min(w, h) * 0.02)));
  let r = 0, g = 0, b = 0, n = 0;
  try {
    const ctx = cvs.getContext('2d', { willReadFrequently: true });
    const acc = (x, y, sw, sh) => {
      if (sw <= 0 || sh <= 0) return;
      const px = ctx.getImageData(x, y, sw, sh).data;
      for (let i = 0; i < px.length; i += 4) {
        const a = px[i + 3] / 255;      // weight by alpha: skip transparent padding
        if (a === 0) continue;
        r += px[i] * a; g += px[i + 1] * a; b += px[i + 2] * a; n += a;
      }
    };
    acc(0, 0, w, d); acc(0, h - d, w, d);                       // top and bottom bands
    acc(0, d, d, h - 2 * d); acc(w - d, d, d, h - 2 * d);       // left and right, no corners
  } catch (_) {
    return null;   // a tainted canvas cannot be read back
  }
  if (!n) return null;
  const hx = v => Math.round(Math.min(255, v / n)).toString(16).padStart(2, '0');
  return `#${hx(r)}${hx(g)}${hx(b)}`;
}

// The pasted image the "Match image" button should sample: the selected one (or
// the pasted-image half of a selected hybrid), else the first one in the scene.
function _matchablePastedCanvas() {
  const sel = selectedPastedImageObj();
  if (sel?.pasteCanvas) return sel.pasteCanvas;
  for (const pl of state.planes)
    for (const o of pl.objects)
      if (o.model === 'pastedimage' && o.pasteCanvas) return o.pasteCanvas;
  return null;
}

// Push the Instrument selection into the renderer. Null when off, so a scene that
// never enables it never builds the post-process programs or framebuffers.
function syncDetector() {
  if (!renderer) return;
  const spec = instrumentSpec();
  renderer.detectorOpts = (spec && spec.pixel > 0 && !state.instrHidden)
    ? { pixel: spec.pixel, psfFwhm: spec.fwhm ?? 0, psfOn: !!state.instrPsf }
    : null;
}

// Orange pill for a detector whose pixels are finer than the render grid, in which
// case the binning is skipped (the un-binned frame is the honest picture — the
// instrument would resolve detail the shader never computed). Follows the same
// badge/popover/dismiss pattern as the performance and object-cap warnings.
let _resWarnDismissed = false;
function reportDetector() {
  const badge = document.getElementById('sl-res-warn');
  if (!badge) return;
  const pop = document.getElementById('sl-res-pop');
  const st  = detectorStats();
  const show = !_resWarnDismissed && !!st && !st.ok && !state.instrHidden &&
               isLightView(state.vizMode) && !lineArtOn();
  if (!show) {
    badge.style.display = 'none';
    if (pop) pop.style.display = 'none';
    return;
  }
  const comp = state.fov / st.W;                    // arcsec per computed sample
  const name = INSTRUMENTS[state.instrument]?.name ?? 'Detector';
  const custom = state.instrument === 'custom';
  const detail = document.getElementById('sl-res-pop-detail');
  if (detail) {
    const fixes = [`• Reduce the <b>field of view</b> to ${st.maxFov.toPrecision(2)}&Prime; or below`];
    // Only offer a higher Render scale when the display can actually deliver one,
    // and only as something to try: it may not gain enough to close the gap.
    if (st.canRaise) {
      fixes.push(`• Try <b>Render scale</b> &rarr; Native (Settings), which would take the ` +
                 `limit to about ${st.maxFovBest.toPrecision(2)}&Prime; on this display`);
    }
    if (custom) {
      fixes.push(`• Or raise the <b>Pixel scale</b> above ${st.minPixel.toPrecision(2)}&Prime; ` +
                 `to model a coarser detector`);
    }
    detail.innerHTML =
      `<b>${name}</b> pixels are ${st.pixel}&Prime;, finer than the ` +
      `${comp.toPrecision(2)}&Prime; the image is currently computed at, so there is nothing to ` +
      `average over and the detector view is <b>not applied</b>. To fix it:<br><br>` +
      fixes.join('<br>') +
      (st.canRaise ? '' : `<br><br>Render scale cannot help here: the grid is already as fine ` +
                          `as this display goes.`) +
      `<br><br>A wide field is what makes this hard: the grid spreads over more sky, ` +
      `so each computed sample covers more of it than one detector pixel does.`;
  }
  badge.style.display = '';
}

function canvasToArcsec(canvas, e) {
  const r = canvas.getBoundingClientRect();
  return {
    x:  (e.clientX - r.left) / r.width  * state.fov - state.fov / 2,
    y: -((e.clientY - r.top) / r.height * state.fov - state.fov / 2),
  };
}

// Create one or two objects based on the global add mode (state.addMode).
// Returns the primary object to track as hitObj (lens half for hybrid).
function _makeAddObjects(plane, cx, cy) {
  if (state.addMode === 'hybrid') {
    const hybridId = uid();
    const lensObj = Object.assign(makeObject('lens',   'sie',      cx, cy), { hybridId });
    const srcObj  = Object.assign(makeObject('source', 'gaussian', cx, cy), { hybridId });
    plane.objects.push(lensObj, srcObj);
    return lensObj;
  } else if (state.addMode === 'source') {
    const obj = makeObject('source', 'gaussian', cx, cy);
    plane.objects.push(obj);
    return obj;
  } else if (state.addMode === 'mask') {
    // A mask belongs to the observation, whichever viewer or plane it was placed from.
    const obj = makeObject('mask', 'mask', cx, cy);
    state.obs.objects.push(obj);
    return obj;
  } else {
    const obj = makeObject('lens', 'sie', cx, cy);
    plane.objects.push(obj);
    return obj;
  }
}

function hitTestPlane(plane, canvas, e) {
  const r = canvas.getBoundingClientRect();
  const seenHybrids = new Set();
  for (const obj of plane.objects) {
    // Test each hybrid pair only once, at the lens half's position.
    if (obj.hybridId) {
      if (seenHybrids.has(obj.hybridId)) continue;
      seenHybrids.add(obj.hybridId);
    }
    const px = (obj.cx / state.fov + 0.5) * r.width;
    const py = (-obj.cy / state.fov + 0.5) * r.height;
    if (Math.hypot(e.clientX - r.left - px, e.clientY - r.top - py) < hitRadius())
      return hybridLensHalf(plane, obj);
  }
  return null;
}

function redrawPlaneCanvas(plane) {
  if (!plane) return;
  if (isObsLayer(plane)) {
    const oc = document.getElementById('sl-dobs-canvas');
    if (oc && _drawerShown() && _obsCardOpen) drawPlaneCanvas(oc, plane);
    return;
  }
  // The desktop drawer has a viewer for every plane...
  const dc = _drawerCards.get(plane.id);
  if (dc && _drawerShown()) drawPlaneCanvas(dc.canvas, plane);
  // ...the phone plane card only for the selected one.
  if (plane.id !== state.selectedPlaneId) return;
  const cvs = document.getElementById('sl-plane-canvas');
  if (cvs) drawPlaneCanvas(cvs, plane);
}

function drawPlaneCanvas(canvas, plane) {
  const dpr = window.devicePixelRatio || 1;
  const cssW = canvas.offsetWidth  || 148;
  const cssH = canvas.offsetHeight || 148;
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width  = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const W = cssW, H = cssH;
  const dark  = document.documentElement.getAttribute('data-theme') === 'dark';
  const color = typeColorHex(planeEffectiveType(plane));

  ctx.fillStyle = dark ? '#0d1117' : '#f9fafb';
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = dark ? '#30363d' : '#e5e7eb';
  ctx.lineWidth = 0.5;
  ctx.beginPath();
  ctx.moveTo(W/2,0); ctx.lineTo(W/2,H);
  ctx.moveTo(0,H/2); ctx.lineTo(W,H/2);
  ctx.stroke();

  // The observation's card: its picture where it sits on the sky (the viewer spans
  // the same field as the image), and each mask's outline over it.
  if (isObsLayer(plane)) {
    const sky = obsSkySize();
    if (sky) {
      const w = sky[0] / state.fov * W, h = sky[1] / state.fov * H;
      const cx = (state.obsOffX / state.fov + 0.5) * W, cy = (-state.obsOffY / state.fov + 0.5) * H;
      ctx.globalAlpha = 0.85;
      ctx.drawImage(state.obsCanvas, cx - w / 2, cy - h / 2, w, h);
      ctx.globalAlpha = 1;
    } else {
      ctx.fillStyle = dark ? '#8b949e' : '#6b7280';
      ctx.font = '11px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('No observation', W / 2, H / 2 - 8);
      ctx.textAlign = 'start';
    }
    const mcol = typeColorHex('mask');
    for (const m of plane.objects) {
      if (m.hidden) continue;
      const a = Math.max((m.params.r ?? 0.3) / state.fov * W, 2), b = Math.max(a * Math.max(m.params.q ?? 1, 0.01), 1);
      ctx.beginPath();
      ctx.ellipse((m.cx / state.fov + 0.5) * W, (-m.cy / state.fov + 0.5) * H, a, b, -(m.params.phi ?? 0), 0, Math.PI * 2);
      ctx.globalAlpha = 0.3; ctx.fillStyle = mcol; ctx.fill();
      ctx.globalAlpha = 0.9; ctx.strokeStyle = mcol; ctx.lineWidth = 1; ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }

  // Draw pasted-image thumbnails behind their dots.
  for (const obj of plane.objects) {
    if (obj.model !== 'pastedimage') continue;
    if (obj.pasteCanvas) {
      ctx.globalAlpha = 0.55;
      ctx.drawImage(obj.pasteCanvas, 0, 0, W, H);
      ctx.globalAlpha = 1;
    }
  }

  const drawnHybrids = new Set();
  for (const obj of plane.objects) {
    // Hybrid pairs share a position: draw only once as a single purple dot.
    if (obj.hybridId) {
      if (drawnHybrids.has(obj.hybridId)) continue;
      drawnHybrids.add(obj.hybridId);
    }
    const px  = (obj.cx / state.fov + 0.5) * W;
    const py  = (-obj.cy / state.fov + 0.5) * H;
    // Selection: this obj (or its hybrid partner) is in the selection.
    const sel = isObjSelected(plane, obj);
    const isHidden = obj.hidden && (!obj.hybridId || plane.objects.every(o => o.hybridId !== obj.hybridId || o.id === obj.id || o.hidden));
    const dotType  = obj.hybridId ? 'hybrid' : obj.type;
    const rad = window.innerWidth <= 640 ? 10 : 6;
    const objCol = isHidden ? _hiddenMarkerCol() : typeColorHex(dotType);
    ctx.fillStyle = objCol;
    ctx.globalAlpha = isHidden ? HIDDEN_MARKER.alpha : (sel ? 1 : 0.7);
    drawShapeMarker(ctx, dotType, px, py, rad);
    ctx.fill();
    ctx.globalAlpha = 1;
    if (sel) {
      ctx.strokeStyle = objCol;
      ctx.lineWidth = 1.5;
      drawShapeMarker(ctx, dotType, px, py, rad + 3.5);
      ctx.stroke();
    }
  }
}

// A hidden object's marker: a plain grey, half opaque, in the plane viewers and on
// the image alike, faint enough to read as off but easy to find and click.
const HIDDEN_MARKER = { dark: '#9aa1ab', light: '#8b929c', alpha: 0.7 };
function _hiddenMarkerCol() {
  return document.documentElement.getAttribute('data-theme') === 'dark' ? HIDDEN_MARKER.dark : HIDDEN_MARKER.light;
}

// ── Sidebar ───────────────────────────────────────────────────────────────────
const LENS_INFO = {
  sie: `<b>b</b>: deflection scale (arcsec), equal to 4πσ<sub>v</sub>²/c². Proportional to velocity dispersion squared; independent of distances. The Einstein ring appears at roughly b × (D<sub>LS</sub>/D<sub>S</sub>).<br>
        <b>q</b>: axis ratio (1 = circular, lower = more elliptical).<br>
        <b>φ</b>: position angle of the major axis (radians).`,
  nie: `Nonsingular Isothermal Ellipsoid: identical to SIE but with a finite core radius r<sub>c</sub> that removes the central singularity, producing a flat central surface density instead of a diverging cusp. Reduces exactly to SIE as r<sub>c</sub> → 0.<br><br>
        <b>b</b>: deflection scale (arcsec), same role as in SIE.<br>
        <b>q</b>: axis ratio (1 = circular, lower = more elliptical).<br>
        <b>φ</b>: position angle of the major axis (radians).<br>
        <b>r<sub>c</sub></b>: core radius (arcsec). Typical galaxy-scale values 0.05–0.5″. Larger values produce a more prominent flat core and reduce central magnification.`,
  pointmass: `<b>Strength</b>: mass scale in arcsec, equal to √(4GM / c² D<sub>L</sub>). For a fixed lens redshift D<sub>L</sub> is constant, so Strength is proportional to √M. The Einstein ring appears at Strength × √(D<sub>LS</sub> / D<sub>S</sub>).`,
  deflection: `Models the monopole contribution from a distant perturber outside the field of view: a uniform deflection of all rays by the same angle. This shifts caustics bodily without distorting them, unlike shear (which distorts) or convergence (which scales).<br><br>
              <b>α</b>: deflection amplitude (arcsec).<br>
              <b>φ</b>: deflection direction (radians).<br><br>
              The object position has no effect; the deflection is the same at every image-plane point.`,
  convergence: `Models a uniform mass sheet along the line of sight. The deflection is radial: α = κ·θ, always computed relative to the origin regardless of object position. Moving the marker only repositions the visual indicator.<br><br>
               <b>κ</b>: convergence (dimensionless). Positive values represent overdense structures; negative values underdense voids. Related to the mass sheet degeneracy; κ cannot be measured from image positions alone.`,
  shear: `Models an external tidal field (e.g. a nearby cluster or line-of-sight structure). The deflection is always computed relative to the coordinate origin, so the object's position has no effect on the lensing. Moving the marker only repositions the direction arrow.<br><br>
          <b>γ</b>: shear strength; typical galaxy-scale values are 0.01–0.2.<br>
          <b>φ</b>: position angle of the shear axis (radians).<br><br>
          <b>Note on the shear map:</b> the effective shear visible in the lensing-quantities view is γ × D<sub>ls</sub>/D<sub>s</sub>, where D<sub>ls</sub> is the angular diameter distance from this plane to the source redshift z<sub>s</sub> and D<sub>s</sub> is the observer-to-source distance. Setting γ = 0.5 will therefore show less than 0.5 in the map unless z<sub>l</sub> ≈ 0. The same weighting applies to convergence.`,
  epl: `<b>b</b>: deflection scale (arcsec), same role as in SIE.<br>
        <b>q</b>: axis ratio (1 = circular, lower = more elliptical).<br>
        <b>φ</b>: position angle of the major axis (radians).<br>
        <b>γ'</b>: radial mass-density slope (ρ ∝ r<sup>−γ'</sup>), written with a prime to distinguish it from the external-shear strength γ. γ' = 2 is isothermal (identical to SIE); γ' &lt; 2 shallows the central density, γ' &gt; 2 steepens it. Typical galaxies have γ' ≈ 1.9–2.1.`,
};
const MASK_INFO = `Changes the <b>Delensed image</b> view only; in other views it is a marker you can select and edit. Cuts an elliptical patch out of the <b>Observation</b> before it is delensed, for example over the lens galaxy, whose own light would otherwise be spread across the source plane, or over a foreground star. Masked pixels contribute nothing: source points seen only through them become holes, and points with other images are rebuilt from those.<br><br>
  <b>Size</b>: semi-major axis (arcsec).<br>
  <b>q</b>: axis ratio (1 = circular).<br>
  <b>φ</b>: position angle of the major axis (radians).<br><br>
  It belongs to the observation, not to any plane: its position is an angle on the observed picture, so the outline sits over what it covers in the <b>Lensed image</b> view and on the observation's card in the scene drawer. The <b>Observation</b> panel lists every mask.`;
const SOURCE_INFO = {
  gaussian: `<b>σ</b>: half-width at 1/e² of the Gaussian profile (arcsec).<br>
             <b>q</b>: axis ratio (1 = circular, lower = more elliptical).<br>
             <b>φ</b>: position angle of the major axis (radians).<br>
             <b>A</b>: peak surface brightness.`,
  exponential: `<b>σ</b>: exponential scale length (arcsec). Sérsic n = 1; more extended than Gaussian.<br>
                <b>q</b>: axis ratio (1 = circular, lower = more elliptical).<br>
                <b>φ</b>: position angle of the major axis (radians).<br>
                <b>A</b>: peak surface brightness.`,
  point: `<b>r</b>: semi-major-axis radius of the uniform disc (arcsec). The edge is sharp.<br>
          <b>q</b>: axis ratio (1 = circular, lower = more elliptical).<br>
          <b>φ</b>: position angle of the major axis (radians).<br>
          <b>A</b>: surface brightness inside the disc.`,
  pointsource: `Idealised point source for quasar lensing. Image positions are found by solving the lens equation numerically; each is drawn as a circle of fixed angular size, unaffected by magnification or shear.<br><br>
                <b>Size</b>: angular radius of each image circle (arcsec).<br>
                <b>A</b>: brightness of the circles.`,
  pastedimage: `A user-supplied image mapped onto the source plane. Paste with Ctrl+V after selecting this object.<br><br>
                <b>Brightness</b>: overall amplitude multiplier.`,
};

// Point the View-tab annotation swatch at the live auto ink, for the moments auto
// is re-armed without a full sidebar rebuild.
function _syncAnnotSwatch() {
  const inp = document.getElementById('sl-annot-color');
  if (inp && state.annotAuto) inp.value = annotInk();
}

// The ⓘ popups hang absolutely below their button, so one opened low in the rail
// falls past the bottom of the scrolling tab panel and is never seen. On open,
// flip it above the button when there is room up there, else scroll it into view.
// `toggle` does not bubble, so this listens in the capture phase.
document.addEventListener('toggle', e => {
  const d = e.target;
  if (!d.classList?.contains('sl-info-details') || !d.open) return;
  const content = d.querySelector('.sl-info-content');
  const btn     = d.querySelector('.sl-info-btn');
  if (!content || !btn) return;
  content.classList.remove('sl-info-above');
  const scroller = d.closest('.sl-tab-content');
  const view = scroller ? scroller.getBoundingClientRect()
                        : { top: 0, bottom: window.innerHeight };
  let r = content.getBoundingClientRect();
  if (r.bottom <= view.bottom) return;                        // already fits below
  if (btn.getBoundingClientRect().top - view.top > r.height) { // room above instead
    content.classList.add('sl-info-above');
    r = content.getBoundingClientRect();
  }
  // Either way, bring it fully into the panel if part of it is still out of sight.
  if (r.top < view.top || r.bottom > view.bottom) content.scrollIntoView({ block: 'nearest' });
}, true);

function infoSection(id, html) {
  return `<details class="sl-info-details" id="${id}">
    <summary class="sl-info-btn">i</summary>
    <div class="sl-info-content">${html}</div>
  </details>`;
}

const SEL = s => `style="font-size:12px;padding:2px 6px;border:1px solid var(--hairline);border-radius:4px;background:var(--bg);color:var(--fg);cursor:pointer;${s||''}"`;

function renderSidebar() {
  renderScenePanel();
  if (activeTab === 'view')    renderViewPanel();
  if (activeTab === 'export')  renderExportPanel();
  if (activeTab === 'quality') renderQualityPanel();
  updateOverlayChips();
  updateZsChip();
}

// ── Scene tab: plane card + selected-object controls ──────────────────────────
function renderScenePanel() {
  renderPlaneCard();
  const obj = selectedObj(), pl = selectedLayer();

  // ── Params panel (selected object) ──────────────────────────────────────────
  let paramsPanel = '';
  if (obj && pl) {
    const partner = hybridPartner(pl, obj);
    const isHybrid = !!partner;

    // Reset expansion state when a different hybrid is selected.
    if (obj.hybridId !== _lastHybridId) {
      _hybridExpanded = { lens: false, src: false };
      _lastHybridId   = obj.hybridId ?? null;
    }

    if (isHybrid) {
      // ── Hybrid object: dual collapsible sections ──
      const lensObj = obj.type === 'lens' ? obj : partner;
      const srcObj  = obj.type === 'source' ? obj : partner;
      const bothHidden = lensObj.hidden && srcObj.hidden;
      const lensExp = _open(_hybridExpanded.lens), srcExp = _open(_hybridExpanded.src);

      const lensModelOpts = `
        <option value="sie"       ${lensObj.model==='sie'       ?'selected':''}>SIE (Isothermal, γ'=2)</option>
        <option value="nie"       ${lensObj.model==='nie'       ?'selected':''}>NIE (Nonsingular isothermal)</option>
        <option value="epl"       ${lensObj.model==='epl'       ?'selected':''}>EPL (Power law)</option>
        <option value="pointmass" ${lensObj.model==='pointmass' ?'selected':''}>Point mass</option>
        <option value="shear"       ${lensObj.model==='shear'       ?'selected':''}>External shear</option>
        <option value="convergence" ${lensObj.model==='convergence' ?'selected':''}>External convergence</option>
        <option value="deflection"  ${lensObj.model==='deflection'  ?'selected':''}>Constant deflection</option>`;
      const srcModelOpts = `
        <option value="pointsource" ${srcObj.model==='pointsource' ?'selected':''}>Point source</option>
        <option value="gaussian"    ${srcObj.model==='gaussian'    ?'selected':''}>Gaussian</option>
        <option value="exponential" ${srcObj.model==='exponential' ?'selected':''}>Exponential</option>
        <option value="point"       ${srcObj.model==='point'       ?'selected':''}>Uniform disc</option>
        <option value="pastedimage" ${srcObj.model==='pastedimage' ?'selected':''}>Pasted image</option>`;

      paramsPanel = `
        <div class="sl-panel">
          <div class="sl-panel-title-row">
            <span class="sl-panel-title"><span class="sl-sel-pre">Selected: </span>Hybrid</span>
          </div>
          <div class="sl-params-meta-row">
            <span class="sl-params-z">z: ${pl.z.toFixed(2)}</span>
            <span class="sl-params-pos" id="sl-obj-pos">Pos: (${lensObj.cx.toFixed(2)}, ${lensObj.cy.toFixed(2)})</span>
            <button class="sl-obj-vis-btn${bothHidden ? ' sl-obj-hidden' : ''}" id="sl-toggle-vis" title="${bothHidden ? 'Show in image' : 'Hide from image'}">${eyeIcon(bothHidden)}</button>
            <button class="sl-delete-obj-btn" id="sl-delete-obj" title="Delete object" aria-label="Delete object"><svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="1.5" y1="4" x2="12.5" y2="4"/><path d="M4 4l.5 7h5l.5-7"/><path d="M5 4V3h4v1"/></svg></button>
          </div>
          <div class="sl-hybrid-section">
            <div class="sl-hybrid-hdr" id="sl-hybrid-lens-hdr">
              <span class="sl-hybrid-arrow">${lensExp ? '▼' : '▶'}</span>
              <span class="sl-panel-title" style="flex:1">Lens${lensObj.hidden ? ' <span class="sl-part-hidden-tag">(hidden)</span>' : ''}</span>
              ${infoSection('sl-param-info-lens', LENS_INFO[lensObj.model] ?? '')}
              ${hybridPartControls(lensObj, 'lens')}
            </div>
            ${lensExp ? `<div class="sl-hybrid-body" data-hybrid-section="lens">
              <select class="sl-select" id="sl-model-select-lens">${lensModelOpts}</select>
              ${lensParamRows(lensObj)}
            </div>` : ''}
          </div>
          <div class="sl-hybrid-section">
            <div class="sl-hybrid-hdr" id="sl-hybrid-src-hdr">
              <span class="sl-hybrid-arrow">${srcExp ? '▼' : '▶'}</span>
              <span class="sl-panel-title" style="flex:1">Source${srcObj.hidden ? ' <span class="sl-part-hidden-tag">(hidden)</span>' : ''}</span>
              ${infoSection('sl-param-info-src', SOURCE_INFO[srcObj.model] ?? '')}
              ${hybridPartControls(srcObj, 'src')}
            </div>
            ${srcExp ? `<div class="sl-hybrid-body" data-hybrid-section="src">
              <select class="sl-select" id="sl-model-select-src">${srcModelOpts}</select>
              ${sourceParamRows(srcObj)}
            </div>` : ''}
          </div>
        </div>`;
    } else if (obj.type === 'mask') {
      // ── Mask (delensed view): no model choice, just its ellipse ──
      const p = obj.params;
      paramsPanel = `
        <div class="sl-panel">
          <div class="sl-panel-title-row">
            <span class="sl-panel-title"><span class="sl-sel-pre">Selected: </span>Mask</span>
            ${infoSection('sl-param-info', MASK_INFO)}
          </div>
          <div class="sl-params-meta-row">
            <span class="sl-params-z" title="A mask covers part of the observed picture: it belongs to the observation, not to any plane">Observation</span>
            <span class="sl-params-pos" id="sl-obj-pos">Pos: (${obj.cx.toFixed(2)}, ${obj.cy.toFixed(2)})</span>
            <button class="sl-obj-vis-btn${obj.hidden ? ' sl-obj-hidden' : ''}" id="sl-toggle-vis" title="${obj.hidden ? 'Turn the mask back on' : 'Turn the mask off'}">${eyeIcon(obj.hidden)}</button>
            <button class="sl-delete-obj-btn" id="sl-delete-obj" title="Delete mask" aria-label="Delete mask"><svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="1.5" y1="4" x2="12.5" y2="4"/><path d="M4 4l.5 7h5l.5-7"/><path d="M5 4V3h4v1"/></svg></button>
          </div>
          ${sliderRowLog('Size (″)', 'r', 0.01, 20, p.r ?? 0.3)}
          ${sliderRow('q', 'q', 0.05, 1.0, 0.05, p.q ?? 1.0)}
          ${sliderRow('φ (rad)', 'phi', 0, Math.PI, 0.05, p.phi ?? 0)}
          <p style="font-size:11px;color:var(--muted);margin-top:4px;grid-column:1/-1">${state.vizMode === 9 ? 'Its outline is drawn over the observation in the Lensed image view (I).' : 'Acts on the Delensed image view (U) only.'}</p>
        </div>`;
    } else {
      // ── Single-type object ──
      const isLens = obj.type === 'lens';
      const modelOptions = isLens
        ? `<option value="sie"       ${obj.model==='sie'       ?'selected':''}>SIE (Isothermal, γ'=2)</option>
           <option value="nie"       ${obj.model==='nie'       ?'selected':''}>NIE (Nonsingular isothermal)</option>
           <option value="epl"       ${obj.model==='epl'       ?'selected':''}>EPL (Power law)</option>
           <option value="pointmass" ${obj.model==='pointmass' ?'selected':''}>Point mass</option>
           <option value="shear"       ${obj.model==='shear'       ?'selected':''}>External shear</option>
           <option value="convergence" ${obj.model==='convergence' ?'selected':''}>External convergence</option>
           <option value="deflection"  ${obj.model==='deflection'  ?'selected':''}>Constant deflection</option>`
        : `<option value="pointsource" ${obj.model==='pointsource' ?'selected':''}>Point source</option>
           <option value="gaussian"    ${obj.model==='gaussian'    ?'selected':''}>Gaussian</option>
           <option value="exponential" ${obj.model==='exponential' ?'selected':''}>Exponential</option>
           <option value="point"       ${obj.model==='point'       ?'selected':''}>Uniform disc</option>
           <option value="pastedimage" ${obj.model==='pastedimage' ?'selected':''}>Pasted image</option>`;
      const infoHtml = isLens
        ? infoSection('sl-param-info', LENS_INFO[obj.model] ?? '')
        : infoSection('sl-param-info', SOURCE_INFO[obj.model] ?? '');
      paramsPanel = `
        <div class="sl-panel">
          <div class="sl-panel-title-row">
            <span class="sl-panel-title"><span class="sl-sel-pre">Selected: </span>${isLens ? 'Lens' : 'Source'}</span>
            ${infoHtml}
          </div>
          <div class="sl-params-meta-row">
            <span class="sl-params-z">z: ${pl.z.toFixed(2)}</span>
            <span class="sl-params-pos" id="sl-obj-pos">Pos: (${obj.cx.toFixed(2)}, ${obj.cy.toFixed(2)})</span>
            <button class="sl-obj-vis-btn${obj.hidden ? ' sl-obj-hidden' : ''}" id="sl-toggle-vis" title="${obj.hidden ? 'Show in image' : 'Hide from image'}">${eyeIcon(obj.hidden)}</button>
            <button class="sl-delete-obj-btn" id="sl-delete-obj" title="Delete object" aria-label="Delete object"><svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="1.5" y1="4" x2="12.5" y2="4"/><path d="M4 4l.5 7h5l.5-7"/><path d="M5 4V3h4v1"/></svg></button>
          </div>
          <select class="sl-select" id="sl-model-select">${modelOptions}</select>
          ${isLens ? lensParamRows(obj, true) : sourceParamRows(obj, true)}
        </div>`;
    }
  } else {
    paramsPanel = `<div class="sl-panel"><div class="sl-empty-msg">Click an object in a plane viewer or on the image to edit its parameters.</div></div>`;
  }

  document.getElementById('sl-obj-panel').innerHTML = paramsPanel;
  const nSel = selectionIds().size;
  if (nSel > 1) document.getElementById('sl-obj-panel').insertAdjacentHTML('afterbegin',
    `<p class="sl-muted-note sl-multi-note">${nSel} objects selected: dragging any of them moves them together. These controls edit the one clicked last.</p>`);

  if (obj && pl) {
    const partner = hybridPartner(pl, obj);
    const isHybrid = !!partner;
    const lensObj = isHybrid ? (obj.type === 'lens' ? obj : partner) : null;
    const srcObj  = isHybrid ? (obj.type === 'source' ? obj : partner) : null;

    document.getElementById('sl-toggle-vis')?.addEventListener('click', () => {
      if (isHybrid) {
        const newHidden = !(lensObj.hidden && srcObj.hidden);
        lensObj.hidden = newHidden; srcObj.hidden = newHidden;
      } else {
        obj.hidden = !obj.hidden;
      }
      renderSidebar(); redraw();
    });
    document.getElementById('sl-delete-obj')?.addEventListener('click', deleteSelectedObject);

    if (isHybrid) {
      // Hybrid: collapsible section toggles
      document.getElementById('sl-hybrid-lens-hdr')?.addEventListener('click', () => {
        _hybridExpanded.lens = !_hybridExpanded.lens; renderSidebar();
      });
      document.getElementById('sl-hybrid-src-hdr')?.addEventListener('click', () => {
        _hybridExpanded.src = !_hybridExpanded.src; renderSidebar();
      });
      // Keep the ⓘ popovers from toggling the section header they live in.
      document.getElementById('sl-param-info-lens')?.addEventListener('click', e => e.stopPropagation());
      document.getElementById('sl-param-info-src')?.addEventListener('click', e => e.stopPropagation());
      // Per-part show/hide + delete. stopPropagation so the click doesn't also
      // expand/collapse the section header these buttons sit inside.
      document.getElementById('sl-part-vis-lens')?.addEventListener('click', e => {
        e.stopPropagation(); record(); lensObj.hidden = !lensObj.hidden; renderSidebar(); redraw();
      });
      document.getElementById('sl-part-vis-src')?.addEventListener('click', e => {
        e.stopPropagation(); record(); srcObj.hidden = !srcObj.hidden; renderSidebar(); redraw();
      });
      document.getElementById('sl-part-del-lens')?.addEventListener('click', e => {
        e.stopPropagation(); deleteHybridPart(pl, lensObj.id);
      });
      document.getElementById('sl-part-del-src')?.addEventListener('click', e => {
        e.stopPropagation(); deleteHybridPart(pl, srcObj.id);
      });
      // Lens section model + params
      document.getElementById('sl-model-select-lens')?.addEventListener('change', e => {
        switchModel(lensObj, e.target.value);
        renderPlaneCard(); renderSidebar(); redraw();
      });
      document.getElementById('sl-model-select-src')?.addEventListener('change', e => {
        switchModel(srcObj, e.target.value);
        renderPlaneCard(); renderSidebar(); redraw();
      });
      document.getElementById('sl-obj-panel').querySelectorAll('[data-hybrid-section="lens"] input[type="range"][data-param]').forEach(inp => {
        const valEl = inp.parentElement.querySelector('.sl-param-val');
        inp.addEventListener('input', () => {
          const _v = readSliderValue(inp);
          lensObj.params[inp.dataset.param] = _v;
          if (valEl) valEl.textContent = fmtP(_v);
          updateThetaEReadout();
          redraw();
        });
      });
      document.getElementById('sl-obj-panel').querySelectorAll('[data-hybrid-section="src"] input[type="range"][data-param]').forEach(inp => {
        const valEl = inp.parentElement.querySelector('.sl-param-val');
        inp.addEventListener('input', () => {
          const _v = readSliderValue(inp);
          srcObj.params[inp.dataset.param] = _v;
          if (valEl) valEl.textContent = fmtP(_v);
          redraw();
        });
      });
      document.getElementById('sl-obj-panel').querySelectorAll('[data-hybrid-section="src"] input[type="color"][data-param-color]').forEach(inp => {
        inp.addEventListener('input', () => {
          const light = document.documentElement.getAttribute('data-theme') !== 'dark';
          srcObj.params.color = light ? invertHexColor(inp.value) : inp.value;
          redraw();
        });
      });
      // :not([data-param-bool]) — the only other checkbox in a section is the
      // "Show shape" toggle; a param checkbox writes to params instead.
      document.getElementById('sl-obj-panel').querySelectorAll('[data-hybrid-section="lens"] input[type="checkbox"]:not([data-param-bool])').forEach(inp => {
        inp.addEventListener('change', () => { lensObj.showShape = inp.checked; redraw(); });
      });
      document.getElementById('sl-obj-panel').querySelectorAll('[data-hybrid-section="src"] input[type="checkbox"]:not([data-param-bool])').forEach(inp => {
        inp.addEventListener('change', () => { srcObj.showShape = inp.checked; redraw(); });
      });
      document.getElementById('sl-obj-panel').querySelectorAll('[data-hybrid-section="src"] input[type="checkbox"][data-param-bool]').forEach(inp => {
        inp.addEventListener('change', () => { srcObj.params[inp.dataset.paramBool] = inp.checked; redraw(); });
      });
    } else {
      document.getElementById('sl-show-shape')?.addEventListener('change', e => { obj.showShape = e.target.checked; redraw(); });
      document.getElementById('sl-obj-panel').querySelectorAll('input[type="checkbox"][data-param-bool]').forEach(inp => {
        inp.addEventListener('change', () => { obj.params[inp.dataset.paramBool] = inp.checked; redraw(); });
      });
      document.getElementById('sl-attach-partner')?.addEventListener('click', () => attachPartner(obj, pl));
      document.getElementById('sl-model-select')?.addEventListener('change', e => {
        switchModel(obj, e.target.value);
        renderPlaneCard(); renderSidebar(); redraw();
      });
      document.getElementById('sl-obj-panel').querySelectorAll('input[type="color"][data-param-color]').forEach(inp => {
        inp.addEventListener('input', () => {
          const light = document.documentElement.getAttribute('data-theme') !== 'dark';
          obj.params.color = light ? invertHexColor(inp.value) : inp.value;
          redraw();
        });
      });
      document.getElementById('sl-obj-panel').querySelectorAll('input[type="range"][data-param]').forEach(inp => {
        const valEl = inp.parentElement.querySelector('.sl-param-val');
        inp.addEventListener('input', () => {
          const _v = readSliderValue(inp);
          obj.params[inp.dataset.param] = _v;
          if (valEl) valEl.textContent = fmtP(_v);
          updateThetaEReadout();
          redraw();
        });
      });
    }
  }
}

// Minimal HTML escape for text interpolated into a panel template (file names).
function _escHtml(str) {
  return String(str).replace(/[&<>"]/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;' }[c]));
}

// ── View tab: Instrument section ─────────────────────────────────────────────
// Resamples the lensed image onto a real detector's pixel grid, optionally
// convolving with its PSF first. This is a measurement model, not a compute
// setting: Render scale (Settings) changes how finely the sky is *computed*,
// while this changes how coarsely a telescope would *sample* it.
function instrumentSectionHtml() {
  const on  = state.instrument !== 'off';
  const cus = state.instrument === 'custom';
  const hid = on && state.instrHidden;
  const opt = (k, e) => `<option value="${k}" ${state.instrument===k?'selected':''}>${e.name}</option>`;
  const groups = ['Space', 'Ground'].map(g => `
              <optgroup label="${g}">
                ${Object.entries(INSTRUMENTS).filter(([, e]) => e.group === g).map(([k, e]) => opt(k, e)).join('')}
              </optgroup>`).join('');
  return `
      <div class="sl-hybrid-section">
        <div class="sl-view-hdr" style="padding:0">
          <button class="sl-hybrid-hdr" id="sl-instr-section-hdr" style="flex:1">
            <span class="sl-hybrid-arrow">${_open(_instrExpanded)?'▼':'▶'}</span>
            <span class="sl-panel-title" style="flex:1">Instrument</span>
            ${on ? `<span class="sl-instr-tag">${INSTRUMENTS[state.instrument].name}</span>` : ''}
          </button>
          ${infoSection('sl-instr-info', `
            Resamples the lensed image onto a telescope's pixels, averaging over each one. Not <b>Render scale</b> (Settings), which sets how finely the sky is computed rather than how coarsely it is sampled.<br><br>
            <b>Include PSF</b> blurs first, using an <b>approximate Gaussian</b> — not the instrument's real PSF, which has diffraction rings, spikes or a seeing halo.<br><br>
            Lensed image and Unlensed views only. Needs 2+ computed samples per pixel, or it is skipped with a warning.
            <a href="/caustica-documentation/instrument/" target="_blank" rel="noopener">Details and sources</a>`)}
        </div>
        ${_open(_instrExpanded) ? `<div class="sl-hybrid-body" style="display:block;padding:6px 2px 2px">
          <div class="sl-global-input">
            <label>Detector</label>
            <select id="sl-instr" style="flex:1 1 auto;min-width:0">
              ${opt('off', INSTRUMENTS.off)}${groups}
              ${opt('custom', INSTRUMENTS.custom)}
            </select>
            ${on ? `<button type="button" class="sl-hybrid-part-btn${hid ? ' sl-obj-hidden' : ''}" id="sl-instr-vis" title="${hid ? 'Apply' : 'Hide'} the detector effect — flip it to compare against the full-resolution image">${eyeIcon(hid)}</button>` : ''}
          </div>
          ${cus ? `
          <div class="sl-global-input">
            <label>Pixel scale</label>
            <input type="number" class="sl-scrub" id="sl-instr-px" min="0.0001" max="${INSTR_PIXEL_MAX}" step="0.005" value="${state.instrPixel}">
            <span class="sl-unit">"</span>
          </div>
          <div class="sl-global-input">
            <label>PSF FWHM</label>
            <input type="number" class="sl-scrub" id="sl-instr-fwhm" min="0" max="${INSTR_FWHM_MAX}" step="0.01" value="${state.instrPsfFwhm}">
            <span class="sl-unit">"</span>
          </div>` : ''}
          ${on ? `
          <div class="sl-checkbox-row">
            <label title="Convolve with the instrument's point-spread function before binning — the order a real observation applies them in"><input type="checkbox" id="sl-instr-psf" ${state.instrPsf?'checked':''}> Include PSF</label>
          </div>` : ''}
          ${on ? `<div id="sl-instr-readout">${instrReadoutHtml()}</div>` : ''}
        </div>` : ''}
      </div>`;
}

// Live readout under the Instrument dropdown: the detector's scales, how many of
// its pixels span the field, and how many computed samples back each one.
function instrReadoutHtml() {
  const st = detectorStats();
  if (!st) return '';
  const across = st.across < 1
    ? 'under one pixel'
    : `${st.across.toFixed(st.across < 20 ? 1 : 0)} pixels`;
  let html = `
    <p class="sl-muted-note" style="margin:6px 0 0">
      ${st.pixel}&Prime;/px${st.fwhm > 0 ? ` &middot; PSF ${st.fwhm}&Prime; FWHM` : ''}<br>
      ${across} across the field &middot; ${st.samples.toFixed(st.samples < 10 ? 1 : 0)} computed samples per pixel
    </p>`;
  if (state.instrHidden) {
    html += `
    <p class="sl-muted-note" style="margin:6px 0 0">Hidden. Use the eye button to apply it again.</p>`;
    return html;
  }
  if (!st.ok) {
    const fixes = [`reduce the field of view below ${st.maxFov.toPrecision(2)}&Prime;`];
    if (st.canRaise) fixes.push('try Render scale &rarr; Native (Settings)');
    if (state.instrument === 'custom') fixes.push(`raise Pixel scale above ${st.minPixel.toPrecision(2)}&Prime;`);
    html += `
    <p class="sl-muted-note" style="margin:6px 0 0;color:#e8912e">
      <b>Detector too high resolution!</b> Fewer than 2 computed samples per pixel, so the
      binning is skipped. To fix it, ${fixes.join('; ')}.
    </p>`;
  } else if (st.across < 8) {
    // Coarse but correct: a wide detector pixel over a narrow field genuinely
    // leaves only a handful of pixels. Worth saying, since it can look like a bug.
    html += `
    <p class="sl-muted-note" style="margin:6px 0 0">Only a few pixels span this field — that is genuinely what this detector delivers at this zoom.</p>`;
  }
  // The detector applies wherever the lensed light is drawn: the lensed-image and
  // Unlensed views (isLightView), but not Line art, which replaces that raster.
  if (!isLightView(state.vizMode) || lineArtOn()) {
    html += `
    <p class="sl-muted-note" style="margin:6px 0 0">${lineArtOn() ? 'Not applied to Line art, which draws its own vectors.' : 'Shown in the lensed-image and Unlensed views only, not on the maps.'}</p>`;
  }
  return html;
}

// Refresh it without rebuilding the panel, so it stays live under a FOV scrub.
function _refreshInstrReadout() {
  const el = document.getElementById('sl-instr-readout');
  if (el) el.innerHTML = instrReadoutHtml();
}

// ── Observation panel ─────────────────────────────────────────────────────────
// The observed picture (on the sky at its pixel scale), its masks, and delensing.
function observationSectionHtml() {
  const has = !!state.obsCanvas, dis = has ? '' : 'disabled';
  const R = _obsOffRange();
  const masks = state.obs.objects;
  const delensOpen = _delensShowing();
  const note = renderer && !renderer.delensSupported
    ? 'This browser cannot draw the delensed view: it needs WebGL2 float render targets (<code>EXT_color_buffer_float</code>), which this GPU does not offer.'
    : '';
  const offRow = a => `<div class="sl-global-input" title="Where the picture's centre sits on the sky, in arcseconds (+ ${a === 'X' ? 'right' : 'up'})">
            <label>Offset ${a}</label>
            <input type="range" id="sl-obs-off${a.toLowerCase()}" data-disp-dec="2" min="${-R}" max="${R}" step="any" data-drag-step="${+(R / 100).toPrecision(2)}" value="${state['obsOff' + a]}">
            <span class="sl-tone-param-val">${state['obsOff' + a].toFixed(2)}″</span>
          </div>`;
  return `
      <div class="sl-hybrid-section">
        <div class="sl-view-hdr">
          <span class="sl-panel-title" style="flex:1">Observation</span>
          ${infoSection('sl-obs-info', `
            The observed image of a lens: a picture of the sky to line a model up against, and the input of the <b>Delensed image</b> view (<b>U</b>), which traces it back to the source plane through the current lens model. Unlike the <b>Background</b>, which is decoration framed to the panel, it sits on the sky at its <b>Pixel scale</b> (arcseconds per pixel of the image as supplied), with its centre at <b>Offset X / Y</b> (arcseconds), in every view. A new picture starts fitted to the field of view.<br><br>
            <b>Show in the lensed view</b> draws it over the background, behind the lensed light; the delensed view reads it either way. <b>Brightness</b> and <b>Edge blend</b> apply in both.<br><br>
            <b>Use lensed image</b> takes the lensed image as it is now as the observation, at its true scale on the sky: the lensed light, with the observation behind it if shown, but no background and no overlays. It starts unshown, as it would only double the light; delensed through the same lens model it rebuilds the sources.<br><br>
            <b>Masks</b> cut elliptical patches out of it before it is delensed, typically over the lens galaxy, whose own light would otherwise be spread over the source plane. They sit on the observation's card at the left of the scene drawer, and on the image in every view but line art.<br><br>
            Config files save all of this, and the picture's file name only for the images shipped with the site (as the <b>Image recreation</b> preset does); a picture you upload yourself is not saved.`)}
        </div>
        <div class="sl-hybrid-body" style="display:block;padding:6px 2px 2px">
          <div class="sl-capture-row" style="margin-top:0">
            <button class="sl-capture-btn" id="sl-obs-pick">${has ? 'Replace image…' : 'Upload image…'}</button>
            ${has ? `<button class="sl-rec-mini-btn sl-rec-mini-clear" id="sl-obs-clear" title="Remove the observation (its masks stay)">Remove</button>` : ''}
          </div>
          <div class="sl-capture-row">
            <button class="sl-capture-btn" id="sl-obs-lensed" title="Take the lensed image as it is now as the observation, at its true scale on the sky: the lensed light with the observation behind it if shown, but no background and no overlays">Use lensed image</button>
          </div>
          ${has ? `<div class="sl-bg-file" title="${_escHtml(state.obsName)}">${_escHtml(state.obsName)} · ${state.obsCanvas.width}×${state.obsCanvas.height}</div>
          <div class="sl-checkbox-row" style="margin-top:6px">
            <label style="grid-column:1/-1" title="Draw it over the background, behind the lensed light, in the lensed-image view; the delensed view reads it either way"><input type="checkbox" id="sl-obs-shown" ${state.obsShown ? 'checked' : ''}> Show in the lensed view</label>
          </div>
          <div class="sl-global-input" style="margin-top:6px">
            <label title="Arcseconds per pixel of the image as supplied">Pixel scale</label>
            <input type="number" class="sl-scrub" id="sl-obs-px" style="width:96px" min="${OBS_PIXEL_MIN}" max="${OBS_PIXEL_MAX}" step="${_numStep(state.obsPixel || 0.05)}" value="${state.obsPixel}">
            <span class="sl-unit">″/px</span>
          </div>
          <p class="sl-muted-note" style="margin:4px 0 8px" id="sl-obs-pxread">${obsReadoutHtml()}</p>
          ${offRow('X')}${offRow('Y')}
          <div class="sl-global-input">
            <label>Brightness</label>
            <input type="range" id="sl-obs-bright" data-disp-dec="2" min="0" max="${BG_BRIGHT_MAX}" step="any" data-drag-step="0.05" value="${state.obsBright}">
            <span class="sl-tone-param-val">${state.obsBright.toFixed(2)}</span>
          </div>
          <div class="sl-global-input" title="Fades the picture into the field over a band along its edges, up to 0.4 of its shorter side (0 = a hard edge). Applies behind the lensed image and in the delensed view.">
            <label>Edge blend</label>
            <input type="range" id="sl-obs-edge" data-disp-dec="2" min="0" max="1" step="any" data-drag-step="0.05" value="${state.obsEdge}">
            <span class="sl-tone-param-val">${state.obsEdge.toFixed(2)}</span>
          </div>` : `<p class="sl-muted-note" style="margin:6px 0 0">Upload the observed image of a lens, or use the lensed image, to line a model up against it and delens it.</p>`}
        </div>
      </div>
      <div class="sl-hybrid-section">
        <div class="sl-view-hdr">
          <span class="sl-panel-title" style="flex:1">Masks</span>
          <button type="button" class="sl-rec-mini-btn${state.addMode === 'mask' ? ' sl-mini-on' : ''}" id="sl-obs-addmask" ${dis} title="Place masks (4): click the image or the observation's card; click again, or Esc, to stop">${state.addMode === 'mask' ? 'Placing… ' : '+ Mask'}</button>
        </div>
        <div class="sl-hybrid-body" style="display:block;padding:6px 2px 2px">
          ${masks.length ? `<div class="sl-mask-list">${masks.map((m, i) => `
            <div class="sl-mask-row${isObjSelected(state.obs, m) ? ' sl-mask-sel' : ''}${m.hidden ? ' sl-mask-off' : ''}" data-mask-id="${m.id}" title="Select this mask and edit it in the Object panel">
              <span class="sl-mask-name">Mask ${i + 1}</span>
              <span class="sl-mask-meta">${(m.params.r ?? 0.3).toFixed(2)}″${(m.params.q ?? 1) < 1 ? ` · q ${(+m.params.q).toFixed(2)}` : ''} at (${m.cx.toFixed(2)}, ${m.cy.toFixed(2)})</span>
              <button type="button" class="sl-obj-vis-btn${m.hidden ? ' sl-obj-hidden' : ''}" data-mask-vis="${m.id}" title="${m.hidden ? 'Turn the mask back on' : 'Turn the mask off'}">${eyeIcon(m.hidden)}</button>
              <button type="button" class="sl-mask-del" data-mask-del="${m.id}" title="Delete mask" aria-label="Delete mask">×</button>
            </div>`).join('')}</div>` : ''}
          <p class="sl-muted-note" style="margin:4px 0 0">${obsMaskNote()}</p>
        </div>
      </div>
      <div class="sl-hybrid-section">
        <div class="sl-view-hdr"><span class="sl-panel-title" style="flex:1">Delensing</span></div>
        <div class="sl-hybrid-body" style="display:block;padding:6px 2px 2px">
          <div class="sl-capture-row" style="margin-top:0">
            <button class="sl-capture-btn" id="sl-obs-delens" ${dis}>${delensOpen ? 'Go to the delensed view' : 'Open the delensed view'}</button>
          </div>
          <p class="sl-muted-note" style="margin:6px 0 0">Traces the observation to the source plane at <b>z<sub>s</sub> ref</b> (View → Field), now z = ${effectiveCritZs()?.toFixed(2) ?? '–'}.</p>
          ${note ? `<p class="sl-muted-note" style="margin:6px 0 0">${note}</p>` : ''}
        </div>
      </div>`;
}

// How many masks are cutting the observation, and how to add one.
function obsMaskNote() {
  const n = state.obs.objects.filter(o => !o.hidden).length;
  if (!state.obs.objects.length)
    return state.obsCanvas ? 'No masks. Add one with <b>+ Mask</b><span class="sl-keyhint"> or key <b>4</b></span>, e.g. over the lens galaxy.'
                           : 'Masks need an observation to cut.';
  const over = n > MAX_MASKS ? ` Only the first ${MAX_MASKS} are applied.` : '';
  return `${n} of ${state.obs.objects.length} on.${over}`;
}

// The line under Pixel scale: the picture's size on the sky.
function obsReadoutHtml() {
  const sky = obsSkySize();
  if (!sky) return '';
  return `${state.obsNatW} × ${state.obsNatH} px, so ${sky[0].toFixed(2)}″ × ${sky[1].toFixed(2)}″ on the sky.`;
}

// Open the delensed view: its tab if one exists, else beside the current view
// (a second pane), or on a phone as the one view.
function openDelensedView() {
  if (!_splitAllowed()) { setVizMode(9); return; }
  const p = [0, 1].find(k => _panes[k]?.tabs.includes(9));
  if (p != null) { _activateTab(p, _panes[p].tabs.indexOf(9)); return; }
  if (_panes.length > 1) _addTab(1, 9);
  else _splitWith(9);
}

// ── View tab: Background image section ───────────────────────────────────────
// An uploaded picture replaces the flat black (or, in light theme, white) field
// behind the lensed image, and is unaffected by the theme itself. The image panel
// is always square, so a rectangular picture needs framing: Fit picks the starting
// frame, then Zoom and the two Offsets give full manual control over which part of
// it fills the square.
// Colors: the empty field behind everything, with or without a picture loaded.
function fieldColorSectionHtml() {
  return `
      <div class="sl-hybrid-section">
        <div class="sl-view-hdr">
          <span class="sl-panel-title" style="flex:1">Field color</span>
          <input type="color" id="sl-bg-color" class="sl-color-input" value="${_bgColorDisplay()}"
                 style="flex:0 0 auto;width:44px;height:22px" title="Colour of the empty field behind the lensed image and behind (or around) the background picture">
          <button class="sl-rec-mini-btn" id="sl-bg-match" ${_matchablePastedCanvas() ? '' : 'disabled'}
                  title="Set the field to the average colour around the border of the pasted image, so the source rectangle's edge stops reading as a step">Match image</button>
          ${infoSection('sl-field-info', `
            The color of the empty field behind the lensed image, with or without a background picture loaded; it also fills the margins a <b>Contain</b> fit leaves over. It is the companion to a pasted-image source: match the two and the rectangular boundary of the pasted image stops being visible. <b>Match image</b> does that in one click, by averaging the color around the border of the pasted image; the source's own <b>Edge blend</b> then softens whatever is left.`)}
        </div>
      </div>`;
}

// Colors: the line-art switch, and while it is on its fill and smoothing options,
// palette and per-role colors.
function lineArtColorsSectionHtml() {
  return `
      <div class="sl-hybrid-section">
        <div class="sl-view-hdr">
          <span class="sl-panel-title" style="flex:1">Line art</span>
          ${infoSection('sl-lineart-info', `
            Flat vector line-art of the lensing structure, in place of the rendered image. It restyles the <b>Lensed image</b> view only: the quantity maps and the source-plane views keep drawing as usual, so a line-art lensed image can sit beside a map. Only <b>uniform-disc</b> and <b>point</b> sources are drawn; other source types are ignored. Its colors come from the <b>Palette</b>, and each can be changed after; the scale bar, legend, ruler and other annotations take the <b>Annotations</b> ink above.`)}
          <label style="display:flex;align-items:center;cursor:pointer;margin:0 0 0 4px" title="Vector line-art style for the Lensed image view">
            <input type="checkbox" id="sl-lineart" ${state.lineArt?'checked':''} style="margin:0">
          </label>
        </div>
        ${state.lineArt ? `
        <div class="sl-hybrid-body" style="display:block;padding:6px 2px 2px">
          <div class="sl-checkbox-row">
            <label><input type="checkbox" id="sl-lineart-fill" ${state.lineArtFill?'checked':''}> Fill images</label>
            <label title="Curvature-aware smoothing: rounds off sampling staircase while preserving genuine cusps"><input type="checkbox" id="sl-lineart-smooth" ${state.lineArtSmooth?'checked':''}> Smooth</label>
          </div>
          <div class="sl-global-input" title="Opacity of the lensed-image fill (0 = clear, 1 = solid). Drag left/right to scrub.">
            <label>Fill alpha</label>
            <input type="number" class="sl-la-num sl-scrub" id="sl-lineart-fillalpha" min="0" max="1" step="0.05"
                   value="${state.lineArtFillAlpha}" ${state.lineArtFill ? '' : 'disabled'}>
          </div>
          <div class="sl-global-input">
            <label>Palette</label>
            <select id="sl-lineart-palette" style="flex:1 1 auto;min-width:0">
              ${Object.entries(LINE_ART_PALETTES).map(([k, v]) =>
                `<option value="${k}" ${state.lineArtPalette===k?'selected':''}>${v.name}</option>`).join('')}
            </select>
          </div>
          <div class="sl-lineart-colors" title="Override any color from the chosen palette; re-selecting a palette resets them">
            ${LINE_ART_ROLES.map(([role, label]) =>
              `<label class="sl-la-color"><span>${label}</span><input type="color" data-la-color="${role}" value="${lineArtPalette()[role]}"></label>`).join('')}
          </div>
        </div>` : ''}
      </div>`;
}

function backgroundSectionHtml() {
  const has = !!state.bgCanvas;
  const dis = has ? '' : 'disabled';
  const hid = has && state.bgHidden;
  // A loaded image that isn't currently visible: say why rather than looking broken.
  const inertNote = !has || bgImageActive() ? ''
    : hid            ? 'Hidden. Use the eye button to show it again.'
    : lineArtOn()    ? 'Line art draws its own background; switch it off to see the image.'
    : 'Shown in the lensed-image view only, not on the quantity maps.';
  return `
      <div class="sl-hybrid-section">
        <div class="sl-view-hdr" style="padding:0">
          <button class="sl-hybrid-hdr" id="sl-bg-section-hdr" style="flex:1">
            <span class="sl-hybrid-arrow">${_open(_bgExpanded)?'▼':'▶'}</span>
            <span class="sl-panel-title" style="flex:1">Background</span>
          </button>
          ${infoSection('sl-bg-info', `
            A decorative picture behind the lensed image, framed to the panel. It replaces the empty field and sits behind the lensed light, which covers it where the image is bright. The picture looks the same in either theme; every other plot element still follows the light / dark theme (<b>D</b>) as usual. An observed image to compare against or delens goes under <b>Observation</b> instead, which places it on the sky.<br><br>
            The empty field around the picture (and the margins a <b>Contain</b> fit leaves over) is the <b>Field color</b>, set under <b>Colors</b>.<br><br>
            <b>Fit</b>: the image panel is square. <b>Cover</b> fills it and crops the long axis, <b>Contain</b> fits the whole image and leaves the rest empty, <b>Stretch</b> distorts it to the square, <b>Tile</b> fits it and mirror-repeats to fill.<br><br>
            <b>Zoom</b> and <b>Offset X / Y</b> then frame it by hand (offsets are in half-panel widths). <b>Brightness</b> fades the picture toward the empty field (0) or past its supplied brightness (above 1). <b>Edge blend</b> fades it into the field over a band along its edges, up to 0.4 of its shorter side. <b>Zoom with FOV</b> pins the backdrop to the sky instead of the viewport, so zooming the field magnifies it too.<br><br>
            The eye button takes the picture off the plot without unloading it. Config files save the framing, and the file name only for the images shipped with the site; a picture you upload yourself is not saved.`)}
        </div>
        ${_open(_bgExpanded) ? `<div class="sl-hybrid-body" style="display:block;padding:6px 2px 2px">
          <div class="sl-capture-row" style="margin-top:0">
            <button class="sl-capture-btn" id="sl-bg-pick">${has ? 'Replace image…' : 'Upload image…'}</button>
            ${has ? `<button type="button" class="sl-hybrid-part-btn${hid ? ' sl-obj-hidden' : ''}" id="sl-bg-vis" title="${hid ? 'Show' : 'Hide'} the background image">${eyeIcon(hid)}</button>
            <button class="sl-rec-mini-btn sl-rec-mini-clear" id="sl-bg-clear" title="Remove the background image">Remove</button>` : ''}
          </div>
          ${has ? `<div class="sl-bg-file" title="${_escHtml(state.bgName)}">${_escHtml(state.bgName)} · ${state.bgCanvas.width}×${state.bgCanvas.height}</div>` : ''}
          ${inertNote ? `<p class="sl-muted-note" style="margin:6px 0 0">${inertNote}</p>` : ''}
          <div class="sl-global-input" style="margin-top:8px">
            <label>Fit</label>
            <select id="sl-bg-fit" style="flex:1 1 auto;min-width:0" ${dis}>
              <option value="cover"   ${state.bgFit==='cover'  ?'selected':''}>Cover (crop)</option>
              <option value="contain" ${state.bgFit==='contain'?'selected':''}>Contain (fit)</option>
              <option value="stretch" ${state.bgFit==='stretch'?'selected':''}>Stretch</option>
              <option value="tile"    ${state.bgFit==='tile'   ?'selected':''}>Tile (mirrored)</option>
            </select>
          </div>
          <div class="sl-global-input">
            <label>Zoom</label>
            <input type="range" id="sl-bg-zoom" data-disp-dec="2" min="${BG_ZOOM_MIN}" max="${BG_ZOOM_MAX}" step="any" data-drag-step="0.05" value="${state.bgZoom}" ${dis}>
            <span class="sl-tone-param-val">${state.bgZoom.toFixed(2)}</span>
          </div>
          <div class="sl-global-input">
            <label>Offset X</label>
            <input type="range" id="sl-bg-offx" data-disp-dec="2" min="${-BG_OFF_MAX}" max="${BG_OFF_MAX}" step="any" data-drag-step="0.02" value="${state.bgOffX}" ${dis}>
            <span class="sl-tone-param-val">${state.bgOffX.toFixed(2)}</span>
          </div>
          <div class="sl-global-input">
            <label>Offset Y</label>
            <input type="range" id="sl-bg-offy" data-disp-dec="2" min="${-BG_OFF_MAX}" max="${BG_OFF_MAX}" step="any" data-drag-step="0.02" value="${state.bgOffY}" ${dis}>
            <span class="sl-tone-param-val">${state.bgOffY.toFixed(2)}</span>
          </div>
          <div class="sl-global-input">
            <label>Brightness</label>
            <input type="range" id="sl-bg-bright" data-disp-dec="2" min="0" max="${BG_BRIGHT_MAX}" step="any" data-drag-step="0.05" value="${state.bgBright}" ${dis}>
            <span class="sl-tone-param-val">${state.bgBright.toFixed(2)}</span>
          </div>
          <div class="sl-global-input" title="Fades the picture into the field over a band along its edges, up to 0.4 of its shorter side (0 = a hard edge).">
            <label>Edge blend</label>
            <input type="range" id="sl-bg-edge" data-disp-dec="2" min="0" max="1" step="any" data-drag-step="0.05" value="${state.bgEdgeBlend}" ${dis}>
            <span class="sl-tone-param-val">${state.bgEdgeBlend.toFixed(2)}</span>
          </div>
          <div class="sl-checkbox-row">
            <label class="${dis?'sl-label-disabled':''}" title="Anchor the backdrop to the sky instead of the viewport: it is framed as you see it now at ${(state.bgAngSize||state.fov).toFixed(2)}″, and zooming the field of view magnifies it along with the lensed image"><input type="checkbox" id="sl-bg-skylock" ${state.bgSkyLock?'checked':''} ${dis}> Zoom with FOV</label>
          </div>
          <div style="margin-top:4px">
            <button id="sl-bg-reset" type="button" style="font-size:11px;background:none;border:none;color:var(--muted);text-decoration:underline;cursor:pointer;padding:0">Reset framing</button>
          </div>
        </div>` : ''}
      </div>`;
}

// ── View tab: display, reference plane, color mapping, Fermat contours ────────
function renderViewPanel() {
  const el = document.getElementById('sl-tab-view');
  if (!el) return;
  const ezs  = effectiveCritZs();
  const auto = state.critZs === null;
  const tdAvail = timeDelaysAvailable();
  const tdTitle = tdAvail
    ? 'Annotate each point-source image with its arrival-time delay in days, relative to the first-arriving image (needs a point source with 2+ images). Uses the full multiplane arrival-time surface, so it works for one or several lens planes. Scales with H₀ and Ω_m in the Settings tab.'
    : 'Time delays need a point source behind at least one lens.';

  el.innerHTML = `
    <div class="sl-panel">

      <!-- Each .sl-cat wrapper names the desktop inspector category it belongs
           to (setInspectorCat); on phones every section shows, in this order. -->
      <div class="sl-cat" data-cat="view">
      <div class="sl-hybrid-section">
        <div class="sl-view-hdr">
          <span class="sl-panel-title" style="flex:1">Field</span>
        </div>
        <div class="sl-hybrid-body" style="display:block;padding:6px 2px 2px">
          <div class="sl-global-input">
            <label>FOV (″)</label>
            <input type="number" id="sl-fov" min="0.5" max="300" step="0.5" value="${state.fov}">
            <span class="sl-unit">"</span>
          </div>
          <div class="sl-global-input">
            <label>z<sub>s</sub> ref</label>
            <select id="sl-zs-mode" style="flex:0 1 auto;min-width:0">
              <option value="auto"   ${auto?'selected':''}>Auto</option>
              <option value="custom" ${auto?'':'selected'}>Custom</option>
            </select>
            <input type="number" id="sl-crit-zs-gen" min="0.1" max="15" step="0.1" value="${ezs.toFixed(2)}" ${auto?'disabled':''}>
          </div>
        </div>
      </div>
      </div>

      <div class="sl-cat" data-cat="view">
      <label class="sl-hide-all-row" title="Hide every overlay and on-canvas control (markers, curves, legend, ruler, scale bar, colorbar, tool buttons) for a clean plot until switched back off">
        <span style="flex:1">Hide all overlays</span>
        <input type="checkbox" id="sl-hide-overlays" ${state.hideOverlays?'checked':''}>
      </label>

      <div class="sl-hybrid-section">
        <div class="sl-view-hdr">
          <span class="sl-panel-title" style="flex:1">Display</span>
          ${infoSection('sl-display-info', `
            <b>Legend</b>, <b>Scale bar</b>, <b>Colorbar</b>: on-image keys (the colorbar for quantity maps only). <b>Legend BG</b>: panel behind the legend.<br>
            <b>Positions</b>: object markers.<br>
            <b>Stretch</b>: whiskers along the local image distortion, longer where it is stronger.<br>
            <b>Ruler</b> (<b>L</b>): measure distances and angles.<br>
            <b>Time delays</b>: arrival times of point-source images, in days. Needs a point source behind a lens.`)}
        </div>
        <div class="sl-hybrid-body" style="display:block;padding:6px 2px 2px">
          <!-- One grid, so the toggles pack two to a row whichever are hidden
               (Positions is phone-only; on a computer it is a tab-strip toggle). -->
          <div class="sl-checkbox-row">
            <label><input type="checkbox" id="sl-show-legend"  ${state.showLegend ?'checked':''}> Legend</label>
            <label class="${state.showLegend?'':'sl-label-disabled'}" title="Translucent panel behind the legend"><input type="checkbox" id="sl-legend-bg" ${state.legendBg?'checked':''} ${state.showLegend?'':'disabled'}> Legend BG</label>
            <label class="sl-mobile-only"><input type="checkbox" id="sl-show-markers" ${state.showMarkers?'checked':''}> Positions</label>
            <label><input type="checkbox" id="sl-show-scalebar" ${state.showScaleBar?'checked':''}> Scale bar</label>
            <label title="Draw the outline of each object whose own Show shape is on (set per object)"><input type="checkbox" id="sl-show-shapes" ${state.showShapes?'checked':''}> Shapes</label>
            <label title="${!_VIZ_COLORBAR[state.vizMode]?'This view has no colorbar; pick a quantity map to use one':''}"><input type="checkbox" id="sl-show-colorbar" ${state.showColorbar?'checked':''} ${!_VIZ_COLORBAR[state.vizMode]?'disabled':''}> Colorbar</label>
            <label title="Whiskers along the direction images are stretched; longer means more distorted"><input type="checkbox" id="sl-show-stretch" ${state.showStretch?'checked':''}> Stretch</label>
            <label title="Show or hide the ruler measurements. The ruler itself is in the tool column at the left (key L)."><input type="checkbox" id="sl-show-ruler" ${state.showRuler?'checked':''}> Rulers</label>
            <label class="${tdAvail?'':'sl-label-disabled'}" title="${tdTitle}"><input type="checkbox" id="sl-show-td" ${state.showTimeDelays?'checked':''} ${tdAvail?'':'disabled'}> Time delays</label>
          </div>
        </div>
      </div>

      <div class="sl-hybrid-section">
        <div class="sl-view-hdr" style="padding:0">
          <button class="sl-hybrid-hdr" id="sl-curves-section-hdr" style="flex:1">
            <span class="sl-hybrid-arrow">${_open(_curvesExpanded)?'▼':'▶'}</span>
            <span class="sl-panel-title" style="flex:1">Critical curves</span>
          </button>
          ${infoSection('sl-curves-info', `
            <b>Critical curves</b> / <b>Caustics</b> (<b>C</b>): where magnification diverges, in the image and source planes.<br>
            <b>Curve types</b>: radial curves dotted, tangential solid. <b>Show</b> picks one type.`)}
        </div>
        ${_open(_curvesExpanded) ? `<div class="sl-hybrid-body" style="display:block;padding:6px 2px 2px">
          <div class="sl-checkbox-row">
            <label class="sl-mobile-only"><input type="checkbox" id="sl-show-crit" ${state.showCritCurves?'checked':''}> Critical curves</label>
            <label class="sl-mobile-only"><input type="checkbox" id="sl-show-caus" ${state.showCaustics   ?'checked':''}> Caustics</label>
          </div>
          <p class="sl-muted-note sl-desk-only" style="margin:0 0 6px">Critical curves, caustics and markers are switched for each view by the toggles at the end of its tab strip.</p>
          <div class="sl-checkbox-row">
            <label title="Draw radial critical curves and caustics dotted, tangential ones solid, with a legend entry for each"><input type="checkbox" id="sl-curve-types" ${state.curveTypes?'checked':''}> Curve types</label>
          </div>
          ${state.curveTypes ? `
          <div class="sl-global-input" style="margin-top:6px">
            <label style="min-width:0">Show</label>
            <select id="sl-curve-type-show" style="flex:1 1 auto;min-width:0">
              <option value="both"       ${state.curveTypeShow==='both'      ?'selected':''}>Tangential + radial</option>
              <option value="tangential" ${state.curveTypeShow==='tangential'?'selected':''}>Tangential only</option>
              <option value="radial"     ${state.curveTypeShow==='radial'    ?'selected':''}>Radial only</option>
            </select>
          </div>` : ''}
        </div>` : ''}
      </div>
      </div>

      <div class="sl-cat" data-cat="instrument">${instrumentSectionHtml()}</div>

      <div class="sl-cat" data-cat="colors">
      ${vizModeHasScale(state.vizMode) ? `
      <div class="sl-hybrid-section">
        <div class="sl-view-hdr" style="padding:0">
          <button class="sl-hybrid-hdr" id="sl-cmap-section-hdr" style="flex:1">
            <span class="sl-hybrid-arrow">${_open(_cmapExpanded)?'▼':'▶'}</span>
            <span class="sl-panel-title" style="flex:1">Color map</span>
          </button>
          ${infoSection('sl-cmap-info', cmapInfoHtml(state.vizMode))}
        </div>
        ${_open(_cmapExpanded) ? `<div class="sl-hybrid-body" style="display:block;padding:6px 2px 2px">
          ${(() => {
            const vs = vizScaleFor(state.vizMode);
            const heading = { 0:'Brightness stretch', 1:'κ color scale', 2:'γ color scale',
                              3:'|μ| color scale', 5:'|α| color scale' }[state.vizMode];
            const minLbl = 'Min';
            const maxLbl = 'Max';
            const paramRow = vs.scale === 2 ? `
          <div class="sl-global-input">
            <label>Power (γ)</label>
            <input type="range" id="sl-viz-param" data-disp-dec="2" min="0.1" max="2.0" step="any" data-drag-step="0.05" value="${vs.param}">
            <span class="sl-tone-param-val">${vs.param.toFixed(2)}</span>
          </div>` : vs.scale === 3 ? `
          <div class="sl-global-input">
            <label>Softening (a)</label>
            <input type="range" id="sl-viz-param" data-disp-dec="1" min="0.5" max="20" step="any" data-drag-step="0.5" value="${vs.param}">
            <span class="sl-tone-param-val">${vs.param.toFixed(1)}</span>
          </div>` : '';
            const paletteRow = state.vizMode === 0 ? '' : `
          <div class="sl-global-input">
            <label>Colormap</label>
            <select id="sl-viz-palette">
              ${VIZ_PALETTE_NAMES.map((n, i) => `<option value="${i}" ${(vs.palette??0)===i?'selected':''}>${n}</option>`).join('')}
            </select>
          </div>`;
            return `
          <p style="font-size:11px;color:var(--muted);margin:0 0 6px">${heading}</p>${paletteRow}
          <div class="sl-global-input">
            <label>Scale</label>
            <select id="sl-viz-scale">
              <option value="0" ${vs.scale===0?'selected':''}>Linear</option>
              <option value="1" ${vs.scale===1?'selected':''}>Square root</option>
              <option value="4" ${vs.scale===4?'selected':''}>Log</option>
              <option value="2" ${vs.scale===2?'selected':''}>Power law</option>
              <option value="3" ${vs.scale===3?'selected':''}>Asinh</option>
            </select>
          </div>
          <div class="sl-global-input">
            <label>${minLbl}</label>
            <input type="number" class="sl-scrub" id="sl-viz-min" step="${_numStep(vs.min)}" value="${vs.min}">
          </div>
          <div class="sl-global-input">
            <label>${maxLbl}</label>
            <input type="number" class="sl-scrub" id="sl-viz-max" step="${_numStep(vs.max)}" value="${vs.max}">
          </div>${paramRow}
          <div style="margin-top:4px">
            <button id="sl-viz-reset" type="button" style="font-size:11px;background:none;border:none;color:var(--muted);text-decoration:underline;cursor:pointer;padding:0">Reset to defaults</button>
          </div>`;
          })()}
        </div>` : ''}
      </div>` : `<p class="sl-muted-note sl-desk-only">${_VIZ_NAMES[state.vizMode] ?? 'This view'} has fixed colors, so there is no color map to set.</p>`}
      ${fieldColorSectionHtml()}
      <div class="sl-hybrid-section">
        <div class="sl-view-hdr">
          <span class="sl-panel-title" style="flex:1">Annotations</span>
          <label class="sl-annot-auto" title="Follow the page's light / dark theme: white on dark, black on light">
            <input type="checkbox" id="sl-annot-auto" ${state.annotAuto?'checked':''}> Auto
          </label>
          <input type="color" id="sl-annot-color" value="${annotInk()}" title="Annotation ink color (picking one turns Auto off)">
          ${infoSection('sl-annot-info', `
            Ink for the plot furniture that isn't tied to an object: scale bar, legend, ruler, time-delay pills, Fermat markers. <b>Auto</b> snaps it to white or black with the page theme; picking a color pins it instead.`)}
        </div>
      </div>
      ${lineArtColorsSectionHtml()}
      </div>

      <div class="sl-cat" data-cat="background">${backgroundSectionHtml()}</div>
      <div class="sl-cat" data-cat="observation">${observationSectionHtml()}</div>

      <div class="sl-cat" data-cat="view">
      ${state.vizMode === 6 ? `
      <div class="sl-hybrid-section">
        <div class="sl-view-hdr">
          <span class="sl-panel-title" style="flex:1">Fermat Potential</span>
          ${infoSection('sl-contours-info', contourInfoHtml())}
        </div>
        <div class="sl-hybrid-body" style="display:block;padding:6px 2px 2px">
          <div class="sl-checkbox-row sl-checkbox-row-full">
            <label><input type="checkbox" id="sl-fermat-use-src" ${state.fermatUseSourcePos?'checked':''}> Use last selected source for the source position and redshift</label>
          </div>
          ${state.fermatUseSourcePos && state.lastFermatSource ? `
          <p style="font-size:11px;color:var(--muted);margin:3px 0 0">
            &beta; = (${state.lastFermatSource.cx.toFixed(3)}&Prime;, ${state.lastFermatSource.cy.toFixed(3)}&Prime;)
          </p>` : ''}
          <p style="font-size:11px;color:var(--muted);margin:10px 0 6px">Iso-arrival-time contour spacing</p>
          <div class="sl-global-input">
            <label>Scale</label>
            <select id="sl-contour-scale">
              <option value="0" ${state.contourScale===0?'selected':''}>Linear</option>
              <option value="1" ${state.contourScale===1?'selected':''}>Asinh</option>
            </select>
          </div>
          <div class="sl-global-input">
            <label>Spacing (&times;)</label>
            <input type="number" class="sl-scrub" id="sl-contour-spacing" min="0.05" step="${_numStep(state.contourSpacing)}" value="${state.contourSpacing}">
          </div>
          <div style="margin-top:4px">
            <button id="sl-contour-reset" type="button" style="font-size:11px;background:none;border:none;color:var(--muted);text-decoration:underline;cursor:pointer;padding:0">Reset to default</button>
          </div>
        </div>
      </div>` : ''}
      ${state.vizMode === 8 ? `
      <div class="sl-hybrid-section">
        <div class="sl-view-hdr">
          <span class="sl-panel-title" style="flex:1">Image Number</span>
          ${infoSection('sl-imgnum-info', `
            <b>Spacing</b>: screen distance between grid points. One point is always on the centre of the view.<br>
            <b>Number size</b>: font size of the counts.`)}
        </div>
        <div class="sl-hybrid-body" style="display:block;padding:6px 2px 2px">
          <div class="sl-global-input">
            <label>Spacing (px)</label>
            <input type="number" class="sl-scrub" id="sl-imgnum-spacing" min="${IMAGE_NUMBER_SPACING[0]}" max="${IMAGE_NUMBER_SPACING[1]}" step="1" value="${state.imageNumberSpacing}">
          </div>
          <div class="sl-global-input">
            <label>Number size (px)</label>
            <input type="number" class="sl-scrub" id="sl-imgnum-size" min="${IMAGE_NUMBER_SIZE[0]}" max="${IMAGE_NUMBER_SIZE[1]}" step="1" value="${state.imageNumberSize}">
          </div>
          <div style="margin-top:4px">
            <button id="sl-imgnum-reset" type="button" style="font-size:11px;background:none;border:none;color:var(--muted);text-decoration:underline;cursor:pointer;padding:0">Reset to default</button>
          </div>
        </div>
      </div>` : ''}
      ${state.vizMode === 10 ? `
      <div class="sl-hybrid-section">
        <div class="sl-view-hdr">
          <span class="sl-panel-title" style="flex:1">Source magnification</span>
          ${infoSection('sl-srcmag-info', `
            For a point source at each position in the source plane at <b>z<sub>s</sub> ref</b>, the sum of |μ| over all of its images: how much brighter it would look in total. It rises toward the caustics (formally without limit on them) and jumps where a caustic adds or removes a pair of images.<br><br>
            It is computed by tracing the image plane, over a square 3 times the field of view, into the source plane as a mesh: every image-plane triangle adds its |μ| to the source-plane pixels it covers. Images outside that square are missed, each image's |μ| is capped at 100, and images fainter than |μ| = 0.05 are left out, so the caustics come out as sharp as the mesh allows rather than infinite.<br><br>
            An extended source sees this map averaged over its own size. The colour scale is set under <b>Colors</b> (log by default).`)}
        </div>
        <div class="sl-hybrid-body" style="display:block;padding:6px 2px 2px">
          <p class="sl-muted-note" style="margin:0">Total magnification Σ|μ| of a point source at each position, at z<sub>s</sub> ref = ${effectiveCritZs().toFixed(2)}. Bright lines are the caustics.</p>
        </div>
      </div>` : ''}
      ${state.vizMode === 11 ? `
      <div class="sl-hybrid-section">
        <div class="sl-view-hdr">
          <span class="sl-panel-title" style="flex:1">Unlensed</span>
          ${infoSection('sl-unlensed-info', `
            Every source as it really is: each plane's sources drawn at their own positions, with every lens left out, so nothing is deflected or magnified. Beside the lensed image it shows what the lensing does. Point sources show as one dot each, and the caustics (at <b>z<sub>s</sub> ref</b>) can be drawn over it to see which sources sit near them.<br><br>
            The light is coloured exactly as in the <b>Lensed image</b> view (its brightness stretch under <b>Colors</b>, and the instrument model if one is on). The background and the observation are not drawn: they show the lensed sky.`)}
        </div>
        <div class="sl-hybrid-body" style="display:block;padding:6px 2px 2px">
          <p class="sl-muted-note" style="margin:0">The sources with no lensing, at their true positions.</p>
        </div>
      </div>` : ''}
      </div>
    </div>`;

  const _fovEl = document.getElementById('sl-fov');
  _fovEl?.addEventListener('change', e => { setFov(parseFloat(e.target.value)); });
  _attachScrub(_fovEl, { lo: 0.5, hi: 300, onChange: v => setFov(v) });
  document.getElementById('sl-zs-mode')?.addEventListener('change', e => {
    state.critZs = e.target.value === 'auto' ? null : effectiveCritZs();
    renderSidebar(); redraw();
  });
  const _zsEl = document.getElementById('sl-crit-zs-gen');
  _zsEl?.addEventListener('change', e => { const v = parseFloat(e.target.value); if (v > 0) { state.critZs = v; updateZsChip(); updateThetaEReadout(); redraw(); } });
  _attachScrub(_zsEl, { lo: 0.1, hi: 15, onChange: v => { state.critZs = v; updateZsChip(); updateThetaEReadout(); redraw(); } });
  document.getElementById('sl-hide-overlays')?.addEventListener('change', e => {
    state.hideOverlays = e.target.checked;
    document.querySelector('.sl-body')?.classList.toggle('sl-hide-ov', state.hideOverlays);
    _updateColorbar(); updateZsChip(); redraw();
  });
  // Shows or hides the measurements; hiding them also disarms the ruler, which
  // would otherwise draw lines nobody can see.
  document.getElementById('sl-show-ruler')?.addEventListener('change', e => {
    state.showRuler = e.target.checked;
    if (!state.showRuler && state.rulerActive) { state.rulerActive = false; state.rulerDraft = null; }
    updateRulerUI(); redraw();
  });
  document.getElementById('sl-show-markers')?.addEventListener('change',e => { state.showMarkers = e.target.checked; redraw(); });
  document.getElementById('sl-show-legend')?.addEventListener('change', e => { state.showLegend  = e.target.checked; renderSidebar(); redraw(); });
  document.getElementById('sl-legend-bg')?.addEventListener('change', e => { state.legendBg = e.target.checked; redraw(); });
  document.getElementById('sl-show-scalebar')?.addEventListener('change', e => { state.showScaleBar = e.target.checked; redraw(); });
  document.getElementById('sl-show-colorbar')?.addEventListener('change', e => { state.showColorbar = e.target.checked; _updateColorbar(); redraw(); });
  document.getElementById('sl-show-crit')?.addEventListener('change', e => { state.showCritCurves = e.target.checked; redraw(); });
  document.getElementById('sl-show-caus')?.addEventListener('change', e => { state.showCaustics   = e.target.checked; redraw(); });
  document.getElementById('sl-curve-types')?.addEventListener('change', e => { state.curveTypes = e.target.checked; renderSidebar(); redraw(); });
  document.getElementById('sl-curve-type-show')?.addEventListener('change', e => { state.curveTypeShow = e.target.value; redraw(); });
  document.getElementById('sl-show-stretch')?.addEventListener('change', e => { state.showStretch = e.target.checked; redraw(); });
  document.getElementById('sl-show-shapes')?.addEventListener('change', e => { state.showShapes = e.target.checked; redraw(); });
  document.getElementById('sl-show-td')?.addEventListener('change', e => { state.showTimeDelays = e.target.checked; redraw(); });
  document.getElementById('sl-lineart')?.addEventListener('change', e => {
    state.lineArt = e.target.checked;
    renderSidebar();            // reveal / hide the palette sub-panel
    _updateColorbar();
    redraw();
  });
  document.getElementById('sl-lineart-palette')?.addEventListener('change', e => {
    state.lineArtPalette = e.target.value;
    state.lineArtColors  = paletteColors(e.target.value);   // picking a palette resets the per-role overrides
    renderSidebar();                                        // refresh the color pickers to the new palette
    redraw();
  });
  document.getElementById('sl-lineart-fill')?.addEventListener('change', e => { state.lineArtFill = e.target.checked; renderSidebar(); redraw(); });
  document.getElementById('sl-lineart-smooth')?.addEventListener('change', e => { state.lineArtSmooth = e.target.checked; redraw(); });
  const _faInp = document.getElementById('sl-lineart-fillalpha');
  if (_faInp) {
    const setFillAlpha = v => { state.lineArtFillAlpha = _clampNum(v, 0, 1, state.lineArtFillAlpha); redraw(); };
    _faInp.addEventListener('input',  e => setFillAlpha(parseFloat(e.target.value)));
    // Fixed 0.01 step: alpha is bounded to [0,1], so the magnitude-scaled default
    // would crawl near 0 and give the box a different feel at each end of its range.
    _attachScrub(_faInp, { lo: 0, hi: 1, step: 0.01, onChange: setFillAlpha });
  }
  document.querySelectorAll('[data-la-color]').forEach(inp =>
    inp.addEventListener('input', e => { state.lineArtColors[e.target.dataset.laColor] = e.target.value; redraw(); }));
  document.getElementById('sl-annot-auto')?.addEventListener('change', e => {
    state.annotAuto = e.target.checked;
    // Leaving auto pins whatever the swatch was already showing, so nothing jumps.
    const inp = document.getElementById('sl-annot-color');
    if (state.annotAuto) _syncAnnotSwatch();
    else if (inp)        state.annotColor = inp.value;
    redraw();
  });
  document.getElementById('sl-annot-color')?.addEventListener('input', e => {
    // Setting a colour by hand stops the automatic flipping until Auto is re-checked.
    state.annotColor = e.target.value;
    state.annotAuto  = false;
    const auto = document.getElementById('sl-annot-auto');
    if (auto) auto.checked = false;
    redraw();
  });
  document.getElementById('sl-viz-scale')?.addEventListener('change', e => {
    const vs = vizScaleFor(state.vizMode);
    vs.scale = parseInt(e.target.value, 10);
    // Give power/asinh a useful starting param when first selected.
    if (vs.scale === 2 && (vs.param < 0.1 || vs.param > 2.0)) vs.param = 0.5;
    if (vs.scale === 3 && vs.param < 0.5)                     vs.param = 5.0;
    renderSidebar(); _updateColorbar(); redraw();
  });
  document.getElementById('sl-viz-param')?.addEventListener('input', e => {
    const vs = vizScaleFor(state.vizMode);
    vs.param = parseFloat(e.target.value);
    const v = e.target.parentElement.querySelector('.sl-tone-param-val');
    if (v) v.textContent = vs.scale === 3 ? vs.param.toFixed(1) : vs.param.toFixed(2);
    redraw();
  });
  document.getElementById('sl-viz-palette')?.addEventListener('change', e => {
    vizScaleFor(state.vizMode).palette = parseInt(e.target.value, 10);
    _updateColorbar(); redraw();
  });
  // Min/Max limit inputs: type a value, use the (magnitude-aware) spinner, or drag
  // left/right across the field to scrub it smoothly.
  const _attachVizLimit = (id, key) => {
    const inp = document.getElementById(id);
    if (!inp) return;
    const apply = (v) => {
      if (!isFinite(v)) return;
      v = Math.max(0, v);
      inp.value = v;
      vizScaleFor(state.vizMode)[key] = v;
      _updateColorbar(); redraw();
    };
    inp.addEventListener('change', e => apply(parseFloat(e.target.value)));
    _attachScrub(inp, { lo: 0, onChange: apply });
  };
  _attachVizLimit('sl-viz-min', 'min');
  _attachVizLimit('sl-viz-max', 'max');
  // Keep the ⓘ popover from toggling the section it lives in.
  document.getElementById('sl-cmap-info')?.addEventListener('click', e => e.stopPropagation());
  document.getElementById('sl-viz-reset')?.addEventListener('click', () => {
    const d = DEFAULT_VIZ_SCALE[state.vizMode];
    if (d) state.vizScale[state.vizMode] = { ...d };
    renderSidebar(); _updateColorbar(); redraw();
  });
  // Contours section (Fermat mode): spacing scrub input, reset, info popover.
  document.getElementById('sl-contours-info')?.addEventListener('click', e => e.stopPropagation());
  const _csEl = document.getElementById('sl-contour-spacing');
  if (_csEl) {
    const applyCS = (v) => {
      if (!isFinite(v)) return;
      v = Math.max(0.05, v);
      _csEl.value = v;
      state.contourSpacing = v;
      redraw();
    };
    _csEl.addEventListener('change', e => applyCS(parseFloat(e.target.value)));
    _attachScrub(_csEl, { lo: 0.05, hi: 50, onChange: applyCS });
  }
  document.getElementById('sl-contour-scale')?.addEventListener('change', e => {
    state.contourScale = e.target.value === '1' ? 1 : 0;
    redraw();
  });
  document.getElementById('sl-contour-reset')?.addEventListener('click', () => {
    state.contourSpacing = 1.0; state.contourScale = 0; renderSidebar(); redraw();
  });
  // Image Number section: grid spacing and number size (whole screen pixels).
  for (const [id, key, [lo, hi]] of [['sl-imgnum-spacing', 'imageNumberSpacing', IMAGE_NUMBER_SPACING],
                                     ['sl-imgnum-size',    'imageNumberSize',    IMAGE_NUMBER_SIZE]]) {
    const el = document.getElementById(id);
    if (!el) continue;
    const apply = (v) => {
      if (!isFinite(v)) return;
      v = Math.round(Math.min(hi, Math.max(lo, v)));
      el.value = v;
      state[key] = v;
      redraw();
    };
    el.addEventListener('change', e => apply(parseFloat(e.target.value)));
    _attachScrub(el, { lo, hi, step: 1, onChange: apply });
  }
  document.getElementById('sl-imgnum-reset')?.addEventListener('click', () => {
    state.imageNumberSpacing = CONFIG_DEFAULTS.imageNumberSpacing;
    state.imageNumberSize    = CONFIG_DEFAULTS.imageNumberSize;
    renderSidebar(); redraw();
  });
  document.getElementById('sl-fermat-use-src')?.addEventListener('change', e => {
    state.fermatUseSourcePos = e.target.checked;
    renderSidebar(); redraw();
  });
  // Collapsible section headers (same pattern as Programmatic in the Export tab).
  document.getElementById('sl-cmap-section-hdr')?.addEventListener('click', () => { _cmapExpanded = !_cmapExpanded; renderSidebar(); });
  document.getElementById('sl-bg-section-hdr')?.addEventListener('click', () => { _bgExpanded = !_bgExpanded; renderSidebar(); });

  document.getElementById('sl-instr-section-hdr')?.addEventListener('click', () => { _instrExpanded = !_instrExpanded; renderSidebar(); });
  document.getElementById('sl-curves-section-hdr')?.addEventListener('click', () => { _curvesExpanded = !_curvesExpanded; renderSidebar(); });

  // ── Instrument section ─────────────────────────────────────────────────────
  document.getElementById('sl-instr')?.addEventListener('change', e => {
    if (!INSTRUMENTS[e.target.value]) return;
    state.instrument = e.target.value;
    state.instrHidden = false;          // a freshly picked detector should be visible
    renderSidebar(); redraw();          // rebuild: Custom rows and the readout change
  });
  document.getElementById('sl-instr-vis')?.addEventListener('click', () => {
    state.instrHidden = !state.instrHidden;
    renderSidebar(); redraw();
  });
  const _instrNum = (id, key, lo, hi) => {
    const inp = document.getElementById(id);
    if (!inp) return;
    const apply = v => {
      if (!isFinite(v)) return;
      v = Math.min(hi, Math.max(lo, v));
      inp.value = v;
      state[key] = v;
      redraw();
      _refreshInstrReadout();
    };
    inp.addEventListener('change', e => apply(parseFloat(e.target.value)));
    _attachScrub(inp, { lo, hi, onChange: apply });
  };
  _instrNum('sl-instr-px',   'instrPixel',   0.0001, INSTR_PIXEL_MAX);
  _instrNum('sl-instr-fwhm', 'instrPsfFwhm', 0,      INSTR_FWHM_MAX);
  document.getElementById('sl-instr-psf')?.addEventListener('change', e => {
    state.instrPsf = e.target.checked;
    renderSidebar(); redraw();
  });

  // ── Background image section ───────────────────────────────────────────────
  document.getElementById('sl-bg-pick')?.addEventListener('click', pickBackgroundImage);
  document.getElementById('sl-bg-clear')?.addEventListener('click', clearBackgroundImage);
  document.getElementById('sl-bg-vis')?.addEventListener('click', () => {
    state.bgHidden = !state.bgHidden;
    renderSidebar(); redraw();
  });
  document.getElementById('sl-bg-fit')?.addEventListener('change', e => {
    if (BG_FITS.includes(e.target.value)) { state.bgFit = e.target.value; redraw(); }
  });
  // Framing sliders: update state and the readout in place, no panel rebuild, so
  // dragging stays smooth (redraw() coalesces to one frame).
  const _bgSlider = (id, key, dec = 2, unit = '') => {
    const inp = document.getElementById(id);
    inp?.addEventListener('input', () => {
      state[key] = parseFloat(inp.value);
      const val = inp.parentElement.querySelector('.sl-tone-param-val');
      if (val) val.textContent = state[key].toFixed(dec) + unit;
      redraw();
    });
  };
  _bgSlider('sl-bg-zoom',    'bgZoom');
  _bgSlider('sl-bg-offx',    'bgOffX');
  _bgSlider('sl-bg-offy',    'bgOffY');
  _bgSlider('sl-bg-bright',  'bgBright');
  _bgSlider('sl-bg-edge',    'bgEdgeBlend');
  _bgSlider('sl-obs-offx',   'obsOffX', 2, '″');
  _bgSlider('sl-obs-offy',   'obsOffY', 2, '″');
  _bgSlider('sl-obs-bright', 'obsBright');
  _bgSlider('sl-obs-edge',   'obsEdge');
  document.getElementById('sl-bg-color')?.addEventListener('input', e => {
    // Stored as the dark-mode value, like source colours: in light theme the canvas
    // is CSS-inverted, so the picker shows the complement and we invert back here.
    state.bgColor = glCanvasInverted() ? invertHexColor(e.target.value) : e.target.value;
    redraw();
  });
  document.getElementById('sl-bg-match')?.addEventListener('click', () => {
    // Measured off the image's raw pixels, and stored without theme correction: the
    // field and the pasted image both reach the screen through the same as-is path,
    // so equal stored values look equal in either theme.
    // No record(): the undo snapshot covers scene content only, so a view setting
    // like this has nothing to restore and would just push an empty entry.
    const hex = _borderAverageHex(_matchablePastedCanvas());
    if (!hex) return;
    state.bgColor = hex;
    renderSidebar(); redraw();
  });
  document.getElementById('sl-bg-skylock')?.addEventListener('change', e => {
    state.bgSkyLock = e.target.checked;
    // Anchor to the field of view on screen now, so switching the lock on never
    // changes the framing; only later zooming does.
    if (state.bgSkyLock) state.bgAngSize = state.fov;
    renderSidebar(); redraw();
  });
  document.getElementById('sl-bg-reset')?.addEventListener('click', () => {
    for (const k of ['bgFit', 'bgZoom', 'bgOffX', 'bgOffY', 'bgBright', 'bgEdgeBlend', 'bgSkyLock', 'bgHidden'])
      state[k] = CONFIG_DEFAULTS[k];
    state.bgAngSize = state.fov;
    renderSidebar(); redraw();
  });

  // ── Observation section ────────────────────────────────────────────────────
  document.getElementById('sl-obs-pick')?.addEventListener('click', pickObservationImage);
  document.getElementById('sl-obs-lensed')?.addEventListener('click', useLensedAsObservation);
  document.getElementById('sl-obs-clear')?.addEventListener('click', clearObservation);
  document.getElementById('sl-obs-shown')?.addEventListener('change', e => { state.obsShown = e.target.checked; redraw(); });
  document.getElementById('sl-obs-delens')?.addEventListener('click', openDelensedView);
  document.getElementById('sl-obs-addmask')?.addEventListener('click', () => setCanvasTool('mask'));
  // Pixel scale: the readout follows in place, so it stays live under a scrub.
  const _opxEl = document.getElementById('sl-obs-px');
  if (_opxEl) {
    const apply = v => {
      if (!isFinite(v) || v <= 0) return;
      state.obsPixel = Math.min(OBS_PIXEL_MAX, Math.max(OBS_PIXEL_MIN, v));
      _opxEl.value = state.obsPixel;
      const rd = document.getElementById('sl-obs-pxread');
      if (rd) rd.innerHTML = obsReadoutHtml();
      redraw();
    };
    _opxEl.addEventListener('change', e => {
      if (e.target.value.trim() === '') { e.target.value = state.obsPixel; return; }   // it always has one
      apply(parseFloat(e.target.value));
    });
    _attachScrub(_opxEl, { lo: OBS_PIXEL_MIN, hi: OBS_PIXEL_MAX, onChange: apply });
  }
  // The mask list: a row selects its mask and opens it in the Object panel; its
  // eye and × turn it off and delete it.
  document.querySelector('.sl-mask-list')?.addEventListener('click', e => {
    const row = e.target.closest('[data-mask-id]');
    const m = row && state.obs.objects.find(o => o.id === +row.dataset.maskId);
    if (!m) return;
    if (e.target.closest('[data-mask-vis]')) { record(); m.hidden = !m.hidden; renderSidebar(); redraw(); return; }
    if (e.target.closest('[data-mask-del]')) {
      record();
      state.obs.objects = state.obs.objects.filter(o => o !== m);
      if (state.selectedObjId === m.id) state.selectedObjId = null;
      renderPlaneCard(); renderSidebar(); redraw();
      return;
    }
    selectSingle(state.obs, m);
    clearRulerSelectionForObject();
    if (_splitAllowed()) setInspectorCat('object');
    renderPlaneCard(); renderSidebar(); redraw();
  });
}

function _downloadCSV(name, rows) {
  const blob = new Blob([rows.join('\n') + '\n'], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

// ── Export tab: capture and recording ─────────────────────────────────────────
function renderExportPanel() {
  const el = document.getElementById('sl-tab-export');
  if (!el) return;
  // Programmatic recording display values.
  const selObj = selectedObj(), selPl = selectedLayer();
  const zLine = (selObj && selPl)
    ? (isObsLayer(selPl) ? 'Mask on the observation'
       : `${selObj.type === 'lens' ? 'Lens' : 'Source'} z:&nbsp;&nbsp;${selPl.z.toFixed(2)}`)
    : null;
  const _staging  = selObj ? (recState.progStaging.get(selObj.id) || {}) : {};
  const initLabel = _staging.initialPos?.label
    ?? '<span style="color:var(--muted);font-style:italic">not set</span>';
  const finalLabel = _staging.finalPos?.label
    ?? '<span style="color:var(--muted);font-style:italic">not set</span>';

  const recordingPanel = `
    <div class="sl-panel">
      <p class="sl-perf-note" style="margin-bottom:10px">Critical curves are included in GIF recordings but hidden in WebM to keep frame timing accurate.</p>
      <div class="sl-panel-title-row">
        <span class="sl-panel-title">Live</span>
        ${infoSection('sl-rec-info', `
          <b>WebM</b>: fast, browser-native. Critical curves are hidden during programmatic recording to keep frame timing correct.<br><br>
          <b>GIF</b>: auto-looping, universally shareable. Slower to encode, 256 colors. GIF programmatic recording includes critical curves at full resolution.<br><br>
          <b>Programmatic:</b> select an object, set its initial and final positions, click Add to program. Repeat for each object. All listed objects animate simultaneously on Record.`)}
      </div>

      <div class="sl-rec-setting-row">
        <span class="sl-rec-setting-label">Format</span>
        <select id="sl-rec-format" class="sl-capture-fps">
          <option value="webm" ${!recState.useGif?'selected':''}>WebM</option>
          <option value="gif"  ${recState.useGif ?'selected':''}>GIF (slower)</option>
        </select>
      </div>
      <div class="sl-rec-setting-row">
        <span class="sl-rec-setting-label">Frame rate</span>
        <select id="sl-rec-fps" class="sl-capture-fps">
          <option value="5"  ${recState.fps===5  ?'selected':''}>5 fps</option>
          <option value="10" ${recState.fps===10 ?'selected':''}>10 fps</option>
          <option value="15" ${recState.fps===15 ?'selected':''}>15 fps</option>
          <option value="24" ${recState.fps===24 ?'selected':''}>24 fps</option>
          <option value="30" ${recState.fps===30 ?'selected':''}>30 fps</option>
        </select>
      </div>
      <div class="sl-capture-row" style="margin-top:8px">
        <button class="sl-capture-btn" id="sl-snapshot-btn"><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:inline-block;vertical-align:-1px;margin-right:4px"><path d="M8 2v8M4 7l4 4 4-4"/><line x1="2" y1="14" x2="14" y2="14"/></svg>Save PNG</button>
        <button class="sl-capture-btn ${recState.active ? 'recording' : ''}" id="sl-rec-btn"
                ${!recState.active && recState.encoding ? 'disabled' : ''}
                title="${recState.encoding ? 'Preparing the file for download' : 'Shortcut: R'}">${
                  _recBtnLabel()}</button>
      </div>
      <div class="sl-capture-row" style="margin-top:6px">
        <button class="sl-capture-btn" id="sl-svg-btn" ${_withPane(0, lineArtOn) ? '' : 'disabled'}
                title="${_withPane(0, lineArtOn) ? 'Export the Line art view as a scalable vector SVG' : 'Show the lensed image with Line art on (Colors) to export a vector SVG'}">Save SVG (line art)</button>
        <button class="sl-capture-btn ${recState.svgBg ? 'active' : ''}" id="sl-svg-bg-btn" ${_withPane(0, lineArtOn) ? '' : 'disabled'}
                title="Include the palette background in the saved SVG (off = transparent background)">Background</button>
      </div>

      <div class="sl-hybrid-section" style="margin-top:8px">
        <button class="sl-hybrid-hdr" id="sl-prog-section-hdr">
          <span class="sl-hybrid-arrow">${_open(_progExpanded)?'▼':'▶'}</span>
          <span class="sl-panel-title" style="flex:1">Programmatic</span>
        </button>
        ${_open(_progExpanded) ? `<div class="sl-hybrid-body" style="display:block;padding:6px 2px 2px">
          ${zLine ? `<div class="sl-rec-prog-z" style="margin-bottom:4px">${zLine}</div>` : ''}
          <div class="sl-rec-prog-field">
            <span class="sl-rec-prog-key">Initial</span>
            <span class="sl-rec-prog-val" id="sl-prog-init-val">${initLabel}</span>
            <button class="sl-rec-mini-btn" id="sl-prog-set-init" title="Store current position as start">Set</button>
          </div>
          <div class="sl-rec-prog-field" style="margin-top:5px">
            <span class="sl-rec-prog-key">Final</span>
            <span class="sl-rec-prog-val">${finalLabel}</span>
            <button class="sl-rec-mini-btn" id="sl-prog-set-final" title="Store current position as end">Set</button>
          </div>
          <div class="sl-capture-row" style="margin-top:7px">
            <button class="sl-capture-btn" id="sl-prog-add"
                    ${!_staging.initialPos || !_staging.finalPos ? 'disabled' : ''}
                    title="Commit this object's path to the program list">Add to program ↓</button>
          </div>
          <div class="sl-prog-list" id="sl-prog-list">
            ${recState.progObjects.length === 0
              ? `<div class="sl-prog-empty">No objects added yet</div>`
              : recState.progObjects.map(e =>
                  `<div class="sl-prog-entry" data-id="${e.objId}">
                    <span class="sl-prog-entry-label">${e.label}</span>
                    <span class="sl-prog-entry-path">${e.initialPos ? `(${e.initialPos.cx.toFixed(2)},${e.initialPos.cy.toFixed(2)})` : 'current'} → (${e.finalPos.cx.toFixed(2)},${e.finalPos.cy.toFixed(2)})</span>
                    <button class="sl-rec-mini-btn sl-rec-mini-clear sl-prog-remove" data-id="${e.objId}">✕</button>
                  </div>`
                ).join('')
            }
          </div>
          <div class="sl-rec-prog-field" style="margin-top:8px">
            <span class="sl-rec-prog-key">Duration</span>
            <input type="number" id="sl-prog-duration" min="0.5" max="60" step="0.5" value="${recState.progDuration}"
                   class="sl-prog-dur-input">
            <span class="sl-muted-note">s</span>
            <label class="sl-prog-loop" title="Play the motion forward, then back in reverse, so the recording loops with no jump. Doubles the length."><input type="checkbox" id="sl-prog-loop" ${recState.progLoop?'checked':''}> Loop</label>
          </div>
          <div class="sl-capture-row" style="margin-top:8px">
            <button class="sl-capture-btn" id="sl-prog-record"
                    ${recState.progObjects.length === 0 ? 'disabled' : ''}>● Record program</button>
            ${recState.progObjects.length > 0
              ? `<button class="sl-rec-mini-btn sl-rec-mini-clear" id="sl-prog-clear-all" title="Clear program list">Clear all</button>`
              : ''}
          </div>
        </div>` : ''}
      </div>
    </div>`;
  el.innerHTML = recordingPanel;

  // ── Data (CSV) section: export the most recently computed overlays. ────────
  const _curves = state._lastCurves;
  const _psImgs = state._lastPsImages ?? [];
  el.insertAdjacentHTML('beforeend', `
    <div class="sl-panel" style="margin-top:10px">
      <div class="sl-panel-title-row">
        <span class="sl-panel-title">Data (CSV)</span>
        ${infoSection('sl-csv-info', `
          Exports the most recently computed overlays, with positions in arcseconds.<br><br>
          <b>Curves</b>: critical-curve and caustic segments, one row per segment, labelled <code>critical</code> or <code>caustic</code> and <code>tangential</code> or <code>radial</code>, at the source redshift they were computed for.<br><br>
          <b>Image positions</b>: the numerically solved point-source image positions.<br><br>
          Buttons enable once the corresponding overlay has been computed at least once (show critical curves, or add a point source).`)}
      </div>
      <div class="sl-capture-row" style="margin-top:6px">
        <button class="sl-capture-btn" id="sl-csv-curves" ${_curves && (_curves.crit.length || _curves.caus.length) ? '' : 'disabled'}>Curves</button>
        <button class="sl-capture-btn" id="sl-csv-images" ${_psImgs.length ? '' : 'disabled'}>Image positions</button>
      </div>
    </div>`);
  document.getElementById('sl-csv-curves')?.addEventListener('click', () => {
    const c = state._lastCurves; if (!c) return;
    const rows = ['curve,type,x0_arcsec,y0_arcsec,x1_arcsec,y1_arcsec'];
    const type = i => c.radial?.[i] ? 'radial' : 'tangential';
    c.crit.forEach(([[x0, y0], [x1, y1]], i) => rows.push(`critical,${type(i)},${x0},${y0},${x1},${y1}`));
    c.caus.forEach(([[x0, y0], [x1, y1]], i) => rows.push(`caustic,${type(i)},${x0},${y0},${x1},${y1}`));
    _downloadCSV(`caustica-curves-zs${c.zs.toFixed(2)}.csv`, rows);
  });
  document.getElementById('sl-csv-images')?.addEventListener('click', () => {
    const rows = ['source,x_arcsec,y_arcsec'];
    for (const im of (state._lastPsImages ?? [])) rows.push(`${im.src},${im.x},${im.y}`);
    _downloadCSV('caustica-image-positions.csv', rows);
  });

  document.getElementById('sl-prog-section-hdr')?.addEventListener('click', () => { _progExpanded = !_progExpanded; renderSidebar(); });
  document.getElementById('sl-snapshot-btn')?.addEventListener('click', captureSnapshot);
  document.getElementById('sl-svg-btn')?.addEventListener('click', exportLineArtSVG);
  document.getElementById('sl-svg-bg-btn')?.addEventListener('click', e => {
    recState.svgBg = !recState.svgBg;
    e.currentTarget.classList.toggle('active', recState.svgBg);
  });
  document.getElementById('sl-rec-btn')?.addEventListener('click', () => { recState.active ? stopRecording() : startRecording(); });
  document.getElementById('sl-rec-fps')?.addEventListener('change', e => { recState.fps = parseInt(e.target.value, 10); });
  document.getElementById('sl-rec-format')?.addEventListener('change', e => { recState.useGif = e.target.value === 'gif'; });
  document.getElementById('sl-prog-set-init')?.addEventListener('click', setProgInitialPosition);
  document.getElementById('sl-prog-set-final')?.addEventListener('click', setProgFinalPosition);
  document.getElementById('sl-prog-add')?.addEventListener('click', addToProgram);
  document.getElementById('sl-prog-clear-all')?.addEventListener('click', () => { recState.progObjects = []; renderSidebar(); });
  document.getElementById('sl-prog-duration')?.addEventListener('change', e => { recState.progDuration = parseFloat(e.target.value) || 3; });
  document.getElementById('sl-prog-loop')?.addEventListener('change', e => { recState.progLoop = e.target.checked; });
  document.getElementById('sl-prog-record')?.addEventListener('click', startProgrammaticRecording);
  document.getElementById('sl-prog-list')?.querySelectorAll('.sl-prog-remove').forEach(btn => {
    btn.addEventListener('click', () => removeFromProgram(btn.dataset.id));
  });
}

function fmtP(v) {
  const a = Math.abs(v);
  if (a === 0)    return '0';
  if (a < 0.005)  return v.toFixed(4);
  if (a < 0.05)   return v.toFixed(3);
  return v.toFixed(2);
}

// Decimals fmtP shows for v — the arrow-key nudge unit is one count of the
// readout's last digit. Bare '0' nudges at the coarse band so a zeroed slider
// doesn't need dozens of presses to show movement.
function _fmtPDecimals(v) {
  const a = Math.abs(v);
  if (a !== 0 && a < 0.005) return 4;
  if (a !== 0 && a < 0.05)  return 3;
  return 2;
}

// Read slider value, handling both linear and logarithmic sliders.
function readSliderValue(inp) {
  if (inp.dataset.logRange) {
    const [minV, maxV] = inp.dataset.logRange.split(',').map(Number);
    return minV * Math.pow(maxV / minV, parseFloat(inp.value) / 1000);
  }
  return parseFloat(inp.value);
}

function sliderRow(label, key, min, max, step, val) {
  return `<div class="sl-param-row">
    <span class="sl-param-label">${label}</span>
    <input type="range" data-param="${key}" min="${min}" max="${max}" step="any" data-drag-step="${step}" value="${val}">
    <span class="sl-param-val">${fmtP(val)}</span>
  </div>`;
}

// Logarithmic slider: slider position 0–1000 maps to [minV, maxV] on a log scale.
function sliderRowLog(label, key, minV, maxV, val) {
  const clamped = Math.max(minV, Math.min(maxV, val));
  const pos = Math.round(Math.log(clamped / minV) / Math.log(maxV / minV) * 1000);
  return `<div class="sl-param-row">
    <span class="sl-param-label">${label}</span>
    <input type="range" data-param="${key}" data-log-range="${minV},${maxV}" min="0" max="1000" step="1" value="${pos}">
    <span class="sl-param-val">${fmtP(clamped)}</span>
  </div>`;
}

// "Show shape" only applies to objects with a drawable outline (all lenses and
// the analytic source profiles, but not point sources or pasted images).
function supportsShowShape(obj) {
  if (obj.type === 'lens') return true;
  return obj.model !== 'pointsource' && obj.model !== 'pastedimage';
}

// Footer row at the bottom of the Object Controls: the Show-shape toggle on the
// left and, for single (non-hybrid) objects, an Attach button on the right that
// converts the object into a hybrid by adding a co-located partner of the other type.
function objFooter(obj, showAttach) {
  const hasShape = supportsShowShape(obj);
  if (!hasShape && !showAttach) return '';
  const toggle = hasShape
    ? `<label class="sl-shape-toggle"><input type="checkbox" id="sl-show-shape" ${obj.showShape ? 'checked' : ''}> Show shape</label>`
    : '';
  const attach = showAttach
    ? `<button class="sl-attach-btn" id="sl-attach-partner" title="${obj.type === 'lens'
        ? 'Add a co-located source, turning this into a hybrid object'
        : 'Add a co-located lens, turning this into a hybrid object'}">${obj.type === 'lens' ? 'Attach source' : 'Attach lens'}</button>`
    : '';
  return `<div class="sl-obj-footer">${toggle}${attach}</div>`;
}

// Convert a single object into a hybrid by giving it a co-located partner of the
// opposite type, sharing a hybridId (mirrors the H add-tool).
function attachPartner(obj, plane) {
  if (!obj || !plane || obj.hybridId) return;
  const hybridId = uid();
  obj.hybridId = hybridId;
  const partnerType  = obj.type === 'lens' ? 'source' : 'lens';
  const partnerModel = partnerType === 'lens' ? 'sie' : 'gaussian';
  const partner = Object.assign(makeObject(partnerType, partnerModel, obj.cx, obj.cy), { hybridId });
  plane.objects.push(partner);
  state.selectedObjId = obj.id;
  // Open the newly-added partner's section so its controls are immediately visible.
  _lastHybridId   = hybridId;
  _hybridExpanded = { lens: partnerType === 'lens', src: partnerType === 'source' };
  renderPlaneCard(); renderSidebar(); redraw();
}

function lensParamRows(obj, showAttach) {
  const p = obj.params;
  if (obj.model === 'deflection')
    return sliderRowLog('α (")', 'alpha', 0.005, 5.0, p.alpha ?? 0.1)
         + sliderRow('φ (rad)', 'phi', 0, Math.PI * 2, 0.05, p.phi ?? 0)
         + objFooter(obj, showAttach)
         + '<p style="font-size:11px;color:var(--muted);margin-top:4px;grid-column:1/-1">Uniform deflection of all rays. Models the monopole from a distant perturber. Object position has no effect.</p>';
  if (obj.model === 'convergence')
    return sliderRow('κ', 'kappa', -0.5, 0.5, 0.01, p.kappa ?? 0.05)
         + objFooter(obj, showAttach)
         + '<p style="font-size:11px;color:var(--muted);margin-top:4px;grid-column:1/-1">Deflection is κ·θ relative to the coordinate origin. Object position has no effect on lensing.</p>';
  if (obj.model === 'shear')
    return sliderRowLog('γ', 'gamma', 0.001, 0.5, p.gamma ?? 0.05)
         + sliderRow   ('φ (rad)', 'phi', 0, Math.PI, 0.05, p.phi ?? 0)
         + objFooter(obj, showAttach)
         + '<p style="font-size:11px;color:var(--muted);margin-top:4px;grid-column:1/-1">Deflection is always computed relative to the coordinate origin regardless of object position. Moving the marker only repositions the direction arrow.</p>';
  if (obj.model === 'pointmass')
    return sliderRowLog('Strength (")', 'b', 0.01, 100, p.b ?? 1)
         + objFooter(obj, showAttach)
         + thetaERow(obj);
  if (obj.model === 'sie')
    return sliderRowLog('b (")',   'b',   0.01, 100,   p.b   ?? 1)
         + sliderRow   ('q',       'q',   0.05, 1.0,   0.05, p.q   ?? 0.75)
         + sliderRow   ('φ (rad)', 'phi', 0,   Math.PI, 0.05, p.phi ?? 0)
         + objFooter(obj, showAttach)
         + thetaERow(obj);
  if (obj.model === 'nie')
    return sliderRowLog('b (")',    'b',   0.01, 100,   p.b   ?? 1)
         + sliderRow   ('q',        'q',   0.05, 1.0,   0.05, p.q   ?? 0.75)
         + sliderRow   ('φ (rad)',  'phi', 0,   Math.PI, 0.05, p.phi ?? 0)
         + sliderRowLog('r<sub>c</sub> (")', 'rc', 0.005, 20, p.rc ?? 0.2)
         + objFooter(obj, showAttach)
         + thetaERow(obj);
  if (obj.model === 'epl')
    return sliderRowLog('b (")',   'b',     0.01, 100,   p.b     ?? 1)
         + sliderRow   ('q',       'q',     0.05, 1.0,   0.05, p.q     ?? 0.75)
         + sliderRow   ('φ (rad)', 'phi',   0,   Math.PI, 0.05, p.phi   ?? 0)
         + sliderRow   ("γ'",      'gamma', 0.5, 3.0,     0.05, p.gamma ?? 2.0)
         + objFooter(obj, showAttach)
         + thetaERow(obj);
  return '';
}

function sourceParamRows(obj, showAttach) {
  const p = obj.params;
  if (obj.model === 'pointsource') {
    const isLight = document.documentElement.getAttribute('data-theme') !== 'dark';
    const displayColor = isLight ? invertHexColor(p.color ?? '#ffffff') : (p.color ?? '#ffffff');
    return sliderRowLog('Size (″)', 'sigma', 0.002, 2.0, p.sigma ?? 0.05)
         + sliderRow('A', 'amplitude', 0.1, 3.0, 0.1, p.amplitude ?? 1.0)
         + `<div class="sl-param-row">
              <span class="sl-param-label">Color</span>
              <input type="color" data-param-color="1" value="${displayColor}" class="sl-color-input">
            </div>`
         + objFooter(obj, showAttach)
         + '<p style="font-size:11px;color:var(--muted);margin-top:4px;grid-column:1/-1">Image positions are computed with a numerical refinement algorithm. Einstein rings do not appear for point sources: use a uniform disc source instead. Some highly demagnified images may not appear.</p>';
  }
  if (obj.model === 'point') {
    const isLight    = document.documentElement.getAttribute('data-theme') !== 'dark';
    const storedColor = p.color ?? '#ffffff';
    const displayColor = isLight ? invertHexColor(storedColor) : storedColor;
    return sliderRowLog('r (")', 'sigma', 0.002, 4.0, p.sigma ?? 0.08)
         + sliderRow   ('q',      'q',    0.05, 1.0, 0.05, p.q   ?? 1.0)
         + sliderRow   ('φ (rad)','phi',  0, Math.PI, 0.05, p.phi ?? 0)
         + `<div class="sl-param-row">
              <span class="sl-param-label">Color</span>
              <input type="color" data-param-color="1" value="${displayColor}" class="sl-color-input">
            </div>`
         + objFooter(obj, showAttach);
  }

  if (obj.model === 'pastedimage') {
    const hint = obj.pasteCanvas ? '' :
      '<p style="font-size:11px;color:var(--muted);font-style:italic;margin-top:6px;grid-column:1/-1">Load an image with the button above, or paste one with Ctrl+V while this object is selected</p>';
    const loadRow = `<div style="grid-column:1/-1"><button type="button" class="sl-capture-btn" data-load-image title="Choose an image file for this source">${obj.pasteCanvas ? 'Replace image…' : 'Load image…'}</button></div>`;
    const stretchRow = `<label class="sl-param-check" title="Run the picture through the View tab's brightness stretch along with the analytic sources. Off (the default) shows its supplied tones, since a photograph is already display-encoded and the stretch washes it out."><input type="checkbox" data-param-bool="stretch" ${p.stretch === true ? 'checked' : ''}> Apply brightness stretch</label>`;
    return loadRow
         + sliderRowLog('Scale', 'sigma', 0.05, 4.0, p.sigma ?? 1.0)
         + sliderRow('Brightness', 'amplitude', 0.1, 5.0, 0.1, p.amplitude ?? 1.0)
         + sliderRow('Contrast', 'contrast', 0.3, 2.5, 0.05, p.contrast ?? 1.0)
         + sliderRow('Saturation', 'saturation', 0, 2, 0.05, p.saturation ?? 1.0)
         + sliderRow('Edge blend', 'edgeBlend', 0, 1, 0.02, p.edgeBlend ?? 0)
         + stretchRow
         + objFooter(obj, showAttach)
         + hint;
  }
  // In light mode the canvas is CSS-inverted, so show the complement in the
  // picker (what actually appears on screen) and invert back on store.
  const isLight    = document.documentElement.getAttribute('data-theme') !== 'dark';
  const storedColor = p.color ?? '#ffffff';
  const displayColor = isLight ? invertHexColor(storedColor) : storedColor;
  return sliderRowLog('σ (")',  'sigma',     0.002, 4.0,      p.sigma     ?? 0.06)
       + sliderRow   ('q',      'q',         0.05,  1.0, 0.05, p.q         ?? 1.0)
       + sliderRow   ('φ (rad)','phi',        0, Math.PI, 0.05, p.phi       ?? 0)
       + sliderRow   ('A',      'amplitude',  0.1,  5.0, 0.1,  p.amplitude ?? 1.0)
       + `<div class="sl-param-row">
            <span class="sl-param-label">Color</span>
            <input type="color" data-param-color="1" value="${displayColor}"
                   class="sl-color-input" title="Source light color">
          </div>`
       + objFooter(obj, showAttach);
}

// ── Axis canvas ───────────────────────────────────────────────────────────────
function drawAxisCanvas() {
  if (!axisCanvas) return;
  const dpr = window.devicePixelRatio || 1;
  const r   = axisCanvas.getBoundingClientRect();
  // If the canvas is hidden (inside display:none timeline), don't resize or draw —
  // doing so would destroy the canvas dimensions and corrupt later renders.
  if (!r.width || !r.height) return;
  const W   = Math.round(r.width * dpr);
  const H   = Math.round(r.height * dpr);
  if (axisCanvas.width !== W || axisCanvas.height !== H) { axisCanvas.width = W; axisCanvas.height = H; }

  const ctx  = axisCanvas.getContext('2d');
  const dark = document.documentElement.getAttribute('data-theme') === 'dark';
  ctx.clearRect(0, 0, W, H);
  ctx.save(); ctx.scale(dpr, dpr);

  const Wl = W/dpr, Hl = H/dpr;
  const PAD = 12;
  const _mobAxis = window.innerWidth <= 640;
  const _textAlpha = _mobAxis ? 0.45 : 1.0;

  // ── Assign bump levels FIRST so the axis layout can be sized to the stack.
  // Close markers stack upward instead of overlapping; the dragged plane is pinned
  // one level above everything so it never flips under a neighbour mid-drag.
  const MIN_SEP = 26;   // min px between markers sharing a level
  const sorted = [...state.planes]
    .filter(p => p.id !== _draggingPlaneId)
    .sort((a, b) => a.z - b.z);
  const planeLevel = new Map();
  const levelMaxX  = [];
  for (const plane of sorted) {
    const x = axisZToX(plane.z, Wl);
    let lv = 0;
    while (true) {
      if (levelMaxX[lv] === undefined || x - levelMaxX[lv] >= MIN_SEP) {
        levelMaxX[lv] = x; planeLevel.set(plane.id, lv); break;
      }
      lv++;
    }
  }
  if (_draggingPlaneId) planeLevel.set(_draggingPlaneId, levelMaxX.length);
  _planeLevels = planeLevel;  // share with hit-testing
  const maxLv = planeLevel.size ? Math.max(0, ...planeLevel.values()) : 0;

  // ── Place the axis baseline + per-level bump so the whole stack fits the FIXED
  // canvas height at any width. Desktop keeps the classic centred axis and 28px bump.
  // On mobile the strip is short: shrink the bump when markers crowd (no clipping on
  // narrow widths) and vertically centre the stack (no big gap on wide widths). This
  // is what keeps the timeline looking identical across mobile widths.
  const BELOW = 30;   // px below the axis for tick + L/S labels (tight, so the caption sits close)
  const ABOVE = 20;   // just the diamond above the axis (z-numbers sit beside it on mobile)
  let BUMP_STEP = 36;
  let axisY;
  if (_mobAxis) {
    if (maxLv > 0) BUMP_STEP = Math.min(28, Math.max(6, (Hl - BELOW - ABOVE - 2) / maxLv));
    const upExtent = ABOVE + maxLv * BUMP_STEP;
    axisY = Math.round((Hl + upExtent - BELOW) / 2);
    axisY = Math.min(Math.max(axisY, upExtent + 1), Hl - BELOW - 1);
  } else {
    // Markers sit on the line, so put the baseline low and give bumped markers
    // real clearance; the step shrinks adaptively if the stack gets deep.
    axisY = Hl - 33;
    if (maxLv > 0) BUMP_STEP = Math.min(36, Math.max(8, (axisY - 16) / maxLv));
  }
  _axisBaselineY = axisY; _axisBumpStep = BUMP_STEP;  // share with nearestMarker hit-testing

  ctx.strokeStyle = dark ? '#30363d' : '#e5e7eb';
  ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.moveTo(PAD, axisY); ctx.lineTo(Wl-PAD, axisY); ctx.stroke();

  ctx.font = '10px system-ui, sans-serif'; ctx.textAlign = 'center';
  ctx.globalAlpha = _textAlpha;
  for (const z of [0, 0.5, 1, 1.5, 2, 2.5, 3, 4, 5].filter(z => z <= state.zMax)) {
    const x = axisZToX(z, Wl);
    ctx.strokeStyle = dark ? '#30363d' : '#e5e7eb'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, axisY-4); ctx.lineTo(x, axisY+4); ctx.stroke();
    ctx.fillStyle = dark ? '#8b949e' : '#6b7280';
    ctx.fillText(String(z), x, axisY + 15);
  }
  ctx.globalAlpha = 1;

  for (const plane of state.planes) {
    const x    = axisZToX(plane.z, Wl);
    const col  = typeColorHex(planeEffectiveType(plane));
    const sel  = plane.id === state.selectedPlaneId;
    const lv   = planeLevel.get(plane.id) || 0;
    const dy   = lv * BUMP_STEP;   // extra upward shift

    // Markers sit ON the axis line by default (lv 0) and bump upward only to
    // dodge overlapping neighbours. Bumped markers keep a dashed leader line
    // down to their true position on the axis.
    ctx.strokeStyle = col;
    ctx.lineWidth   = sel ? 2 : 1.5;
    if (lv > 0) {
      ctx.save();
      ctx.globalAlpha = 0.45;
      ctx.setLineDash([2, 3]);
      ctx.beginPath(); ctx.moveTo(x, axisY - 4); ctx.lineTo(x, axisY + 6 - dy); ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }

    // Short axis tick
    ctx.strokeStyle = col; ctx.lineWidth = sel ? 2 : 1.5;
    ctx.beginPath(); ctx.moveTo(x, axisY - 4); ctx.lineTo(x, axisY + 4); ctx.stroke();

    // Diamond (centred on the axis when not bumped)
    ctx.fillStyle = col;
    const dTop = axisY - 6 - dy, dMid = axisY - dy, dBot = axisY + 6 - dy;
    ctx.beginPath();
    ctx.moveTo(x, dTop); ctx.lineTo(x+5, dMid); ctx.lineTo(x, dBot); ctx.lineTo(x-5, dMid);
    ctx.closePath(); ctx.fill();

    // Selection: a ring around the diamond, matching the plane card's marker ring.
    if (sel) {
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x, dMid - 9.5); ctx.lineTo(x + 8, dMid); ctx.lineTo(x, dMid + 9.5); ctx.lineTo(x - 8, dMid);
      ctx.closePath(); ctx.stroke();
    }

    // z label: beside the diamond on mobile (saves vertical space), above on desktop.
    ctx.font = sel ? 'bold 9.5px system-ui, sans-serif' : '9.5px system-ui, sans-serif';
    if (_mobAxis) {
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.fillText(plane.z.toFixed(2), x + (sel ? 10 : 7), dMid);
    } else {
      // dMid - 13 clears the selection ring (which reaches dMid - 9.5).
      ctx.textAlign = 'center';
      ctx.fillText(plane.z.toFixed(2), x, dMid - 13);
    }
    ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';  // reset for the L/S tag

    // L/S tag below axis
    ctx.fillStyle = dark ? '#8b949e' : '#6b7280';
    ctx.font = '9px system-ui, sans-serif';
    const _eff = planeEffectiveType(plane);
    const _lbl = _eff === 'lens' ? 'L' : _eff === 'source' ? 'S' : _eff === 'hybrid' ? 'H' : '';
    if (_lbl) ctx.fillText(_lbl, x, axisY + 26);
  }

  // Desktop: centred hint at the bottom of the canvas. On mobile these labels live
  // in the HTML caption below the axis (.sl-timeline-caption), so nothing is drawn.
  if (!_mobAxis) {
    ctx.font        = '10.5px system-ui, sans-serif';
    ctx.fillStyle   = dark ? '#8b949e' : '#6b7280';
    ctx.textAlign    = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText('Click to add a lens or source plane', Wl / 2, Hl - 4);
  }

  ctx.restore();
}

// ── Critical curve helpers ─────────────────────────────────────────────────────

function effectiveCritZs() {
  if (state.critZs !== null) return state.critZs;
  const sources = state.planes.filter(p => { const t = planeEffectiveType(p); return t === 'source' || t === 'hybrid'; });
  return sources.length > 0 ? Math.max(...sources.map(p => p.z)) : 2.0;
}

// Compute critical curves for an arbitrary z_s (inserts a virtual source plane
// if no existing source plane sits at that redshift).
// { planes, dist, idx } for ray tracing to redshift zs: an existing source plane
// there if there is one, else a virtual (empty) plane inserted at zs.
function planesForZs(planes, dist, zs) {
  const sorted = [...planes].sort((a, b) => a.z - b.z);
  const idx = sorted.findIndex(p => { const t = planeEffectiveType(p); return (t === 'source' || t === 'hybrid') && Math.abs(p.z - zs) < 0.005; });
  if (idx >= 0) return { planes: sorted, dist, idx };
  const vp        = { id: -1, z: zs, objects: [] };
  const augmented = [...sorted, vp].sort((a, b) => a.z - b.z);
  return { planes: augmented, dist: precomputeDistances(augmented), idx: augmented.indexOf(vp) };
}

// Memoised over the last few calls: the overlay, the image-number map and the SVG
// export ask for the same curves, often every frame.
const _critMemo = new Map();
function computeCritCurvesForZs(planes, dist, zs, fovArcsec, gridN) {
  // Masks play no part in the lensing, so moving one must not invalidate the curves.
  const key = [JSON.stringify(planes.map(p => [p.z, p.objects.filter(o => o.type !== 'mask').map(o => [o.type, o.model, o.cx, o.cy, o.hidden, o.params])])),
               zs, fovArcsec, gridN, state.H0, state.Omega_m].join('|');
  if (_critMemo.has(key)) return _critMemo.get(key);
  const t = planesForZs(planes, dist, zs);
  const res = computeCriticalCurves(t.planes, t.dist, t.idx, fovArcsec, gridN);
  _critMemo.set(key, res);
  if (_critMemo.size > 4) _critMemo.delete(_critMemo.keys().next().value);   // oldest first
  return res;
}

// Critical curves and caustics for the current view. They are sampled over 1.3 × FOV,
// so rings near the edge are found in full, but never over less than the FOV buffer
// (Quality & performance): zoomed in on the caustics, their critical curves can lie
// well outside the view, and the buffer keeps them in range. The grid is the same
// size either way, so a larger buffer means a coarser grid when zoomed in.
function viewCritCurves() {
  const fov = Math.max(state.fov * 1.3, state.fovBuffer);
  return computeCritCurvesForZs(state.planes, state.dist, effectiveCritZs(), fov, state.critGridN);
}

// Stretch whiskers on an n×n grid of cell centres across the field. At each point
// the image of a small circular source is an ellipse whose major axis is the right
// singular vector of A = ∂β/∂θ with the smaller singular value. Returns
// [{ x, y, dx, dy, s }] with (dx, dy) that unit direction and s = 1 − σmin/σmax
// (0 = undistorted, → 1 at a critical curve).
function computeStretchField(planes, dist, zs, fov, n) {
  const t = planesForZs(planes, dist, zs);
  const cell = fov / n, h = fov * 0.002, out = [];
  const tr = (x, y) => traceRay(x, y, t.planes, t.dist, t.idx);
  for (let iy = 0; iy < n; iy++) for (let ix = 0; ix < n; ix++) {
    const x = -fov / 2 + (ix + 0.5) * cell, y = -fov / 2 + (iy + 0.5) * cell;
    const px = tr(x + h, y), mx = tr(x - h, y), py = tr(x, y + h), my = tr(x, y - h);
    const a11 = (px[0] - mx[0]) / (2*h), a12 = (py[0] - my[0]) / (2*h);
    const a21 = (px[1] - mx[1]) / (2*h), a22 = (py[1] - my[1]) / (2*h);
    // AᵀA = [[p, q], [q, r]]; its smaller eigenvalue is σmin², eigenvector the stretch axis.
    const p = a11*a11 + a21*a21, q = a11*a12 + a21*a22, r = a12*a12 + a22*a22;
    const m = (p + r) / 2, d = Math.sqrt(Math.max(((p - r) / 2) ** 2 + q*q, 0));
    const lmin = Math.max(m - d, 0), lmax = m + d;
    if (!(lmax > 0)) continue;
    let dx = q, dy = lmin - p;                       // (AᵀA − lmin·I) v = 0
    if (Math.hypot(dx, dy) < 1e-12) { dx = lmin - r; dy = q; }
    const len = Math.hypot(dx, dy);
    if (len < 1e-12) continue;                       // isotropic: no preferred axis
    out.push({ x, y, dx: dx / len, dy: dy / len, s: 1 - Math.sqrt(lmin / lmax) });
  }
  return out;
}

// Split curve segments by type. `radial` holds one flag per segment (from
// computeCriticalCurves); `show` is 'both' | 'tangential' | 'radial'.
function splitCurveTypes(segs, radial, show) {
  const tan = [], rad = [];
  segs.forEach((sg, i) => (radial[i] ? rad : tan).push(sg));
  return { tan: show === 'radial' ? [] : tan, rad: show === 'tangential' ? [] : rad };
}

// ── Overlay: critical curves, caustics, position markers, legend ──────────────

// CPU-side analytic lensing potential — mirrors GLSL lensPotential().
// posX, posY are absolute image-plane coordinates (arcsec).
function _lensPotentialJS(obj, posX, posY) {
  const EPS = 1e-12, SOFT = 0.001;
  const { model, params } = obj;
  const ux = posX - obj.cx, uy = posY - obj.cy;
  if (model === 'pointmass') {
    return (params.b ?? 1) ** 2 * Math.log(Math.max(Math.sqrt(ux*ux + uy*uy), SOFT));
  }
  if (model === 'sie' || model === 'nie') {
    const b = params.b ?? 1, q = Math.max(params.q ?? 0.8, 0.001);
    const p = params.phi ?? 0, cp = Math.cos(p), sp = Math.sin(p);
    const xr =  cp*ux + sp*uy, yr = -sp*ux + cp*uy;
    const sqf = Math.sqrt(Math.max(1 - q*q, EPS));
    const s = model === 'nie' ? Math.max(params.rc ?? 0.2, SOFT) : SOFT;
    const r = Math.sqrt(q*q*(xr*xr + s*s) + yr*yr);
    const A = b * q / sqf;
    const n = 1 + sqf*yr / (r + q*q*s), d = Math.max(1 - sqf*yr / (r + q*q*s), EPS);
    // Euler (homogeneous) part + core correction; the latter makes ∇ψ = α for a
    // finite core radius s (vanishes as s→0). Mirrors renderer.js lensPotential().
    return A * (xr * Math.atan2(sqf*xr, r + s) + yr * 0.5 * Math.log(n / d))
         - 0.5 * b * q * s * Math.log((r + s) * (r + s) + sqf * sqf * xr * xr);
  }
  if (model === 'epl') {
    // Exact EPL potential ψ = (u·α)/(2−t) (Euler's theorem: ψ is homogeneous of
    // degree 2−t and α = ∇ψ). Reduces to the SIE potential u·α at t=1 (γ=2).
    const t = (params.gamma ?? 2) - 1;
    const [ax, ay] = deflectEPL(ux, uy, params.b ?? 1, params.q ?? 0.75, params.phi ?? 0, params.gamma ?? 2);
    let denom = 2 - t;                                    // singular only at γ=3 (log potential)
    if (Math.abs(denom) < 1e-3) denom = denom < 0 ? -1e-3 : 1e-3;
    return (ux*ax + uy*ay) / denom;
  }
  if (model === 'shear') {
    const c2 = Math.cos(2*(params.phi ?? 0)), s2 = Math.sin(2*(params.phi ?? 0));
    return 0.5 * (params.gamma ?? 0.05) * ((posX*posX - posY*posY)*c2 + 2*posX*posY*s2);
  }
  if (model === 'convergence') return 0.5 * (params.kappa ?? 0.05) * (posX*posX + posY*posY);
  if (model === 'deflection') {
    return (params.alpha ?? 0.1) * (posX*Math.cos(params.phi ?? 0) + posY*Math.sin(params.phi ?? 0));
  }
  return 0;
}

// CPU-side effective lensing potential accumulated along the ray to srcIdx.
// Mirrors GLSL traceToPlaneWithPsi. Uses traceRay for intermediate positions.
function _computePsiEff(tx, ty, planes, dist, srcIdx) {
  const { D_obs, D_btwn, N } = dist;
  const Ds = D_obs[srcIdx];
  if (Ds < 1e-9) return 0;
  let psiEff = 0;
  for (let j = 0; j < srcIdx; j++) {
    if (!planes[j].objects.some(o => !o.hidden && o.type === 'lens')) continue;
    const Djs = D_btwn[j * N + srcIdx];
    if (Djs < 1e-9) continue;
    const wPsi = Djs / Ds;
    const [px, py] = traceRay(tx, ty, planes, dist, j);
    for (const obj of planes[j].objects) {
      if (obj.hidden || obj.type !== 'lens') continue;
      psiEff += wPsi * _lensPotentialJS(obj, px, py);
    }
  }
  return psiEff;
}

// Physically correct multiplane Fermat (arrival-time) surface φ(θ; β_s) at (tx, ty).
// Mirrors the GLSL fermatPotential() exactly — see that function for the full rationale.
// Comoving transverse coordinates η_j = χ_j·x_j; reduced node sequence over ONLY the
// lens planes (empty planes skipped → invariant to inserting/moving empty planes);
// source node pinned at β_s; normalised by K = χ_L·χ_s/(χ_s−χ_L).
function _computeFullFermat(tx, ty, planes, dist, srcIdx, betaX, betaY) {
  const { D_obs } = dist;
  const chi   = j => (1 + planes[j].z) * D_obs[j];
  const chi_s = chi(srcIdx);
  if (chi_s < 1e-9) return 0;

  const isLens = j => planes[j].objects.some(o => !o.hidden && o.type === 'lens');

  // Reduced comoving arrival-time surface: observer(χ=0,η=0) → lens planes → source(β_s).
  let prevChi = 0, prevEx = 0, prevEy = 0;
  let chi_L = -1, geoDelay = 0, psiEff = 0;
  for (let j = 0; j < srcIdx; j++) {
    if (!isLens(j)) continue;                       // skip empty planes
    const chi_j = chi(j);
    if (chi_j < 1e-9) continue;                     // lens at the observer: degenerate
    const [px, py] = traceRay(tx, ty, planes, dist, j); // x_j (x_0 = θ since no prior deflection)
    // A lens plane sharing the previous node's redshift (same χ) adds no new drift
    // segment, but its potential still contributes at that node — so accumulate it
    // regardless. Only advance the node (geometric term) for a genuinely new χ.
    if (chi_j - prevChi >= 1e-9) {
      if (chi_L < 0) chi_L = chi_j;
      const ex = chi_j * px, ey = chi_j * py;
      const dx = ex - prevEx, dy = ey - prevEy;
      geoDelay += 0.5 * (dx * dx + dy * dy) / (chi_j - prevChi);
      prevChi = chi_j; prevEx = ex; prevEy = ey;
    }
    for (const obj of planes[j].objects) {
      if (obj.hidden || obj.type !== 'lens') continue;
      psiEff += chi_j * _lensPotentialJS(obj, px, py);
    }
  }
  // Final drift to the source plane, pinned at β_s.
  const esx = chi_s * betaX, esy = chi_s * betaY;
  const dsx = esx - prevEx, dsy = esy - prevEy;
  if (chi_s - prevChi > 1e-9) geoDelay += 0.5 * (dsx * dsx + dsy * dsy) / (chi_s - prevChi);

  let phi = geoDelay - psiEff;
  if (chi_L > 0 && chi_s - chi_L > 1e-9) phi /= (chi_L * chi_s / (chi_s - chi_L));
  else                                   phi /= chi_s;
  return phi;
}

// Time-delay normalisation constant K (Mpc) that _computeFullFermat divides φ by:
// K = χ_L·χ_s/(χ_s − χ_L), with χ_L the first lens plane in front of the source and
// χ = (1+z)·D_ang the comoving distance. Feeding this same K into fermatDiffToDays turns
// a normalised Fermat difference back into a physical delay, because the K cancels:
//   Δt = (K/c)·(Δφ_raw/K) = Δφ_raw/c.
// So the choice of K is immaterial to the physical delay — it only rescales the surface
// for display — and this works unchanged for one OR many lens planes. For a single lens
// plane it equals the time-delay distance D_Δt = (1+z_L)D_L D_S/D_LS exactly, so the
// single-plane delays are byte-identical to the previous timeDelayDistance() path.
// MUST mirror _computeFullFermat's internal K selection exactly.
function _fermatDtDist(planes, dist, srcIdx) {
  const { D_obs } = dist;
  const chi   = j => (1 + planes[j].z) * D_obs[j];
  const chi_s = chi(srcIdx);
  if (chi_s < 1e-9) return 0;
  for (let j = 0; j < srcIdx; j++) {
    if (!planes[j].objects.some(o => !o.hidden && o.type === 'lens')) continue;
    const chi_L = chi(j);
    if (chi_L < 1e-9) continue;                 // lens at the observer: skip (as in _computeFullFermat)
    if (chi_s - chi_L > 1e-9) return chi_L * chi_s / (chi_s - chi_L);
    break;                                      // first lens coincides with source: fall through
  }
  return chi_s;                                 // no usable lens in front: matches the else-branch
}

// Find stationary points of the Fermat potential φ(θ; β_s) = ½|θ−β_s|² − ψ_eff(θ).
// These are the images of a source at β_s: ∇φ = β(θ) − β_s = 0.
// betaS defaults to [0,0] (source at origin).
// Returns array of { tx, ty, type, phiVal } where type 1=min, 2=saddle, 3=max.
function findStationaryPoints(planes, dist, srcIdx, fov, betaS = [0, 0], gridN = 56) {
  const step = fov / (gridN - 1);
  const half = fov / 2;
  const h = fov * 0.004;
  const [bsx, bsy] = betaS;

  const bxG = new Float32Array(gridN * gridN);
  const byG = new Float32Array(gridN * gridN);
  for (let iy = 0; iy < gridN; iy++) {
    for (let ix = 0; ix < gridN; ix++) {
      const [sx, sy] = traceRay(-half + ix*step, -half + iy*step, planes, dist, srcIdx);
      bxG[iy*gridN+ix] = sx;
      byG[iy*gridN+ix] = sy;
    }
  }

  // Collect cell centres where both (β_x − β_sx) and (β_y − β_sy) span zero
  const seeds = [];
  for (let iy = 0; iy < gridN-1; iy++) {
    for (let ix = 0; ix < gridN-1; ix++) {
      const b00x = bxG[iy*gridN+ix], b10x = bxG[iy*gridN+ix+1];
      const b01x = bxG[(iy+1)*gridN+ix], b11x = bxG[(iy+1)*gridN+ix+1];
      const b00y = byG[iy*gridN+ix], b10y = byG[iy*gridN+ix+1];
      const b01y = byG[(iy+1)*gridN+ix], b11y = byG[(iy+1)*gridN+ix+1];
      const xSpan = Math.min(b00x,b10x,b01x,b11x) < bsx && Math.max(b00x,b10x,b01x,b11x) > bsx;
      const ySpan = Math.min(b00y,b10y,b01y,b11y) < bsy && Math.max(b00y,b10y,b01y,b11y) > bsy;
      if (xSpan && ySpan) seeds.push([-half+(ix+0.5)*step, -half+(iy+0.5)*step]);
    }
  }

  const results = [];
  const maxStep = fov * 0.15;
  for (const [sx0, sy0] of seeds) {
    let tx = sx0, ty = sy0;
    let converged = false;
    for (let iter = 0; iter < 30; iter++) {
      const [bx, by] = traceRay(tx, ty, planes, dist, srcIdx);
      const fx = bx - bsx, fy = by - bsy;
      if (fx*fx + fy*fy < 1e-14) { converged = true; break; }
      const [bxhp, byhp] = traceRay(tx+h, ty,   planes, dist, srcIdx);
      const [bxhm, byhm] = traceRay(tx-h, ty,   planes, dist, srcIdx);
      const [bxvp, byvp] = traceRay(tx,   ty+h, planes, dist, srcIdx);
      const [bxvm, byvm] = traceRay(tx,   ty-h, planes, dist, srcIdx);
      const A11 = (bxhp - bxhm) / (2*h);
      const A12 = (bxvp - bxvm) / (2*h);
      const A21 = (byhp - byhm) / (2*h);
      const A22 = (byvp - byvm) / (2*h);
      const det = A11*A22 - A12*A21;
      if (Math.abs(det) < 1e-9) break;
      let dtx = (A22*fx - A12*fy) / det;
      let dty = (-A21*fx + A11*fy) / det;
      // Clamp step to prevent overshooting near critical curves (det → 0).
      const stepLen = Math.sqrt(dtx*dtx + dty*dty);
      if (stepLen > maxStep) { const s = maxStep / stepLen; dtx *= s; dty *= s; }
      tx -= dtx; ty -= dty;
      if (Math.abs(tx) > half*1.5 || Math.abs(ty) > half*1.5) break;
    }
    if (!converged) {
      const [bxf, byf] = traceRay(tx, ty, planes, dist, srcIdx);
      const fxf = bxf - bsx, fyf = byf - bsy;
      if (fxf*fxf + fyf*fyf < (h * 0.01)**2) converged = true;
    }
    if (!converged) continue;
    if (Math.abs(tx) > half || Math.abs(ty) > half) continue;
    if (results.some(r => (r.tx-tx)**2 + (r.ty-ty)**2 < (h*0.8)**2)) continue;

    // Classify by Jacobian at converged point
    const [bxhp, byhp] = traceRay(tx+h, ty, planes, dist, srcIdx);
    const [bxhm, byhm] = traceRay(tx-h, ty, planes, dist, srcIdx);
    const [bxvp, byvp] = traceRay(tx, ty+h, planes, dist, srcIdx);
    const [bxvm, byvm] = traceRay(tx, ty-h, planes, dist, srcIdx);
    const A11 = (bxhp - bxhm) / (2*h);
    const A12 = (bxvp - bxvm) / (2*h);
    const A21 = (byhp - byhm) / (2*h);
    const A22 = (byvp - byvm) / (2*h);
    const detJ  = A11*A22 - A12*A21;
    const kappa = 1 - 0.5*(A11 + A22);
    const type   = detJ < 0 ? 2 : (kappa > 1 ? 3 : 1);
    const dx = tx - bsx, dy = ty - bsy;
    const phiVal = _computeFullFermat(tx, ty, planes, dist, srcIdx, bsx, bsy);
    results.push({ tx, ty, type, phiVal });
  }
  return results;
}

// Rounded background-rectangle text label ("pill"), centred at (cx, cy). Shared by the
// ruler measurements and the point-source time-delay labels so they stay identical.
// Colours come from the annotation ink (see annotColors); caller positions and clamps
// the centre.
function _pillLabel(ctx, text, cx, cy, fsize) {
  const _A      = annotColors();
  const pillBg  = _A.pill;
  const textCol = _A.text;
  ctx.font = `${fsize}px system-ui, -apple-system, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const tw = ctx.measureText(text).width;
  const padX = 6, padY = 4, boxW = tw + padX * 2, boxH = fsize + padY * 2, rr = 4;
  const bx = cx - boxW / 2, by = cy - boxH / 2;
  ctx.fillStyle = pillBg;
  ctx.beginPath();
  ctx.moveTo(bx + rr, by);
  ctx.arcTo(bx + boxW, by,        bx + boxW, by + boxH, rr);
  ctx.arcTo(bx + boxW, by + boxH, bx,        by + boxH, rr);
  ctx.arcTo(bx,        by + boxH, bx,        by,        rr);
  ctx.arcTo(bx,        by,        bx + boxW, by,        rr);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = textCol;
  ctx.fillText(text, cx, cy + 0.5);
  return { boxW, boxH };
}

// Polyline (arcsec) tracing the edge of a uniform-disc source ellipse, used when
// no lens sits in front of the disc (image == source, no marching squares needed).
// σ is the semi-major-axis radius, minor axis σ·q, rotated by φ (matches the shader).
function discEllipsePoly(disc, M = 96) {
  const r  = disc.params.sigma ?? 0.08;
  const q  = Math.max(disc.params.q ?? 1, 0.05);
  const ph = disc.params.phi ?? 0;
  const cp = Math.cos(ph), sp = Math.sin(ph);
  const pts = [];
  for (let i = 0; i <= M; i++) {
    const t  = i / M * 2 * Math.PI;
    const xr = r * Math.cos(t), yr = r * q * Math.sin(t);
    pts.push([disc.cx + cp*xr - sp*yr, disc.cy + sp*xr + cp*yr]);
  }
  return pts;
}

// ── Line-art base layer ─────────────────────────────────────────────────────
// Line-art mode is a RESTYLE of the normal overlay, not a separate view: this
// function paints the opaque palette background (covering the skipped GL canvas)
// and the uniform-disc lensed-image outlines, then drawOverlay() draws the usual
// annotations (point-source dots, critical curves, markers, ruler, scale bar,
// legend) on top, recolored to the palette. So nothing that was visible before
// disappears when line art is switched on. The lensed-image outlines are computed
// with adaptive secant refinement + smoothing (see computeDiscImageOutlines).
function drawLineArtBase(W, H, dpr) {
  const pal = lineArtPalette();
  const Wl  = W / dpr, Hl = H / dpr;

  // Opaque background covers the (skipped) GL canvas underneath.
  overlayCtx.save();
  overlayCtx.setTransform(1, 0, 0, 1, 0, 0);
  overlayCtx.fillStyle = pal.bg;
  overlayCtx.fillRect(0, 0, W, H);
  overlayCtx.restore();

  if (!state.dist) return;

  overlayCtx.save();
  overlayCtx.scale(dpr, dpr);
  overlayCtx.lineJoin = 'round';
  overlayCtx.lineCap  = 'round';

  const toPixel = (ax, ay) => [(ax / state.fov + 0.5) * Wl, (-ay / state.fov + 0.5) * Hl];
  const strokeW = Math.max(1.1, Math.min(Wl, Hl) / 400);
  const planes  = state.planes;                    // kept sorted by z; matches state.dist
  // Base grid only needs to CAPTURE arcs; per-vertex secant refinement supplies the
  // smoothness, so a moderate cap keeps live dragging responsive. Follows critGridN.
  const laGridN     = Math.min(state.critGridN, 384);
  const samplingFov = state.fov * 1.3;             // sample wider so edge arcs aren't clipped
  const lensesInFront = (idx) => planes.slice(0, idx).some(p => p.objects.some(o => o.type === 'lens' && !o.hidden));

  // Uniform-disc lensed-image outlines, grouped per source plane (one trace each).
  const discPlanes = new Map();
  planes.forEach((plane, idx) => {
    for (const o of plane.objects)
      if (o.type === 'source' && o.model === 'point' && !o.hidden) {
        if (!discPlanes.has(idx)) discPlanes.set(idx, []);
        discPlanes.get(idx).push(o);
      }
  });
  for (const [idx, discs] of discPlanes) {
    const grid = lensesInFront(idx) ? traceSourceGrid(planes, state.dist, idx, samplingFov, laGridN) : null;
    for (const disc of discs) {
      let polys;
      if (grid) {
        const segs = computeDiscImageOutlines(planes, state.dist, idx,
          { cx: disc.cx, cy: disc.cy, sigma: disc.params.sigma, q: disc.params.q, phi: disc.params.phi },
          samplingFov, laGridN, grid);
        polys = chainSegments(segs);
      } else {
        polys = [discEllipsePoly(disc)];   // no foreground lens: image is the source ellipse
      }
      if (state.lineArtSmooth) polys = smoothPolylines(polys);
      overlayCtx.beginPath();
      for (const poly of polys) {
        if (!poly || poly.length < 2) continue;
        const [x0, y0] = toPixel(poly[0][0], poly[0][1]);
        overlayCtx.moveTo(x0, y0);
        for (let i = 1; i < poly.length; i++) { const [px, py] = toPixel(poly[i][0], poly[i][1]); overlayCtx.lineTo(px, py); }
      }
      if (state.lineArtFill) { overlayCtx.fillStyle = pal.imageFill; overlayCtx.globalAlpha = state.lineArtFillAlpha; overlayCtx.fill('evenodd'); overlayCtx.globalAlpha = 1; }
      overlayCtx.strokeStyle = pal.imageStroke; overlayCtx.lineWidth = strokeW; overlayCtx.stroke();
    }
  }

  overlayCtx.restore();
}

// One pane's overlay, on overlayCtx for state.vizMode; drawOverlay() runs it per pane.
function _drawOverlayPane() {
  const overlay = overlayCtx.canvas;
  const r   = overlay.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const W   = Math.max(1, Math.round(r.width  * dpr));
  const H   = Math.max(1, Math.round(r.height * dpr));
  if (overlay.width !== W || overlay.height !== H) { overlay.width = W; overlay.height = H; }
  overlayCtx.clearRect(0, 0, W, H);

  // Line-art mode: paint the opaque palette background + disc-image outlines as a
  // base layer, then fall through so the usual annotations draw on top (recolored to
  // the palette below via _pal). Switching to line art therefore hides nothing.
  const _pal = lineArtOn() ? lineArtPalette() : null;
  if (lineArtOn()) drawLineArtBase(W, H, dpr);

  const hasLens     = state.planes.some(p => p.objects.some(o => o.type === 'lens'));
  // The image-number map and the delensed image are drawn in the source plane, so
  // the overlay drops the image-plane features (critical curves, image dots and
  // their time delays, stretch whiskers). On the image-number map sources are hidden
  // too, and cannot be dragged (hitTestImage): the map is about where a source could
  // be, while the lenses that shape it stay visible and editable. The delensed view
  // keeps them, since a source marker sits at its own source-plane position and can
  // be laid over the reconstruction. Line art replaces the raster view, so it keeps
  // its usual overlay.
  const _srcPlaneView = isSourcePlaneView(state.vizMode);
  const _imgNumView   = state.vizMode === 8;
  // The hide-overlays master switch (View tab) suppresses annotations for a clean
  // plot; point-source image circles stay (they ARE the lensed light), and critical
  // curves / caustics stay too (they are structure, not a labelling annotation).
  const hideOv = state.hideOverlays;
  const showMk = state.showMarkers && !hideOv;
  const needCurve   = (state.showCritCurves || state.showCaustics) && state.dist && hasLens;
  const needEllipse      = !hideOv && state.showShapes && state.planes.some(pl => pl.objects.some(o => o.showShape));
  // Mask outlines are drawn in the lensed-image view, over the picture they cover.
  const needMaskOutline  = !hideOv && state.vizMode === 0 && !state.lineArt &&
                           state.obs.objects.some(o => !o.hidden);
  const needPointSources = state.planes.some(pl => pl.objects.some(o => o.type === 'source' && o.model === 'pointsource' && !o.hidden));
  const needFermatPts = !hideOv && state.fermatPoints && state.fermatPoints.length > 0;
  const needRuler = !hideOv && state.showRuler && ((state.rulers && state.rulers.length) || state.rulerDraft);
  const needScale = state.showScaleBar && !hideOv;
  const needStretch = state.showStretch && state.dist && hasLens && !_srcPlaneView;
  const needParityLegend = state.vizMode === 7 && state.showLegend && !hideOv;
  if (!needCurve && !showMk && !needEllipse && !needPointSources && !needFermatPts && !needRuler && !needScale
      && !needStretch && !needParityLegend && !_srcPlaneView && !needMaskOutline) return;

  const Wl = W/dpr, Hl = H/dpr;
  overlayCtx.save();
  overlayCtx.scale(dpr, dpr);

  function toPixel(ax, ay) {
    return [(ax / state.fov + 0.5) * Wl, (-ay / state.fov + 0.5) * Hl];
  }

  // ── Image number: one numbered, coloured cell per grid source position ───────
  // Drawn first so the caustics and source markers sit on top of it.
  if (_imgNumView && state.dist) drawImageNumberGrid(Wl, Hl);

  // Delensed view with nothing to delens: say where the input goes, since the
  // panel is otherwise just an empty field. Both mesh views need float targets.
  if ((state.vizMode === 9 || state.vizMode === 10) && !hideOv) {
    const msg = renderer && !renderer.delensSupported ? `This view needs WebGL2 float render targets`
              : state.vizMode === 9 && !state.obsCanvas ? 'Add an observation in the Observation panel' : '';
    if (msg) {
      overlayCtx.save();
      _pillLabel(overlayCtx, msg, Wl / 2, Hl / 2, window.innerWidth <= 640 ? 12 : 14);
      overlayCtx.restore();
    }
  }

  // ── Point source image circles ─────────────────────────────────────────────────────
  const _psAll = [];  // collected for the Data tab's CSV export
  // Relative time-delay annotations (days): any number of lens planes, source behind the
  // first lens, ≥2 images. Reference = first-arriving image (Fermat minimum); others +Δt.
  const _tdOn = state.showTimeDelays && !hideOv && timeDelaysAvailable();
  const _tdFirstLensZ = _tdOn ? firstLensPlaneZ() : null;
  // Parity view: mark each image + or − by the sign of det A at its position.
  const _parityDots = state.vizMode === 7 && !_pal;
  const _paritySeen = new Map();   // 'pos' | 'neg' → a dot colour, for the legend
  const _sortedPl = _parityDots ? [...state.planes].sort((a, b) => a.z - b.z) : null;
  for (const plane of state.planes) {
    for (const obj of plane.objects) {
      if (obj.type !== 'source' || obj.model !== 'pointsource' || obj.hidden) continue;
      // Unlensed, a point source is its one dot at its own position.
      const unlensedView = state.vizMode === 11;
      const imagePositions = unlensedView ? [[obj.cx, obj.cy]] : findPointSourceImages(obj, plane);
      if (!unlensedView) for (const [tx, ty] of imagePositions) _psAll.push({ src: obj.id, x: tx, y: ty });
      if (_srcPlaneView && !unlensedView) continue;   // image positions mean nothing on the source-plane map
      // In the parity view the dot must be big enough to carry its +/− sign.
      const r_px = Math.max((obj.params.sigma ?? 0.05) / state.fov * Wl, _parityDots ? 7 : 2.5);
      const dark = document.documentElement.getAttribute('data-theme') === 'dark';
      const storedColor = obj.params.color ?? '#ffffff';
      const col = dark ? storedColor : invertHexColor(storedColor);
      overlayCtx.fillStyle = _pal ? _pal.pointImage : col;
      overlayCtx.globalAlpha = _pal ? 1 : (obj.params.amplitude ?? 1.0);
      const tIdx = _parityDots ? _sortedPl.findIndex(p => p.id === plane.id) : -1;
      for (const [tx, ty] of imagePositions) {
        const [px, py] = toPixel(tx, ty);
        overlayCtx.beginPath();
        overlayCtx.arc(px, py, r_px, 0, Math.PI * 2);
        overlayCtx.fill();
        if (_parityDots) {
          const sign = imageParity(tx, ty, _sortedPl, state.dist, tIdx);
          const k = sign > 0 ? 'pos' : 'neg';
          if (!_paritySeen.has(k)) _paritySeen.set(k, col);
          overlayCtx.globalAlpha = 1;
          drawParitySign(overlayCtx, px, py, r_px, sign, col);
          overlayCtx.globalAlpha = obj.params.amplitude ?? 1.0;
        }
      }
      overlayCtx.globalAlpha = 1;

      // Time-delay labels beside each image of this source.
      if (_tdOn && _tdFirstLensZ != null && plane.z > _tdFirstLensZ && imagePositions.length >= 2) {
        const srcIdx = state.planes.indexOf(plane);
        const dtDist = _fermatDtDist(state.planes, state.dist, srcIdx);
        const phis = imagePositions.map(([tx, ty]) =>
          _computeFullFermat(tx, ty, state.planes, state.dist, srcIdx, obj.cx, obj.cy));
        let refI = 0;
        for (let i = 1; i < phis.length; i++) if (phis[i] < phis[refI]) refI = i;
        const fsize = (window.innerWidth <= 640) ? 12 : 14;
        overlayCtx.save();
        overlayCtx.font = `${fsize}px system-ui, -apple-system, sans-serif`;
        imagePositions.forEach(([tx, ty], i) => {
          const [px, py] = toPixel(tx, ty);
          const days = fermatDiffToDays(dtDist, phis[i] - phis[refI]);
          const label = (i === refI) ? '0 d (ref)'
                      : `+${days >= 10 ? days.toFixed(0) : days.toFixed(1)} d`;
          // Pill just to the right of the image circle, clamped on-screen (same style as ruler).
          const tw = overlayCtx.measureText(label).width;
          const boxW = tw + 12, boxH = fsize + 8;
          let cx = px + r_px + 4 + boxW / 2, cy = py;
          cx = Math.min(Wl - boxW / 2 - 2, Math.max(boxW / 2 + 2, cx));
          cy = Math.min(Hl - boxH / 2 - 2, Math.max(boxH / 2 + 2, cy));
          _pillLabel(overlayCtx, label, cx, cy, fsize);
        });
        overlayCtx.restore();
      }
    }
  }
  state._lastPsImages = _psAll;

  // ── 0. Shape ellipses / shear arrow (drawn first, behind markers) ────────────
  if (needEllipse) {
    overlayCtx.lineWidth   = 1.5;
    overlayCtx.globalAlpha = 0.6;
    overlayCtx.setLineDash([5, 4]);
    for (const plane of state.planes) {
      for (const obj of plane.objects) {
        if (!obj.showShape || obj.hidden || obj.type === 'mask') continue;
        if (_imgNumView && obj.type === 'source' && !obj.hybridId) continue;
        // Follow the marker color (palette-driven in line art, hybrid-aware).
        const col = _pal ? _pal[obj.hybridId ? 'hybrid' : obj.type] : typeColorHex(obj.type);
        const p = obj.params;

        // Constant deflection: single-headed arrow showing direction and amplitude.
        if (obj.model === 'deflection') {
          const alpha = p.alpha ?? 0.1, phi = p.phi ?? 0;
          const [ox, oy] = toPixel(obj.cx, obj.cy);
          const len = Math.min(Wl, Hl) * Math.min(alpha / state.fov, 0.45);
          const cdx = Math.cos(phi) * len, cdy = -Math.sin(phi) * len;
          const hl = 10, ha = Math.PI / 6;
          const [ex, ey] = [ox + cdx, oy + cdy];
          const ang = Math.atan2(cdy, cdx);
          overlayCtx.strokeStyle = col;
          overlayCtx.setLineDash([]);
          overlayCtx.beginPath();
          overlayCtx.moveTo(ox, oy);
          overlayCtx.lineTo(ex, ey);
          overlayCtx.stroke();
          overlayCtx.beginPath();
          overlayCtx.moveTo(ex, ey);
          overlayCtx.lineTo(ex - hl * Math.cos(ang - ha), ey - hl * Math.sin(ang - ha));
          overlayCtx.moveTo(ex, ey);
          overlayCtx.lineTo(ex - hl * Math.cos(ang + ha), ey - hl * Math.sin(ang + ha));
          overlayCtx.stroke();
          overlayCtx.setLineDash([5, 4]);
          continue;
        }

        // External convergence: 4 radial arrows showing isotropic deflection.
        if (obj.model === 'convergence') {
          const kappa = p.kappa ?? 0.05;
          const [ox, oy] = toPixel(obj.cx, obj.cy);
          const len = Math.min(Wl, Hl) * Math.min(Math.abs(kappa), 0.5) * 1.2;
          const hl = 8, ha = Math.PI / 6;
          const sign = kappa >= 0 ? 1 : -1; // outward for κ>0, inward for κ<0
          overlayCtx.strokeStyle = col;
          overlayCtx.setLineDash([]);
          for (let a = 0; a < Math.PI * 2; a += Math.PI / 2) {
            const cdx = Math.cos(a) * len, cdy = -Math.sin(a) * len;
            const [ex, ey] = [ox + sign * cdx, oy + sign * cdy];
            overlayCtx.beginPath();
            overlayCtx.moveTo(ox, oy);
            overlayCtx.lineTo(ex, ey);
            overlayCtx.stroke();
            const ang = Math.atan2(sign * cdy, sign * cdx);
            overlayCtx.beginPath();
            overlayCtx.moveTo(ex, ey);
            overlayCtx.lineTo(ex - hl * Math.cos(ang - ha), ey - hl * Math.sin(ang - ha));
            overlayCtx.moveTo(ex, ey);
            overlayCtx.lineTo(ex - hl * Math.cos(ang + ha), ey - hl * Math.sin(ang + ha));
            overlayCtx.stroke();
          }
          overlayCtx.setLineDash([5, 4]);
          continue;
        }

        // External shear: double-headed arrow at the origin showing φ direction.
        if (obj.model === 'shear') {
          const phi = p.phi ?? 0;
          const [ox, oy] = toPixel(obj.cx, obj.cy);
          const len = Math.min(Wl, Hl) * Math.min(p.gamma ?? 0.05, 0.5) * 1.2;
          const cdx = Math.cos(phi) * len, cdy = -Math.sin(phi) * len; // canvas y flipped
          const hl = 10, ha = Math.PI / 6;
          overlayCtx.strokeStyle = col;
          overlayCtx.setLineDash([]);
          // Shaft
          overlayCtx.beginPath();
          overlayCtx.moveTo(ox - cdx, oy - cdy);
          overlayCtx.lineTo(ox + cdx, oy + cdy);
          overlayCtx.stroke();
          // Arrowheads at both ends
          for (const [ex, ey, a] of [
            [ox + cdx, oy + cdy, Math.atan2(cdy, cdx)],
            [ox - cdx, oy - cdy, Math.atan2(-cdy, -cdx)],
          ]) {
            overlayCtx.beginPath();
            overlayCtx.moveTo(ex, ey);
            overlayCtx.lineTo(ex - hl * Math.cos(a - ha), ey - hl * Math.sin(a - ha));
            overlayCtx.moveTo(ex, ey);
            overlayCtx.lineTo(ex - hl * Math.cos(a + ha), ey - hl * Math.sin(a + ha));
            overlayCtx.stroke();
          }
          overlayCtx.setLineDash([5, 4]);
          continue;
        }

        const [px, py] = toPixel(obj.cx, obj.cy);
        let a_arc = 0, q = 1, phi = 0;
        if (obj.type === 'lens') {
          if      (obj.model === 'sie')       { a_arc = p.b ?? 1;      q = p.q ?? 0.75; phi = p.phi ?? 0; }
          else if (obj.model === 'nie')       { a_arc = p.b ?? 1;      q = p.q ?? 0.75; phi = p.phi ?? 0; }
          else if (obj.model === 'epl')       { a_arc = p.b ?? 1;      q = p.q ?? 0.75; phi = p.phi ?? 0; }
          else if (obj.model === 'pointmass') { a_arc = p.b ?? 1; }
        } else if (obj.model === 'point') {
          a_arc = p.sigma ?? 0.08; q = p.q ?? 1; phi = p.phi ?? 0;  // hard edge: draw at exact radius
        } else if (obj.model !== 'pastedimage' && obj.model !== 'pointsource') {
          a_arc = 2 * (p.sigma ?? 0.1); q = p.q ?? 1; phi = p.phi ?? 0;
        }
        if (a_arc <= 0) continue;
        const a_px = Math.max(a_arc / state.fov * Wl, 10);
        const b_px = Math.max(a_px * Math.max(q, 0.01), 3);
        overlayCtx.strokeStyle = col;
        overlayCtx.beginPath();
        overlayCtx.ellipse(px, py, a_px, b_px, -phi, 0, Math.PI * 2);
        overlayCtx.stroke();
      }
    }
    overlayCtx.setLineDash([]);
    overlayCtx.globalAlpha = 1;
  }

  // ── 0b. Mask outlines: the patch of the picture each mask removes ───────────
  // Solid with a light fill, unlike the dashed show-shape outlines, since the
  // outline is the mask itself rather than a guide to an object's profile.
  if (needMaskOutline) {
    overlayCtx.save();
    const mcol = typeColorHex('mask');
    for (const plane of [state.obs]) {
      for (const obj of plane.objects) {
        if (obj.hidden) continue;
        const p = obj.params;
        const [px, py] = toPixel(obj.cx, obj.cy);
        const a_px = Math.max((p.r ?? 0.3) / state.fov * Wl, 2);
        const b_px = Math.max(a_px * Math.max(p.q ?? 1, 0.01), 1);
        overlayCtx.beginPath();
        overlayCtx.ellipse(px, py, a_px, b_px, -(p.phi ?? 0), 0, Math.PI * 2);
        overlayCtx.globalAlpha = 0.38;
        overlayCtx.fillStyle   = mcol;
        overlayCtx.fill();
        overlayCtx.globalAlpha = 1;
        overlayCtx.strokeStyle = mcol;
        overlayCtx.lineWidth   = 1.5;
        overlayCtx.stroke();
      }
    }
    overlayCtx.restore();
  }

  // ── 1. Position markers: same style as the plane-view canvases ─────────────
  if (showMk) {
    const RAD = window.innerWidth <= 640 ? 10 : 6;
    const drawnHybrids = new Set();
    for (const plane of sceneLayers()) {
      for (const obj of plane.objects) {
        if (obj.hybridId) {
          if (drawnHybrids.has(obj.hybridId)) continue;
          drawnHybrids.add(obj.hybridId);
        }
        if (_imgNumView && obj.type === 'source' && !obj.hybridId) continue;
        if (obj.type === 'mask' && !masksShown()) continue;
        const markerType = obj.hybridId ? 'hybrid' : obj.type;
        // A hidden object (a hybrid only with both halves hidden) is greyed, as in
        // the plane viewers, but still drawn so it can be selected and shown again.
        const isHidden = obj.hidden && (!obj.hybridId || plane.objects.every(o => o.hybridId !== obj.hybridId || o.hidden));
        const col = isHidden ? _hiddenMarkerCol() : _pal ? _pal[markerType] : typeColorHex(markerType);
        const [px, py] = toPixel(obj.cx, obj.cy);
        const sel = isObjSelected(plane, obj);
        overlayCtx.fillStyle   = col;
        overlayCtx.globalAlpha = isHidden ? HIDDEN_MARKER.alpha : sel ? 1 : 0.7;
        drawShapeMarker(overlayCtx, markerType, px, py, RAD);
        overlayCtx.fill();
        overlayCtx.globalAlpha = 1;
        if (sel) {
          overlayCtx.strokeStyle = col;
          overlayCtx.lineWidth   = 1.5;
          drawShapeMarker(overlayCtx, markerType, px, py, RAD + 3.5);
          overlayCtx.stroke();
        }
      }
    }
  }

  // ── 2. Critical curves / caustics ────────────────────────────────────────────
  let critSegs = [], causSegs = [];
  const _curveTypesDrawn = new Set();   // 'critT' | 'critR' | 'causT' | 'causR', for the legend
  if (needCurve) {
    // Sampled wider than the view (viewCritCurves); the display filter below still
    // clips what is actually drawn to the visible image area.
    const res = viewCritCurves();
    critSegs = res.critSegments;
    causSegs = res.causticSegments;
    state._lastCurves = { zs: effectiveCritZs(), crit: critSegs, caus: causSegs, radial: res.critRadial };

    overlayCtx.lineWidth = _pal ? Math.max(1.3, Math.min(Wl, Hl) / 450) : 1.3;
    if (_pal) { overlayCtx.lineJoin = 'round'; overlayCtx.lineCap = 'round'; }
    function drawSegs(segs, color) {
      overlayCtx.strokeStyle = color;
      for (const [[x0,y0],[x1,y1]] of segs) {
        overlayCtx.beginPath();
        const [px0,py0] = toPixel(x0, y0), [px1,py1] = toPixel(x1, y1);
        overlayCtx.moveTo(px0, py0); overlayCtx.lineTo(px1, py1);
        overlayCtx.stroke();
      }
    }
    // Radial curves: dotted. Chained into polylines first so the dot spacing runs
    // continuously along the curve instead of restarting on every tiny segment.
    function drawDotted(segs, color) {
      const lw = overlayCtx.lineWidth;
      overlayCtx.save();
      overlayCtx.strokeStyle = color;
      overlayCtx.lineWidth   = lw * 1.6;
      overlayCtx.lineCap     = 'round';
      overlayCtx.setLineDash([0.01, lw * 3.2]);
      for (const poly of chainSegments(segs)) {
        overlayCtx.beginPath();
        poly.forEach(([x, y], i) => { const [px, py] = toPixel(x, y); i ? overlayCtx.lineTo(px, py) : overlayCtx.moveTo(px, py); });
        overlayCtx.stroke();
      }
      overlayCtx.restore();
    }

    const _h = state.fov / 2;
    const MIN_CRIT_SEGS = 50;

    // Realness check uses the TOTAL segment count (before the display clip) so a
    // genuine ring near the edge: which has many segments in the wider sample but
    // few within the visible area: is not incorrectly suppressed.
    const isRealCurve = critSegs.length >= MIN_CRIT_SEGS;

    // Clip to the visible image area for display.
    // (The type flags are filtered alongside so they stay aligned with the segments.)
    const critKeep = critSegs.map(([[x0,y0],[x1,y1]]) =>
      (Math.abs(x0) <= _h && Math.abs(y0) <= _h) ||
      (Math.abs(x1) <= _h && Math.abs(y1) <= _h));
    const causKeep = causSegs.map(([[x0,y0],[x1,y1]]) =>
      Math.abs(x0) < _h*2.5 && Math.abs(y0) < _h*2.5 &&
      Math.abs(x1) < _h*2.5 && Math.abs(y1) < _h*2.5);
    const critFiltered = critSegs.filter((_, i) => critKeep[i]);
    const causFiltered = causSegs.filter((_, i) => causKeep[i]);

    if (isRealCurve) {
      const critCol = _pal ? _pal.critical : CRIT_COLOR, causCol = _pal ? _pal.caustic : CAUS_COLOR;
      const draw = (segs, radial, col, which) => {
        if (!state.curveTypes) { drawSegs(segs, col); return; }
        const t = splitCurveTypes(segs, radial, state.curveTypeShow);
        drawSegs(t.tan, col); drawDotted(t.rad, col);
        if (t.tan.length) _curveTypesDrawn.add(which + 'T');
        if (t.rad.length) _curveTypesDrawn.add(which + 'R');
      };
      if (state.showCritCurves && !_srcPlaneView) draw(critFiltered, res.critRadial.filter((_, i) => critKeep[i]), critCol, 'crit');
      if (state.showCaustics)   draw(causFiltered, res.causticRadial.filter((_, i) => causKeep[i]), causCol, 'caus');
    }
  }

  // ── 2b. Stretch whiskers ──────────────────────────────────────────────────────
  if (needStretch) {
    const n = Math.max(12, Math.min(32, Math.round(Math.min(Wl, Hl) / 28)));
    const cellPx = Math.min(Wl, Hl) / n;
    overlayCtx.save();
    overlayCtx.strokeStyle = annotColors().label;
    overlayCtx.globalAlpha = 0.75;
    overlayCtx.lineWidth   = 1.3;
    overlayCtx.lineCap     = 'round';
    overlayCtx.beginPath();
    for (const w of computeStretchField(state.planes, state.dist, effectiveCritZs(), state.fov, n)) {
      const half = 0.45 * cellPx * w.s;
      if (half < 0.4) continue;
      const [cx, cy] = toPixel(w.x, w.y);
      overlayCtx.moveTo(cx - w.dx * half, cy + w.dy * half);   // screen y points down
      overlayCtx.lineTo(cx + w.dx * half, cy - w.dy * half);
    }
    overlayCtx.stroke();
    overlayCtx.restore();
  }

  // ── 3. Legend (top-left) ─────────────────────────────────────────────────────
  const legendItems = [];
  const _critCol = _pal ? _pal.critical : CRIT_COLOR, _causCol = _pal ? _pal.caustic : CAUS_COLOR;
  if (state.curveTypes) {
    // One entry per type actually drawn (a point mass, for one, has no radial curve).
    const typed = [
      ['critT', _critCol, 'Tangential critical',  'isLine'],
      ['critR', _critCol, 'Radial critical',      'isDotted'],
      ['causT', _causCol, 'Tangential caustic',   'isLine'],
      ['causR', _causCol, 'Radial caustic',       'isDotted'],
    ];
    for (const [k, color, label, kind] of typed)
      if (_curveTypesDrawn.has(k)) legendItems.push({ color, label, [kind]: true });
  } else {
    if (state.showCritCurves && hasLens && !_srcPlaneView) legendItems.push({ color: _critCol, label: 'Critical curves', isLine: true });
    if (state.showCaustics   && hasLens) legendItems.push({ color: _causCol, label: 'Caustics',        isLine: true });
  }
  if (state.vizMode === 7) {
    for (const [t, label] of [[1, 'Type I (minimum)'], [2, 'Type II (saddle)'], [3, 'Type III (maximum)']])
      legendItems.push({ color: parityColor(t), label, isSwatch: true });
    if (_paritySeen.has('pos')) legendItems.push({ color: _paritySeen.get('pos'), label: 'Positive-parity image', isParity: +1 });
    if (_paritySeen.has('neg')) legendItems.push({ color: _paritySeen.get('neg'), label: 'Negative-parity image', isParity: -1 });
  }
  if (showMk) {
    const hasLensObj   = state.planes.some(p => p.objects.some(o => o.type === 'lens'   && !o.hybridId));
    const hasSrcObj    = !_imgNumView && state.planes.some(p => p.objects.some(o => o.type === 'source' && !o.hybridId));
    const hasHybridObj = state.planes.some(p => p.objects.some(o => o.hybridId));
    if (hasLensObj)   legendItems.push({ color: _pal ? _pal.lens   : typeColorHex('lens'),   label: 'Lens',   isDot: true, markerType: 'lens'   });
    if (hasSrcObj)    legendItems.push({ color: _pal ? _pal.source : typeColorHex('source'), label: 'Source', isDot: true, markerType: 'source' });
    if (hasHybridObj) legendItems.push({ color: _pal ? _pal.hybrid : typeColorHex('hybrid'), label: 'Hybrid', isDot: true, markerType: 'hybrid' });
    if (masksShown() && state.obs.objects.length)
      legendItems.push({ color: typeColorHex('mask'), label: 'Mask', isDot: true, markerType: 'mask' });
  }
  // Dashed-ellipse "show shape" outlines get a legend entry so the dotted line reads.
  // Only the ellipse-drawing models qualify; the external-field models (shear /
  // convergence / deflection) draw solid arrows, not a dotted shape.
  const _ELLIPSE_LENS = new Set(['sie', 'nie', 'epl', 'pointmass']);
  const _ELLIPSE_SRC  = new Set(['gaussian', 'exponential', 'point']);
  const _anyShape = (type, models) => state.showShapes && state.planes.some(p => p.objects.some(o =>
    o.showShape && !o.hidden && o.type === type && models.has(o.model)));
  if (_anyShape('lens',   _ELLIPSE_LENS)) legendItems.push({ color: typeColorHex('lens'),   label: 'Lens shape',   isDash: true });
  if (!_imgNumView && _anyShape('source', _ELLIPSE_SRC)) legendItems.push({ color: typeColorHex('source'), label: 'Source shape', isDash: true });

  if (state.showLegend && !hideOv && legendItems.length > 0) {
    const _mob  = window.innerWidth <= 640;
    const lx = 8, ly = 8;
    const lineH = _mob ? 20 : 28, padV = _mob ? 7 : 11, padH = _mob ? 10 : 14;
    const boxH  = legendItems.length * lineH + 2 * padV;
    const _A    = annotColors();

    overlayCtx.font         = `${_mob ? 12 : 18}px system-ui, -apple-system, sans-serif`;
    overlayCtx.textBaseline = 'middle';
    overlayCtx.textAlign    = 'left';

    if (state.legendBg) {
      // Sized to the widest label; the shade opposes the ink so text stays legible.
      const textOff = _mob ? 22 : 33;
      const boxW = 2 * padH + textOff + Math.max(...legendItems.map(it => overlayCtx.measureText(it.label).width));
      overlayCtx.save();
      overlayCtx.fillStyle = _A.light ? 'rgba(13,17,23,0.72)' : 'rgba(255,255,255,0.78)';
      overlayCtx.beginPath();
      if (overlayCtx.roundRect) overlayCtx.roundRect(lx, ly, boxW, boxH, 6);
      else                      overlayCtx.rect(lx, ly, boxW, boxH);
      overlayCtx.fill();
      overlayCtx.restore();
    }

    legendItems.forEach((item, i) => {
      const iy = ly + padV + i * lineH + lineH / 2;
      const ix = lx + padH;
      const iconW = _mob ? 16 : 25, dotR = _mob ? 5 : 7, textOff = _mob ? 22 : 33;
      if (item.isLine) {
        overlayCtx.strokeStyle = item.color; overlayCtx.lineWidth = _mob ? 2.5 : 3.5;
        overlayCtx.beginPath(); overlayCtx.moveTo(ix, iy); overlayCtx.lineTo(ix + iconW, iy); overlayCtx.stroke();
      } else if (item.isDash) {
        overlayCtx.strokeStyle = item.color; overlayCtx.lineWidth = _mob ? 1.5 : 2;
        overlayCtx.setLineDash(_mob ? [4, 3] : [6, 4]);
        overlayCtx.beginPath(); overlayCtx.moveTo(ix, iy); overlayCtx.lineTo(ix + iconW, iy); overlayCtx.stroke();
        overlayCtx.setLineDash([]);
      } else if (item.isDotted) {
        overlayCtx.save();
        overlayCtx.strokeStyle = item.color; overlayCtx.lineWidth = _mob ? 2.5 : 3.5;
        overlayCtx.lineCap = 'round';
        overlayCtx.setLineDash([0.01, _mob ? 5 : 7]);
        overlayCtx.beginPath(); overlayCtx.moveTo(ix + 1, iy); overlayCtx.lineTo(ix + iconW, iy); overlayCtx.stroke();
        overlayCtx.restore();
      } else if (item.isParity) {
        const r = dotR + 1;
        overlayCtx.fillStyle = item.color;
        overlayCtx.beginPath(); overlayCtx.arc(ix + iconW / 2, iy, r, 0, Math.PI * 2); overlayCtx.fill();
        drawParitySign(overlayCtx, ix + iconW / 2, iy, r, item.isParity, item.color);
      } else if (item.isSwatch) {
        const sz = _mob ? 11 : 15;
        overlayCtx.fillStyle = item.color;
        overlayCtx.fillRect(ix + (iconW - sz) / 2, iy - sz / 2, sz, sz);
        overlayCtx.strokeStyle = 'rgba(128,128,128,0.6)'; overlayCtx.lineWidth = 1;
        overlayCtx.strokeRect(ix + (iconW - sz) / 2, iy - sz / 2, sz, sz);
      } else if (item.isDot) {
        overlayCtx.fillStyle = item.color;
        drawShapeMarker(overlayCtx, item.markerType, ix + iconW / 2, iy, dotR);
        overlayCtx.fill();
      }
      overlayCtx.fillStyle = _A.label;
      overlayCtx.fillText(item.label, ix + textOff, iy);
    });
  }

  // ── 4. Fermat potential stationary point markers + legend ─────────────────────
  // Type 1 = minimum (circle), Type 2 = saddle (diamond), Type 3 = maximum (triangle)
  if (state.vizMode === 6 && !hideOv) {
    const A = annotColors();
    const typeColor = t => t === 2 ? '#FF6B35' : (t === 3 ? '#CC44FF' : (A.light ? '#FFE600' : '#1144DD'));
    const typeLabel = t => t === 2 ? 'II' : (t === 3 ? 'III' : 'I');

    // ── secondary legend (bottom-right) ──────────────────────────────────────
    const legendTypes = [
      { type: 1, word: 'Type I'   },
      { type: 2, word: 'Type II'  },
      { type: 3, word: 'Type III' },
    ].filter(e => state.fermatPoints?.some(p => p.type === e.type));

    if (legendTypes.length > 0) {
      const _mob   = window.innerWidth <= 640;
      const fsize  = _mob ? 12 : 14;
      const lineH  = _mob ? 22 : 28;
      const padV   = _mob ?  6 : 8;
      const padH   = _mob ?  8 : 10;
      const r_leg  = _mob ?  7 : 9;
      const gap    = _mob ?  8 : 10; // gap between text and marker

      overlayCtx.font = `${fsize}px system-ui, -apple-system, sans-serif`;
      const textW  = Math.max(...legendTypes.map(e => overlayCtx.measureText(e.word).width));
      const rowW   = textW + gap + r_leg * 2 + 2;
      const boxW   = padH * 2 + rowW;
      const boxH   = legendTypes.length * lineH + padV * 2;
      const bx     = Wl - boxW - 8;
      const by     = Hl - boxH - 44;   // 44px clears the scale bar in the bottom-right corner

      if (state.legendBg) {
        overlayCtx.save();
        overlayCtx.fillStyle = A.light ? 'rgba(13,17,23,0.72)' : 'rgba(255,255,255,0.78)';
        overlayCtx.beginPath();
        if (overlayCtx.roundRect) overlayCtx.roundRect(bx, by, boxW, boxH, 6);
        else                      overlayCtx.rect(bx, by, boxW, boxH);
        overlayCtx.fill();
        overlayCtx.restore();
      }
      overlayCtx.textBaseline = 'middle';
      overlayCtx.textAlign    = 'left';
      for (let i = 0; i < legendTypes.length; i++) {
        const { type, word } = legendTypes[i];
        const iy  = by + padV + i * lineH + lineH / 2;
        const col = typeColor(type);

        overlayCtx.fillStyle = A.label;
        overlayCtx.fillText(word, bx + padH, iy);

        const mx = bx + padH + textW + gap + r_leg + 1;
        overlayCtx.strokeStyle = col;
        overlayCtx.fillStyle   = A.fill;
        overlayCtx.lineWidth   = 2.0;
        overlayCtx.setLineDash([]);
        if (type === 1) {
          overlayCtx.beginPath(); overlayCtx.arc(mx, iy, r_leg, 0, Math.PI*2);
          overlayCtx.fill(); overlayCtx.stroke();
        } else if (type === 2) {
          overlayCtx.beginPath();
          overlayCtx.moveTo(mx, iy - r_leg*1.3); overlayCtx.lineTo(mx + r_leg, iy);
          overlayCtx.lineTo(mx, iy + r_leg*1.3); overlayCtx.lineTo(mx - r_leg, iy);
          overlayCtx.closePath(); overlayCtx.fill(); overlayCtx.stroke();
        } else {
          overlayCtx.beginPath();
          overlayCtx.moveTo(mx,            iy - r_leg*1.3);
          overlayCtx.lineTo(mx + r_leg*1.1, iy + r_leg*0.8);
          overlayCtx.lineTo(mx - r_leg*1.1, iy + r_leg*0.8);
          overlayCtx.closePath(); overlayCtx.fill(); overlayCtx.stroke();
        }
        overlayCtx.fillStyle = col;
        overlayCtx.font = `bold ${Math.round(r_leg * 0.9)}px system-ui, sans-serif`;
        overlayCtx.textAlign = 'center';
        overlayCtx.fillText(typeLabel(type), mx, iy + 0.5);
        overlayCtx.font = `${fsize}px system-ui, -apple-system, sans-serif`;
        overlayCtx.textAlign = 'left';
      }
    }
  }

  if (needFermatPts) {
    const A = annotColors();
    const r_m = Math.max(Wl, Hl) * 0.022; // marker radius ~2.2% of canvas
    const typeColor = t => t === 2 ? '#FF6B35' : (t === 3 ? '#CC44FF' : (A.light ? '#FFE600' : '#1144DD'));
    const typeLabel = t => t === 2 ? 'II' : (t === 3 ? 'III' : 'I');

    for (const { tx, ty, type } of state.fermatPoints) {
      const [px, py] = toPixel(tx, ty);
      const col = typeColor(type);
      overlayCtx.strokeStyle = col;
      overlayCtx.fillStyle   = A.fill;
      overlayCtx.lineWidth   = 2.2;
      overlayCtx.setLineDash([]);

      if (type === 1) {        // minimum: circle
        overlayCtx.beginPath();
        overlayCtx.arc(px, py, r_m, 0, Math.PI * 2);
        overlayCtx.fill();
        overlayCtx.stroke();
      } else if (type === 2) { // saddle: diamond
        overlayCtx.beginPath();
        overlayCtx.moveTo(px,        py - r_m * 1.3);
        overlayCtx.lineTo(px + r_m,  py);
        overlayCtx.lineTo(px,        py + r_m * 1.3);
        overlayCtx.lineTo(px - r_m,  py);
        overlayCtx.closePath();
        overlayCtx.fill();
        overlayCtx.stroke();
      } else {                 // maximum: triangle
        overlayCtx.beginPath();
        overlayCtx.moveTo(px,               py - r_m * 1.3);
        overlayCtx.lineTo(px + r_m * 1.1,  py + r_m * 0.8);
        overlayCtx.lineTo(px - r_m * 1.1,  py + r_m * 0.8);
        overlayCtx.closePath();
        overlayCtx.fill();
        overlayCtx.stroke();
      }

      // Type label (I / II / III) centred inside the marker
      overlayCtx.fillStyle   = col;
      overlayCtx.font        = `bold ${Math.round(r_m * 0.95)}px system-ui, sans-serif`;
      overlayCtx.textAlign   = 'center';
      overlayCtx.textBaseline = 'middle';
      overlayCtx.fillText(typeLabel(type), px, py + 0.5);
    }
  }

  // ── 5. Ruler measurements (committed + live draft) ───────────────────────────
  if (needRuler) {
    const A       = annotColors();
    const mainCol = A.text;
    const haloCol = A.halo;
    const _mob    = window.innerWidth <= 640;
    const fsize   = _mob ? 12 : 14;
    const accent  = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#4da3ff';
    const segs    = [...state.rulers, state.rulerDraft].filter(Boolean);

    overlayCtx.setLineDash([]);
    overlayCtx.lineCap = 'round';
    for (const seg of segs) {
      const [x0, y0] = toPixel(seg.x0, seg.y0);
      const [x1, y1] = toPixel(seg.x1, seg.y1);
      const selected = seg.id && seg.id === state.selectedRulerId;
      const lineCol  = selected ? accent : mainCol;

      // Line: wide translucent halo underneath, then the crisp main stroke.
      overlayCtx.strokeStyle = haloCol; overlayCtx.lineWidth = selected ? 5 : 4;
      overlayCtx.beginPath(); overlayCtx.moveTo(x0, y0); overlayCtx.lineTo(x1, y1); overlayCtx.stroke();
      overlayCtx.strokeStyle = lineCol; overlayCtx.lineWidth = selected ? 2.4 : 1.6;
      overlayCtx.beginPath(); overlayCtx.moveTo(x0, y0); overlayCtx.lineTo(x1, y1); overlayCtx.stroke();

      // Endpoints: plain dots, or larger ringed grab handles when selected.
      const er = selected ? 4.5 : 3;
      for (const [ex, ey] of [[x0, y0], [x1, y1]]) {
        overlayCtx.beginPath(); overlayCtx.arc(ex, ey, er, 0, Math.PI * 2);
        overlayCtx.fillStyle = lineCol; overlayCtx.fill();
        if (selected) {
          overlayCtx.strokeStyle = haloCol; overlayCtx.lineWidth = 1.5; overlayCtx.stroke();
        }
      }

      // Distance (arcsec) + position angle (CCW from +x, y-up), normalised to 0–360°.
      const dx = seg.x1 - seg.x0, dy = seg.y1 - seg.y0;
      const dist = Math.hypot(dx, dy);
      const ang  = ((Math.atan2(dy, dx) * 180 / Math.PI) + 360) % 360;
      const label = `${dist.toFixed(2)}″ · ${Math.round(ang)}°`;

      // Label pill near the midpoint, nudged perpendicular to the line, clamped on-screen.
      overlayCtx.font = `${fsize}px system-ui, -apple-system, sans-serif`;
      const boxW = overlayCtx.measureText(label).width + 12, boxH = fsize + 8;
      const midX = (x0 + x1) / 2, midY = (y0 + y1) / 2;
      const segLen = Math.hypot(x1 - x0, y1 - y0) || 1;
      const nx = -(y1 - y0) / segLen, ny = (x1 - x0) / segLen; // unit normal
      const off = boxH / 2 + 6;
      let cx = midX + nx * off, cy = midY + ny * off;
      cx = Math.min(Wl - boxW / 2 - 2, Math.max(boxW / 2 + 2, cx));
      cy = Math.min(Hl - boxH / 2 - 2, Math.max(boxH / 2 + 2, cy));
      _pillLabel(overlayCtx, label, cx, cy, fsize);
    }
  }

  // ── 6. Angular scale bar (bottom, centred) ───────────────────────────────────
  // Length snaps to a round value as the FOV changes: 1″ (fov ≤ 6), 2″ (≤ 10),
  // 5″ (≤ 30), 10″ above. Drawn on the overlay, so it appears in captures.
  if (needScale) {
    const s    = state.fov <= 6 ? 1 : state.fov <= 10 ? 2 : state.fov <= 30 ? 5 : 10;
    const wpx  = s / state.fov * Wl;
    const y    = Hl - 14;
    const x1   = Wl - 12, x0 = x1 - wpx;  // bottom-right corner
    const col  = annotInk();
    overlayCtx.strokeStyle = col;
    overlayCtx.lineWidth   = 1.5;
    overlayCtx.beginPath();
    overlayCtx.moveTo(x0, y); overlayCtx.lineTo(x1, y);          // bar
    overlayCtx.moveTo(x0, y - 4); overlayCtx.lineTo(x0, y + 4);  // end caps
    overlayCtx.moveTo(x1, y - 4); overlayCtx.lineTo(x1, y + 4);
    overlayCtx.stroke();
    overlayCtx.fillStyle    = col;
    overlayCtx.font         = `${window.innerWidth <= 640 ? 11 : 12}px system-ui, -apple-system, sans-serif`;
    overlayCtx.textAlign    = 'center';
    overlayCtx.textBaseline = 'bottom';
    overlayCtx.fillText(`${s}″`, (x0 + x1) / 2, y - 5);
  }

  overlayCtx.restore();
}

// ── Main redraw ───────────────────────────────────────────────────────────────
let _raf = null;
// ── Colorbar ──────────────────────────────────────────────────────────────────
const _VIZ_SEQ_LIGHT = 'linear-gradient(to right,#fff,#FF8C00,#722388,#000)';
const _VIZ_SEQ_DARK  = 'linear-gradient(to right,#00000A,#5C005C,#E67200,#FFE600)';
// [title, value-suffix] — limits and scale come from state.vizScale.
const _VIZ_COLORBAR = {
  1: ['κ',   ''],
  2: ['γ',   ''],
  3: ['|μ|', ''],
  5: ['|α|', '″'],
  10: ['Σ|μ|', ''],
};

// Format a colorbar limit compactly — at most 2 digits after the decimal point.
function _fmtLimit(v, suffix) {
  if (!isFinite(v)) return '–';
  const a = Math.abs(v);
  const s = (a !== 0 && (a < 0.01 || a >= 1e5)) ? v.toExponential(2)
          : Number(v.toFixed(2)).toString();
  return s + suffix;
}

// The colorbar on a canvas with no DOM colorbar to measure (pane 1): the same
// strip and labels, at the place .sl-colorbar puts them (8px in, 12px up, 110×10).
function _drawColorbarFixed(ctx, w, h, info) {
  const u      = w / Math.max(1, ctx.canvas.clientWidth);   // buffer px per CSS px
  const vs     = vizScaleFor(state.vizMode);
  const dark   = document.documentElement.getAttribute('data-theme') === 'dark';
  const stops  = _paletteStops(vs.palette ?? 0, dark);
  const barX = 8 * u, barW = 110 * u, barH = 10 * u, barY = h - 39 * u, labelsY = barY + barH + 4 * u;
  ctx.save();
  ctx.globalAlpha = 0.88;
  const grad = ctx.createLinearGradient(barX, 0, barX + barW, 0);
  const n = Math.max(stops.length - 1, 1);
  stops.forEach((c, i) => grad.addColorStop(i / n, c));
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(barX, barY, barW, barH, 2 * u); else ctx.rect(barX, barY, barW, barH);
  ctx.fillStyle = grad; ctx.fill();
  ctx.lineWidth = Math.max(1, u); ctx.strokeStyle = 'rgba(128,128,128,0.3)'; ctx.stroke();
  ctx.fillStyle = dark ? '#c9d1d9' : '#4b5563';
  ctx.textBaseline = 'top';
  ctx.font = `${10 * u}px system-ui, -apple-system, sans-serif`;
  ctx.textAlign = 'left';   ctx.fillText(_fmtLimit(vs.min, info[1]), barX, labelsY);
  ctx.textAlign = 'right';  ctx.fillText(_fmtLimit(vs.max, info[1]), barX + barW, labelsY);
  ctx.font = `600 ${10.5 * u}px system-ui, -apple-system, sans-serif`;
  ctx.textAlign = 'center'; ctx.fillText(info[0], barX + barW / 2, labelsY);
  ctx.restore();
}

// Pane 0's DOM colorbar, for pane 0's view (pane 1's is drawn on its overlay).
function _updateColorbar() { _withPane(0, _updateColorbarNow); }
function _updateColorbarNow() {
  const bar   = document.getElementById('sl-colorbar');
  const strip = document.getElementById('sl-colorbar-bar');
  const minEl = document.getElementById('sl-colorbar-min');
  const maxEl = document.getElementById('sl-colorbar-max');
  const ttl   = document.getElementById('sl-colorbar-title');
  if (!bar) return;
  const info = _VIZ_COLORBAR[state.vizMode];
  const on = !!info && state.showColorbar && !state.hideOverlays;
  // The colorbar keeps the bottom-left corner; this class lifts the ruler
  // cluster and warning badges clear of it (see --sl-bl-lift in the CSS).
  document.getElementById('sl-image-wrap')?.classList.toggle('sl-colorbar-visible', on);
  if (!on) { bar.style.display = 'none'; return; }
  const dark = document.documentElement.getAttribute('data-theme') === 'dark';
  const vs   = vizScaleFor(state.vizMode);
  const pal  = vs.palette ?? 0;
  bar.style.display      = '';
  ttl.textContent        = info[0];
  minEl.textContent      = _fmtLimit(vs.min, info[1]);
  maxEl.textContent      = _fmtLimit(vs.max, info[1]);
  strip.style.background = VIZ_PALETTE_CSS[pal] || (dark ? _VIZ_SEQ_DARK : _VIZ_SEQ_LIGHT);
  // Standard palettes invert in light mode (see applyColormap); the Default palette
  // already has theme-specific gradients, so it needs no filter.
  strip.style.filter = (pal > 0 && !dark) ? 'invert(1)' : 'none';
}

// Colour stops for the active palette, matching what the shader / on-screen bar show
// (standard palettes invert in light mode, just like applyColormap and the CSS strip).
function _paletteStops(palette, dark) {
  const css = (palette > 0 && VIZ_PALETTE_CSS[palette]) || (dark ? _VIZ_SEQ_DARK : _VIZ_SEQ_LIGHT);
  let stops = css.match(/#[0-9a-fA-F]{3,6}/g) || ['#000000', '#ffffff'];
  // Standard palettes (palette > 0) use 6-digit hex and invert in light mode.
  if (palette > 0 && !dark) stops = stops.map(invertHexColor);
  return stops;
}

// The on-screen colour bar is a DOM element layered over the canvas, so it is not part
// of the captured pixels. For PNG/recording exports we draw a pixel-faithful copy onto
// the 2D composite. To stay identical to the live bar under any scaling, we MEASURE the
// live elements and map their screen rects into the canvas buffer, deriving sizes from
// the measured bar (the .sl-colorbar* CSS uses 10px units that match the bar height).
function _drawColorbarOnto(ctx, w, h, fixed = false) {
  const info = _VIZ_COLORBAR[state.vizMode];
  if (!info || !state.showColorbar || !glCanvas) return;
  if (fixed) return _drawColorbarFixed(ctx, w, h, info);
  const barEl = document.getElementById('sl-colorbar-bar');
  const minEl = document.getElementById('sl-colorbar-min');
  if (!barEl) return;
  const cr = glCanvas.getBoundingClientRect();
  const br = barEl.getBoundingClientRect();
  if (cr.width < 1 || cr.height < 1 || br.width < 1) return;

  const vs     = vizScaleFor(state.vizMode);
  const dark   = document.documentElement.getAttribute('data-theme') === 'dark';
  const stops  = _paletteStops(vs.palette ?? 0, dark);
  const fgSoft = dark ? '#c9d1d9' : '#4b5563';        // --fg-soft (dark / light)

  // Map screen coordinates → canvas-buffer pixels (handles dpr and any CSS transform).
  const sx = w / cr.width, sy = h / cr.height;
  const barX = (br.left - cr.left) * sx;
  const barY = (br.top  - cr.top ) * sy;
  const barW = br.width  * sx;
  const barH = br.height * sy;
  const unit = barH / 10;                              // buffer px per CSS px
  const gap  = 3 * unit, fs = 10 * unit, tfs = 10.5 * unit, rad = 2 * unit;
  // Label row top: use the live label position when available, else CSS margin-top:3.
  const mr = minEl?.getBoundingClientRect();
  const labelsY = (mr && mr.height) ? (mr.top - cr.top) * sy : barY + barH + gap;

  ctx.save();
  ctx.globalAlpha = 0.88;                              // .sl-colorbar opacity

  const grad = ctx.createLinearGradient(barX, 0, barX + barW, 0);
  const n = Math.max(stops.length - 1, 1);
  stops.forEach((c, i) => grad.addColorStop(i / n, c));
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(barX, barY, barW, barH, rad);
  else               ctx.rect(barX, barY, barW, barH);
  ctx.fillStyle = grad;
  ctx.fill();
  ctx.lineWidth = Math.max(1, unit);
  ctx.strokeStyle = 'rgba(128,128,128,0.3)';
  ctx.stroke();

  ctx.fillStyle    = fgSoft;
  ctx.textBaseline = 'top';
  ctx.font = `${fs}px system-ui, -apple-system, sans-serif`;
  ctx.textAlign = 'left';   ctx.fillText(_fmtLimit(vs.min, info[1]), barX, labelsY);
  ctx.textAlign = 'right';  ctx.fillText(_fmtLimit(vs.max, info[1]), barX + barW, labelsY);
  ctx.font = `600 ${tfs}px system-ui, -apple-system, sans-serif`;
  ctx.textAlign = 'center'; ctx.fillText(info[0], barX + barW / 2, labelsY);
  ctx.restore();
}

// Returns { planes, dist, vizSrcIdx } — augmented with a virtual source plane at
// effectiveCritZs() when no real plane sits exactly there, so the z_s setting
// actually affects κ/γ/μ/|α| maps (same pattern as computeCritCurvesForZs).
// Extends vizPlanesAndIdx to also return fermatBeta, routing through the source
// position when the Fermat-use-source checkbox is enabled.
function vizArgs(sortedPlanes) {
  if (state.vizMode === 6 && state.fermatUseSourcePos && state.lastFermatSource) {
    const sp = sortedPlanes.find(p => p.id === state.lastFermatSource.planeId);
    if (sp) {
      return {
        planes:      sortedPlanes,
        dist:        state.dist,
        vizSrcIdx:   sortedPlanes.indexOf(sp),
        fermatBeta:  [state.lastFermatSource.cx, state.lastFermatSource.cy],
      };
    }
  }
  const { planes, dist, vizSrcIdx } = vizPlanesAndIdx(sortedPlanes);
  return { planes, dist, vizSrcIdx, fermatBeta: [0, 0] };
}

function vizPlanesAndIdx(sortedPlanes) {
  const zs = effectiveCritZs();
  const exact = sortedPlanes.find(p => Math.abs(p.z - zs) < 1e-6);
  if (exact) {
    const idx = sortedPlanes.indexOf(exact);
    return { planes: sortedPlanes, dist: state.dist, vizSrcIdx: idx };
  }
  const vp       = { id: -1, z: zs, objects: [] };
  const augmented = [...sortedPlanes, vp].sort((a, b) => a.z - b.z);
  const augDist   = precomputeDistances(augmented);
  const augIdx    = augmented.indexOf(vp);
  return { planes: augmented, dist: augDist, vizSrcIdx: augIdx };
}

// The { scale, param, min, max } warp passed to the renderer for a given viz mode.
// Fermat (6) has no colour warp, so fall back to surface-brightness settings.
function activeVizSettings(mode = state.vizMode) {
  // Return a copy (never mutate the stored vizScale) augmented with the Fermat
  // contour spacing; the shader ignores contourSpacing outside Fermat mode.
  const vs = vizScaleFor(vizModeHasScale(mode) ? mode : 0);
  return { ...vs, contourSpacing: state.contourSpacing, contourScale: state.contourScale };
}

function redraw() {
  if (_raf) return;
  _raf = requestAnimationFrame(() => { _raf = null; _doRedraw(); });
}

function _doRedraw() {
  if (_reconcilePanes()) renderTabs();
  syncBackdrop();   // background framing is read by the renderer at draw time
  syncDetector();   // ... as is the detector model
  if (!renderer || !state.dist) return;
  const sorted = [...state.planes].sort((a, b) => a.z - b.z);
  const isDark  = document.documentElement.getAttribute('data-theme') === 'dark' ? 1 : 0;

  // Keep lastFermatSource synced with the actual source object's current position.
  // Priority: (1) explicitly selected source, (2) hybrid partner of selected lens,
  // (3) source object referenced by planeId (self-heals if source moved without selection).
  const _so = selectedObj(), _sp = selectedPlane();
  if (_so && _sp) {
    if (_so.type === 'source') {
      state.lastFermatSource = { cx: _so.cx, cy: _so.cy, planeId: _sp.id, objId: _so.id };
    } else {
      const _hp = hybridPartner(_sp, _so);
      if (_hp && _hp.type === 'source') {
        state.lastFermatSource = { cx: _hp.cx, cy: _hp.cy, planeId: _sp.id, objId: _hp.id };
      }
    }
  }
  // Always keep cx/cy in sync with the referenced source object even when not selected,
  // so moves via any path (hybrid drag, programmatic animation) are reflected immediately.
  if (state.lastFermatSource) {
    const _fsp = state.planes.find(p => p.id === state.lastFermatSource.planeId);
    const _fso = (_fsp?.objects.find(o => o.id === state.lastFermatSource.objId && o.type === 'source'))
              ?? _fsp?.objects.find(o => o.type === 'source');
    if (_fso) { state.lastFermatSource.cx = _fso.cx; state.lastFermatSource.cy = _fso.cy; }
  }

  // Pane 1 first: its frame is copied off the WebGL canvas, which then ends on
  // pane 0's view (see the panes section).
  if (_isSplit() && _paneMode(1) != null) _withPane(1, () => {
    syncBackdrop(); syncDetector();
    _renderGL(sorted, isDark);
    _pane1Fermat = { points: state.fermatPoints, phis: state.saddlePhis };
    _copyGLToPane1();
  });
  _withPane(0, () => {
    syncBackdrop(); syncDetector();
    _renderGL(sorted, isDark);
    glCanvas.classList.toggle('sl-viz-active', !isLightView(state.vizMode));
    _updateColorbar();
  });
  for (const plane of state.planes) redrawPlaneCanvas(plane);
  drawAxisCanvas();
  const _t0 = performance.now();
  drawOverlay();
  reportPerf(performance.now() - _t0);
  // Pane 0's chrome describes pane 0's view.
  _withPane(0, () => {
    reportObjectCap();
    reportDetector();
    updateOverlayChips();
  });
  updateZsChip();
  _syncPaneChips();
}

// Draw the scene for state.vizMode onto the WebGL canvas.
function _renderGL(sorted, isDark) {
  if (lineArtOn()) {
    // Line-art mode draws everything as vectors on the overlay; skip the raster GL
    // pass entirely (the opaque overlay background covers the GL canvas).
    state.fermatPoints = null;
    state.saddlePhis = [];
  } else if (state.vizMode === 11) {
    // Unlensed: every source's own light where it really is, as though no lens
    // were there (the lensed-image rendering with the lenses left out), and no
    // background or observation, which are pictures of the lensed sky.
    const unlensed = sorted.map(p => ({ ...p, objects: p.objects.filter(o => o.type !== 'lens') }));
    const keepBg = renderer.bgOpts, keepObs = renderer.obsOpts;
    renderer.bgOpts = null; renderer.obsOpts = null;
    try { renderer.setScene(unlensed, state.dist, state.fov, activeVizSettings(0), 0, 0, isDark, [], [0, 0]); }
    finally { renderer.bgOpts = keepBg; renderer.obsOpts = keepObs; }
    state.fermatPoints = null;
    state.saddlePhis = [];
  } else if (state.vizMode !== 0) {
    const { planes, dist, vizSrcIdx, fermatBeta } = vizArgs(sorted);
    let saddlePhis = [];
    if (state.vizMode === 6) {
      state.fermatPoints = findStationaryPoints(planes, dist, vizSrcIdx, state.fov, fermatBeta);
      saddlePhis = state.fermatPoints.filter(p => p.type === 2).map(p => p.phiVal);
      state.saddlePhis = saddlePhis;
    } else {
      state.fermatPoints = null;
      state.saddlePhis = [];
    }
    renderer.setScene(planes, dist, state.fov, activeVizSettings(), state.vizMode, vizSrcIdx, isDark, saddlePhis, fermatBeta);
  } else {
    renderer.setScene(sorted, state.dist, state.fov, activeVizSettings(0), 0, 0, isDark, [], [0, 0]);
    state.fermatPoints = null;
    state.saddlePhis = [];
  }
}

// ── Capture & recording ───────────────────────────────────────────────────────

// Composite the WebGL canvas (always in surface brightness mode) + overlay.
// Composite the GL canvas + overlay (markers/curves/legend) into a flat 2D canvas,
// reflecting whatever is currently on screen. UI chrome (the viz-mode chip, colorbar,
// sidebar) lives in separate DOM elements and is intentionally NOT included.
function buildCompositeCanvas() { return _withPane(0, _buildCompositeCanvas); }
function _buildCompositeCanvas() {
  const gl  = glCanvas;
  const ov  = document.getElementById('sl-overlay');
  // Line-art mode: the overlay already holds the opaque background + all vectors,
  // so it IS the finished image. Skip the (skipped/stale) GL layer and colorbar.
  if (lineArtOn()) {
    const off = document.createElement('canvas');
    off.width  = ov.width;
    off.height = ov.height;
    off.getContext('2d').drawImage(ov, 0, 0);
    return off;
  }
  const off = document.createElement('canvas');
  off.width  = gl.width;
  off.height = gl.height;
  const ctx  = off.getContext('2d');
  ctx.drawImage(gl, 0, 0);
  // Match on-screen appearance: only the plain lensed-image view is CSS-inverted
  // in light mode (viz maps carry their own theming, and a background image
  // suspends the inversion), so mirror exactly that test.
  if (glCanvasInverted()) {
    ctx.globalCompositeOperation = 'difference';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, off.width, off.height);
    ctx.globalCompositeOperation = 'source-over';
  }
  // The overlay is always at the screen's full pixel ratio, the GL canvas at the
  // Render scale; scale the overlay onto the GL frame so the two line up at any scale.
  ctx.drawImage(ov, 0, 0, off.width, off.height);
  _drawColorbarOnto(ctx, off.width, off.height);
  return off;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a   = document.createElement('a');
  a.href    = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// PNG snapshot.
function captureSnapshot() { _withPane(0, _captureSnapshot); }
function _captureSnapshot() {
  // Ensure the frame is fully drawn first, from current settings: the backdrop,
  // masks and detector are otherwise pushed into the renderer only by the next
  // _doRedraw(), which may still be pending.
  syncBackdrop(); syncDetector();
  if (renderer && state.dist) {
    const isDark  = document.documentElement.getAttribute('data-theme') === 'dark' ? 1 : 0;
    _renderGL([...state.planes].sort((a, b) => a.z - b.z), isDark);
    drawOverlay();
  }
  buildCompositeCanvas().toBlob(blob => downloadBlob(blob, 'caustica.png'), 'image/png');
}

// Scalable-vector serialisation of the Line-art view. Recomputes the same geometry
// as the on-screen line art (disc-image outlines, critical curves / caustics,
// point-source dots) via the shared lens.js extractors and returns an SVG document
// string, so the output is resolution-independent and editable in vector tools.
function buildLineArtSVGString() {
  if (!lineArtOn() || !state.dist) return null;
  const pal = lineArtPalette();
  const S   = 1000;                 // SVG user units (square viewBox)
  const fov = state.fov;
  const sw  = (S / 400).toFixed(2);
  const map = (ax, ay) => [ +((ax / fov + 0.5) * S).toFixed(2), +((-ay / fov + 0.5) * S).toFixed(2) ];
  const pathD = (poly) => {
    if (!poly || poly.length < 2) return '';
    let d = 'M' + map(poly[0][0], poly[0][1]).join(',');
    for (let i = 1; i < poly.length; i++) d += 'L' + map(poly[i][0], poly[i][1]).join(',');
    return d;
  };

  const planes      = state.planes;
  const laGridN     = Math.min(state.critGridN, 384);
  const samplingFov = fov * 1.3;
  const lensesInFront = (idx) => planes.slice(0, idx).some(p => p.objects.some(o => o.type === 'lens' && !o.hidden));

  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${S}" height="${S}" viewBox="0 0 ${S} ${S}">`,
  ];
  // The "Background" toggle in the Capture tab; off leaves the canvas transparent.
  if (recState.svgBg) parts.push(`<rect width="${S}" height="${S}" fill="${pal.bg}"/>`);

  // Uniform-disc lensed-image outlines.
  planes.forEach((plane, idx) => {
    const discs = plane.objects.filter(o => o.type === 'source' && o.model === 'point' && !o.hidden);
    if (!discs.length) return;
    const grid = lensesInFront(idx) ? traceSourceGrid(planes, state.dist, idx, samplingFov, laGridN) : null;
    for (const disc of discs) {
      let polys = grid
        ? chainSegments(computeDiscImageOutlines(planes, state.dist, idx,
            { cx: disc.cx, cy: disc.cy, sigma: disc.params.sigma, q: disc.params.q, phi: disc.params.phi }, samplingFov, laGridN, grid))
        : [discEllipsePoly(disc)];
      if (state.lineArtSmooth) polys = smoothPolylines(polys);
      const d = polys.map(pathD).join(' ');
      if (!d) continue;
      const fill = state.lineArtFill ? `fill="${pal.imageFill}" fill-opacity="${state.lineArtFillAlpha}" fill-rule="evenodd"` : 'fill="none"';
      parts.push(`<path d="${d}" ${fill} stroke="${pal.imageStroke}" stroke-width="${sw}" stroke-linejoin="round" stroke-linecap="round"/>`);
    }
  });

  // Critical curves / caustics (chained + smoothed for clean vector paths).
  if ((state.showCritCurves || state.showCaustics) && planes.some(p => p.objects.some(o => o.type === 'lens'))) {
    const res = viewCritCurves();
    const _h  = fov / 2;
    const clip = (segs, m) => segs.filter(([[x0,y0],[x1,y1]]) =>
      (Math.abs(x0)<=_h*m && Math.abs(y0)<=_h*m) || (Math.abs(x1)<=_h*m && Math.abs(y1)<=_h*m));
    if (res.critSegments.length >= 50) {
      const emit = (segs, color, dotted = false) => {
        let ps = chainSegments(segs); if (state.lineArtSmooth) ps = smoothPolylines(ps);
        const d = ps.map(pathD).join(' ');
        const style = dotted ? `stroke-width="${(sw * 1.6).toFixed(2)}" stroke-dasharray="0.01 ${(sw * 3.2).toFixed(2)}"` : `stroke-width="${sw}"`;
        if (d) parts.push(`<path d="${d}" fill="none" stroke="${color}" ${style} stroke-linejoin="round" stroke-linecap="round"/>`);
      };
      // Same split as the on-screen overlay: radial curves dotted when Curve types is on.
      const emitTyped = (segs, radial, m, color) => {
        const keep = segs.map(([[x0,y0],[x1,y1]]) =>
          (Math.abs(x0)<=_h*m && Math.abs(y0)<=_h*m) || (Math.abs(x1)<=_h*m && Math.abs(y1)<=_h*m));
        const kept = segs.filter((_, i) => keep[i]);
        if (!state.curveTypes) { emit(kept, color); return; }
        const t = splitCurveTypes(kept, radial.filter((_, i) => keep[i]), state.curveTypeShow);
        emit(t.tan, color); emit(t.rad, color, true);
      };
      if (state.showCaustics)   emitTyped(res.causticSegments, res.causticRadial, 2.5, pal.caustic);
      if (state.showCritCurves) emitTyped(res.critSegments,    res.critRadial,    1,   pal.critical);
    }
  }

  // Point-source image dots.
  for (const plane of planes) for (const obj of plane.objects) {
    if (obj.type !== 'source' || obj.model !== 'pointsource' || obj.hidden) continue;
    const r = Math.max((obj.params.sigma ?? 0.05) / fov * S, 2.5).toFixed(2);
    for (const [tx, ty] of findPointSourceImages(obj, plane)) {
      const [cx, cy] = map(tx, ty);
      parts.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${pal.pointImage}"/>`);
    }
  }

  parts.push('</svg>');
  return parts.join('\n');
}

function exportLineArtSVG() {
  const svg = _withPane(0, buildLineArtSVGString);   // the exports are pane 0's
  if (svg) downloadBlob(new Blob([svg], { type: 'image/svg+xml' }), 'caustica-lineart.svg');
}

function setProgInitialPosition() {
  const obj = selectedObj();
  if (!obj) return;
  const s = recState.progStaging.get(obj.id) || {};
  recState.progStaging.set(obj.id, { ...s, initialPos: { cx: obj.cx, cy: obj.cy, label: `(${obj.cx.toFixed(2)}, ${obj.cy.toFixed(2)})` } });
  renderSidebar();
}

function setProgFinalPosition() {
  const obj = selectedObj();
  if (!obj) return;
  const s = recState.progStaging.get(obj.id) || {};
  recState.progStaging.set(obj.id, { ...s, finalPos: { cx: obj.cx, cy: obj.cy, label: `(${obj.cx.toFixed(2)}, ${obj.cy.toFixed(2)})` } });
  renderSidebar();
}

// Commit the current staging area (selected object + initial/final) to the program list.
function addToProgram() {
  const obj = selectedObj(), pl = selectedLayer();
  const staging = recState.progStaging.get(obj.id) || {};
  if (!staging.initialPos || !staging.finalPos) return;
  // Replace any existing entry for this object so duplicates never accumulate.
  recState.progObjects = recState.progObjects.filter(e => e.objId !== obj.id);
  recState.progObjects.push({
    objId:      obj.id,
    planeId:    pl.id,
    initialPos: { cx: staging.initialPos.cx, cy: staging.initialPos.cy },
    finalPos:   { cx: staging.finalPos.cx,   cy: staging.finalPos.cy   },
    label:      obj.type === 'mask' ? 'Mask'
              : `${obj.type === 'lens' ? 'Lens' : 'Source'} z=${pl.z.toFixed(2)} (${obj.model})`,
  });
  // Clear this object's staging after committing.
  recState.progStaging.delete(obj.id);
  renderSidebar();
}

function removeFromProgram(objId) {
  const id = Number(objId);
  recState.progObjects = recState.progObjects.filter(e => e.objId !== id);
  renderSidebar();
}

// Animate all committed objects simultaneously from their initial to final positions.
// For GIF frames are timestamped in metadata so slow computation doesn't affect
// playback speed; for WebM critical curves are suppressed to maintain real-time pacing.
function startProgrammaticRecording() {
  if (recState.active || recState.encoding || recState.progObjects.length === 0) return;

  const fps          = recState.fps;
  const fwdFrames    = Math.max(2, Math.round(recState.progDuration * fps));
  // Loop: after the forward pass (t = 0 … 1) play frames N−2 … 1 back down, so the
  // sequence wraps onto frame 0 without repeating either endpoint.
  const loop         = recState.progLoop;
  const totalFrames  = loop ? 2 * fwdFrames - 2 : fwdFrames;
  const frameDelayMs = 1000 / fps;

  // Build per-object animation data: resolve start positions now.
  const animations = recState.progObjects.map(entry => {
    const pl  = sceneLayers().find(p => p.id === entry.planeId);
    const obj = pl?.objects.find(o => o.id === entry.objId);
    if (!obj) return null;
    return {
      obj, plane: pl,
      startCx: entry.initialPos.cx,
      startCy: entry.initialPos.cy,
      endCx:   entry.finalPos.cx,
      endCy:   entry.finalPos.cy,
    };
  }).filter(Boolean);

  if (animations.length === 0) return;

  const lc    = document.createElement('canvas');
  lc.width    = glCanvas.width  || 512;
  lc.height   = glCanvas.height || 512;
  recState.liveCanvas = lc;
  recState.active     = true;
  recState.chunks     = [];
  updateRecordingIndicator();

  let frame = 0;

  const doFrame = () => {
    if (!recState.active && frame < totalFrames) {
      // Cancelled: restore all start positions.
      for (const a of animations) { a.obj.cx = a.startCx; a.obj.cy = a.startCy; }
      invalidateDistances(); redraw();
      return;
    }
    const k = frame < fwdFrames ? frame : totalFrames - frame;   // ping-pong index
    const t = k / (fwdFrames - 1);
    for (const a of animations) {
      a.obj.cx = a.startCx + (a.endCx - a.startCx) * t;
      a.obj.cy = a.startCy + (a.endCy - a.startCy) * t;
      const _ap = hybridPartner(a.plane, a.obj);
      if (_ap) { _ap.cx = a.obj.cx; _ap.cy = a.obj.cy; }
    }

    // Force a synchronous render.
    // GIF: frames are timestamped in metadata so slow computation doesn't
    //      affect playback speed: critical curves render correctly.
    // WebM: captureStream samples at real time; slow computation causes frame
    //       duplication, so critical curves/caustics are suppressed for WebM.
    // Recordings capture the left view, so the frame is drawn as that view.
    if (renderer && state.dist) _withPane(0, () => {
      const isDark   = document.documentElement.getAttribute('data-theme') === 'dark' ? 1 : 0;
      _renderGL([...state.planes].sort((a, b) => a.z - b.z), isDark);
      const savedCrit = state.showCritCurves, savedCaus = state.showCaustics;
      if (!recState.useGif) { state.showCritCurves = false; state.showCaustics = false; }
      _drawOverlayPane();
      state.showCritCurves = savedCrit; state.showCaustics = savedCaus;
    });
    for (const plane of state.planes) redrawPlaneCanvas(plane);
    _compositeToLive();

    if (recState.useGif) recState.gifObj?.addFrame(lc, { copy: true, delay: frameDelayMs });

    frame++;
    if (frame < totalFrames) {
      // GIF: go as fast as possible; WebM: pace to real time.
      setTimeout(doFrame, recState.useGif ? 0 : frameDelayMs);
    } else {
      // All frames done: finalize. A loop ends one frame short of the start, so
      // put the objects back exactly where they began.
      if (loop) {
        for (const a of animations) {
          a.obj.cx = a.startCx; a.obj.cy = a.startCy;
          const _ap = hybridPartner(a.plane, a.obj);
          if (_ap) { _ap.cx = a.obj.cx; _ap.cy = a.obj.cy; }
        }
        invalidateDistances(); redraw();
      }
      recState.active = false;
      clearTimeout(recState.autoStopTimer);
      recState.autoStopTimer = null;
      if (recState.useGif && recState.gifObj) {
        beginExport('Encoding GIF');
        _renderGif(recState.gifObj);
      } else if (!recState.useGif && recState.recorder) {
        beginExport('Saving WebM');
        recState.recorder.stop();
      } else {
        updateRecordingIndicator();
      }
    }
  };

  if (recState.useGif) {
    const _run = () => {
      const gif = new GIF({ workers: 2, quality: GIF_QUALITY, workerScript: 'gif.worker.js',
                            width: lc.width, height: lc.height });
      recState.gifObj = gif;
      gif.on('progress', p => setExportProgress(p));
      gif.on('finished', blob => { downloadBlob(blob, 'caustica-prog.gif'); endExport(); });
      doFrame();
    };
    if (!window.GIF) {
      _loadGifJs(_run);
    } else { _run(); }
  } else {
    const stream   = lc.captureStream(fps);
    const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
      ? 'video/webm;codecs=vp9' : 'video/webm';
    const recorder = new MediaRecorder(stream, { mimeType });
    recState.recorder = recorder;
    recorder.ondataavailable = e => { if (e.data.size > 0) recState.chunks.push(e.data); };
    recorder.onstop = () => {
      downloadBlob(new Blob(recState.chunks, { type: 'video/webm' }), 'caustica-prog.webm');
      recState.chunks = [];
      endExport();
    };
    recorder.start(200);
    _compositeToLive();
    doFrame();
  }
}

// ── Video / GIF recording ─────────────────────────────────────────────────────

const recState = {
  active:    false,
  fps:       15,
  useGif:    false,
  maxSecs:   30,
  recorder:  null,
  chunks:    [],
  gifObj:    null,
  // Post-recording encode: { label, pct } while a GIF/WebM is being assembled for
  // download, null otherwise. GIF encoding can take many seconds in its workers,
  // long after the recording indicator has gone, so it needs to be visible.
  encoding:  null,
  liveCanvas: null,
  rafId:     null,
  frameInterval: null,
  autoStopTimer: null,
  // Per-object staging: Map<objId, { initialPos, finalPos }>: each object keeps its own values
  progStaging:    new Map(),
  // Committed keyframes that will animate simultaneously
  progObjects:    [],    // [{ objId, planeId, initialPos:{cx,cy}, finalPos:{cx,cy}, label }]
  progDuration:   3.0,
  progLoop:       false,  // ping-pong: forward, then reversed, for a seamless loop
  // "Background" toggle beside Save SVG: whether the exported SVG carries an
  // opaque palette-colored backing rect, or leaves the canvas transparent so the
  // art can be dropped onto another background (as the homepage hero SVGs are).
  svgBg:          true,
};

// The Record button's label; its [R] key hint is hidden on touch-only devices.
function _recBtnLabel() {
  return recState.active ? '■ Stop<span class="sl-keyhint"> [R]</span>'
       : recState.encoding ? '⏳ Encoding…'
       : '● Record<span class="sl-keyhint"> [R]</span>';
}

function updateRecordingIndicator() {
  const dot = document.getElementById('sl-rec-dot');
  if (dot) dot.style.display = recState.active ? '' : 'none';
  const btn = document.getElementById('sl-rec-btn');
  if (btn) {
    btn.innerHTML = _recBtnLabel();
    btn.classList.toggle('recording', recState.active);
    btn.disabled = !recState.active && !!recState.encoding;
  }
  _updateExportStatus();
}

// The encoding notice over the image. Text only, so progress updates during a GIF
// encode cost nothing: the pill is part of the static image-wrap DOM and survives
// a sidebar re-render.
function _updateExportStatus() {
  const el = document.getElementById('sl-rec-status');
  if (!el) return;
  const enc = recState.encoding;
  el.style.display = enc ? '' : 'none';
  if (!enc) return;
  el.textContent = enc.pct >= 0 ? `${enc.label} ${Math.round(enc.pct * 100)}%…` : `${enc.label}…`;
}

// Recording has stopped but the file is not ready yet.
function beginExport(label) {
  recState.encoding = { label, pct: -1 };
  updateRecordingIndicator();
}
function setExportProgress(pct) {
  if (!recState.encoding) return;
  recState.encoding.pct = pct;
  _updateExportStatus();
}
// The download has been handed to the browser.
function endExport() {
  if (!recState.encoding) return;
  recState.encoding = null;
  updateRecordingIndicator();
}

function startRecording() {
  if (recState.active || recState.encoding) return;   // still writing the last file
  const fps = recState.fps;

  // Create the live composite canvas once.
  const gl = glCanvas;
  const lc = document.createElement('canvas');
  lc.width  = gl.width  || 512;
  lc.height = gl.height || 512;
  recState.liveCanvas = lc;
  recState.active     = true;
  recState.chunks     = [];
  // Hard cap: auto-stop after maxSecs regardless of user action.
  recState.autoStopTimer = setTimeout(stopRecording, recState.maxSecs * 1000);
  updateRecordingIndicator();

  if (recState.useGif) {
    _startGifRecording(fps, lc);
  } else {
    _startWebMRecording(fps, lc);
  }
}

function stopRecording() {
  if (!recState.active) return;
  recState.active = false;
  clearTimeout(recState.autoStopTimer);
  cancelAnimationFrame(recState.rafId);
  clearInterval(recState.frameInterval);
  recState.rafId = null;
  recState.frameInterval = null;
  recState.autoStopTimer = null;

  // Announce the encode only when there is really an encoder to wait on: if gif.js
  // failed to load there is no 'finished' event coming, and the notice would never
  // clear. beginExport() refreshes the indicator; otherwise do it here.
  if (recState.useGif && recState.gifObj) {
    beginExport('Encoding GIF');
    _renderGif(recState.gifObj);
  } else if (!recState.useGif && recState.recorder) {
    beginExport('Saving WebM');
    recState.recorder.stop();
  } else {
    updateRecordingIndicator();
  }
}

function _compositeToLive() { _withPane(0, _compositeToLiveNow); }
function _compositeToLiveNow() {
  if (!recState.liveCanvas) return;
  const lc  = recState.liveCanvas;
  const gl  = glCanvas;
  const ov  = document.getElementById('sl-overlay');
  if (lc.width !== gl.width || lc.height !== gl.height) {
    lc.width  = gl.width;
    lc.height = gl.height;
  }
  const ctx = lc.getContext('2d');
  ctx.drawImage(gl, 0, 0);
  // Mirrors the on-screen CSS inversion (see buildCompositeCanvas).
  if (glCanvasInverted()) {
    ctx.globalCompositeOperation = 'difference';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, lc.width, lc.height);
    ctx.globalCompositeOperation = 'source-over';
  }
  ctx.drawImage(ov, 0, 0, lc.width, lc.height);   // overlay onto the GL frame, as in buildCompositeCanvas
  _drawColorbarOnto(ctx, lc.width, lc.height);
}

function _startWebMRecording(fps, liveCanvas) {
  // Drive the live canvas at the chosen FPS.
  const ms = 1000 / fps;
  recState.frameInterval = setInterval(() => {
    if (!recState.active) return;
    _compositeToLive();
  }, ms);

  const stream   = liveCanvas.captureStream(fps);
  const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
    ? 'video/webm;codecs=vp9' : 'video/webm';
  const recorder = new MediaRecorder(stream, { mimeType });
  recState.recorder = recorder;

  recorder.ondataavailable = e => { if (e.data.size > 0) recState.chunks.push(e.data); };
  recorder.onstop = () => {
    const blob = new Blob(recState.chunks, { type: 'video/webm' });
    downloadBlob(blob, 'caustica.webm');
    recState.chunks = [];
    endExport();
  };
  recorder.start(200); // collect data every 200ms
  // First composite immediately so the stream isn't blank.
  _compositeToLive();
}

function _loadGifJs(cb) {
  if (document.querySelector('script[data-gifjs]')) {
    // already injected but not yet loaded: wait
    document.querySelector('script[data-gifjs]').addEventListener('load', cb);
    return;
  }
  const script = document.createElement('script');
  script.src = 'gif.js';
  script.dataset.gifjs = '1';
  script.onload = cb;
  script.onerror = () => console.error('Caustica: could not load gif.js');
  document.head.appendChild(script);
}

function _startGifRecording(fps, liveCanvas) {
  if (!window.GIF) {
    _loadGifJs(() => _initGifEncoder(fps, liveCanvas));
  } else {
    _initGifEncoder(fps, liveCanvas);
  }
}

// ── GIF palette ──────────────────────────────────────────────────────────────
// Left to itself gif.js builds a fresh 256-colour palette for every frame, so a
// small flat feature (a legend icon, a marker) lands on a slightly different
// colour each frame and flickers. Instead, _renderGif() hands it ONE palette for
// the whole recording: exact slots for the fixed interface colours, plus a
// median-cut reduction of pixels sampled across all the frames. GIF_QUALITY is
// only the per-frame NeuQuant sampling used if no shared palette could be built.
const GIF_QUALITY = 1;

// The colours the overlay draws flat, for the current theme and view: object
// markers, curve colours, parity fills, source colours, annotation ink, line-art
// roles. Each gets its own palette slot so it survives the reduction exactly.
function _gifReservedColors() {
  const dark = document.documentElement.getAttribute('data-theme') === 'dark';
  const hexes = ['#000000', '#ffffff', annotInk(),
    ...['lens', 'source', 'hybrid', 'empty'].map(typeColorHex),
    '#f871c4', '#86efac'];                                   // CRIT_COLOR / CAUS_COLOR, opaque
  if (state.vizMode === 7) hexes.push(...Object.values(PARITY_COLORS[dark ? 'dark' : 'light']));
  if (state.vizMode === 6) hexes.push('#FF6B35', '#CC44FF', '#FFE600', '#1144DD');
  if (lineArtOn()) hexes.push(...Object.values(lineArtPalette()).filter(v => typeof v === 'string' && v.startsWith('#')));
  for (const pl of state.planes) for (const o of pl.objects)
    if (o.type === 'source' && o.model === 'pointsource' && o.params.color)
      hexes.push(dark ? o.params.color : invertHexColor(o.params.color));
  const seen = new Set(), out = [];
  for (const hx of hexes) {
    const m = /^#([0-9a-fA-F]{6})$/.exec(hx ?? '');
    if (!m || seen.has(m[1].toLowerCase())) continue;
    seen.add(m[1].toLowerCase());
    const n = parseInt(m[1], 16);
    out.push([(n >> 16) & 255, (n >> 8) & 255, n & 255]);
  }
  return out.slice(0, 64);
}

// One flat [r,g,b, …] palette (≤ 256 entries) for a list of RGBA frames: the reserved
// colours, then median cut over up to ~300k pixels sampled evenly across frames.
// Pixels already within a few levels of a reserved colour are left out of the cut,
// so the free slots go to the rest of the image.
function _buildGifPalette(frames, reserved) {
  const nFree = 256 - reserved.length;
  const pickN = Math.min(frames.length, 32);
  const perFrame = Math.ceil(300000 / pickN);
  const samples = [];
  for (let f = 0; f < pickN; f++) {
    const d = frames[Math.floor(f * frames.length / pickN)].data;
    const nPix = d.length / 4;
    const stride = Math.max(1, Math.floor(nPix / perFrame));
    for (let p = 0; p < nPix; p += stride) {
      const r = d[4*p], g = d[4*p+1], b = d[4*p+2];
      let near = false;
      for (const c of reserved) {
        const dr = r - c[0], dg = g - c[1], db = b - c[2];
        if (dr*dr + dg*dg + db*db < 12) { near = true; break; }
      }
      if (!near) samples.push((r << 16) | (g << 8) | b);
    }
  }
  const ch = (v, k) => (v >> (16 - 8 * k)) & 255;
  const stats = arr => {
    const lo = [255, 255, 255], hi = [0, 0, 0];
    for (const v of arr) for (let k = 0; k < 3; k++) { const c = ch(v, k); if (c < lo[k]) lo[k] = c; if (c > hi[k]) hi[k] = c; }
    const rng = hi.map((h, k) => h - lo[k]);
    const axis = rng.indexOf(Math.max(...rng));
    return { arr, axis, score: rng[axis] * arr.length };
  };
  const boxes = samples.length ? [stats(samples)] : [];
  while (boxes.length < nFree) {
    let bi = -1;
    for (let i = 0; i < boxes.length; i++) if (boxes[i].score > 0 && (bi < 0 || boxes[i].score > boxes[bi].score)) bi = i;
    if (bi < 0) break;                                   // every box is a single colour
    const { arr, axis } = boxes[bi];
    arr.sort((a, b) => ch(a, axis) - ch(b, axis));
    const mid = arr.length >> 1;
    boxes.splice(bi, 1, stats(arr.slice(0, mid)), stats(arr.slice(mid)));
  }
  const pal = [];
  for (const c of reserved) pal.push(c[0], c[1], c[2]);
  for (const { arr } of boxes) {
    let r = 0, g = 0, b = 0;
    for (const v of arr) { r += ch(v, 0); g += ch(v, 1); b += ch(v, 2); }
    pal.push(Math.round(r / arr.length), Math.round(g / arr.length), Math.round(b / arr.length));
  }
  return pal;
}

// Start the gif.js encode with a shared palette. Deferred a tick so the
// "Encoding GIF" notice paints before the (synchronous) palette build.
function _renderGif(gif) {
  setTimeout(() => {
    try {
      if (gif.frames.length && gif.frames.every(f => f.data))
        gif.setOption('globalPalette', _buildGifPalette(gif.frames, _gifReservedColors()));
    } catch (e) { console.warn('Shared GIF palette failed; using per-frame palettes', e); }
    gif.render();
  }, 30);
}

function _initGifEncoder(fps, liveCanvas) {
  /* global GIF */
  const gif = new GIF({
    workers: 2,
    quality: GIF_QUALITY,
    workerScript: 'gif.worker.js',   // same-origin: no CSP issues
  });
  recState.gifObj = gif;

  gif.on('progress', p => setExportProgress(p));
  gif.on('finished', blob => { downloadBlob(blob, 'caustica.gif'); endExport(); });

  const delay = Math.round(1000 / fps);
  recState.frameInterval = setInterval(() => {
    if (!recState.active) return;
    _compositeToLive();
    gif.addFrame(liveCanvas, { copy: true, delay });
  }, delay);

  _compositeToLive();
}

// ── Tour / tutorial ───────────────────────────────────────────────────────────

// Tour helpers: the plane setup lives in the Scene tab (with the timeline shown
// alongside it on mobile), so "opening" it just selects that tab.
function _tourOpenPlaneSetup()  { setRailTab('scene'); }
function _tourClosePlaneSetup() { setRailTab('scene'); }
function _tourSetTab(tab)       { setRailTab(tab); }
// On mobile the rail sits below the image; scroll the image back into view for
// steps that talk about it.
function _tourShowImage() {
  if (window.innerWidth <= 640)
    document.getElementById('sl-image-wrap')?.scrollIntoView({ block: 'start' });
}

const TOUR_STEPS = [
  {
    target: '#sl-drawer',
    desktopOnly: true,
    onEnter: () => { _tourOpenPlaneSetup(); if (!_drawerOpen) setDrawerOpen(true); },
    arrow: 'above',
    label: 'Scene drawer',
    text: 'The drawer holds your line of sight. The strip in its header runs from the observer (the eye at its left, which shows or hides the observation\'s card at the left of the drawer) out in redshift, with a mark for each plane at its z: drag a mark to move that plane, point at one to find its card, and click a blank stretch to add a plane at that redshift. Below are the planes themselves, in order of redshift, each with a viewer showing the true positions of its objects. Click a card to select its plane, add a plane behind the farthest with <b>+ Plane</b>, and use the chevron to tuck the drawer away when you only want to look.',
  },
  {
    target: '#sl-toolcol',
    desktopOnly: true,
    onEnter: () => {
      _tourOpenPlaneSetup();
      if (!selectedPlane() && state.planes[0]) { state.selectedPlaneId = state.planes[0].id; renderPlaneCard(); }
    },
    arrow: 'right',
    label: 'Placing objects',
    text: 'Pick <b>L</b>, <b>S</b> or <b>H</b> here<span class="sl-keyhint"> (keys <kbd>1</kbd>, <kbd>2</kbd>, <kbd>3</kbd>)</span>, then click a plane\'s viewer in the drawer to place a <b>Lens</b> that bends light, a <b>Source</b> that emits it, or a <b>Hybrid</b> that does both on that plane, or click the image to place it on the selected plane. Click the lit button again, or press <kbd>Esc</kbd>, to stop placing. The ruler below them (<kbd>L</kbd>) measures distances and angles on the image. Drag objects to move them and click one to edit it; the trash deletes the selected object. The selected plane\'s <b>Redshift</b> box (type a value, or drag sideways on it), <b>Clear</b> (key <kbd>O</kbd>) and <b>Delete</b> (key <kbd>X</kbd>) are at the right end of the drawer. <kbd>[</kbd> and <kbd>]</kbd> step through the planes.',
  },
  {
    target: '.sl-axis-wrap',
    mobileOnly: true,
    onEnter: _tourOpenPlaneSetup,
    arrow: 'above',
    label: 'Redshift timeline',
    text: 'This axis is your line of sight, from the observer at z = 0 out to high redshift. Click anywhere on it to add a plane at that redshift, drag a marker to move a plane along the line of sight, and click a marker to select that plane.',
  },
  {
    target: '#sl-plane-card',
    mobileOnly: true,
    onEnter: _tourOpenPlaneSetup,
    arrow: 'left',
    label: 'Plane viewer',
    text: 'The selected plane is a slice of the sky at its redshift, shown here. The tool column picks what a click on this canvas creates: a <b>Lens</b> that bends light, a <b>Source</b> that emits it, or a <b>Hybrid</b> that does both<span class="sl-keyhint"> (keys <kbd>1</kbd>, <kbd>2</kbd>, <kbd>3</kbd>)</span>. With no tool active a tap only selects and drags, so tap the highlighted tool again<span class="sl-keyhint"> (or press <kbd>Esc</kbd>)</span> to stop placing objects. The <b>‹ ›</b> arrows (or a horizontal swipe on touch) step through the planes; the <b>z</b> field retunes the redshift, <b>Clear</b><span class="sl-keyhint"> (key <kbd>O</kbd>)</span> empties the plane, and <b>Delete</b><span class="sl-keyhint"> (key <kbd>X</kbd>)</span> removes it.',
  },
  {
    target: '#sl-obj-panel',
    onEnter: () => { _tourSetTab(window.innerWidth <= 640 ? 'object' : 'scene'); },
    arrow: 'left',
    label: 'Object controls',
    text: 'Select any object to edit it here. The dropdown sets the objects mass or light profile shape. The <b>ⓘ</b> button explains each parameter for a given profile, and the eye button<span class="sl-keyhint"> (or <kbd>H</kbd>)</span> hides the selected object temporarily.',
  },
  {
    target: '#sl-image-wrap',
    onEnter: () => { _tourClosePlaneSetup(); _tourShowImage(); },
    arrow: 'right',
    label: 'Lensed image',
    text: 'This is what the observer at z = 0 sees. Light from every source is bent by all the lenses in front of it, with full multiplane lensing. Drag objects here or in the plane viewer and the image updates in real time. Zoom with the mouse wheel or a two-finger pinch; the scale bar at the bottom right keeps track of the angular scale.',
  },
  {
    target: '#sl-image-wrap',
    onEnter: () => {
      _tourClosePlaneSetup();
      state.showCritCurves = true;
      state.showCaustics   = true;
      setVizMode(0);
      _tourShowImage();
    },
    arrow: 'right',
    label: 'Critical curves',
    text: 'The <b>Critical curves</b> are where magnification formally diverges, and the <b>caustics</b> are the critical curves mapped onto the source plane. Press <kbd>C</kbd> to toggle them, or use the toggles at the right end of the view\'s tab strip.',
    mobileText: 'The <b>Critical curves</b> are where magnification formally diverges, and the <b>caustics</b> are the critical curves mapped onto the source plane. Toggle them with the chips beside the view dropdown<span class="sl-keyhint"> or key <kbd>C</kbd></span>.',
  },
  {
    target: '.sl-tabbar[data-pane="0"]',
    mobileTarget: '#sl-viz-mode',
    onEnter: () => {
      _tourClosePlaneSetup();
      state.showCritCurves = false;
      state.showCaustics   = false;
      setVizMode(6);
      _tourShowImage();
    },
    arrow: 'below',
    label: 'Lensing quantities',
    text: 'Each tab is a view: the lensed image, or a map of a lensing quantity across the field, such as convergence κ, shear γ, magnification |μ|, deflection |α|, or the <b>Fermat potential φ</b> shown here, whose contours trace light arrival time (the marked points are the images of the source). <b>+</b> adds a view as a tab, and the letter keys switch the current tab (<kbd>I</kbd> for the lensed image). To see two views side by side, drag a tab onto the right half of the image, or use the split button at the end of the strip; click either one to make it the view the panels on the right control.',
    mobileText: 'This dropdown maps a lensing quantity across the field: convergence κ, shear γ, magnification |μ|, deflection |α|, or the <b>Fermat potential φ</b> shown here. Its contours trace light arrival time, and the marked points are the images of the source (a minimum, saddle, or maximum of that surface). Press <kbd>I</kbd> to return to the lensed image.',
  },
  {
    target: '#sl-image-wrap',
    mobileOnly: true,
    onEnter: () => { _tourShowImage(); _tourShowSwipeHint('sl-image-wrap'); },
    arrow: 'below',
    label: 'Swipe to switch views',
    text: 'On touch screens you can also <b>swipe the image left or right</b> to cycle through these views, from the lensed image through each quantity map.',
  },
  {
    target: '#sl-plane-card',
    mobileOnly: true,
    onEnter: () => {
      _tourOpenPlaneSetup();
      document.getElementById('sl-plane-card')?.scrollIntoView({ block: 'nearest' });
      _tourShowSwipeHint('sl-plane-viewgroup', true);
    },
    arrow: 'above',
    label: 'Swipe to switch planes',
    text: 'The plane viewer works the same way: <b>swipe left or right</b> across its canvas to step through the planes.',
  },
  {
    target: '.sl-cat-btn[data-cat="view"]',
    mobileTarget: '.sl-rail-tab-btn[data-tab="view"]',
    onEnter: () => { _tourSetTab('view'); setVizMode(0); },
    arrow: 'left',
    label: 'Control panels',
    text: 'The icons down the right edge choose what this panel shows: the selected <b>Object</b>; <b>View</b>, with the field of view, the reference source redshift z<sub>s</sub> used by the quantity maps and critical curves, and the color mapping / brightness stretch; <b>Overlays</b> such as curves, markers, legend and ruler; the <b>Background</b> image; the <b>Instrument</b> model; <b>Line art</b>; <b>Export</b>; and <b>Settings</b> at the bottom.',
    mobileText: 'View holds everything about how the scene is displayed: the field of view, the reference source redshift z<sub>s</sub> used by the quantity maps and critical curves, overlay toggles, and the color mapping / brightness stretch.',
  },
  {
    target: '.sl-cat-btn[data-cat="export"]',
    mobileTarget: '.sl-rail-tab-btn[data-tab="export"]',
    onEnter: () => { _tourSetTab('export'); },
    arrow: 'left',
    label: 'Export tab',
    text: 'Export saves pictures, movies, and data. <b>Live</b> recording captures whatever you do as a WebM or GIF<span class="sl-keyhint"> (key <kbd>R</kbd> starts and stops it)</span>; <b>Programmatic</b> animates objects between set start and end positions; Save PNG grabs a still. The <b>Data</b> section exports critical curves, caustics, and point-source image positions as CSV.',
  },
  {
    target: '.sl-cat-btn[data-cat="settings"]',
    mobileTarget: '.sl-rail-tab-btn[data-tab="quality"]',
    onEnter: () => { _tourSetTab('quality'); },
    arrow: 'left',
    label: 'Settings',
    text: 'The gear holds two things. <b>Cosmology</b> lets you vary H<sub>0</sub> and &Omega;<sub>m</sub> (flat &Lambda;CDM), which rescales time delays and shifts the distance ratios behind the lensing. <b>Quality &amp; performance</b> trades accuracy or sharpness against redraw speed: the critical-curve resolution, the point-source image-finding grid, and the render scale. If a scene feels slow, come here.',
  },
  {
    target: '.sl-topbar',
    onEnter: () => { _tourSetTab('scene'); setVizMode(0); },
    arrow: 'below',
    label: 'Ready to explore',
    text: 'That is the tour. Everything else lives in this top bar: <b>undo / redo</b> for scene edits, the <b>preset</b> dropdown for ready-made scenes, <b>Save / Load</b> for YAML configurations, <b>Docs</b> for all the physics, <b>Tour</b> to replay this walkthrough, <kbd>?</kbd> for every keyboard shortcut, and the <b>theme</b> toggle. Now build a scene: add planes and objects, and watch the lensed image respond.',
    mobileText: 'That is the tour. Everything else lives in this top bar: <b>undo / redo</b> for scene edits, the <b>preset</b> dropdown for ready-made scenes, <b>full screen</b>, the menu (☰) with <b>Save</b> and <b>Load</b> for configurations, <b>Docs</b> for all the physics and <b>Tour</b> to replay this walkthrough, and the <b>theme</b> toggle. Now build a scene: add planes and objects, and watch the lensed image respond.',
    final: true,
  },
];

function _tourClamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

// Position the highlight box around targetRect. Each edge is padded then clamped to the
// viewport INDEPENDENTLY, so a side that hugs a screen edge (e.g. the plane strip or the
// full-width mobile redshift axis) keeps its alignment with the target while the other
// sides keep their pad. The clamp floor is capped at the target's own edge: a constant
// inset would pull a viewport-flush edge 7px INSIDE the element, visibly offsetting the
// box off the target (worst on the bottom timeline elements). Flush edges instead draw
// the ring at the screen edge, sacrificing the soft outer ring on that side only.
function _positionSpotlight(targetRect) {
  if (!targetRect || targetRect.width === 0) {
    tour.spotlight.classList.add('no-target');
    Object.assign(tour.spotlight.style, { left: '50%', top: '50%', width: '0', height: '0' });
    return;
  }
  tour.spotlight.classList.remove('no-target');
  const pad = 6, inset = 7;   // inset exceeds the 5px accent-soft ring so it stays visible
  const vw = window.innerWidth, vh = window.innerHeight;
  const left   = Math.max(targetRect.left   - pad, Math.min(inset,      targetRect.left));
  const top    = Math.max(targetRect.top    - pad, Math.min(inset,      targetRect.top));
  const right  = Math.min(targetRect.right  + pad, Math.max(vw - inset, targetRect.right));
  const bottom = Math.min(targetRect.bottom + pad, Math.max(vh - inset, targetRect.bottom));
  Object.assign(tour.spotlight.style, {
    left:   `${left}px`,
    top:    `${top}px`,
    width:  `${Math.max(0, right - left)}px`,
    height: `${Math.max(0, bottom - top)}px`,
  });
}

const tour = {
  active: false, step: 0,
  steps: [],      // TOUR_STEPS filtered for this run (mobileOnly / desktopOnly steps by width)
  cleanup: null,  // per-step teardown (e.g. the swipe hint), run on step change / tour end
  backdrop: null, spotlight: null, tooltip: null, quitBtn: null,
};

// Remove the current step's artifact (if any) before entering another step or
// ending the tour.
function _tourStepCleanup() {
  if (!tour.cleanup) return;
  try { tour.cleanup(); } catch (_) {}
  tour.cleanup = null;
}

// Animated ‹ • › hint overlaid on a container during the mobile swipe tour
// steps: the dot slides left and right to suggest the gesture. compact is the
// smaller variant sized for the plane viewer's canvas.
function _tourShowSwipeHint(containerId, compact) {
  const host = document.getElementById(containerId);
  if (!host || document.getElementById('sl-swipe-hint')) return;
  const hint = document.createElement('div');
  hint.id = 'sl-swipe-hint';
  hint.className = 'sl-swipe-hint' + (compact ? ' sl-swipe-hint-compact' : '');
  hint.setAttribute('aria-hidden', 'true');
  hint.innerHTML = '<span class="sl-swipe-hint-chevron">‹</span><span class="sl-swipe-hint-dot"></span><span class="sl-swipe-hint-chevron">›</span>';
  host.appendChild(hint);
  tour.cleanup = () => hint.remove();
}

// ── First-visit tour nudge ────────────────────────────────────────────────────
// One-time callout for new visitors: the Tour button takes accent styling and a
// small bubble hangs beneath it. Clicking the bubble starts the tour (it is a
// child of the button, so the click bubbles into the existing listener). The
// first interaction anywhere else — pointer or key — dismisses it, and either
// way a localStorage flag stops it ever appearing again on this browser.
let _tourNudge = null;

function _initTourNudge() {
  try { if (localStorage.getItem('causticaTourPrompted')) return; } catch {}
  const btn = document.getElementById('sl-demo');
  if (!btn) return;
  btn.classList.add('sl-tour-nudge');
  const bubble = document.createElement('span');
  bubble.className = 'sl-tour-bubble';
  bubble.textContent = 'New here? Take the tour';
  btn.appendChild(bubble);
  // Presses on the button (or bubble) are left to the click → startTour path, so
  // removing the bubble mid-press can't swallow the click that starts the tour.
  const onDown = e => { if (!e.target?.closest?.('#sl-demo')) dismissTourNudge(); };
  const onKey  = () => dismissTourNudge();
  document.addEventListener('pointerdown', onDown, true);
  document.addEventListener('keydown', onKey, true);
  _tourNudge = { btn, bubble, onDown, onKey };
}

function dismissTourNudge() {
  if (!_tourNudge) return;
  document.removeEventListener('pointerdown', _tourNudge.onDown, true);
  document.removeEventListener('keydown', _tourNudge.onKey, true);
  _tourNudge.btn.classList.remove('sl-tour-nudge');
  _tourNudge.bubble.remove();
  _tourNudge = null;
  try { localStorage.setItem('causticaTourPrompted', '1'); } catch {}
}

function _tourKeyHandler(e) {
  if (!tour.active) return;
  if (e.key === 'Enter') { e.preventDefault(); tourNext(); }
  if (e.key === 'Escape') { endTour(); }
}

function startTour() {
  if (tour.active) return;
  dismissTourNudge();
  // The tour demonstrates the overlays and the creation tools, so a hidden
  // canvas makes no sense: drop the temporary clean-plot state and make sure
  // the tools it points at are visible.
  if (state.hideOverlays) {
    state.hideOverlays = false;
    document.querySelector('.sl-body')?.classList.remove('sl-hide-ov');
    _updateColorbar(); updateZsChip(); redraw();
  }
  tour.active = true;
  tour.step   = 0;
  // Mobile-only steps (touch gestures) drop out of the sequence on desktop.
  const mob = window.innerWidth <= 640;
  tour.steps  = TOUR_STEPS.filter(s => mob ? !s.desktopOnly : !s.mobileOnly);

  tour.backdrop  = document.createElement('div');
  tour.backdrop.className = 'tutorial-backdrop';
  tour.spotlight = document.createElement('div');
  tour.spotlight.className = 'tutorial-spotlight';
  tour.tooltip   = document.createElement('div');
  tour.tooltip.className = 'tutorial-tooltip';
  document.body.appendChild(tour.backdrop);
  document.body.appendChild(tour.spotlight);
  document.body.appendChild(tour.tooltip);

  window.addEventListener('resize', repositionTour);
  document.addEventListener('keydown', _tourKeyHandler);
  showTourStep();
}

function _tourTargetSel(s) {
  const mob = window.innerWidth <= 640;
  return (mob && s.mobileTarget) ? s.mobileTarget : s.target;
}

function showTourStep() {
  const s = tour.steps[tour.step];
  if (!s) { endTour(); return; }
  _tourStepCleanup();
  tour.tooltip.style.visibility = 'hidden'; // hide until positioned
  if (s.onEnter) {
    s.onEnter();
    setTimeout(_renderTourStep, 120); // let layout settle after drawer/tab changes
  } else {
    _renderTourStep();
  }
}

function _renderTourStep() {
  const s = tour.steps[tour.step];
  if (!s || !tour.active) return;

  const sel = _tourTargetSel(s);
  let targetRect = null;
  if (sel) {
    const el = document.querySelector(sel);
    if (el) targetRect = el.getBoundingClientRect();
  }

  _positionSpotlight(targetRect);

  const isFinal = !!s.final;
  tour.tooltip.innerHTML = `
    <div class="tt-arrow"></div>
    <div class="tt-step">Step ${tour.step + 1} / ${tour.steps.length} · ${s.label || ''}</div>
    <div class="tt-body">${(window.innerWidth <= 640 && s.mobileText) || s.text}</div>
    <div class="tt-actions">
      <button class="tt-skip" id="tt-skip">${isFinal ? 'Close' : 'Skip'}</button>
      <button class="primary tt-next" id="tt-next">${isFinal ? 'Finish' : 'Next →'}</button>
    </div>`;
  document.getElementById('tt-next').addEventListener('click', tourNext);
  document.getElementById('tt-skip').addEventListener('click', endTour);

  positionTourTooltip(targetRect, s.arrow);
  tour.tooltip.style.visibility = '';
}

function repositionTour() {
  if (!tour.active) return;
  const s = tour.steps[tour.step];
  if (!s) return;
  const sel = _tourTargetSel(s);
  let targetRect = null;
  if (sel) {
    const el = document.querySelector(sel);
    if (el) targetRect = el.getBoundingClientRect();
  }
  _positionSpotlight(targetRect);
  positionTourTooltip(targetRect, s.arrow);
}

function positionTourTooltip(targetRect, preferred) {
  const tt = tour.tooltip;
  tt.classList.remove('above', 'below', 'left', 'right');
  tt.style.visibility = 'hidden';
  tt.style.left = '0px'; tt.style.top = '0px';
  const ttRect = tt.getBoundingClientRect();
  const ttW = ttRect.width, ttH = ttRect.height;
  const margin = 22;
  let left, top, side = null;

  if (!targetRect || targetRect.width === 0) {
    left = (window.innerWidth  - ttW) / 2;
    top  = (window.innerHeight - ttH) / 2;
  } else {
    const cx = targetRect.left + targetRect.width  / 2;
    const cy = targetRect.top  + targetRect.height / 2;
    const space = {
      below: window.innerHeight - targetRect.bottom,
      above: targetRect.top,
      right: window.innerWidth  - targetRect.right,
      left:  targetRect.left,
    };
    const need = { below: ttH + margin, above: ttH + margin, right: ttW + margin, left: ttW + margin };
    const sides = ['below', 'above', 'right', 'left'];
    let chosen = preferred && space[preferred] >= need[preferred]
      ? preferred
      : sides.slice().sort((a, b) => space[b] - space[a])[0];
    side = chosen;
    switch (chosen) {
      case 'below': top  = targetRect.bottom + margin; left = cx - ttW / 2; break;
      case 'above': top  = targetRect.top - ttH - margin; left = cx - ttW / 2; break;
      case 'right': left = targetRect.right + margin;  top  = cy - ttH / 2; break;
      case 'left':  left = targetRect.left  - ttW - margin; top = cy - ttH / 2; break;
    }
  }
  const VP = 12;
  // Ensure upper bound is never less than lower bound (happens when tooltip
  // is wider/taller than the viewport minus padding).
  left = _tourClamp(left, VP, Math.max(VP, window.innerWidth  - ttW - VP));
  top  = _tourClamp(top,  VP, Math.max(VP, window.innerHeight - ttH - VP));
  tt.style.left = `${left}px`;
  tt.style.top  = `${top}px`;
  if (side) tt.classList.add(side);

  const arrow = tt.querySelector('.tt-arrow');
  if (arrow && targetRect && side) {
    const cx = targetRect.left + targetRect.width  / 2;
    const cy = targetRect.top  + targetRect.height / 2;
    if (side === 'below' || side === 'above') {
      arrow.style.left = `${_tourClamp(cx - left, 14, ttW - 14) - 6}px`;
      arrow.style.top  = '';
    } else {
      arrow.style.top  = `${_tourClamp(cy - top,  14, ttH - 14) - 6}px`;
      arrow.style.left = '';
    }
  } else if (arrow) {
    arrow.style.display = 'none';
  }
  tt.style.visibility = '';
}

function tourNext() {
  tour.step++;
  if (tour.step >= tour.steps.length) { endTour(); return; }
  showTourStep();
}

function endTour() {
  if (!tour.active) return;
  tour.active = false;
  _tourStepCleanup();
  _tourClosePlaneSetup();
  window.removeEventListener('resize', repositionTour);
  document.removeEventListener('keydown', _tourKeyHandler);
  tour.backdrop?.remove();  tour.spotlight?.remove();  tour.tooltip?.remove();
  tour.backdrop = tour.spotlight = tour.tooltip = null;
}
