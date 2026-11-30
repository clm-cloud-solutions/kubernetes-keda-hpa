// @ts-check
// make preflight — comprueba herramientas, sesión de Azure, cuota y configuración
// antes de gastar un minuto de nube.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildCalibrationProfile, buildPurchaseProfile } from '../../loadtest/k6/perfil.js';
import { ROOT, loadConfig } from '../lib/env.mjs';
import { LabError, have, log, run } from '../lib/sh.mjs';
import { strategyVars } from '../lib/strategies.mjs';

/** @param {string} text @param {string} name @param {string} fallback */
function tfvar(text, name, fallback) {
  const match = text.match(new RegExp(`^\\s*${name}\\s*=\\s*"?([^"\\n#]+?)"?\\s*(?:#.*)?$`, 'm'));
  return match ? match[1].trim() : fallback;
}

export async function preflight() {
  let problems = 0;
  /** @param {string} msg */
  const fail = (msg) => {
    log.err(msg);
    problems += 1;
  };

  log.step('Herramientas');
  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 20) log.ok(`node ${process.versions.node}`);
  else fail(`node ${process.versions.node}: hace falta la 20 o superior`);
  for (const [cmd, why] of [
    ['az', 'Azure CLI'],
    ['terraform', 'infraestructura'],
    ['kubectl', 'acceso al clúster'],
    ['helm', 'Cilium, KEDA, kube-state-metrics y el agente de KubeBolt'],
  ]) {
    if (have(cmd)) log.ok(`${cmd} (${why})`);
    else fail(`falta ${cmd} (${why})`);
  }

  log.step('Configuración del experimento');
  try {
    const { exp } = loadConfig();
    const profile = buildPurchaseProfile(exp);
    buildCalibrationProfile(exp);
    strategyVars(exp);
    log.ok(`Perfil de carga válido: ${Math.round(profile.totalSeconds / 60)} min, ${exp.RPS_BASE} → ${exp.RPS_PLATEAU} → ${exp.RPS_SPIKE} tx/s`);
    log.ok(`HPA: order-service por ${exp.HPA_ORDER_METRIC}, makeline-service por ${exp.HPA_MAKELINE_METRIC}`);
    const spikePods = Math.ceil(Number(exp.RPS_SPIKE) / Number(exp.KEDA_ORDER_RPS_PER_POD));
    if (spikePods > Number(exp.ORDER_MAX_REPLICAS)) {
      log.warn(`La ráfaga pide ${spikePods} pods de order-service y el máximo es ${exp.ORDER_MAX_REPLICAS}: las dos estrategias chocarán con el techo.`);
    }
  } catch (error) {
    fail(/** @type {Error} */ (error).message);
  }

  log.step('Azure');
  if (!have('az')) {
    log.warn('Sin az no puedo revisar la suscripción ni la cuota.');
  } else {
    const account = run('az', ['account', 'show', '-o', 'json'], { capture: true, allowFail: true });
    if (account.status !== 0) {
      fail('No hay sesión de Azure. Ejecuta: az login');
    } else {
      const info = JSON.parse(account.stdout);
      log.ok(`Suscripción: ${info.name} (${info.id})`);
      const provider = run('az', ['provider', 'show', '-n', 'Microsoft.ContainerService', '--query', 'registrationState', '-o', 'tsv'], { capture: true, allowFail: true });
      const state = provider.stdout.trim();
      if (state === 'Registered') log.ok('Microsoft.ContainerService registrado');
      else fail(`Microsoft.ContainerService está "${state || 'desconocido'}". Regístralo: az provider register -n Microsoft.ContainerService --wait`);

      const tfvarsPath = join(ROOT, 'infra/terraform/terraform.tfvars');
      if (!existsSync(tfvarsPath)) {
        fail('Falta infra/terraform/terraform.tfvars. Copia terraform.tfvars.example y define al menos `location`.');
      } else {
        const text = readFileSync(tfvarsPath, 'utf8');
        const location = tfvar(text, 'location', '');
        if (!location) {
          fail('terraform.tfvars no define `location`.');
        } else {
          const pools = [
            { name: 'system', size: tfvar(text, 'system_vm_size', 'Standard_D4as_v5'), count: Number(tfvar(text, 'system_node_count', '2')) },
            { name: 'app', size: tfvar(text, 'app_vm_size', 'Standard_D4as_v5'), count: Number(tfvar(text, 'app_node_count', '3')) },
            { name: 'loadgen', size: tfvar(text, 'loadgen_vm_size', 'Standard_D8as_v5'), count: Number(tfvar(text, 'loadgen_node_count', '1')) },
          ];
          checkSkusAndQuota(location, pools, fail);
        }
      }
    }
  }

  log.step('Resultado');
  if (problems > 0) throw new LabError(`${problems} problema(s) por resolver antes de seguir.`);
  log.ok('Todo listo. Siguiente paso: make infra-up');
}

/** CPU (en núcleos) que pide el contenedor de k6, leída de loadtest/k6-job.yaml. */
export function k6CpuRequest() {
  const text = readFileSync(join(ROOT, 'loadtest/k6-job.yaml'), 'utf8');
  const match = text.match(/requests:\s*\n\s*cpu:\s*"?(\d+(?:\.\d+)?)(m?)"?/);
  if (!match) return null;
  return match[2] === 'm' ? Number(match[1]) / 1000 : Number(match[1]);
}

/**
 * @param {string} location
 * @param {{ name: string, size: string, count: number }[]} pools
 * @param {(msg: string) => void} fail
 */
function checkSkusAndQuota(location, pools, fail) {
  const sizes = [...new Set(pools.map((pool) => pool.size))];
  /** @type {Record<string, { vcpus: number, family: string }>} */
  const info = {};
  for (const size of sizes) {
    const result = run('az', ['vm', 'list-skus', '--location', location, '--size', size, '--resource-type', 'virtualMachines', '-o', 'json'], { capture: true, allowFail: true });
    if (result.status !== 0) {
      log.warn(`No pude consultar el SKU ${size} en ${location}.`);
      continue;
    }
    /** @type {any[]} */
    const skus = JSON.parse(result.stdout || '[]');
    const sku = skus.find((item) => item.name === size);
    if (!sku) {
      fail(`${size} no existe en ${location}. Elige otro tamaño en terraform.tfvars.`);
      continue;
    }
    const blocked = (sku.restrictions ?? []).some((/** @type {any} */ r) => r.type === 'Location');
    if (blocked) {
      fail(`${size} está restringido para tu suscripción en ${location}. Elige otro tamaño u otra región.`);
      continue;
    }
    const vcpus = Number((sku.capabilities ?? []).find((/** @type {any} */ c) => c.name === 'vCPUs')?.value ?? 0);
    info[size] = { vcpus, family: sku.family ?? '' };
    log.ok(`${size} disponible en ${location} (${vcpus} vCPU, familia ${sku.family})`);
  }

  // k6 tiene que caber en el nodo loadgen: su Job pide la CPU de loadtest/k6-job.yaml
  // y el nodo reserva parte para el sistema y los DaemonSets (Cilium, agente).
  const loadgen = pools.find((pool) => pool.name === 'loadgen');
  const k6Cores = k6CpuRequest();
  if (loadgen && info[loadgen.size] && k6Cores !== null && info[loadgen.size].vcpus < k6Cores + 1) {
    fail(`${loadgen.size} tiene ${info[loadgen.size].vcpus} vCPU y el Job de k6 pide ${k6Cores}: el pod quedaría Pending. Usa un nodo de 8 vCPU para loadgen (Standard_D8as_v5 o Standard_D8s_v5).`);
  }

  /** @type {Record<string, number>} */
  const perFamily = {};
  let total = 0;
  for (const pool of pools) {
    const sku = info[pool.size];
    if (!sku) continue;
    perFamily[sku.family] = (perFamily[sku.family] ?? 0) + sku.vcpus * pool.count;
    total += sku.vcpus * pool.count;
  }
  if (total === 0) return;
  log.info(`El laboratorio necesita ${total} vCPU (${pools.map((pool) => `${pool.name}: ${pool.count}×${pool.size}`).join(', ')})`);

  const usage = run('az', ['vm', 'list-usage', '--location', location, '-o', 'json'], { capture: true, allowFail: true });
  if (usage.status !== 0) {
    log.warn('No pude consultar la cuota de vCPU.');
    return;
  }
  /** @type {any[]} */
  const rows = JSON.parse(usage.stdout || '[]');
  /** @param {string} key @param {number} need @param {string} label */
  const check = (key, need, label) => {
    const row = rows.find((item) => item.name?.value === key);
    if (!row) return;
    const free = Number(row.limit) - Number(row.currentValue);
    if (free >= need) log.ok(`Cuota ${label}: ${free} vCPU libres de ${row.limit} (hacen falta ${need})`);
    else fail(`Cuota ${label} insuficiente: ${free} vCPU libres de ${row.limit}, hacen falta ${need}. Pide un aumento o reduce nodos en terraform.tfvars.`);
  };
  check('cores', total, 'regional total');
  for (const [family, need] of Object.entries(perFamily)) check(family, need, `familia ${family}`);
}
