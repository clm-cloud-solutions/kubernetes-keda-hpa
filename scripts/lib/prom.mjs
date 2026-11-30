// @ts-check
// Cliente mínimo de la API HTTP de Prometheus (fetch nativo de Node).
import { LabError } from './sh.mjs';
import { withPortForward } from './kube.mjs';

/**
 * @typedef {{ metric: Record<string, string>, values: [number, string][] }} Matrix
 * @typedef {{ metric: Record<string, string>, value: [number, string] }} Sample
 */

/**
 * @param {string} base
 * @param {string} path
 * @param {Record<string, string | number>} params
 */
async function call(base, path, params) {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) body.set(key, String(value));
  const response = await fetch(`${base}${path}`, { method: 'POST', body, signal: AbortSignal.timeout(60_000) });
  const text = await response.text();
  /** @type {any} */
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new LabError(`Prometheus respondió algo que no es JSON (HTTP ${response.status}): ${text.slice(0, 200)}`);
  }
  if (json.status !== 'success') {
    throw new LabError(`Prometheus rechazó la consulta: ${json.error ?? text.slice(0, 200)}\n  consulta: ${params.query ?? ''}`);
  }
  return json.data;
}

/**
 * Consulta instantánea.
 * @param {string} base
 * @param {string} query
 * @param {number} [timeSeconds]
 * @returns {Promise<Sample[]>}
 */
export async function instant(base, query, timeSeconds) {
  /** @type {Record<string, string | number>} */
  const params = { query };
  if (timeSeconds !== undefined) params.time = timeSeconds;
  const data = await call(base, '/api/v1/query', params);
  if (data.resultType === 'scalar') return [{ metric: {}, value: data.result }];
  return data.result;
}

/**
 * Consulta por rango.
 * @param {string} base
 * @param {string} query
 * @param {number} startSeconds
 * @param {number} endSeconds
 * @param {number} stepSeconds
 * @returns {Promise<Matrix[]>}
 */
export async function range(base, query, startSeconds, endSeconds, stepSeconds) {
  const data = await call(base, '/api/v1/query_range', { query, start: startSeconds, end: endSeconds, step: stepSeconds });
  return data.result;
}

/**
 * Ejecuta `fn` con un port-forward abierto al Prometheus del laboratorio.
 * @template T
 * @param {(base: string) => Promise<T>} fn
 */
export function withPrometheus(fn) {
  return withPortForward('monitoring', 'prometheus', 9090, fn);
}
