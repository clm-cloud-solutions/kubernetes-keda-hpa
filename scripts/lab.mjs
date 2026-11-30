#!/usr/bin/env node
// @ts-check
// CLI del laboratorio HPA vs KEDA. Sin dependencias: solo Node ≥ 20.
//   node scripts/lab.mjs <comando> [opciones]     (o `make <comando>`)
import { CLUSTER_COMMANDS, requireLabContext } from './lib/cluster.mjs';
import { LabError, log } from './lib/sh.mjs';

const HELP = `
Laboratorio HPA vs KEDA — comandos

  Preparación
    preflight            Revisa herramientas, sesión de Azure, cuota y configuración
    infra-up [--yes]     Crea el clúster AKS con Terraform y configura kubectl
    platform             Instala Cilium + Hubble, Prometheus, kube-state-metrics y KEDA
    app                  Despliega la tienda (AKS Store Demo)
    agent                Conecta el clúster a KubeBolt (necesita config/kubebolt.env)

  Experimento
    smoke                Prueba de 2 min para validar toda la cadena de medición
    check [--minutes N]  Revisa qué métricas están llegando a Prometheus
    calibrate            Análisis de carga: CPU y memoria de cada servicio vs demanda
    render <hpa|keda>    Muestra el manifiesto final de una estrategia
    run <hpa|keda>       Ejecuta el experimento con una estrategia
    report [hpa] [keda]  Compara las dos corridas más recientes (o las indicadas)
    report serie [ids…]  ¿Se sostiene entre pares? Junta todas las corridas (o las indicadas)

  Operación
    status               Nodos, tienda, autoscalers y cola
    clean                Quita autoscalers y pruebas en curso
    diagrams             Regenera los diagramas de docs/img con tu configuración
    infra-down [--yes]   Destruye todo lo de Azure (results/ se conserva)
`;

/** @param {string[]} argv */
function parse(argv) {
  /** @type {string[]} */
  const positional = [];
  /** @type {Record<string, string | boolean>} */
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const [key, inline] = arg.slice(2).split('=');
      if (inline !== undefined) flags[key] = inline;
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') && ['minutes', 'run'].includes(key)) {
        flags[key] = argv[i + 1];
        i += 1;
      } else flags[key] = true;
    } else positional.push(arg);
  }
  return { positional, flags };
}

async function main() {
  const { positional, flags } = parse(process.argv.slice(2));
  const [command, ...args] = positional;
  const yes = flags.yes === true;

  // Candado de contexto: lo que toca el clúster solo corre contra el que creó infra-up.
  if (command !== undefined && CLUSTER_COMMANDS.has(command)) {
    const cluster = requireLabContext();
    log.info(`Clúster del laboratorio: ${cluster.context}`);
  }

  switch (command) {
    case 'preflight':
      return (await import('./cmd/preflight.mjs')).preflight();
    case 'infra-up':
      return (await import('./cmd/infra.mjs')).infraUp({ yes });
    case 'infra-down':
      return (await import('./cmd/infra.mjs')).infraDown({ yes });
    case 'platform':
      return (await import('./cmd/platform.mjs')).platform();
    case 'app':
      return (await import('./cmd/platform.mjs')).app();
    case 'agent':
      return (await import('./cmd/platform.mjs')).agent();
    case 'smoke':
      return (await import('./cmd/run.mjs')).smoke();
    case 'calibrate':
      return (await import('./cmd/run.mjs')).calibrate();
    case 'run':
      return (await import('./cmd/run.mjs')).runStrategy(args[0]);
    case 'report':
      if (args[0] === 'serie') return (await import('./cmd/report.mjs')).reportSeries(args.slice(1));
      return (await import('./cmd/report.mjs')).report(args[0], args[1]);
    case 'render':
      return (await import('./cmd/misc.mjs')).renderCommand(args[0]);
    case 'status':
      return (await import('./cmd/misc.mjs')).status();
    case 'check': {
      const minutes = Number(flags.minutes ?? 15);
      if (!Number.isFinite(minutes) || minutes <= 0) throw new LabError('--minutes debe ser un número mayor que cero');
      return (await import('./cmd/misc.mjs')).check({ minutes, run: typeof flags.run === 'string' ? flags.run : undefined });
    }
    case 'clean':
      return (await import('./cmd/misc.mjs')).clean();
    case 'diagrams':
      return (await import('./cmd/misc.mjs')).diagrams();
    case undefined:
    case 'help':
    case '--help':
      console.log(HELP);
      return undefined;
    default:
      throw new LabError(`Comando desconocido: ${command}\n${HELP}`);
  }
}

main().catch((error) => {
  if (error instanceof LabError) {
    log.err(error.message);
  } else {
    console.error(error);
  }
  process.exit(1);
});
