// Caustica Lite: physics of a singular isothermal ellipsoid (SIE), in closed form.
//
// Angles on the sky are in arcseconds, masses in solar masses, distances in Mpc.
// In the lens's own frame (x along its long axis) the convergence is
//
//     kappa = sqrt(q) thetaE / (2 sqrt(q^2 x^2 + y^2))
//
// with q the short-to-long axis ratio. In this normalization the critical curve
// encloses the area pi thetaE^2, and so the same mass, whatever q is: the
// ellipticity control reshapes the lens without changing its mass.
// (Caustica's own SIE parameter b is thetaE / sqrt(q).)

// phi: angle of the long axis in radians, counterclockwise from the x axis.
export function makeLens(x, y, thetaE, q, phi) {
  return {
    x, y, thetaE, q,
    cos: Math.cos(phi), sin: Math.sin(phi),
    f: Math.sqrt(1 - q * q),
    k: thetaE * Math.sqrt(q),
  };
}

// ── Deflection (Kormann, Schneider & Bartelmann 1994) ──────────────────────
//
// With c, s the cosine and sine of the polar angle and f = sqrt(1 - q^2),
//
//     alpha_x = thetaE sqrt(q) / f  asin(f c)
//     alpha_y = thetaE sqrt(q) / f  asinh(f s / q)
//
// This depends only on direction, never on radius, so nothing grows near the centre
// and no softening core is needed. The 0/0 at f = 0 (a circular lens) goes away by
// writing it with asin(t)/t and asinh(t)/t, which are smooth and equal 1 at t = 0.
// renderer.js holds the same functions in GLSL: change both together.

function asinOverT(t) {
  const t2 = t * t;
  if (t2 < 0.0025) return 1 + t2 * (1 / 6 + t2 * (3 / 40 + t2 * (5 / 112)));
  return Math.asin(t) / t;
}

function asinhOverT(t) {
  const t2 = t * t;
  if (t2 < 0.0025) return 1 - t2 * (1 / 6 - t2 * (3 / 40 - t2 * (5 / 112)));
  return Math.asinh(t) / t;
}

// Deflection at the offset (dx, dy) from the lens centre. At the exact centre the
// direction is undefined; zero is the average over all directions.
export function deflect(lens, dx, dy) {
  const r = Math.hypot(dx, dy);
  if (r === 0) return [0, 0];
  const c = (lens.cos * dx + lens.sin * dy) / r;
  const s = (lens.cos * dy - lens.sin * dx) / r;
  const ax = lens.k * c * asinOverT(lens.f * c);
  const ay = lens.k * (s / lens.q) * asinhOverT(lens.f * s / lens.q);
  return [lens.cos * ax - lens.sin * ay, lens.sin * ax + lens.cos * ay];
}

// ── Critical curves and caustics ───────────────────────────────────────────
//
// Tangential critical curve: exactly the ellipse kappa = 1/2.
// Tangential caustic: that ellipse traced back to the source.
// Radial critical curve: for a singular lens it is a single point, the lens centre.
// Radial caustic: the centre traced back along every direction, -alpha(direction).
// It is also called the cut. Crossing it adds or removes one image, as with any
// radial caustic, but at the centre and infinitely faint.

// [long, short] semi-axes of the tangential critical curve, which is centred on the
// lens and shares its orientation.
export function criticalAxes(lens) {
  return [lens.thetaE / Math.sqrt(lens.q), lens.thetaE * Math.sqrt(lens.q)];
}

// Both caustics as n points each, relative to the lens centre.
export function caustics(lens, n) {
  const tangential = [], radial = [];
  for (let i = 0; i < n; i++) {
    const t = 2 * Math.PI * i / n, c = Math.cos(t), s = Math.sin(t);   // lens frame
    const ex = lens.cos * c - lens.sin * s, ey = lens.sin * c + lens.cos * s;
    const a = deflect(lens, ex, ey);
    const r = lens.k / Math.sqrt(lens.q * lens.q * c * c + s * s);     // critical ellipse
    tangential.push([r * ex - a[0], r * ey - a[1]]);
    radial.push([-a[0], -a[1]]);
  }
  return { tangential, radial };
}

// ── Images of a source point ───────────────────────────────────────────────
//
// The deflection depends only on direction, so theta = beta + alpha(direction) for
// every image. A direction e is right when beta + alpha(e) really points along e:
//
//     F(e) = (beta + alpha(e)) x e = 0   and   (beta + alpha(e)) . e > 0
//
// That is a search around one circle: tabulate alpha for n directions, look for sign
// changes of F, and refine each one.

export function directionTable(lens, n) {
  const table = [];
  for (let i = 0; i <= n; i++) {       // the last entry repeats the first
    const t = 2 * Math.PI * (i % n) / n, ex = Math.cos(t), ey = Math.sin(t);
    const a = deflect(lens, ex, ey);
    table.push([ex, ey, a[0], a[1]]);
  }
  return table;
}

// Images of the point (bx, by) relative to the lens centre, also relative to it.
// refine: steps of false position per image (2 is plenty for drawing).
export function findImages(lens, table, bx, by, refine) {
  const images = [];
  let a = table[0], fa = (bx + a[2]) * a[1] - (by + a[3]) * a[0];
  for (let i = 1; i < table.length; i++) {
    const b = table[i], fb = (bx + b[2]) * b[1] - (by + b[3]) * b[0];
    if ((fa < 0) !== (fb < 0)) {
      let lo = 0, hi = 1, flo = fa, fhi = fb, wx = 0, wy = 0, ex = 0, ey = 0;
      for (let step = 0; step <= refine; step++) {
        const t = lo + (hi - lo) * flo / (flo - fhi);
        ex = a[0] + (b[0] - a[0]) * t;
        ey = a[1] + (b[1] - a[1]) * t;
        const d = deflect(lens, ex, ey);
        wx = bx + d[0]; wy = by + d[1];
        const f = wx * ey - wy * ex;
        if (f === 0) break;
        if ((f < 0) === (flo < 0)) { lo = t; flo = f; } else { hi = t; fhi = f; }
      }
      if (wx * ex + wy * ey > 0) images.push([wx, wy]);
    }
    a = b; fa = fb;
  }
  // Only a point exactly behind the centre can get here without an image.
  if (!images.length) images.push([bx + table[0][2], by + table[0][3]]);
  return images;
}

// How many times brighter lensing makes an image at the offset (dx, dy). An SIE
// stretches images only around the lens, by 1 / |1 - 2 kappa|, never toward or away
// from it, so that factor is the whole magnification.
export function magnification(lens, dx, dy) {
  if (lens.k === 0) return 1;
  const c = lens.cos * dx + lens.sin * dy, s = lens.cos * dy - lens.sin * dx;
  const twoKappa = lens.k / Math.sqrt(lens.q * lens.q * c * c + s * s);
  return 1 / Math.abs(1 - twoKappa);
}

// ── Mass and distances ─────────────────────────────────────────────────────
//
// Flat LambdaCDM with Caustica's default cosmology. The comoving distance has no
// elementary closed form, so it is a midpoint sum (as in Caustica).

const C_KMS   = 299792.458;
const G       = 4.30091e-9;            // Mpc (km/s)^2 / solar mass
const H0      = 70;                    // km/s/Mpc
const OMEGA_M = 0.3;
const ARCSEC  = Math.PI / 648000;      // radians

function comovingDistance(z) {
  const n = 200, dz = z / n;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += 1 / Math.sqrt(OMEGA_M * Math.pow(1 + (i + 0.5) * dz, 3) + 1 - OMEGA_M);
  }
  return (C_KMS / H0) * sum * dz;
}

// Einstein radius for a given mass inside the critical curve.
//     thetaE^2 = (4 G M / c^2)  D_LS / (D_L D_S)
// A source level with the lens or in front of it is not lensed.
export function einsteinRadius(mass, zLens, zSource) {
  if (zSource <= zLens) return 0;
  const chiL = comovingDistance(zLens), chiS = comovingDistance(zSource);
  const dL  = chiL / (1 + zLens);
  const dS  = chiS / (1 + zSource);
  const dLS = (chiS - chiL) / (1 + zSource);
  return Math.sqrt(4 * G * mass / (C_KMS * C_KMS) * dLS / (dL * dS)) / ARCSEC;
}
