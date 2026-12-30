// Caustica Lite: draws the pictures.
//
// The canvas is split into panes, each showing one patch of sky centred on (0, 0):
//
//   ordinary pane   For every pixel theta, look up the source picture at
//                   beta = theta - alpha(theta). With thetaE = 0 this is the
//                   unlensed source.
//   inverse pane    A reconstruction. The picture as bent by one lens (`light`) is
//                   traced back through another (`model`): for every pixel beta, find
//                   its images under `model`, read the bent picture at each, and
//                   average. If the two lenses agree, the source comes back.
//
// WebGL 1 does this on the GPU. If WebGL is missing or fails, a slower,
// lower-resolution 2D canvas version takes over. Both have the same interface:
//   resize(width, height)   in device pixels
//   setPicture(canvas)      a square, power-of-two canvas with a black border
//   draw(scene)             { panes, source, halfPicture }
//     panes        [{ rect: [x, y, w, h] as fractions of the canvas from its top left,
//                     halfField: half the pane's shorter side, arcseconds,
//                     light: a lens from makeLens(),
//                     model: another one, only for an inverse pane }]
//     source       [x, y] of the picture's centre
//     halfPicture  half the picture's width, arcseconds

import { deflect, directionTable, findImages } from './sie.js';

const DIRECTIONS = 64;       // entries in the table used to find images

const VERTEX = `
attribute vec2 a_corner;
uniform vec2 u_halfView;
varying vec2 v_sky;
void main() {
  v_sky = a_corner * u_halfView;
  gl_Position = vec4(a_corner, 0.0, 1.0);
}`;

// deflect() and its helpers mirror sie.js, where the formulas are explained.
const SHARED = `
precision highp float;
struct Lens { vec2 center; vec2 axis; float q; float f; float k; };
uniform Lens u_light;
uniform sampler2D u_picture;
uniform vec2  u_source;
uniform float u_halfPicture;
varying vec2 v_sky;

float asinOverT(float t) {
  float t2 = t * t;
  if (t2 < 0.0025) return 1.0 + t2 * (1.0/6.0 + t2 * (3.0/40.0 + t2 * (5.0/112.0)));
  return atan(t, sqrt(1.0 - t2)) / t;      // more accurate than asin() on many GPUs
}

float asinhOverT(float t) {
  float t2 = t * t;
  if (t2 < 0.0025) return 1.0 - t2 * (1.0/6.0 - t2 * (3.0/40.0 - t2 * (5.0/112.0)));
  t = abs(t);
  return log(t + sqrt(t2 + 1.0)) / t;
}

vec2 deflect(Lens lens, vec2 d) {
  float r = length(d);
  if (r == 0.0) return vec2(0.0);
  float c = dot(lens.axis, d) / r;
  float s = (lens.axis.x * d.y - lens.axis.y * d.x) / r;
  float ax = lens.k * c * asinOverT(lens.f * c);
  float ay = lens.k * (s / lens.q) * asinhOverT(lens.f * s / lens.q);
  return vec2(lens.axis.x * ax - lens.axis.y * ay, lens.axis.y * ax + lens.axis.x * ay);
}

vec3 picture(vec2 beta) {
  vec2 uv = (beta - u_source) / (2.0 * u_halfPicture) + 0.5;
  vec2 inside = step(abs(uv - 0.5), vec2(0.5));
  return texture2D(u_picture, uv).rgb * inside.x * inside.y;
}

// The picture as bent by u_light.
vec3 bentPicture(vec2 theta) {
  return picture(theta - deflect(u_light, theta - u_light.center));
}`;

const ORDINARY = SHARED + `
void main() {
  gl_FragColor = vec4(bentPicture(v_sky), 1.0);
}`;

// The image search is findImages() in sie.js.
const INVERSE = SHARED + `
uniform Lens u_model;
uniform vec4 u_table[${DIRECTIONS + 1}];     // direction, deflection

float cross2(vec2 a, vec2 b) { return a.x * b.y - a.y * b.x; }

void main() {
  vec2 beta = v_sky - u_model.center;
  vec3 sum = vec3(0.0);
  float count = 0.0;
  vec4 a = u_table[0];
  float fa = cross2(beta + a.zw, a.xy);
  for (int i = 1; i <= ${DIRECTIONS}; i++) {
    vec4 b = u_table[i];
    float fb = cross2(beta + b.zw, b.xy);
    if ((fa < 0.0) != (fb < 0.0)) {
      float lo = 0.0, hi = 1.0, flo = fa, fhi = fb;
      vec2 w, e;
      for (int step = 0; step < 3; step++) {
        float t = lo + (hi - lo) * flo / (flo - fhi);
        e = mix(a.xy, b.xy, t);
        w = beta + deflect(u_model, e);
        float f = cross2(w, e);
        if (f == 0.0) break;
        if ((f < 0.0) == (flo < 0.0)) { lo = t; flo = f; } else { hi = t; fhi = f; }
      }
      if (dot(w, e) > 0.0) { sum += bentPicture(u_model.center + w); count += 1.0; }
    }
    a = b; fa = fb;
  }
  if (count == 0.0) { sum = bentPicture(v_sky + u_table[0].zw); count = 1.0; }
  gl_FragColor = vec4(sum / count, 1.0);
}`;

// A pane's place on the canvas in pixels from the top left, and its half-extent on
// the sky in arcseconds.
function placePane(canvas, pane) {
  const x0 = Math.round(pane.rect[0] * canvas.width),  x1 = Math.round((pane.rect[0] + pane.rect[2]) * canvas.width);
  const y0 = Math.round(pane.rect[1] * canvas.height), y1 = Math.round((pane.rect[1] + pane.rect[3]) * canvas.height);
  const w = Math.max(1, x1 - x0), h = Math.max(1, y1 - y0), m = Math.min(w, h);
  return { x: x0, y: y0, w, h, halfX: pane.halfField * w / m, halfY: pane.halfField * h / m };
}

function shrink(picture, side) {
  const small = document.createElement('canvas');
  small.width = small.height = side;
  const ctx = small.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(picture, 0, 0, side, side);
  return small;
}

function webglRenderer(canvas, onRestore) {
  const options = { alpha: false, antialias: false, depth: false };
  const gl = canvas.getContext('webgl', options) || canvas.getContext('experimental-webgl', options);
  if (!gl) throw new Error('WebGL unavailable');
  const highp = gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT);
  if (!highp || highp.precision === 0) throw new Error('No highp in fragment shaders');

  let ordinary = null, inverse = null, sharp = null, small = null, picture = null;

  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
    return shader;
  }

  // Returns { program, at: uniform locations by name }.
  function link(fragment) {
    const program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragment));
    gl.bindAttribLocation(program, 0, 'a_corner');
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    const at = {};
    const n = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const name = gl.getActiveUniform(program, i).name;
      at[name] = gl.getUniformLocation(program, name);
    }
    return { program, at };
  }

  function makeTexture(minFilter) {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, minFilter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return texture;
  }

  function init() {
    ordinary = link(ORDINARY);
    inverse  = link(INVERSE);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.clearColor(0, 0, 0, 1);

    // Mipmaps (and anisotropic filtering where available) keep the squashed inner
    // images smooth instead of noisy.
    sharp = makeTexture(gl.LINEAR_MIPMAP_LINEAR);
    const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
    if (aniso) {
      const most = gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT);
      gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, most));
    }
    // The inverse pane reads the picture inside a branch, where a GPU cannot choose a
    // mipmap level, so it gets a small copy that needs none.
    small = makeTexture(gl.LINEAR);
    if (picture) upload();
  }

  function upload() {
    gl.bindTexture(gl.TEXTURE_2D, sharp);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, picture);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.bindTexture(gl.TEXTURE_2D, small);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, shrink(picture, 256));
  }

  function setLens(at, name, lens) {
    gl.uniform2f(at[name + '.center'], lens.x, lens.y);
    gl.uniform2f(at[name + '.axis'], lens.cos, lens.sin);
    gl.uniform1f(at[name + '.q'], lens.q);
    gl.uniform1f(at[name + '.f'], lens.f);
    gl.uniform1f(at[name + '.k'], lens.k);
  }

  init();
  // Phones drop WebGL contexts in background tabs; rebuild when one comes back.
  canvas.addEventListener('webglcontextlost', e => e.preventDefault());
  canvas.addEventListener('webglcontextrestored', () => { init(); onRestore(); });

  return {
    resize(width, height) { canvas.width = width; canvas.height = height; },
    setPicture(p) { picture = p; upload(); },
    draw(scene) {
      if (!picture || gl.isContextLost()) return;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clear(gl.COLOR_BUFFER_BIT);
      scene.panes.forEach(pane => {
        const { program, at } = pane.model ? inverse : ordinary;
        const place = placePane(canvas, pane);
        gl.viewport(place.x, canvas.height - place.y - place.h, place.w, place.h);
        gl.useProgram(program);
        gl.bindTexture(gl.TEXTURE_2D, pane.model ? small : sharp);
        gl.uniform2f(at.u_halfView, place.halfX, place.halfY);
        gl.uniform2fv(at.u_source, scene.source);
        gl.uniform1f(at.u_halfPicture, scene.halfPicture);
        setLens(at, 'u_light', pane.light);
        if (pane.model) {
          setLens(at, 'u_model', pane.model);
          gl.uniform4fv(at['u_table[0]'], [].concat.apply([], directionTable(pane.model, DIRECTIONS)));
        }
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      });
    },
  };
}

function cpuRenderer(canvas) {
  const MAX_SIDE = 480;    // longest side drawn, in pixels; CSS scales it up
  const TEXELS   = 256;    // the picture is shrunk to this, a stand-in for mipmaps
  const ctx = canvas.getContext('2d');
  let texels = null;

  // Adds the picture's color at a source position to sum, by bilinear lookup.
  // Everything outside the picture is black.
  function addPicture(scene, bx, by, sum) {
    const toTexel = TEXELS / (2 * scene.halfPicture);
    const u = (bx - scene.source[0] + scene.halfPicture) * toTexel - 0.5;
    const v = (scene.halfPicture - by + scene.source[1]) * toTexel - 0.5;
    const iu = Math.floor(u), iv = Math.floor(v);
    if (iu < 0 || iv < 0 || iu >= TEXELS - 1 || iv >= TEXELS - 1) return;
    const fu = u - iu, fv = v - iv, t = 4 * (iv * TEXELS + iu), row = 4 * TEXELS;
    for (let k = 0; k < 3; k++) {
      sum[k] += (1 - fv) * ((1 - fu) * texels[t + k]       + fu * texels[t + 4 + k])
              +      fv  * ((1 - fu) * texels[t + row + k] + fu * texels[t + row + 4 + k]);
    }
  }

  function drawPane(scene, pane) {
    const place = placePane(canvas, pane), light = pane.light, model = pane.model;
    const table = model ? directionTable(model, DIRECTIONS) : null;
    const out = ctx.createImageData(place.w, place.h), px = out.data;
    const sum = [0, 0, 0];
    for (let j = 0, o = 0; j < place.h; j++) {
      const y = place.halfY * (1 - 2 * (j + 0.5) / place.h);
      for (let i = 0; i < place.w; i++, o += 4) {
        const x = place.halfX * (2 * (i + 0.5) / place.w - 1);
        sum[0] = sum[1] = sum[2] = 0;
        let count = 1;
        if (model) {
          const images = findImages(model, table, x - model.x, y - model.y, 2);
          count = images.length;
          for (let n = 0; n < count; n++) {
            const tx = model.x + images[n][0], ty = model.y + images[n][1];
            const a = deflect(light, tx - light.x, ty - light.y);
            addPicture(scene, tx - a[0], ty - a[1], sum);
          }
        } else {
          const a = deflect(light, x - light.x, y - light.y);
          addPicture(scene, x - a[0], y - a[1], sum);
        }
        for (let k = 0; k < 3; k++) px[o + k] = sum[k] / count;
        px[o + 3] = 255;
      }
    }
    ctx.putImageData(out, place.x, place.y);
  }

  return {
    resize(width, height) {
      const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
      canvas.width  = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
    },
    setPicture(p) { texels = shrink(p, TEXELS).getContext('2d').getImageData(0, 0, TEXELS, TEXELS).data; },
    draw(scene) { if (texels) scene.panes.forEach(pane => drawPane(scene, pane)); },
  };
}

export function createRenderer(canvas, onRestore) {
  try {
    return webglRenderer(canvas, onRestore);
  } catch (err) {
    console.warn('Caustica Lite: using the 2D canvas renderer.', err);
    // A canvas that has held a WebGL context cannot give a 2D one, so swap it.
    const fresh = canvas.cloneNode(false);
    canvas.parentNode.replaceChild(fresh, canvas);
    return cpuRenderer(fresh);
  }
}
