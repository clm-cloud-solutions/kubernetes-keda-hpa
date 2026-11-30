// @ts-check
// Informe comparativo HPA vs KEDA: tabla de indicadores + Markdown + HTML.
import { escapeXml, formatClock, formatInteger, formatNumber, lineChart } from './svg.mjs';

/**
 * @typedef {ReturnType<typeof import('./kpis.mjs').computeKpis>} Kpis
 * @typedef {object} Row
 * @property {string} group
 * @property {string} label
 * @property {number | null} hpa
 * @property {number | null} keda
 * @property {'lower' | 'higher' | 'info'} better
 * @property {(v: number) => string} format
 * @property {number} [tolerance]     diferencia absoluta por debajo de la cual se considera empate
 * @property {number} [relTolerance]  diferencia relativa de empate (por defecto 5 %; 0 en porcentajes)
 * @property {string} [note]
 * @property {string} [key]  identificador estable de las filas que usa el informe de serie
 * @property {number} [unitScale] divisor que aplica `format` (60 si muestra minutos de un valor en segundos)
 */

export const fmt = {
  // En tablas, los enteros van completos y con separador de miles (14.900, no 14.9K).
  /** @param {number} v */ int: (v) => formatInteger(v),
  /** @param {number} v */ pct: (v) => `${(v * 100).toLocaleString('es', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} %`,
  /** @param {number} v */ pct0: (v) => `${(v * 100).toLocaleString('es', { maximumFractionDigits: 0 })} %`,
  /** @param {number} v */ signedPct: (v) => `${v >= 0 ? '+' : '−'}${Math.abs(v * 100).toLocaleString('es', { maximumFractionDigits: 0 })} %`,
  /** @param {number} v */ seconds: (v) => `${formatInteger(v)} s`,
  /** @param {number} v */ ms: (v) => `${formatInteger(v)} ms`,
  /** @param {number} v */ replicaMin: (v) => `${(v / 60).toLocaleString('es', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}`,
  /** @param {number} v */ one: (v) => v.toLocaleString('es', { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
};

/**
 * Quién sale mejor en una fila. Empate si la diferencia cae dentro de la
 * tolerancia absoluta de la fila (p. ej. un paso de muestreo de 5 s) o de la
 * relativa (5 % por defecto). En las filas que ya son porcentajes la relativa
 * se anula: 95 % contra 99,9 % de órdenes buenas no es un empate.
 * @param {Row} row
 * @returns {'HPA' | 'KEDA' | '≈' | ''}
 */
export function verdict(row) {
  if (row.better === 'info' || row.hpa === null || row.keda === null) return '';
  const diff = Math.abs(row.hpa - row.keda);
  const scale = Math.max(Math.abs(row.hpa), Math.abs(row.keda));
  const relative = row.relTolerance ?? 0.05;
  if (diff <= (row.tolerance ?? 0) || (scale > 0 && diff / scale < relative)) return '≈';
  const hpaWins = row.better === 'lower' ? row.hpa < row.keda : row.hpa > row.keda;
  return hpaWins ? 'HPA' : 'KEDA';
}

/**
 * @param {Kpis} hpa
 * @param {Kpis} keda
 * @returns {Row[]}
 */
export function comparisonRows(hpa, keda) {
  /** @param {Kpis} k @param {string} name */
  const phase = (k, name) => k.phases.find((p) => p.name === name);
  /** @param {Kpis} k @param {string} name */
  const reaction = (k, name) => k.reactions.find((r) => r.phase === name);
  /**
   * @param {string} group @param {string} label @param {(k: Kpis) => number | null | undefined} get
   * @param {Row['better']} better @param {(v: number) => string} format @param {Partial<Row>} [extra]
   * @returns {Row}
   */
  const row = (group, label, get, better, format, extra = {}) => ({ group, label, hpa: get(hpa) ?? null, keda: get(keda) ?? null, better, format, ...extra });

  const slo = `${hpa.overall.sloLatencyMs} ms`;
  return [
    row('Lo que vio el cliente', `Transacciones buenas (2xx en ≤ ${slo})`, (k) => k.overall.goodRatio, 'higher', fmt.pct, { tolerance: 0.0005, relTolerance: 0, key: 'good' }),
    row('Lo que vio el cliente', 'Transacciones que NO cumplieron', (k) => k.overall.bad, 'lower', fmt.int, { tolerance: 20 }),
    row('Lo que vio el cliente', `· lentas (2xx en más de ${slo})`, (k) => k.overall.slow, 'lower', fmt.int, { tolerance: 20, key: 'slow' }),
    row('Lo que vio el cliente', '· con error (HTTP no 2xx, red o timeout)', (k) => k.overall.failed, 'lower', fmt.int, { tolerance: 20, key: 'failed' }),
    row('Lo que vio el cliente', 'Tasa de error (HTTP, red o timeout)', (k) => k.overall.errorRatio, 'lower', fmt.pct, { tolerance: 0.0005, relTolerance: 0 }),
    row('Lo que vio el cliente', 'Tiempo con el SLO incumplido', (k) => k.overall.degradedSeconds, 'lower', fmt.seconds, { tolerance: 5, key: 'degraded' }),
    row('Lo que vio el cliente', 'Latencia p95 durante la ráfaga', (k) => phase(k, 'rafaga')?.p95Ms, 'lower', fmt.ms, { tolerance: 10, key: 'p95-rafaga' }),
    row('Lo que vio el cliente', 'Latencia p99 durante la ráfaga', (k) => phase(k, 'rafaga')?.p99Ms, 'lower', fmt.ms, { tolerance: 10 }),
    row('Lo que vio el cliente', 'Latencia p95 durante la rampa', (k) => phase(k, 'rampa')?.p95Ms, 'lower', fmt.ms, { tolerance: 10 }),

    row('Agilidad ante la ráfaga (order-service)', 'Decide escalar', (k) => reaction(k, 'rafaga')?.workloads.order.decisionSeconds, 'lower', fmt.seconds, { tolerance: 5, key: 'decide-rafaga' }),
    row('Agilidad ante la ráfaga (order-service)', 'Primer pod nuevo listo', (k) => reaction(k, 'rafaga')?.workloads.order.firstReadySeconds, 'lower', fmt.seconds, { tolerance: 5, key: 'ready-rafaga' }),
    row('Agilidad ante la ráfaga (order-service)', 'Capacidad suficiente para la ráfaga', (k) => reaction(k, 'rafaga')?.workloads.order.capacitySeconds, 'lower', fmt.seconds, { tolerance: 5, key: 'capacity-rafaga' }),
    row('Agilidad ante la ráfaga (order-service)', 'El cliente vuelve a estar dentro del SLO', (k) => reaction(k, 'rafaga')?.recoverSeconds, 'lower', fmt.seconds, { tolerance: 5 }),
    row('Agilidad ante la ráfaga (order-service)', 'Transacciones malas en la ráfaga', (k) => reaction(k, 'rafaga')?.badTx, 'lower', fmt.int, { tolerance: 20, key: 'bad-rafaga' }),
    row('Agilidad ante la ráfaga (order-service)', '· lentas en la ráfaga', (k) => phase(k, 'rafaga')?.slow, 'lower', fmt.int, { tolerance: 20, key: 'slow-rafaga' }),
    row('Agilidad ante la ráfaga (order-service)', '· con error en la ráfaga', (k) => phase(k, 'rafaga')?.failed, 'lower', fmt.int, { tolerance: 20, key: 'failed-rafaga' }),

    row('Eficiencia (order-service)', 'Réplicas·minuto consumidas', (k) => k.efficiency.order.replicaSeconds, 'lower', fmt.replicaMin, { key: 'replica-min', unitScale: 60, note: 'Menos es más barato, pero solo cuenta si la calidad fue comparable.' }),
    row('Eficiencia (order-service)', 'Diferencia contra las réplicas ideales', (k) => k.efficiency.order.overPct, 'info', fmt.signedPct),
    row('Eficiencia (order-service)', 'Tiempo con menos réplicas de las necesarias', (k) => k.efficiency.order.underSeconds, 'lower', fmt.seconds, { tolerance: 5 }),
    row('Eficiencia (order-service)', 'Réplicas máximas alcanzadas', (k) => k.efficiency.order.maxReplicas, 'info', fmt.int),
    row('Eficiencia (order-service)', 'Oscilaciones (1 = sube y baja una sola vez)', (k) => k.efficiency.order.flaps, 'lower', fmt.int, { tolerance: 0 }),
    row('Eficiencia (order-service)', 'Vuelve al mínimo tras la ráfaga', (k) => k.efficiency.order.scaleDownSeconds, 'info', fmt.seconds),
    row('Eficiencia (order-service)', 'Uso medio de CPU por pod (sobre el request)', (k) => k.efficiency.order.cpuUtilMean, 'info', fmt.pct0),

    row('Tramo asíncrono (cola → makeline-service)', 'Cola máxima', (k) => k.queue.max, 'lower', fmt.int, { tolerance: 50, key: 'queue-max' }),
    row('Tramo asíncrono (cola → makeline-service)', 'Atraso acumulado (mensajes·minuto)', (k) => k.queue.backlogSeconds, 'lower', (v) => fmt.int(v / 60), { tolerance: 3000, unitScale: 60 }),
    row('Tramo asíncrono (cola → makeline-service)', 'La cola se vacía tras la ráfaga', (k) => k.queue.drainSeconds, 'lower', fmt.seconds, { tolerance: 5 }),
    row('Tramo asíncrono (cola → makeline-service)', 'Réplicas·minuto de makeline-service', (k) => k.efficiency.makeline.replicaSeconds, 'lower', fmt.replicaMin, { unitScale: 60 }),
    row('Tramo asíncrono (cola → makeline-service)', 'Réplicas máximas de makeline-service', (k) => k.efficiency.makeline.maxReplicas, 'info', fmt.int),

    row('Arranque de pods', 'De creado a Ready, mediana (order-service)', (k) => k.startup.order.medianSeconds, 'info', fmt.seconds, { note: 'Depende de la imagen y del nodo, no de la estrategia; acota cuánto puede mejorar cualquiera de las dos.' }),
    row('Arranque de pods', 'Pods nuevos creados (order-service)', (k) => k.startup.order.count, 'info', fmt.int),
  ];
}

/** @param {Row} row @param {'hpa' | 'keda'} side */
function cell(row, side) {
  const value = row[side];
  return value === null ? '–' : row.format(value);
}

/**
 * Advertencias que condicionan cómo leer el resultado. `blocking` marca las de
 * calidad de datos: con una de esas, el par se repite y no se interpreta. El
 * techo de réplicas no bloquea: es un resultado, aunque condiciona la lectura.
 * @param {Kpis} hpa
 * @param {Kpis} keda
 * @returns {{ text: string, blocking: boolean }[]}
 */
export function warningItems(hpa, keda) {
  /** @type {{ text: string, blocking: boolean }[]} */
  const out = [];
  /** @param {string} text */
  const push = (text) => out.push({ text, blocking: true });
  for (const k of [hpa, keda]) {
    const who = k.strategy.toUpperCase();
    if (k.dataQuality.missing.length > 0) push(`${who}: faltan series (${k.dataQuality.missing.join(', ')}). Los indicadores que dependen de ellas salen vacíos; corre \`make check\` para ver qué no está llegando a Prometheus.`);
    if (k.dataQuality.droppedIterations > 0) {
      // Bloquea a partir del 1 % de la demanda. Antes bloqueaba cualquier descarte;
      // se cambió el 30-nov-2026, después de ver los datos (decisión de Leafar):
      // una corrida descartó 259 de 530.236 (0,05 %), sin efecto en la comparación.
      const share = k.dataQuality.droppedIterations / Math.max(1, k.overall.tx + k.dataQuality.droppedIterations);
      out.push({
        text: `${who}: k6 no pudo iniciar ${fmt.int(k.dataQuality.droppedIterations)} transacciones (${formatNumber(share * 100, 2)} % de la demanda) porque le faltaron VUs a tiempo. ${share > 0.01 ? 'La demanda real fue menor que la planeada: sube LOAD_PREALLOCATED_VUS o LOAD_MAX_VUS, o revisa la CPU del nodo loadgen.' : 'Por debajo del 1 %: no cambia la comparación.'}`,
        blocking: share > 0.01,
      });
    }
    const { signalRatioMin: lo, signalRatioMax: hi } = k.dataQuality;
    if (lo !== null && lo !== undefined && hi !== null && hi !== undefined && (lo < 0.97 || hi > 1.03)) push(`${who}: las órdenes que Hubble vio llegar a order-service se apartan de lo que envió k6 en alguna fase estable (entre ${formatNumber(lo * 100, 1)} % y ${formatNumber(hi * 100, 1)} %). La señal de KEDA no refleja la demanda.`);
    // Las pérdidas de Hubble avisan pero no bloquean: lo que decide es la prueba
    // directa de la señal (llegadas vistas por Hubble contra lo que envió k6, más
    // arriba). Cambiado el 30-nov-2026, después de ver los datos: en una corrida
    // se perdieron 1.355 de 22,9 millones de eventos (0,006 %) y la señal coincidió.
    if (k.dataQuality.hubbleLostEventsMax > 1) out.push({ text: `${who}: Hubble perdió hasta ${formatNumber(k.dataQuality.hubbleLostEventsMax, 1)} eventos/s antes de procesarlos. ${lo !== null && lo !== undefined && lo >= 0.97 && hi <= 1.03 ? 'No bloquea: las llegadas que midió coinciden con lo que envió k6.' : 'Por sí sola no bloquea; ver el aviso sobre la señal.'}`, blocking: false });
    for (const key of /** @type {const} */ (['order', 'makeline'])) {
      const e = k.efficiency[key];
      const max = Number(key === 'order' ? k.config.ORDER_MAX_REPLICAS : k.config.MAKELINE_MAX_REPLICAS);
      if (e.maxReplicas !== null && Number.isFinite(max) && e.maxReplicas >= max) out.push({ text: `${who}: ${key === 'order' ? 'order-service' : 'makeline-service'} llegó al máximo de réplicas (${max}). A partir de ahí el resultado lo decide el techo, no la estrategia.`, blocking: false });
    }
  }
  if (hpa.overall.tx > 0 && keda.overall.tx > 0) {
    const gap = Math.abs(hpa.overall.tx - keda.overall.tx) / Math.max(hpa.overall.tx, keda.overall.tx);
    if (gap > 0.02) push(`Las dos corridas no recibieron la misma demanda (${fmt.int(hpa.overall.tx)} vs ${fmt.int(keda.overall.tx)} transacciones, ${fmt.one(gap * 100)} % de diferencia). La comparación pierde validez: revisa las iteraciones descartadas de k6.`);
  }
  return out;
}

/**
 * @param {Kpis} hpa
 * @param {Kpis} keda
 * @returns {string[]}
 */
export function warnings(hpa, keda) {
  return warningItems(hpa, keda).map((item) => item.text);
}

/**
 * @param {Kpis} hpa
 * @param {Kpis} keda
 */
export function renderMarkdown(hpa, keda) {
  const rows = comparisonRows(hpa, keda);
  /** @type {string[]} */
  const out = [];
  out.push('# HPA vs KEDA — resultado de la comparación', '');
  out.push(`- Corrida HPA: \`${hpa.runId}\``, `- Corrida KEDA: \`${keda.runId}\``, `- SLO: 2xx en ≤ ${hpa.overall.sloLatencyMs} ms, objetivo ${(hpa.overall.sloTarget * 100).toFixed(0)} %`, '');
  const notes = warnings(hpa, keda);
  if (notes.length > 0) {
    out.push('## Antes de leer los números', '');
    for (const note of notes) out.push(`- ${note}`);
    out.push('');
  }
  let group = '';
  for (const row of rows) {
    if (row.group !== group) {
      group = row.group;
      out.push(`## ${group}`, '', '| Indicador | HPA | KEDA | Mejor |', '|---|---:|---:|:---:|');
    }
    out.push(`| ${row.label} | ${cell(row, 'hpa')} | ${cell(row, 'keda')} | ${verdict(row)} |`);
    const next = rows[rows.indexOf(row) + 1];
    if (!next || next.group !== group) out.push('');
  }
  out.push('## Por fase', '', '| Fase | Demanda | Estrategia | Transacciones | Buenas | p50 | p95 | p99 | Réplicas order (media / máx) | Cola máx |', '|---|---:|---|---:|---:|---:|---:|---:|---:|---:|');
  hpa.phases.forEach((phase, index) => {
    for (const k of [hpa, keda]) {
      const p = k.phases[index];
      if (!p) continue;
      const o = p.workloads.order;
      out.push(
        `| ${p.label} | ${fmt.int(p.rps)} tx/s | ${k.strategy.toUpperCase()} | ${fmt.int(p.tx)} | ${p.goodRatio === null ? '–' : fmt.pct(p.goodRatio)} | ${ms(p.p50Ms)} | ${ms(p.p95Ms)} | ${ms(p.p99Ms)} | ${o.readyMean === null ? '–' : fmt.one(o.readyMean)} / ${o.readyMax ?? '–'} | ${p.queueMax === null ? '–' : fmt.int(p.queueMax)} |`,
      );
    }
  });
  out.push('', '«Mejor» marca ≈ cuando la diferencia es menor al 5 % o cae dentro del error de muestreo (5 s); en los porcentajes, cuando es menor a 0,05 puntos.', 'Una sola corrida por estrategia no alcanza para afirmar diferencias pequeñas: repite al menos 3 veces cada una antes de concluir.', '');
  return out.join('\n');
}

/** @param {number | null} v */
function ms(v) {
  return v === null ? '–' : fmt.ms(v);
}

/**
 * @param {Kpis} hpa
 * @param {Kpis} keda
 * @param {{ phases: { name: string, label: string, start: number, end: number }[], totalSeconds: number, generatedAt: string, config: Record<string, string> }} context
 */
export function renderHtml(hpa, keda, context) {
  const rows = comparisonRows(hpa, keda);
  const notes = warnings(hpa, keda);
  const xMax = context.totalSeconds;
  /**
   * @param {string} id @param {string} title @param {string} subtitle @param {string} unit
   * @param {(k: Kpis) => { t: number, v: number }[]} get
   * @param {{ step?: boolean, yMax?: number, decimals?: number, integer?: boolean, reference?: { name: string, points: { t: number, v: number }[] } }} [options]
   */
  const chart = (id, title, subtitle, unit, get, options = {}) => {
    /** @type {import('./svg.mjs').ChartSeries[]} */
    const series = [
      { name: 'HPA', colorVar: '--series-1', points: get(hpa), step: options.step },
      { name: 'KEDA', colorVar: '--series-2', points: get(keda), step: options.step },
    ];
    if (options.reference) series.push({ name: options.reference.name, colorVar: '--reference', points: options.reference.points, step: options.step, reference: true });
    return lineChart({ id, title, subtitle, unit, series, phases: context.phases, xMax, yMax: options.yMax, decimals: options.decimals, integer: options.integer });
  };

  const charts = [
    chart('g-demanda', 'Demanda', 'Transacciones por segundo que inició k6 en cada corrida. Las dos líneas deben coincidir: es la condición para que la comparación sea válida.', 'tx/s', (k) => k.chart.offered),
    chart('g-replicas', 'Réplicas listas de order-service', 'Cuántos pods estaban atendiendo en cada momento, contra las réplicas ideales para la demanda.', 'réplicas', (k) => k.chart.orderReady, {
      step: true,
      integer: true,
      reference: { name: 'Ideal', points: hpa.chart.orderNeeded },
    }),
    chart('g-slo', 'Transacciones dentro del SLO', `Porcentaje de órdenes que respondieron 2xx en ≤ ${hpa.overall.sloLatencyMs} ms, en ventanas móviles de 20 s.`, '%', (k) => k.chart.goodRatio.map((p) => ({ t: p.t, v: p.v * 100 })), { yMax: 100, decimals: 1 }),
    chart('g-latencia', 'Latencia p95 de order-service', 'Medida por Hubble en el proxy del pod (lado servidor), en ventanas de 20 s.', 'ms', (k) => k.chart.serverP95Ms),
    chart('g-cpu', 'Uso de CPU por pod de order-service', 'Porcentaje del request. Con request = limit, 100 % es el techo: por eso la CPU no puede decir cuánta demanda sobra.', '% del request', (k) => k.chart.orderCpuUtil),
    chart('g-cola', 'Mensajes en la cola orders', 'Órdenes aceptadas que esperan a que makeline-service las procese.', 'mensajes', (k) => k.chart.queue, { integer: true }),
    chart('g-makeline', 'Réplicas listas de makeline-service', 'Consumidores de la cola en cada momento.', 'réplicas', (k) => k.chart.makelineReady, { step: true, integer: true }),
  ];

  /** @type {string[]} */
  const tableRows = [];
  let group = '';
  for (const row of rows) {
    if (row.group !== group) {
      group = row.group;
      tableRows.push(`<tr class="group"><th colspan="4" scope="colgroup">${escapeXml(group)}</th></tr>`);
    }
    const best = verdict(row);
    tableRows.push(
      `<tr><th scope="row">${escapeXml(row.label)}${row.note ? `<small>${escapeXml(row.note)}</small>` : ''}</th><td>${escapeXml(cell(row, 'hpa'))}</td><td>${escapeXml(cell(row, 'keda'))}</td><td class="best">${escapeXml(best)}</td></tr>`,
    );
  }

  const phaseRows = hpa.phases
    .flatMap((_, index) =>
      [hpa, keda].map((k) => {
        const p = k.phases[index];
        if (!p) return '';
        const o = p.workloads.order;
        const m = p.workloads.makeline;
        return `<tr><th scope="row">${escapeXml(p.label)}<small>${formatClock(p.start)}–${formatClock(p.end)} · ${fmt.int(p.rps)} tx/s</small></th><td>${k.strategy.toUpperCase()}</td><td>${fmt.int(p.tx)}</td><td>${p.goodRatio === null ? '–' : fmt.pct(p.goodRatio)}</td><td>${ms(p.p50Ms)}</td><td>${ms(p.p95Ms)}</td><td>${ms(p.p99Ms)}</td><td>${o.readyMean === null ? '–' : fmt.one(o.readyMean)} / ${o.readyMax ?? '–'} <small>ideal ${o.needed}</small></td><td>${o.cpuUtilMean === null ? '–' : fmt.pct0(o.cpuUtilMean)}</td><td>${m.readyMean === null ? '–' : fmt.one(m.readyMean)} / ${m.readyMax ?? '–'}</td><td>${p.queueMax === null ? '–' : fmt.int(p.queueMax)}</td></tr>`;
      }),
    )
    .join('\n');

  const configRows = Object.entries(context.config)
    .map(([key, value]) => `<tr><th scope="row">${escapeXml(key)}</th><td>${escapeXml(value)}</td></tr>`)
    .join('');

  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>HPA vs KEDA — comparación</title>
<style>
${CSS}
</style>
</head>
<body>
<main class="viz-root">
<header>
  <h1>HPA vs KEDA</h1>
  <p class="lede">Misma tienda, misma demanda, mismos límites de réplicas y la misma política de escalado. Lo único distinto es la señal que alimenta al autoscaler.</p>
  <p class="meta">HPA: <code>${escapeXml(hpa.runId)}</code> · KEDA: <code>${escapeXml(keda.runId)}</code> · generado ${escapeXml(context.generatedAt)}</p>
</header>
${notes.length > 0 ? `<section class="notes"><h2>Antes de leer los números</h2><ul>${notes.map((note) => `<li>${escapeXml(note)}</li>`).join('')}</ul></section>` : ''}
<section>
  <h2>Indicadores</h2>
  <table class="kpi">
    <thead><tr><th scope="col">Indicador</th><th scope="col">HPA</th><th scope="col">KEDA</th><th scope="col">Mejor</th></tr></thead>
    <tbody>
${tableRows.join('\n')}
    </tbody>
  </table>
  <p class="foot">«Mejor» marca ≈ cuando la diferencia es menor al 5 % o cae dentro del error de muestreo (5 s); en los porcentajes, cuando es menor a 0,05 puntos. Una sola corrida por estrategia no alcanza para afirmar diferencias pequeñas: repite al menos 3 veces cada una antes de concluir.</p>
</section>
<section>
  <h2>En el tiempo</h2>
  <p class="foot">Todos los gráficos comparten el eje de tiempo y las fases del perfil de carga. Pasa el cursor (o usa ← → con el gráfico enfocado) para leer los valores.</p>
${charts.join('\n')}
</section>
<section>
  <h2>Por fase</h2>
  <div class="scroll">
  <table class="kpi phases">
    <thead><tr><th scope="col">Fase</th><th scope="col">Estrategia</th><th scope="col">Transacciones</th><th scope="col">Buenas</th><th scope="col">p50</th><th scope="col">p95</th><th scope="col">p99</th><th scope="col">Réplicas order<small>media / máx</small></th><th scope="col">CPU por pod</th><th scope="col">Réplicas makeline<small>media / máx</small></th><th scope="col">Cola máx</th></tr></thead>
    <tbody>
${phaseRows}
    </tbody>
  </table>
  </div>
</section>
<section>
  <h2>Configuración de la corrida HPA</h2>
  <details><summary>Ver parámetros (config/experimento.env en el momento de la corrida)</summary><table class="data">${configRows}</table></details>
</section>
</main>
<script>
${HOVER_SCRIPT}
</script>
</body>
</html>
`;
}

// Roles de color: superficie, texto y dos series categóricas validadas para
// daltonismo y contraste en claro y oscuro (azul = HPA, naranja = KEDA).
export const CSS = `
.viz-root {
  color-scheme: light;
  --surface-1: #fcfcfb; --text-primary: #0b0b0b; --text-secondary: #52514e; --muted: #898781;
  --grid: #e1e0d9; --axis: #c3c2b7; --series-1: #2a78d6; --series-2: #eb6834; --reference: #898781;
}
@media (prefers-color-scheme: dark) {
  :root:where(:not([data-theme="light"])) .viz-root {
    color-scheme: dark;
    --surface-1: #1a1a19; --text-primary: #f0efec; --text-secondary: #c3c2b7; --muted: #898781;
    --grid: #2c2c2a; --axis: #383835; --series-1: #3987e5; --series-2: #d95926; --reference: #898781;
  }
}
:root[data-theme="dark"] .viz-root {
  color-scheme: dark;
  --surface-1: #1a1a19; --text-primary: #f0efec; --text-secondary: #c3c2b7; --muted: #898781;
  --grid: #2c2c2a; --axis: #383835; --series-1: #3987e5; --series-2: #d95926; --reference: #898781;
}
html { background: #fcfcfb; }
@media (prefers-color-scheme: dark) { html:where(:not([data-theme="light"])) { background: #1a1a19; } }
html[data-theme="dark"] { background: #1a1a19; }
body { margin: 0; }
.viz-root { background: var(--surface-1); color: var(--text-primary); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; max-width: 980px; margin: 0 auto; padding: 32px 20px 64px; }
h1 { font-size: 30px; line-height: 1.15; margin: 0 0 8px; }
h2 { font-size: 19px; margin: 40px 0 12px; }
.lede { font-size: 17px; color: var(--text-secondary); margin: 0 0 8px; max-width: 70ch; }
.meta, .foot { color: var(--text-secondary); font-size: 13px; }
code { font: 13px ui-monospace, SFMono-Regular, Menlo, monospace; }
.notes { border-left: 3px solid var(--axis); padding: 4px 0 4px 16px; }
.notes h2 { margin-top: 8px; }
.notes li { margin: 6px 0; max-width: 80ch; }
table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
th, td { text-align: right; padding: 7px 10px; border-bottom: 1px solid var(--grid); vertical-align: top; }
th[scope="row"], thead th:first-child, tr.group th { text-align: left; font-weight: 400; }
thead th { font-weight: 600; font-size: 13px; color: var(--text-secondary); border-bottom: 1px solid var(--axis); }
tr.group th { font-weight: 600; padding-top: 22px; border-bottom: 1px solid var(--axis); }
td.best { text-align: center; font-weight: 600; }
small { display: block; color: var(--text-secondary); font-size: 12px; font-weight: 400; max-width: 60ch; }
.scroll { overflow-x: auto; }
.phases { min-width: 860px; font-size: 14px; }
figure.chart { margin: 28px 0 0; position: relative; }
figcaption strong { display: block; font-size: 15px; }
figcaption span { display: block; color: var(--text-secondary); font-size: 13px; max-width: 85ch; }
.legend { display: flex; gap: 18px; margin: 8px 0 0; font-size: 13px; color: var(--text-secondary); }
.key { display: inline-flex; align-items: center; gap: 6px; }
figure svg { display: block; width: 100%; height: auto; overflow: visible; }
figure > svg { margin-top: 4px; }
figure > svg:focus-visible { outline: 2px solid var(--axis); outline-offset: 4px; }
.grid { stroke: var(--grid); stroke-width: 1; }
.axis { stroke: var(--axis); stroke-width: 1; }
.tick { fill: var(--muted); font-size: 11px; }
.phase { fill: var(--text-secondary); font-size: 11px; }
.endlabel { fill: var(--text-secondary); font-size: 12px; }
.line { fill: none; stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }
.line.reference { stroke-width: 1.5; }
.dot { stroke: var(--surface-1); stroke-width: 2; }
.crosshair { stroke: var(--axis); stroke-width: 1; }
.tooltip { position: absolute; pointer-events: none; background: var(--surface-1); border: 1px solid var(--axis); border-radius: 6px; padding: 8px 10px; font-size: 12px; box-shadow: 0 2px 10px rgba(0,0,0,.12); min-width: 120px; z-index: 2; }
.tooltip .when { color: var(--text-secondary); margin-bottom: 4px; }
.tooltip .rowline { display: flex; align-items: center; gap: 6px; white-space: nowrap; }
.tooltip .rowline b { font-weight: 600; min-width: 48px; text-align: right; font-variant-numeric: tabular-nums; }
.tooltip .rowline i { width: 12px; height: 2px; border-radius: 1px; display: inline-block; }
.tooltip .rowline span { color: var(--text-secondary); }
details { margin-top: 6px; font-size: 13px; }
summary { cursor: pointer; color: var(--text-secondary); }
table.data { width: auto; margin-top: 8px; font-size: 12px; }
table.data th, table.data td { padding: 3px 12px; }
.empty { color: var(--text-secondary); font-size: 13px; }
`;

// Capa de interacción: una línea vertical sigue al cursor y un único recuadro
// lista todas las series en ese instante. Los textos se insertan con
// textContent (los nombres vienen de datos).
export const HOVER_SCRIPT = `
(function () {
  function valueAt(series, t) {
    var pts = series.points, best = null, i;
    if (series.step) { for (i = 0; i < pts.length && pts[i][0] <= t; i++) best = pts[i][1]; return best; }
    var d = Infinity;
    for (i = 0; i < pts.length; i++) { var gap = Math.abs(pts[i][0] - t); if (gap < d) { d = gap; best = pts[i][1]; } }
    return d <= 15 ? best : null;
  }
  function clock(s) { s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }
  document.querySelectorAll('figure.chart').forEach(function (figure) {
    var svg = figure.querySelector(':scope > svg'), raw = figure.querySelector('.chart-data'), tip = figure.querySelector('.tooltip');
    if (!svg || !raw || !tip) return;
    var data = JSON.parse(raw.textContent), cross = svg.querySelector('.crosshair'), current = null;
    function show(t) {
      t = Math.min(Math.max(Math.round(t / 5) * 5, 0), data.xMax); current = t;
      var x = data.plot.x0 + (t / data.xMax) * (data.plot.x1 - data.plot.x0);
      cross.setAttribute('x1', x); cross.setAttribute('x2', x); cross.setAttribute('visibility', 'visible');
      tip.textContent = '';
      var when = document.createElement('div'); when.className = 'when'; when.textContent = clock(t); tip.appendChild(when);
      data.series.forEach(function (series) {
        var v = valueAt(series, t), row = document.createElement('div'); row.className = 'rowline';
        var key = document.createElement('i'); key.style.background = 'var(' + series.colorVar + ')';
        var val = document.createElement('b'); val.textContent = v === null ? '–' : v.toLocaleString('es', { maximumFractionDigits: data.decimals }) ;
        var name = document.createElement('span'); name.textContent = series.name + ' · ' + data.unit;
        row.appendChild(key); row.appendChild(val); row.appendChild(name); tip.appendChild(row);
      });
      tip.hidden = false;
      var box = svg.getBoundingClientRect(), host = figure.getBoundingClientRect(), px = (x / data.width) * box.width;
      var left = px + 14; if (left + tip.offsetWidth > box.width) left = px - tip.offsetWidth - 14;
      tip.style.left = Math.max(0, left) + 'px'; tip.style.top = (box.top - host.top + 24) + 'px';
    }
    function hide() { cross.setAttribute('visibility', 'hidden'); tip.hidden = true; current = null; }
    svg.addEventListener('pointermove', function (event) {
      var box = svg.getBoundingClientRect(), x = ((event.clientX - box.left) / box.width) * data.width;
      show(((x - data.plot.x0) / (data.plot.x1 - data.plot.x0)) * data.xMax);
    });
    svg.addEventListener('pointerleave', hide);
    svg.addEventListener('blur', hide);
    svg.addEventListener('focus', function () { if (current === null) show(data.xMax / 2); });
    svg.addEventListener('keydown', function (event) {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); show((current === null ? data.xMax / 2 : current) + (event.key === 'ArrowLeft' ? -5 : 5)); }
      if (event.key === 'Escape') hide();
    });
  });
})();
`;
