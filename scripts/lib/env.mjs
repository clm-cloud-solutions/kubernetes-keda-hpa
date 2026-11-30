// @ts-check
// Carga de configuración: config/lab.env + config/experimento.env (+ kubebolt.env).
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LabError } from './sh.mjs';

/** Raíz del proyecto (dos niveles arriba de scripts/lib). */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Lee un archivo KEY=VALUE. Admite comentarios de línea y al final de la línea
 * (precedidos de espacio), y valores entre comillas.
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function parseEnv(text) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    const quoted = value.match(/^(["'])(.*?)\1/);
    if (quoted) {
      value = quoted[2];
    } else {
      const hash = value.search(/\s#/);
      if (hash >= 0) value = value.slice(0, hash).trim();
      if (value.startsWith('#')) value = '';
    }
    out[key] = value;
  }
  return out;
}

/**
 * @param {string} relativePath
 * @param {boolean} [optional]
 */
function readEnvFile(relativePath, optional = false) {
  const path = join(ROOT, relativePath);
  if (!existsSync(path)) {
    if (optional) return {};
    throw new LabError(`No existe ${relativePath}`);
  }
  return parseEnv(readFileSync(path, 'utf8'));
}

/**
 * Configuración completa. Las variables de entorno pisan a los archivos, pero
 * solo para claves que ya existen en ellos (así un typo no pasa desapercibido).
 * @returns {{ lab: Record<string, string>, exp: Record<string, string>, kubebolt: Record<string, string>, all: Record<string, string> }}
 */
export function loadConfig() {
  const lab = readEnvFile('config/lab.env');
  const exp = readEnvFile('config/experimento.env');
  const kubebolt = readEnvFile('config/kubebolt.env', true);
  for (const group of [lab, exp, kubebolt]) {
    for (const key of Object.keys(group)) {
      const override = process.env[key];
      if (override !== undefined && override !== '') group[key] = override;
    }
  }
  return { lab, exp, kubebolt, all: { ...lab, ...exp } };
}

/**
 * Entero obligatorio de la configuración.
 * @param {Record<string, string>} cfg
 * @param {string} key
 */
export function int(cfg, key) {
  const n = Number(cfg[key]);
  if (!Number.isInteger(n)) throw new LabError(`${key} debe ser un entero (valor: "${cfg[key] ?? ''}"). Revisa config/experimento.env`);
  return n;
}

/**
 * Número obligatorio de la configuración.
 * @param {Record<string, string>} cfg
 * @param {string} key
 */
export function float(cfg, key) {
  const n = Number(cfg[key]);
  if (!Number.isFinite(n)) throw new LabError(`${key} debe ser un número (valor: "${cfg[key] ?? ''}"). Revisa config/experimento.env`);
  return n;
}
