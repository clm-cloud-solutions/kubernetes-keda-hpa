// perfil.js — el perfil de carga del experimento, en un solo sitio.
//
// Lo importan DOS consumidores, y por eso no depende ni de k6 ni de Node:
//   · k6 (compras.js / calibracion.js) para construir las etapas y etiquetar
//     cada petición con su fase
//   · el CLI (scripts/) para saber dónde empieza y termina cada fase al
//     analizar los resultados
// Si las fases se calcularan por separado en cada lado, tarde o temprano
// dejarían de coincidir.

/**
 * Convierte "90s", "4m", "1h30m", "1m30s" o "45" (segundos) a segundos.
 * @param {string | number} value
 * @returns {number}
 */
export function parseDuration(value) {
  if (typeof value === 'number') return value;
  const text = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
  const pattern = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
  let total = 0;
  let consumed = 0;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const amount = Number(match[1]);
    const unit = match[2];
    total += unit === 'h' ? amount * 3600 : unit === 'm' ? amount * 60 : unit === 's' ? amount : amount / 1000;
    consumed += match[0].length;
  }
  if (consumed === 0 || consumed !== text.length) {
    throw new Error(`Duración no válida: "${value}" (usa formatos como 45s, 4m, 1m30s)`);
  }
  return total;
}

/**
 * @typedef {{ name: string, label: string, start: number, end: number, rps: number, kind: 'steady' | 'ramp' }} Phase
 * start/end en segundos desde el inicio de la prueba; rps es el objetivo al
 * final de la fase.
 */

/**
 * Perfil principal: base → rampa → meseta → ráfaga → descenso.
 * @param {Record<string, string | undefined>} env
 */
export function buildPurchaseProfile(env) {
  const base = num(env.RPS_BASE, 'RPS_BASE');
  const plateau = num(env.RPS_PLATEAU, 'RPS_PLATEAU');
  const spike = num(env.RPS_SPIKE, 'RPS_SPIKE');

  const warmup = parseDuration(req(env.T_WARMUP, 'T_WARMUP'));
  const ramp = parseDuration(req(env.T_RAMP, 'T_RAMP'));
  const hold = parseDuration(req(env.T_PLATEAU, 'T_PLATEAU'));
  const rise = parseDuration(req(env.T_SPIKE_RISE, 'T_SPIKE_RISE'));
  const peak = parseDuration(req(env.T_SPIKE, 'T_SPIKE'));
  const fall = parseDuration(req(env.T_SPIKE_FALL, 'T_SPIKE_FALL'));
  const cooldown = parseDuration(req(env.T_COOLDOWN, 'T_COOLDOWN'));

  // Etapas para el executor ramping-arrival-rate de k6.
  const stages = [
    { target: base, duration: `${warmup}s` },
    { target: plateau, duration: `${ramp}s` },
    { target: plateau, duration: `${hold}s` },
    { target: spike, duration: `${rise}s` },
    { target: spike, duration: `${peak}s` },
    { target: base, duration: `${fall}s` },
    { target: base, duration: `${cooldown}s` },
  ];

  // Fases para el análisis. La subida a la ráfaga pertenece a "rafaga" y la caída a
  // "descenso": lo que interesa es qué pasa desde que la demanda cambia.
  let t = 0;
  /** @type {Phase[]} */
  const phases = [];
  /** @param {string} name @param {string} label @param {number} seconds @param {number} rps @param {'steady' | 'ramp'} kind */
  const add = (name, label, seconds, rps, kind) => {
    phases.push({ name, label, start: t, end: t + seconds, rps, kind });
    t += seconds;
  };
  add('base', 'Base', warmup, base, 'steady');
  add('rampa', 'Rampa gradual', ramp, plateau, 'ramp');
  add('meseta', 'Meseta', hold, plateau, 'steady');
  add('rafaga', 'Ráfaga', rise + peak, spike, 'steady');
  add('descenso', 'Descenso', fall + cooldown, base, 'steady');

  return { startRate: base, stages, phases, totalSeconds: t };
}

/**
 * Perfil de calibración: escalera ascendente y vuelta al primer escalón.
 * @param {Record<string, string | undefined>} env
 */
export function buildCalibrationProfile(env) {
  const steps = String(req(env.CAL_STEPS_RPS, 'CAL_STEPS_RPS'))
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (steps.length < 3) throw new Error('CAL_STEPS_RPS necesita al menos 3 escalones (p. ej. 40,80,120)');
  const stepSeconds = parseDuration(req(env.CAL_STEP_DURATION, 'CAL_STEP_DURATION'));
  const returnSeconds = parseDuration(req(env.CAL_RETURN_DURATION, 'CAL_RETURN_DURATION'));
  const jump = 5; // segundos para pasar de un escalón al siguiente

  const stages = [];
  /** @type {Phase[]} */
  const phases = [];
  let t = 0;
  steps.forEach((rps, index) => {
    if (index > 0) {
      stages.push({ target: rps, duration: `${jump}s` });
      t += jump;
    }
    stages.push({ target: rps, duration: `${stepSeconds}s` });
    phases.push({ name: `escalon-${index + 1}`, label: `${rps} tx/s`, start: t, end: t + stepSeconds, rps, kind: 'steady' });
    t += stepSeconds;
  });
  // Vuelta al primer escalón: sirve para ver si la memoria se libera.
  stages.push({ target: steps[0], duration: `${jump}s` });
  t += jump;
  stages.push({ target: steps[0], duration: `${returnSeconds}s` });
  phases.push({ name: 'retorno', label: `retorno a ${steps[0]} tx/s`, start: t, end: t + returnSeconds, rps: steps[0], kind: 'steady' });
  t += returnSeconds;

  return { startRate: steps[0], stages, phases, totalSeconds: t };
}

/**
 * Nombre de la fase a la que pertenece un instante (segundos desde el inicio).
 * Los huecos entre escalones de la calibración devuelven "transicion".
 * @param {Phase[]} phases
 * @param {number} elapsedSeconds
 */
export function phaseAt(phases, elapsedSeconds) {
  for (const phase of phases) {
    if (elapsedSeconds >= phase.start && elapsedSeconds < phase.end) return phase.name;
  }
  if (phases.length > 0 && elapsedSeconds >= phases[phases.length - 1].end) return phases[phases.length - 1].name;
  return 'transicion';
}

/**
 * Tasa objetivo (tx/s) en un instante, interpolando dentro de las etapas.
 * @param {{ startRate: number, stages: { target: number, duration: string }[] }} profile
 * @param {number} elapsedSeconds
 */
export function targetRateAt(profile, elapsedSeconds) {
  let t = 0;
  let previous = profile.startRate;
  for (const stage of profile.stages) {
    const seconds = parseDuration(stage.duration);
    if (elapsedSeconds < t + seconds) {
      const progress = seconds === 0 ? 1 : (elapsedSeconds - t) / seconds;
      return previous + (stage.target - previous) * Math.max(0, progress);
    }
    t += seconds;
    previous = stage.target;
  }
  return previous;
}

/** @param {string | undefined} value @param {string} name */
function req(value, name) {
  if (value === undefined || value === null || String(value).trim() === '') {
    throw new Error(`Falta la variable ${name} (revisa config/experimento.env)`);
  }
  return String(value).trim();
}

/** @param {string | undefined} value @param {string} name */
function num(value, name) {
  const n = Number(req(value, name));
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} debe ser un número mayor que cero (valor: "${value}")`);
  return n;
}
