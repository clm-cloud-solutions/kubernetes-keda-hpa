// @ts-check
// Operaciones sobre series temporales exportadas de Prometheus.
// Funciones puras (sin E/S): se prueban con datos sintéticos en scripts/test/.

/**
 * @typedef {{ t: number, v: number }} Point            t en segundos (epoch)
 * @typedef {{ metric: Record<string, string>, values: [number, string][] }} Matrix
 * @typedef {Record<string, Matrix[]>} SeriesBundle     nombre de consulta → resultado
 */

/**
 * @param {Matrix | undefined} entry
 * @returns {Point[]}
 */
export function toPoints(entry) {
  if (!entry) return [];
  /** @type {Point[]} */
  const out = [];
  for (const [t, raw] of entry.values) {
    const v = Number(raw);
    if (Number.isFinite(v)) out.push({ t: Number(t), v });
  }
  return out;
}

/**
 * Puntos de la primera serie de una consulta cuyas etiquetas coinciden.
 * `labels` admite cadenas exactas o expresiones regulares.
 * @param {SeriesBundle} bundle
 * @param {string} name
 * @param {Record<string, string | RegExp>} [labels]
 * @returns {Point[]}
 */
export function pick(bundle, name, labels = {}) {
  const entries = bundle[name] ?? [];
  const found = entries.find((entry) => matches(entry.metric, labels));
  return toPoints(found);
}

/**
 * Todas las series de una consulta, indexadas por el valor de una etiqueta.
 * @param {SeriesBundle} bundle
 * @param {string} name
 * @param {string} label
 * @returns {Record<string, Point[]>}
 */
export function byLabel(bundle, name, label) {
  /** @type {Record<string, Point[]>} */
  const out = {};
  for (const entry of bundle[name] ?? []) {
    const key = entry.metric[label] ?? '';
    out[key] = toPoints(entry);
  }
  return out;
}

/**
 * @param {Record<string, string>} metric
 * @param {Record<string, string | RegExp>} labels
 */
function matches(metric, labels) {
  return Object.entries(labels).every(([key, want]) => {
    const got = metric[key] ?? '';
    return want instanceof RegExp ? want.test(got) : got === want;
  });
}

/**
 * Valor vigente en el instante t (último punto con p.t ≤ t).
 * @param {Point[]} points
 * @param {number} t
 * @returns {number | null}
 */
export function valueAt(points, t) {
  let result = null;
  for (const point of points) {
    if (point.t > t) break;
    result = point.v;
  }
  return result;
}

/** @param {Point[]} points */
export function lastValue(points) {
  return points.length > 0 ? points[points.length - 1].v : null;
}

/**
 * @param {Point[]} points
 * @param {number} from
 * @param {number} to
 */
export function within(points, from, to) {
  return points.filter((point) => point.t >= from && point.t <= to);
}

/**
 * Máximo en [from, to] y cuándo ocurrió.
 * @param {Point[]} points
 * @param {number} from
 * @param {number} to
 * @returns {{ v: number, t: number } | null}
 */
export function maxIn(points, from, to) {
  /** @type {{ v: number, t: number } | null} */
  let best = null;
  for (const point of within(points, from, to)) {
    if (best === null || point.v > best.v) best = { v: point.v, t: point.t };
  }
  return best;
}

/**
 * Integral de la serie en [from, to], manteniendo cada valor hasta el siguiente
 * punto (escalón). Para réplicas·segundo o mensajes·segundo.
 * @param {Point[]} points
 * @param {number} from
 * @param {number} to
 */
export function integrate(points, from, to) {
  if (to <= from) return 0;
  let total = 0;
  let current = valueAt(points, from);
  let cursor = from;
  for (const point of points) {
    if (point.t <= from) continue;
    if (point.t >= to) break;
    if (current !== null) total += current * (point.t - cursor);
    current = point.v;
    cursor = point.t;
  }
  if (current !== null) total += current * (to - cursor);
  return total;
}

/**
 * Media ponderada por tiempo en [from, to]; null si no hay datos.
 * @param {Point[]} points
 * @param {number} from
 * @param {number} to
 */
export function meanOver(points, from, to) {
  if (to <= from) return null;
  const inside = within(points, from, to);
  if (inside.length === 0 && valueAt(points, from) === null) return null;
  // Solo cuenta el tramo que tiene datos, para no diluir la media con huecos.
  const first = valueAt(points, from) === null && inside.length > 0 ? inside[0].t : from;
  if (to <= first) return inside.length > 0 ? inside[0].v : null;
  return integrate(points, first, to) / (to - first);
}

/**
 * Incremento de un contador acumulado entre dos instantes. Si la serie aún no
 * existía en `from`, se toma 0 (el contador nace en cero).
 * @param {Point[]} points
 * @param {number} from
 * @param {number} to
 */
export function increase(points, from, to) {
  const end = valueAt(points, to);
  if (end === null) return 0;
  const start = valueAt(points, from) ?? 0;
  return Math.max(0, end - start);
}

/**
 * Primer instante ≥ from (y ≤ to) en que `test` se cumple y se mantiene
 * durante `sustainSeconds`. Devuelve null si no ocurre.
 * @param {Point[]} points
 * @param {number} from
 * @param {number} to
 * @param {(v: number) => boolean} test
 * @param {number} [sustainSeconds]
 */
export function firstTime(points, from, to, test, sustainSeconds = 0) {
  const inside = within(points, from, to);
  for (let i = 0; i < inside.length; i += 1) {
    if (!test(inside[i].v)) continue;
    let held = true;
    for (let j = i + 1; j < inside.length && inside[j].t - inside[i].t <= sustainSeconds; j += 1) {
      if (!test(inside[j].v)) {
        held = false;
        break;
      }
    }
    // Si la ventana de sostenimiento se sale de los datos, no se puede afirmar.
    const covered = sustainSeconds === 0 || inside[inside.length - 1].t - inside[i].t >= sustainSeconds;
    if (held && covered) return inside[i].t;
  }
  return null;
}

/**
 * Segundos en [from, to] durante los cuales `test` se cumple (escalón).
 * @param {Point[]} points
 * @param {number} from
 * @param {number} to
 * @param {(v: number) => boolean} test
 */
export function secondsWhere(points, from, to, test) {
  const flags = points.map((point) => ({ t: point.t, v: test(point.v) ? 1 : 0 }));
  return integrate(flags, from, to);
}

/**
 * Cambios de dirección (sube→baja o baja→sube) de una serie escalonada.
 * Mide oscilación: un escalado sano sube, se queda y baja una vez.
 * @param {Point[]} points
 * @param {number} from
 * @param {number} to
 */
export function directionChanges(points, from, to) {
  let last = 0;
  let changes = 0;
  const inside = within(points, from, to);
  for (let i = 1; i < inside.length; i += 1) {
    const diff = Math.sign(inside[i].v - inside[i - 1].v);
    if (diff === 0) continue;
    if (last !== 0 && diff !== last) changes += 1;
    last = diff;
  }
  return changes;
}

/**
 * Combina dos series punto a punto (en los instantes de `a`).
 * @param {Point[]} a
 * @param {Point[]} b
 * @param {(x: number, y: number) => number} fn
 * @returns {Point[]}
 */
export function combine(a, b, fn) {
  /** @type {Point[]} */
  const out = [];
  for (const point of a) {
    const other = valueAt(b, point.t);
    if (other === null) continue;
    const v = fn(point.v, other);
    if (Number.isFinite(v)) out.push({ t: point.t, v });
  }
  return out;
}

/**
 * Regresión lineal por mínimos cuadrados: y = intercept + slope·x.
 * @param {{ x: number, y: number }[]} samples
 * @returns {{ slope: number, intercept: number, r2: number, n: number } | null}
 */
export function linearFit(samples) {
  const n = samples.length;
  if (n < 2) return null;
  const meanX = samples.reduce((sum, s) => sum + s.x, 0) / n;
  const meanY = samples.reduce((sum, s) => sum + s.y, 0) / n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (const s of samples) {
    sxx += (s.x - meanX) ** 2;
    sxy += (s.x - meanX) * (s.y - meanY);
    syy += (s.y - meanY) ** 2;
  }
  if (sxx === 0) return null;
  const slope = sxy / sxx;
  const intercept = meanY - slope * meanX;
  // Si y no varía, la recta la explica por completo pero no hay relación que medir.
  const r2 = syy === 0 ? 0 : (sxy * sxy) / (sxx * syy);
  return { slope, intercept, r2, n };
}
