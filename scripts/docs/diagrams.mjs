// @ts-check
// Diagramas de la documentación, como código.
//
//   node scripts/lab.mjs diagrams      (o: make diagrams · npm run diagrams)
//
// Genera docs/img/*.svg a partir de config/lab.env y config/experimento.env,
// así los números de los diagramas (versiones, réplicas, perfil de carga)
// son los de tu configuración. Después de calibrar, vuelve a generarlos.
//
// Criterios de dibujo:
//   · azul = HPA y naranja = KEDA, igual que en el informe; todo lo demás, gris
//   · cada SVG trae su fondo y un bloque para modo oscuro, de modo que se lee
//     bien dentro de un README en cualquier tema
//   · si un texto no cabe en su caja, la generación falla en vez de recortarlo

const SANS = "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

const STYLE = `
text { font-family: ${SANS}; }
.mono { font-family: ${MONO}; }
.bg { fill: #fcfcfb; }
.zone { fill: #f4f3ef; stroke: #e1e0d9; stroke-width: 1; }
.cluster { fill: none; stroke: #c3c2b7; stroke-width: 1; }
.card { fill: #ffffff; stroke: #c3c2b7; stroke-width: 1; }
.key { stroke: #0b0b0b; stroke-width: 1.5; }
.out { fill: #f4f3ef; stroke: #c3c2b7; stroke-width: 1; }
.h1 { font-size: 18px; font-weight: 600; fill: #0b0b0b; }
.h2 { font-size: 13px; fill: #52514e; }
.t { font-size: 13px; font-weight: 600; fill: #0b0b0b; }
.s { font-size: 12px; fill: #52514e; }
.m { font-size: 11px; fill: #898781; }
.zl { font-size: 12px; font-weight: 600; fill: #52514e; }
.link { fill: none; stroke: #898781; stroke-width: 1.5; stroke-linejoin: round; }
.head { fill: #898781; }
.hpa { fill: #2a78d6; }
.keda { fill: #eb6834; }
.grid { stroke: #e1e0d9; stroke-width: 1; }
.axis { stroke: #c3c2b7; stroke-width: 1; }
.series { fill: none; stroke: #52514e; stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }
@media (prefers-color-scheme: dark) {
  .bg { fill: #1a1a19; }
  .zone { fill: #222220; stroke: #2c2c2a; }
  .cluster { stroke: #383835; }
  .card { fill: #2a2a28; stroke: #44443f; }
  .key { stroke: #f0efec; }
  .out { fill: #222220; stroke: #44443f; }
  .h1, .t { fill: #f0efec; }
  .h2, .s, .zl { fill: #c3c2b7; }
  .link { stroke: #898781; }
  .hpa { fill: #3987e5; }
  .keda { fill: #d95926; }
  .grid { stroke: #2c2c2a; }
  .axis { stroke: #383835; }
  .series { stroke: #c3c2b7; }
}
`;

/** @param {string | number} text */
const esc = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Tamaño de letra de cada clase de texto. */
const SIZE = { h1: 18, h2: 13, t: 13, s: 12, m: 11, zl: 12 };

/**
 * Ancho aproximado de un texto. No hay motor de tipografía aquí, así que se
 * estima con holgura; sirve para detectar desbordes, no para maquetar al píxel.
 * @param {string} text @param {keyof typeof SIZE} cls @param {boolean} [mono]
 */
export function estimateWidth(text, cls, mono = false) {
  const bold = cls === 't' || cls === 'h1' || cls === 'zl';
  const factor = mono ? 0.62 : bold ? 0.6 : 0.56;
  return text.length * SIZE[cls] * factor;
}

/**
 * @param {number} x @param {number} y @param {string} text @param {keyof typeof SIZE} cls
 * @param {{ anchor?: 'start' | 'middle' | 'end', mono?: boolean, maxWidth?: number, what?: string }} [options]
 */
function label(x, y, text, cls, options = {}) {
  if (options.maxWidth !== undefined && estimateWidth(text, cls, options.mono) > options.maxWidth) {
    throw new Error(`El texto "${text}" no cabe en ${Math.round(options.maxWidth)} px (${options.what ?? 'diagrama'}). Acórtalo o agranda la caja.`);
  }
  const anchor = options.anchor ?? 'start';
  return `<text x="${r(x)}" y="${r(y)}" class="${cls}${options.mono ? ' mono' : ''}"${anchor === 'start' ? '' : ` text-anchor="${anchor}"`}>${esc(text)}</text>`;
}

/**
 * Primera variante de un texto que cabe en el ancho dado, o '' si ninguna
 * cabe. Para rótulos cuyo espacio depende de los datos (fases del perfil):
 * ahí es mejor abreviar u omitir que detener la generación.
 * @param {string[]} candidates @param {keyof typeof SIZE} cls @param {number} width
 */
function fit(candidates, cls, width) {
  return candidates.find((text) => estimateWidth(text, cls) <= width) ?? '';
}

/**
 * Caja con título y hasta dos líneas de detalle, centradas.
 * @param {number} x @param {number} y @param {number} w @param {number} h
 * @param {{ title: string, lines?: string[], cls?: string, mono?: boolean, accent?: 'hpa' | 'keda' }} spec
 */
function box(x, y, w, h, spec) {
  const lines = spec.lines ?? [];
  const cx = x + w / 2;
  const pad = spec.accent ? 22 : 14;
  const total = 16 + lines.length * 16;
  let ty = y + (h - total) / 2 + 13;
  const out = [`<rect x="${r(x)}" y="${r(y)}" width="${r(w)}" height="${r(h)}" rx="6" class="${spec.cls ?? 'card'}"/>`];
  if (spec.accent) out.push(`<rect x="${r(x)}" y="${r(y)}" width="4" height="${r(h)}" rx="2" class="${spec.accent}"/>`);
  out.push(label(cx + (spec.accent ? 2 : 0), ty, spec.title, 't', { anchor: 'middle', mono: spec.mono, maxWidth: w - pad, what: `caja «${spec.title}»` }));
  for (const line of lines) {
    ty += 16;
    out.push(label(cx + (spec.accent ? 2 : 0), ty, line, 's', { anchor: 'middle', maxWidth: w - pad, what: `caja «${spec.title}»` }));
  }
  return out.join('');
}

/**
 * Zona contenedora con etiqueta arriba a la izquierda.
 * @param {number} x @param {number} y @param {number} w @param {number} h
 * @param {string} title @param {string} [detail] @param {string} [cls]
 */
function zone(x, y, w, h, title, detail, cls = 'zone') {
  const out = [`<rect x="${r(x)}" y="${r(y)}" width="${r(w)}" height="${r(h)}" rx="8" class="${cls}"/>`];
  out.push(label(x + 12, y + 20, title, 'zl', { maxWidth: w - 20, what: `zona «${title}»` }));
  if (detail) out.push(label(x + 12, y + 35, detail, 'm', { maxWidth: w - 20, what: `zona «${title}»` }));
  return out.join('');
}

/**
 * Flecha por una lista de puntos (tramos rectos).
 * @param {[number, number][]} points
 */
function arrow(points) {
  const d = points.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${r(x)} ${r(y)}`).join(' ');
  return `<path d="${d}" class="link" marker-end="url(#flecha)"/>`;
}

/** @param {number} n */
const r = (n) => Math.round(n * 10) / 10;

/**
 * @param {number} width @param {number} height @param {string} id
 * @param {string} title @param {string} description @param {string[]} body
 */
function svg(width, height, id, title, description, body) {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-labelledby="${id}-t ${id}-d">`,
    `<title id="${id}-t">${esc(title)}</title>`,
    `<desc id="${id}-d">${esc(description)}</desc>`,
    `<style>${STYLE}</style>`,
    '<defs><marker id="flecha" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0 L10 5 L0 10 z" class="head"/></marker></defs>',
    `<rect width="${width}" height="${height}" class="bg"/>`,
    ...body,
    '</svg>',
    '',
  ].join('\n');
}

/** @param {number} seconds */
function humanDuration(seconds) {
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  if (m === 0) return `${s} s`;
  return s === 0 ? `${m} min` : `${m} min ${s} s`;
}

/** @param {number} seconds */
const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, '0')}`;

/** @param {number} n */
const num = (n) => String(Math.round(n * 100) / 100).replace('.', ',');

// ─────────────────────────────────────────────────────────────────────────────
// 1. Arquitectura
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @param {Record<string, string>} lab
 * @param {Record<string, string>} exp
 * @param {{ storeFront: number, productService: number }} [fixed] réplicas de los niveles sin autoscaler (salen de app/)
 */
export function architecture(lab, exp, fixed = { storeFront: 3, productService: 2 }) {
  const W = 960;
  const H = 610;
  /** @type {string[]} */
  const b = [];
  b.push(label(24, 36, 'Arquitectura del laboratorio', 'h1'));
  b.push(label(24, 58, 'Tres node pools separan la tienda, la plataforma de medición y el generador de carga.', 'h2'));

  // Fuera del clúster
  b.push(box(24, 104, 160, 84, { title: 'Tu equipo', lines: ['Terraform · Helm', 'kubectl · CLI del lab'], cls: 'out' }));
  b.push(box(24, 470, 160, 84, { title: 'KubeBolt Cloud', lines: ['mapa · Reliability', 'Insights · Kobi'], cls: 'out' }));

  // Clúster
  const cilium = lab.CILIUM_VERSION.split('.').slice(0, 2).join('.');
  b.push(zone(212, 84, 724, 500, `AKS · Kubernetes ${lab.K8S_VERSION} · modo BYO CNI · Cilium ${cilium}`, undefined, 'cluster'));

  // Pool loadgen
  b.push(zone(228, 118, 124, 318, 'pool loadgen', '1 nodo, aislado'));
  b.push(box(240, 168, 100, 58, { title: 'k6', lines: ['Job de carga'] }));

  // Pool app
  b.push(zone(366, 118, 382, 318, 'pool app', '3 nodos, cantidad fija'));
  const c1 = 382;
  const c2 = 582;
  const cw = 150;
  const rows = [168, 262, 356];
  const ch = 58;
  b.push(box(c1, rows[0], cw, ch, { title: 'store-front', lines: [`${fixed.storeFront} réplicas fijas`] }));
  b.push(box(c2, rows[0], cw, ch, { title: 'order-service', lines: [`autoescala · ${exp.ORDER_MIN_REPLICAS} a ${exp.ORDER_MAX_REPLICAS}`], cls: 'card key' }));
  b.push(box(c1, rows[1], cw, ch, { title: 'product-service', lines: [`${fixed.productService} réplicas fijas`] }));
  b.push(box(c2, rows[1], cw, ch, { title: 'RabbitMQ', lines: ['cola orders'] }));
  b.push(box(c1, rows[2], cw, ch, { title: 'MongoDB', lines: ['órdenes procesadas'] }));
  b.push(box(c2, rows[2], cw, ch, { title: 'makeline-service', lines: [`autoescala · ${exp.MAKELINE_MIN_REPLICAS} a ${exp.MAKELINE_MAX_REPLICAS}`], cls: 'card key' }));

  // Recorrido de la transacción
  const mid = (/** @type {number} */ y) => y + ch / 2;
  b.push(arrow([[340, mid(rows[0])], [c1 - 2, mid(rows[0])]])); //            k6 → store-front
  b.push(arrow([[c1 + cw, mid(rows[0])], [c2 - 2, mid(rows[0])]])); //        store-front → order-service
  b.push(label((c1 + cw + c2) / 2, mid(rows[0]) - 7, 'HTTP', 'm', { anchor: 'middle' }));
  b.push(arrow([[c1 + cw / 2, rows[0] + ch], [c1 + cw / 2, rows[1] - 2]])); // store-front → product-service
  b.push(arrow([[c2 + cw / 2, rows[0] + ch], [c2 + cw / 2, rows[1] - 2]])); // order-service → RabbitMQ
  b.push(label(c2 + cw / 2 + 8, (rows[0] + ch + rows[1]) / 2 + 4, 'AMQP', 'm'));
  b.push(arrow([[c2 + cw / 2, rows[1] + ch], [c2 + cw / 2, rows[2] - 2]])); // RabbitMQ → makeline-service
  b.push(arrow([[c2, mid(rows[2])], [c1 + cw + 2, mid(rows[2])]])); //        makeline-service → MongoDB

  // Pool system
  b.push(zone(762, 118, 160, 318, 'pool system', '2 nodos'));
  const sys = ['Prometheus', 'kube-state-metrics', 'KEDA', 'metrics-server', 'Hubble Relay · UI'];
  sys.forEach((name, i) => {
    const y = 166 + i * 52;
    b.push(`<rect x="774" y="${y}" width="136" height="40" rx="6" class="card"/>`);
    b.push(label(842, y + 25, name, 's', { anchor: 'middle', maxWidth: 124, what: `caja «${name}»` }));
  });

  // En cada nodo
  b.push(zone(228, 450, 694, 62, 'En cada nodo (DaemonSet)'));
  b.push(`<rect x="420" y="462" width="224" height="38" rx="6" class="card"/>`);
  b.push(label(532, 486, 'Agente de KubeBolt', 's', { anchor: 'middle', maxWidth: 212 }));
  b.push(`<rect x="658" y="462" width="252" height="38" rx="6" class="card"/>`);
  b.push(label(784, 486, 'Cilium · proxy L7 · Hubble', 's', { anchor: 'middle', maxWidth: 240 }));

  b.push(label(228, 548, 'Namespaces: tienda · loadtest (k6) · monitoring (Prometheus) · keda · kubebolt-system', 'm'));
  b.push(label(228, 566, 'El controlador HPA vive en el plano de control de AKS. Cantidades de nodos por defecto (terraform.tfvars).', 'm'));

  // Conexiones con el exterior
  b.push(arrow([[184, 146], [210, 146]])); //                  tu equipo → clúster
  b.push(arrow([[532, 500], [532, 526], [186, 526]])); //      agente → KubeBolt Cloud
  b.push(label(104, 574, 'métricas y flujos de Hubble', 'm', { anchor: 'middle', maxWidth: 176 }));

  return svg(
    W,
    H,
    'arq',
    'Arquitectura del laboratorio',
    `Clúster AKS con tres node pools. En el pool loadgen corre k6. En el pool app corre la tienda: k6 llama a store-front, que llama a order-service y a product-service; order-service publica en RabbitMQ, makeline-service consume la cola y guarda en MongoDB. Se autoescalan order-service y makeline-service. En el pool system están Prometheus, kube-state-metrics, KEDA, metrics-server y Hubble Relay. En cada nodo corren Cilium con Hubble y el agente de KubeBolt, que envía métricas y flujos a KubeBolt Cloud.`,
    b,
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Las dos señales
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @param {Record<string, string>} exp
 */
export function signals(exp) {
  const W = 960;
  const H = 548;
  /** @type {string[]} */
  const b = [];
  b.push(label(24, 36, 'Qué se compara: la señal que alimenta al autoscaler', 'h1'));
  b.push(label(24, 58, 'En los dos escenarios decide el mismo controlador HPA. Cambia lo que mide.', 'h2'));

  const cpuTarget = Number(exp.HPA_ORDER_CPU_TARGET);
  const maxStep = num(100 / cpuTarget);
  const perPod = Number(exp.KEDA_ORDER_RPS_PER_POD);
  const spike = Number(exp.RPS_SPIKE);
  const spikePods = Math.ceil(spike / perPod);
  const bh = 54;

  // ── Escenario A
  b.push(`<rect x="24" y="78" width="912" height="158" rx="8" class="zone"/>`);
  b.push(`<rect x="24" y="78" width="5" height="158" rx="2" class="hpa"/>`);
  b.push(label(42, 100, 'Escenario A — HPA: uso de recursos de los pods (CPU o memoria, según el análisis de carga)', 'zl', { maxWidth: 880 }));
  const ya = 118;
  const a = [
    { x: 42, w: 176, title: 'Pods de la tienda', lines: ['CPU y memoria usadas'] },
    { x: 250, w: 150, title: 'kubelet', lines: ['cAdvisor'] },
    { x: 432, w: 150, title: 'metrics-server', lines: ['muestreo periódico'] },
    { x: 614, w: 140, title: 'HPA', lines: ['ciclo de 15 s'] },
    { x: 786, w: 132, title: 'Réplicas', lines: ['order · makeline'], cls: 'card key' },
  ];
  a.forEach((item, i) => {
    b.push(box(item.x, ya, item.w, bh, item));
    if (i > 0) b.push(arrow([[a[i - 1].x + a[i - 1].w, ya + bh / 2], [item.x - 2, ya + bh / 2]]));
  });
  b.push(label(42, 198, 'Mide el efecto de la carga: cuánto consumen los pods.', 's'));
  b.push(label(42, 216, `Tiene techo: con request = limit de CPU la utilización no pasa de 100 %. Con objetivo ${cpuTarget} %, pide como mucho ×${maxStep} por ciclo.`, 's', { maxWidth: 880 }));

  // ── Escenario B
  b.push(`<rect x="24" y="252" width="912" height="216" rx="8" class="zone"/>`);
  b.push(`<rect x="24" y="252" width="5" height="216" rx="2" class="keda"/>`);
  b.push(label(42, 274, 'Escenario B — KEDA: demanda que llega', 'zl'));
  const y1 = 292;
  const y2 = 360;
  const yk = (y1 + y2) / 2;
  b.push(box(42, y1, 176, bh, { title: 'Proxy L7 de Cilium', lines: ['órdenes que llegan'] }));
  b.push(box(250, y1, 170, bh, { title: 'Hubble → Prometheus', lines: ['scrape cada 5 s'] }));
  b.push(box(42, y2, 176, bh, { title: 'RabbitMQ', lines: ['mensajes en cola'] }));
  b.push(box(462, yk, 120, bh, { title: 'KEDA', lines: ['métrica externa'] }));
  b.push(box(614, yk, 140, bh, { title: 'HPA', lines: ['ciclo de 15 s'] }));
  b.push(box(786, yk, 132, bh, { title: 'Réplicas', lines: ['order · makeline'], cls: 'card key' }));
  b.push(arrow([[218, y1 + bh / 2], [248, y1 + bh / 2]]));
  b.push(arrow([[420, y1 + bh / 2], [441, y1 + bh / 2], [441, yk + 18], [460, yk + 18]]));
  b.push(arrow([[218, y2 + bh / 2], [441, y2 + bh / 2], [441, yk + 36], [460, yk + 36]]));
  b.push(arrow([[582, yk + bh / 2], [612, yk + bh / 2]]));
  b.push(arrow([[754, yk + bh / 2], [784, yk + bh / 2]]));
  b.push(label(42, 434, 'Mide la causa: cuánto trabajo llega, antes de que la aplicación lo atienda.', 's'));
  b.push(label(42, 452, `No tiene techo: ${spike} órdenes/s ÷ ${perPod} por pod = ${spikePods} réplicas deseadas en el primer cálculo.`, 's', { maxWidth: 880 }));

  // ── Lo que no cambia
  b.push(`<rect x="24" y="484" width="912" height="44" rx="8" class="out"/>`);
  b.push(label(480, 511, 'Igual en los dos: la tienda · los pods · réplicas mín. y máx. · behavior · la carga · los nodos', 's', { anchor: 'middle', maxWidth: 880 }));

  return svg(
    W,
    H,
    'sen',
    'Las dos señales que se comparan',
    `Escenario A, HPA: el uso de CPU y memoria de los pods pasa por el kubelet y metrics-server hasta el controlador HPA, que ajusta las réplicas. Mide el efecto de la carga y se satura en 100 por ciento. Escenario B, KEDA: las órdenes que llegan, medidas por el proxy L7 de Cilium y recogidas por Hubble y Prometheus, junto con los mensajes en cola de RabbitMQ, llegan a KEDA, que las entrega como métrica externa al mismo controlador HPA. Mide la causa y no tiene techo. Todo lo demás es igual en los dos escenarios.`,
    b,
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Qué hace el laboratorio
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @param {Record<string, string>} exp
 * @param {{ totalSeconds: number, phases: unknown[] }} profile
 */
export function flow(exp, profile) {
  const W = 960;
  const H = 600;
  /** @type {string[]} */
  const b = [];
  b.push(label(24, 36, 'Qué hace el laboratorio, de principio a fin', 'h1'));
  b.push(label(24, 58, 'Los nombres en letra monoespaciada son comandos: make <comando> o npm run <comando>.', 'h2'));

  /**
   * Fila de pasos con flechas entre ellos.
   * @param {number} y @param {number} h @param {{ title: string, lines: string[], w: number, cls?: string, mono?: boolean }[]} items @param {number} gap
   */
  const row = (y, h, items, gap) => {
    let x = 24;
    items.forEach((item, i) => {
      b.push(box(x, y, item.w, h, { title: item.title, lines: item.lines, cls: item.cls, mono: item.mono ?? true }));
      if (i < items.length - 1) b.push(arrow([[x + item.w, y + h / 2], [x + item.w + gap - 2, y + h / 2]]));
      x += item.w + gap;
    });
  };

  // 1 · Preparar
  b.push(label(24, 94, '1 · Preparar el clúster (una vez)', 'zl'));
  row(106, 66, [
    { title: 'preflight', lines: ['herramientas, sesión', 'de Azure y cuota'], w: 164 },
    { title: 'infra-up', lines: ['clúster AKS', 'con Terraform'], w: 164 },
    { title: 'platform', lines: ['Cilium + Hubble,', 'Prometheus y KEDA'], w: 164 },
    { title: 'app', lines: ['la tienda', '(AKS Store Demo)'], w: 164 },
    { title: 'agent', lines: ['conecta el clúster', 'a KubeBolt'], w: 164 },
  ], 23);

  // 2 · Validar y analizar
  b.push(label(24, 210, '2 · Validar y analizar antes de comparar', 'zl'));
  row(222, 58, [
    { title: 'smoke', lines: ['2 min: ¿llega cada métrica?'], w: 220 },
    { title: 'calibrate', lines: ['escalera de carga, réplicas fijas'], w: 250 },
    { title: 'Revisas experimento.sugerido.env', lines: ['HPA: CPU o memoria · umbrales de KEDA · perfil'], w: 396, cls: 'out', mono: false },
  ], 23);

  // 3 · Comparar
  const settle = Number(exp.SETTLE_SECONDS);
  b.push(label(24, 318, '3 · Comparar: run-hpa y run-keda hacen los mismos seis pasos', 'zl'));
  const sw = 136;
  const gap = (912 - 6 * sw) / 5;
  const sy = 332;
  const sh = 76;
  const steps = [
    { title: 'Estado inicial', lines: ['réplicas mínimas,', 'cola y base vacías'] },
    null, // la estrategia: único paso distinto
    { title: 'Asentar', lines: [`${settle} s sin carga`] },
    { title: 'Carga con k6', lines: [humanDuration(profile.totalSeconds), `${profile.phases.length} fases`] },
    { title: 'Exportar', lines: ['series cada 5 s', 'a results/'] },
    { title: 'Limpiar', lines: ['quita el', 'autoscaler'] },
  ];
  steps.forEach((step, i) => {
    const x = 24 + i * (sw + gap);
    if (step) {
      b.push(box(x, sy, sw, sh, { title: step.title, lines: step.lines }));
    } else {
      b.push(box(x, sy, sw, 35, { title: 'aplica HPA', lines: [], accent: 'hpa' }));
      b.push(box(x, sy + 41, sw, 35, { title: 'aplica KEDA', lines: [], accent: 'keda' }));
    }
    if (i < steps.length - 1) b.push(arrow([[x + sw, sy + sh / 2], [x + sw + gap - 2, sy + sh / 2]]));
  });
  b.push(label(24, 430, 'Lo único que cambia entre las dos corridas es el manifiesto del segundo paso: un HPA o los ScaledObject de KEDA.', 's', { maxWidth: 912 }));

  // 4 · Informe
  b.push(label(24, 470, '4 · Leer el resultado', 'zl'));
  row(482, 58, [
    { title: 'report', lines: ['compara las dos corridas'], w: 220 },
    { title: 'informe.html', lines: ['indicadores con veredicto · gráficos HPA vs KEDA en el tiempo · detalle por fase'], w: 669, cls: 'out' },
  ], 23);
  b.push(label(24, 572, 'Al terminar: infra-down borra todo lo de Azure. results/ queda en tu disco y permite rehacer el informe sin clúster.', 'm'));

  return svg(
    W,
    H,
    'flu',
    'Qué hace el laboratorio',
    `Cuatro etapas. Uno, preparar: preflight, infra-up, platform, app y agent. Dos, validar y analizar: smoke comprueba que llega cada métrica y calibrate mide CPU y memoria contra la carga para decidir la métrica del HPA, los umbrales y el perfil. Tres, comparar: cada corrida deja el estado inicial, aplica la estrategia (run-hpa o run-keda), espera, lanza la carga con k6, exporta las series y limpia. Cuatro, report compara las dos corridas y genera el informe.`,
    b,
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Perfil de carga
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @param {Record<string, string>} exp
 * @param {{ startRate: number, stages: { target: number, duration: string }[], phases: { name: string, label: string, start: number, end: number, rps: number, kind: string }[], totalSeconds: number }} profile
 * @param {(profile: any, t: number) => number} rateAt
 */
export function loadProfile(exp, profile, rateAt) {
  const W = 960;
  const H = 452;
  const plot = { x0: 70, x1: 916, y0: 104, y1: 300 };
  /** @type {string[]} */
  const b = [];
  const total = profile.totalSeconds;
  const peak = Math.max(...profile.phases.map((p) => p.rps));
  const step = niceStep(peak);
  const top = Math.ceil(peak / step) * step;
  const x = (/** @type {number} */ t) => plot.x0 + (t / total) * (plot.x1 - plot.x0);
  const y = (/** @type {number} */ v) => plot.y1 - (v / top) * (plot.y1 - plot.y0);

  b.push(label(24, 36, 'Perfil de carga: la misma demanda para las dos estrategias', 'h1'));
  b.push(label(24, 58, `Transacciones de compra por segundo que inicia k6 · ${humanDuration(total)} en total`, 'h2'));

  // Rejilla y eje Y
  for (let v = 0; v <= top + 1e-9; v += step) {
    b.push(`<line x1="${plot.x0}" x2="${plot.x1}" y1="${r(y(v))}" y2="${r(y(v))}" class="${v === 0 ? 'axis' : 'grid'}"/>`);
    b.push(label(plot.x0 - 8, y(v) + 4, String(v), 'm', { anchor: 'end' }));
  }
  b.push(label(plot.x0 - 8, plot.y0 - 12, 'tx/s', 'm', { anchor: 'end' }));

  // Fases
  profile.phases.forEach((phase, i) => {
    if (i > 0) {
      const sx = r(x(phase.start));
      b.push(`<line x1="${sx}" x2="${sx}" y1="${plot.y0 - 22}" y2="${plot.y1}" class="grid"/>`);
      b.push(`<line x1="${sx}" x2="${sx}" y1="${plot.y1 + 30}" y2="${plot.y1 + 104}" class="grid"/>`);
    }
    const cx = (x(phase.start) + x(phase.end)) / 2;
    const width = x(phase.end) - x(phase.start) - 8;
    b.push(label(cx, plot.y0 - 10, fit([phase.label, phase.label.split(' ')[0]], 's', width), 's', { anchor: 'middle' }));
  });

  // Eje X cada 2 minutos
  for (let t = 0; t <= total; t += 120) b.push(label(x(t), plot.y1 + 16, clock(t), 'm', { anchor: 'middle' }));

  // La demanda
  /** @type {string[]} */
  const path = [`M${r(x(0))} ${r(y(profile.startRate))}`];
  let t = 0;
  for (const stage of profile.stages) {
    t += Number(stage.duration.replace('s', ''));
    path.push(`L${r(x(t))} ${r(y(stage.target))}`);
  }
  b.push(`<path d="${path.join(' ')}" class="series"/>`);

  // Valores sobre la línea, solo en los tramos estables
  for (const phase of profile.phases) {
    if (phase.kind !== 'steady') continue;
    const cx = (x(phase.start) + x(phase.end)) / 2;
    const width = x(phase.end) - x(phase.start) - 8;
    const above = y(phase.rps) - 8 > plot.y0 + 10;
    b.push(label(cx, above ? y(phase.rps) - 8 : y(phase.rps) + 18, fit([`${phase.rps} tx/s`, String(phase.rps)], 's', width), 's', { anchor: 'middle' }));
  }

  // Tiras de anotación bajo el gráfico (no son un segundo eje)
  const perPod = Number(exp.KEDA_ORDER_RPS_PER_POD);
  const min = Number(exp.ORDER_MIN_REPLICAS);
  const max = Number(exp.ORDER_MAX_REPLICAS);
  const need = (/** @type {number} */ rate) => Math.min(max, Math.max(min, Math.ceil(rate / perPod - 1e-9)));
  const jump = num(Math.round((peak / (profile.phases.find((p) => p.name === 'meseta')?.rps ?? peak)) * 10) / 10);
  const tests = /** @type {Record<string, string[]>} */ ({
    base: ['partida'],
    rampa: ['crecimiento previsible', 'crecimiento'],
    meseta: ['régimen estable', 'régimen'],
    rafaga: [`salto de ${jump} veces`, `×${jump}`],
    descenso: ['reducción y drenaje de la cola', 'reducción y drenaje', 'reducción'],
  });
  const stripY = plot.y1 + 50;
  b.push(`<line x1="${plot.x0}" x2="${plot.x1}" y1="${plot.y1 + 30}" y2="${plot.y1 + 30}" class="grid"/>`);
  b.push(`<line x1="${plot.x0}" x2="${plot.x1}" y1="${plot.y1 + 66}" y2="${plot.y1 + 66}" class="grid"/>`);
  profile.phases.forEach((phase) => {
    const cx = (x(phase.start) + x(phase.end)) / 2;
    const width = x(phase.end) - x(phase.start) - 8;
    const before = need(rateAt(profile, phase.start));
    const after = need(phase.rps);
    const ramp = phase.kind === 'ramp' && before !== after;
    const pods = ramp ? [`${before} → ${after} pods`, `${before} → ${after}`] : [`${after} pods`, String(after)];
    b.push(label(cx, stripY, fit(pods, 't', width), 't', { anchor: 'middle' }));
    b.push(label(cx, stripY + 38, fit(tests[phase.name] ?? [], 's', width), 's', { anchor: 'middle' }));
  });
  b.push(label(24, stripY, 'Ideal', 'm'));
  b.push(label(24, stripY + 38, 'Prueba', 'm'));

  b.push(label(24, H - 14, `Pods ideales de order-service = demanda ÷ ${perPod} órdenes/s por pod (entre ${min} y ${max}). Valores de config/experimento.env; make calibrate los ajusta.`, 'm', { maxWidth: 912 }));

  return svg(
    W,
    H,
    'per',
    'Perfil de carga del experimento',
    `Demanda en transacciones por segundo a lo largo de ${humanDuration(total)}: ${profile.phases.map((p) => `${p.label} (${clock(p.start)} a ${clock(p.end)}), hasta ${p.rps} por segundo`).join('; ')}.`,
    b,
  );
}

/** Paso "redondo" para unas 3 o 4 marcas en el eje. @param {number} max */
function niceStep(max) {
  const rough = max / 3;
  const power = 10 ** Math.floor(Math.log10(rough));
  return [1, 2, 2.5, 5, 10].map((m) => m * power).find((candidate) => candidate >= rough) ?? 10 * power;
}

/**
 * Todos los diagramas, listos para escribir a disco.
 * @param {Record<string, string>} lab
 * @param {Record<string, string>} exp
 * @param {any} profile                       perfil de compras (loadtest/k6/perfil.js)
 * @param {(profile: any, t: number) => number} rateAt
 * @param {{ storeFront: number, productService: number }} [fixed] réplicas fijas leídas de app/
 * @returns {Record<string, string>} nombre de archivo → contenido SVG
 */
export function buildDiagrams(lab, exp, profile, rateAt, fixed) {
  return {
    'arquitectura.svg': architecture(lab, exp, fixed),
    'senales.svg': signals(exp),
    'flujo.svg': flow(exp, profile),
    'perfil-de-carga.svg': loadProfile(exp, profile, rateAt),
  };
}
