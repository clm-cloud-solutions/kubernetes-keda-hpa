// @ts-check
// make infra-up / infra-down — Terraform para el clúster AKS.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { forgetLabCluster, recordLabCluster } from '../lib/cluster.mjs';
import { ROOT, loadConfig } from '../lib/env.mjs';
import { LabError, log, run } from '../lib/sh.mjs';

const TF_DIR = join(ROOT, 'infra/terraform');

function requireTfvars() {
  if (!existsSync(join(TF_DIR, 'terraform.tfvars'))) {
    throw new LabError('Falta infra/terraform/terraform.tfvars. Copia terraform.tfvars.example y define al menos `location`.');
  }
}

/** @param {{ yes: boolean }} flags */
export async function infraUp(flags) {
  requireTfvars();
  const { lab } = loadConfig();
  log.step('Terraform: crear el clúster AKS (tarda entre 8 y 12 minutos)');
  run('terraform', [`-chdir=${TF_DIR}`, 'init', '-input=false']);
  // La versión de Kubernetes sale de config/lab.env: una sola fuente de verdad.
  const apply = [`-chdir=${TF_DIR}`, 'apply', '-var', `kubernetes_version=${lab.K8S_VERSION}`];
  if (flags.yes) apply.push('-auto-approve');
  run('terraform', apply);

  const output = JSON.parse(run('terraform', [`-chdir=${TF_DIR}`, 'output', '-json'], { capture: true }).stdout);
  const group = output.resource_group_name.value;
  const cluster = output.cluster_name.value;
  log.step('Credenciales de kubectl');
  run('az', ['aks', 'get-credentials', '--resource-group', group, '--name', cluster, '--overwrite-existing']);
  // Candado de contexto: desde aquí, los comandos que tocan el clúster solo corren contra este.
  const recorded = recordLabCluster(cluster);
  log.ok(`kubectl apunta a ${recorded.context} (registrado en config/cluster.env)`);
  log.info('Los nodos aparecen NotReady hasta instalar Cilium: es lo esperado en modo BYO CNI.');
  log.info('Siguiente paso: make platform');
}

/** @param {{ yes: boolean }} flags */
export async function infraDown(flags) {
  requireTfvars();
  const { lab } = loadConfig();
  log.step('Terraform: destruir el laboratorio');
  log.info('results/ está en tu disco y no se toca. Lo que se borra es todo lo de Azure.');
  const destroy = [`-chdir=${TF_DIR}`, 'destroy', '-var', `kubernetes_version=${lab.K8S_VERSION}`];
  if (flags.yes) destroy.push('-auto-approve');
  run('terraform', destroy);
  // Si respondiste que no, o algo quedó a medias, el estado todavía tiene recursos.
  const left = run('terraform', [`-chdir=${TF_DIR}`, 'state', 'list'], { capture: true, allowFail: true }).stdout.trim();
  if (left !== '') {
    const count = left.split('\n').length;
    log.warn(`Terraform todavía tiene ${count === 1 ? '1 recurso' : `${count} recursos`} en su estado: el laboratorio no se destruyó del todo. Revisa la salida y vuelve a ejecutar infra-down.`);
    return;
  }
  forgetLabCluster();
  log.ok('Recursos de Azure eliminados.');
}
