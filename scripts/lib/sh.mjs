// @ts-check
// Utilidades de consola y ejecución de comandos. Sin dependencias.
import { spawnSync } from 'node:child_process';

const color = process.stdout.isTTY && !process.env.NO_COLOR;
/** @param {string} code @param {string} text */
const paint = (code, text) => (color ? `\u001b[${code}m${text}\u001b[0m` : text);

export const log = {
  /** @param {string} msg */
  step: (msg) => console.log(`\n${paint('1;36', '▸')} ${paint('1', msg)}`),
  /** @param {string} msg */
  info: (msg) => console.log(`  ${msg}`),
  /** @param {string} msg */
  ok: (msg) => console.log(`  ${paint('32', '✓')} ${msg}`),
  /** @param {string} msg */
  warn: (msg) => console.log(`  ${paint('33', '!')} ${msg}`),
  /** @param {string} msg */
  err: (msg) => console.error(`  ${paint('31', '✗')} ${msg}`),
};

/** Error con mensaje para el usuario (el CLI lo imprime sin stack). */
export class LabError extends Error {}

/**
 * @typedef {object} RunOptions
 * @property {boolean} [capture]    devuelve stdout en vez de mostrarlo
 * @property {boolean} [allowFail]  no lanzar si el comando termina con error
 * @property {string}  [input]      texto a enviar por stdin
 * @property {string}  [cwd]
 * @property {Record<string, string | undefined>} [env]
 * @property {number}  [timeoutMs]
 */

/**
 * Ejecuta un comando SIN shell (los argumentos nunca se interpretan).
 * @param {string} cmd
 * @param {string[]} args
 * @param {RunOptions} [options]
 * @returns {{ status: number, stdout: string, stderr: string }}
 */
export function run(cmd, args, options = {}) {
  const capture = options.capture ?? false;
  const result = spawnSync(cmd, args, {
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    input: options.input,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    timeout: options.timeoutMs,
    stdio: [options.input === undefined ? 'inherit' : 'pipe', capture ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit'],
  });
  if (result.error) {
    const code = /** @type {NodeJS.ErrnoException} */ (result.error).code;
    if (code === 'ENOENT') throw new LabError(`No encuentro el comando "${cmd}". Instálalo y vuelve a intentar (make preflight lo comprueba).`);
    if (code === 'ETIMEDOUT') throw new LabError(`"${cmd} ${args.join(' ')}" superó el tiempo máximo.`);
    throw result.error;
  }
  const status = result.status ?? 1;
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  if (status !== 0 && !options.allowFail) {
    const detail = capture ? `\n${(stderr || stdout).trim()}` : '';
    throw new LabError(`Falló: ${cmd} ${args.join(' ')} (código ${status})${detail}`);
  }
  return { status, stdout, stderr };
}

/**
 * ¿Existe el comando en el PATH?
 * @param {string} cmd
 */
export function have(cmd) {
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8' });
  return probe.status === 0;
}

/** @param {number} ms */
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Espera mostrando una cuenta regresiva simple (una línea cada `every` s).
 * @param {number} seconds
 * @param {string} reason
 */
export async function countdown(seconds, reason) {
  const every = 30;
  let left = Math.round(seconds);
  log.info(`Esperando ${left}s: ${reason}`);
  while (left > 0) {
    const chunk = Math.min(every, left);
    await sleep(chunk * 1000);
    left -= chunk;
    if (left > 0) log.info(`  …quedan ${left}s`);
  }
}

/** Marca de tiempo compacta para identificadores: 20261122-031500 (UTC). */
export function stamp(date = new Date()) {
  const p = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}-${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}`;
}
