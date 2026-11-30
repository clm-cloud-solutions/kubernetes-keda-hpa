// @ts-check
// Sustitución de ${VARIABLE} en las plantillas YAML.
import { LabError } from './sh.mjs';

/**
 * Reemplaza ${NOMBRE} por su valor. Solo toca nombres en MAYÚSCULAS entre
 * llaves, así que `$rc`, `$?` o `$(cmd)` dentro de un script quedan intactos.
 * Falla si una variable no está definida: mejor un error claro que un
 * manifiesto con un hueco.
 * @param {string} text
 * @param {Record<string, string | number>} vars
 * @param {string} [source] nombre del archivo, para el mensaje de error
 */
export function render(text, vars, source = 'plantilla') {
  /** @type {string[]} */
  const missing = [];
  const out = text.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (whole, name) => {
    if (!(name in vars) || vars[name] === undefined || vars[name] === '') {
      missing.push(name);
      return whole;
    }
    return String(vars[name]);
  });
  if (missing.length > 0) {
    throw new LabError(`En ${source} faltan valores para: ${[...new Set(missing)].join(', ')}. Revisa config/experimento.env`);
  }
  return out;
}
