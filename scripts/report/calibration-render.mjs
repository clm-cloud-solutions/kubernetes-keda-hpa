// @ts-check
// Informe del análisis de carga (Markdown) y archivo de valores sugeridos.
import { RULES } from './calibration.mjs';
import { formatNumber } from './svg.mjs';

/**
 * @typedef {ReturnType<typeof import('./calibration.mjs').analyzeCalibration>} Analysis
 */

/** @param {number | null | undefined} v @param {number} [d] */
const n = (v, d = 0) => (v === null || v === undefined || !Number.isFinite(v) ? '–' : formatNumber(v, d));
/** @param {number | null | undefined} v */
const pct = (v) => (v === null || v === undefined || !Number.isFinite(v) ? '–' : `${(v * 100).toFixed(0)} %`);
/** @param {number | null | undefined} bytes */
const mib = (bytes) => (bytes === null || bytes === undefined || !Number.isFinite(bytes) ? '–' : `${(bytes / 1024 / 1024).toFixed(0)} Mi`);
/** @param {number | null | undefined} cores */
const milli = (cores) => (cores === null || cores === undefined || !Number.isFinite(cores) ? '–' : `${(cores * 1000).toFixed(0)}m`);

/**
 * @param {Analysis} analysis
 */
export function renderCalibrationMarkdown(analysis) {
  /** @type {string[]} */
  const out = [];
  out.push('# Análisis de carga de los microservicios', '');
  out.push(`Corrida: \`${analysis.runId}\`. Escalera de carga con réplicas fijas y sin autoscaler: lo que se ve aquí es el comportamiento propio de cada servicio.`, '');

  for (const service of [analysis.order, analysis.makeline]) {
    out.push(`## ${service.container}`, '');
    out.push(`Requests: CPU ${milli(service.requests.cpuCores)}, memoria ${mib(service.requests.memBytes)} · Límites: CPU ${milli(service.limits.cpuCores)}, memoria ${mib(service.limits.memBytes)}`, '');
    out.push(`| Escalón | Demanda total | ${service.unit} por pod | CPU por pod | CPU (% request) | Memoria por pod | Memoria (% request) | Buenas | p95 | Cola (msj/s) | ¿Saturado? |`);
    out.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|:---:|');
    for (const row of service.rows) {
      out.push(
        `| ${row.step} | ${n(row.offeredRps)} tx/s | ${n(row.perPodRate, 1)} | ${milli(row.cpuCores)} | ${pct(row.cpuUtil)} | ${mib(row.memBytes)} | ${pct(row.memUtil)} | ${row.goodRatio === null ? '–' : `${n(row.goodRatio * 100, 1)} %`} | ${row.p95Ms === null ? '–' : `${n(row.p95Ms)} ms`} | ${n(row.queueGrowth, 1)} | ${row.saturated ? 'sí' : 'no'} |`,
      );
    }
    out.push('');
    out.push(`**Codo:** ${service.knee ? `${service.knee.step}, ${n(service.knee.perPodRate, 1)} ${service.unit} por pod (CPU ${pct(service.knee.cpuUtil)}, memoria ${pct(service.knee.memUtil)} del request)` : 'no se pudo determinar'}.${service.reachedSaturation ? '' : ' El servicio no llegó a saturar: el codo real está más arriba.'}`, '');
    out.push('**Ajuste lineal sobre los escalones sanos**', '');
    out.push('| Recurso | Costo por unidad de trabajo | En reposo (intercepto) | R² | Recorrido (puntos de utilización) |', '|---|---:|---:|---:|---:|');
    out.push(`| CPU | ${service.cpu.fit ? `${n(service.cpu.fit.slope * 1000, 2)} m por ${unitOne(service.unit)}` : '–'} | ${service.cpu.fit ? milli(service.cpu.fit.intercept) : '–'} | ${service.cpu.fit ? n(service.cpu.fit.r2, 2) : '–'} | ${n(service.cpu.spanPoints)} |`);
    out.push(`| Memoria | ${service.memory.fit ? `${n(service.memory.fit.slope / 1024, 1)} Ki por ${unitOne(service.unit)}` : '–'} | ${service.memory.fit ? mib(service.memory.fit.intercept) : '–'} | ${service.memory.fit ? n(service.memory.fit.r2, 2) : '–'} | ${n(service.memory.spanPoints)} |`);
    out.push('');
    out.push(`Memoria al volver a la carga inicial: ${mib(service.memory.returnBytes)}${service.memory.released === null ? ' (no creció lo suficiente como para medir si se libera)' : ` — devolvió el ${pct(service.memory.released)} de lo que había crecido`}.`, '');
    out.push(`### Métrica recomendada para el HPA: \`${service.recommendation.metric}\`${service.recommendation.confident ? '' : ' (con reservas)'}`, '');
    for (const reason of service.recommendation.reasons) out.push(`- ${reason}`);
    out.push('');
    out.push(`**Punto de operación:** ${service.operatingRate === null ? 'no se pudo estimar' : `${n(service.operatingRate, 1)} ${service.unit} por pod`} (${service.operatingRateSource}). Es el valor que iguala a KEDA con el HPA en régimen.`, '');
  }

  out.push('## Tiers estáticos y dependencias', '', 'Solo importa que no sean el cuello de botella.', '', '| Workload | Máximo de CPU por pod | % del límite | Máximo de memoria por pod | % del límite | ¿Justo? |', '|---|---:|---:|---:|---:|:---:|');
  for (const other of analysis.others) {
    out.push(`| ${other.container} | ${milli(other.peakCpuCores)} | ${pct(other.cpuOfLimit)} | ${mib(other.peakMemBytes)} | ${pct(other.memOfLimit)} | ${other.tight ? 'sí — súbele recursos' : 'no'} |`);
  }
  out.push('');

  out.push('## Valores sugeridos', '', 'Quedaron en `config/experimento.sugerido.env`. Revísalos y copia a `config/experimento.env` los que quieras adoptar.', '', '```');
  for (const [key, value] of Object.entries(analysis.suggestions.values)) out.push(`${key}=${value}`);
  out.push('```', '');
  for (const note of analysis.suggestions.notes) out.push(`- ${note}`);
  for (const warning of analysis.suggestions.warnings) out.push(`- **Atención:** ${warning}`);
  out.push('');

  out.push('## Regla de decisión', '', 'Un recurso sirve como señal del HPA cuando:', '');
  out.push(`- explica la carga: R² ≥ ${n(RULES.minR2, 1)} en el ajuste lineal sobre los escalones sanos;`);
  out.push(`- se mueve de verdad: ≥ ${RULES.minSpanPoints} puntos de utilización entre el primer escalón y el codo;`);
  out.push(`- y, si es memoria, se libera: devuelve ≥ ${(RULES.minReleased * 100).toFixed(0)} % de lo que creció cuando la carga baja (si no, el HPA nunca reduce réplicas).`);
  out.push('', `Si sirven los dos, gana el que llega antes a su límite; si quedan a menos de ${RULES.closeCallPoints} puntos, se sugieren ambos. Los umbrales están en \`scripts/report/calibration.mjs\` (RULES) y son discutibles: la tabla de arriba tiene los datos para decidir distinto.`, '');
  return out.join('\n');
}

/** @param {string} unit */
function unitOne(unit) {
  return unit.replace('órdenes/s', 'orden/s').replace('mensajes/s', 'mensaje/s');
}

/**
 * Contenido de config/experimento.sugerido.env.
 * @param {Analysis} analysis
 * @param {string} generatedAt
 */
export function renderSuggestedEnv(analysis, generatedAt) {
  const lines = [
    `# Sugerencias del análisis de carga ${analysis.runId} (${generatedAt}).`,
    '# No se aplican solas: copia a config/experimento.env las que quieras adoptar.',
    '# El detalle y la justificación están en results/' + analysis.runId + '/analisis-de-carga.md',
    '',
  ];
  for (const [key, value] of Object.entries(analysis.suggestions.values)) lines.push(`${key}=${value}`);
  lines.push('');
  for (const note of analysis.suggestions.notes) lines.push(`# ${note}`);
  for (const warning of analysis.suggestions.warnings) lines.push(`# ATENCIÓN: ${warning}`);
  lines.push('');
  return lines.join('\n');
}
