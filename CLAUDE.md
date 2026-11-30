# CLAUDE.md — Laboratorio HPA vs KEDA

Contexto y reglas para el agente que asiste a Leafar a ejecutar este laboratorio. El detalle está en `README.md` y en `docs/`; aquí va lo necesario para trabajar bien desde el primer mensaje.

## Qué es

Un experimento que compara dos estrategias de autoescalado frente a la misma carga de un eCommerce, en AKS con Cilium + Hubble, observado con KubeBolt:

- **Escenario A, HPA:** escala por uso de recursos de los pods (CPU, memoria o ambas, según el análisis de carga de cada microservicio).
- **Escenario B, KEDA:** escala por demanda (órdenes por segundo medidas por Hubble, y mensajes en la cola de RabbitMQ).

Todo lo demás es idéntico. KEDA alimenta al mismo controlador HPA, así que se comparan señales, no controladores. Los diagramas están en `docs/img/`.

El resultado va a ser la base de un artículo de la newsletter de Leafar, "Kubernetes sin drama". Los datos tienen que resistir que un lector los cuestione.

## Estado

- El proyecto se escribió y se probó **sin clúster**: pruebas de la lógica (`npm test`), manifiestos validados contra sus esquemas y el flujo ensayado con un `kubectl` simulado. **Nunca se ejecutó contra AKS.**
- En la primera ejecución real van a aparecer fallos. Encontrarlos y corregirlos es el trabajo; no indica que el diseño esté mal.
- `README.md`, sección "Estado de la verificación", dice qué está comprobado y qué no. Actualízala cuando una ejecución real confirme o desmienta algo.

## Cómo se ejecuta

`node scripts/lab.mjs <comando>`. Son equivalentes `npm run <comando>` y `make <comando>`, pero el `Makefile` puede no estar en la carpeta: no lo des por hecho. `node scripts/lab.mjs help` lista los comandos.

| Etapa | Comandos, en orden | Duración | Cómo sabes que salió bien |
|---|---|---|---|
| 0. Configurar | `infra/terraform/terraform.tfvars` (al menos `location`) y `config/kubebolt.env` (token) | — | Los prepara Leafar: llevan datos suyos |
| 1. Preparar | `preflight` → `infra-up` → `platform` → `app` → `agent` | ≈ 25 min | Nodos Ready, la tienda en Running, el clúster visible en KubeBolt |
| 2. Validar | `smoke` | ≈ 5 min | "La cadena de medición funciona de punta a punta" |
| 2. Analizar | `calibrate` | ≈ 10 min | `results/cal-<fecha>/analisis-de-carga.md` y `config/experimento.sugerido.env` |
| 3. Comparar | `run hpa` y `run keda` (`npm run run-hpa`, `npm run run-keda`) | ≈ 25 min cada una | `results/<id>/` con `meta.json` y `series.json`, sin avisos de series faltantes |
| 4. Informar | `report` | segundos | `results/comparacion-<fecha>/informe.html` |
| 5. Cerrar | `infra-down` | ≈ 10 min | Grupo de recursos eliminado |

Entre `calibrate` y la primera corrida, Leafar revisa `config/experimento.sugerido.env` y decide qué pasa a `config/experimento.env`. Después: `render hpa`, `render keda` (así quedan los manifiestos) y `diagrams` (actualiza `docs/img/` con los valores adoptados).

## Reglas

1. **El clúster del laboratorio, y solo ese.** `infra-up` anota en `config/cluster.env` el clúster que creó Terraform. Los comandos que tocan el clúster se niegan a correr si kubectl apunta a otro, y fijan ese contexto en cada llamada a kubectl y a Helm. Ese candado cubre al CLI, no a ti: antes de un `kubectl` o `helm` manual comprueba `kubectl config current-context`, porque Leafar tiene otros clústeres, incluidos los de producción. Si el candado detiene un comando, detente y avisa. No edites `config/cluster.env` ni cambies de contexto para hacerlo pasar.

2. **Lo que cuesta o borra lo aprueba Leafar.** Aplica a `infra-up`, `infra-down`, cualquier `terraform apply` o `destroy` y cualquier comando de `az` que cree o elimine recursos. Lo preferible es que los ejecute él en su terminal. Si te pide hacerlo a ti:
   - corre `terraform -chdir=infra/terraform init -input=false` y luego `plan -var kubernetes_version=<K8S_VERSION de config/lab.env>`;
   - muéstrale el resumen del plan y espera su confirmación explícita en la conversación;
   - solo entonces usa `--yes` (sin terminal interactiva, Terraform no puede preguntar). Una confirmación vale para una ejecución.

3. **No toques el experimento a mitad de camino.** Desde la primera corrida de comparación quedan congelados `config/experimento.env`, `autoscaling/`, `app/`, `loadtest/` y las versiones de `config/lab.env`. Si hay que cambiar algo, dilo antes de hacerlo. Después del cambio se repiten las dos estrategias, y las corridas anteriores no se borran: se anotan como no comparables.

4. **No ajustes para que gane ninguna.** Umbrales y perfil salen de `calibrate`. Leafar decide qué adoptar; no copies valores sugeridos por tu cuenta. La métrica del HPA (`cpu`, `memory` o `cpu+memory`) se elige por microservicio con esa evidencia.

5. **Durante una corrida, solo lectura.** Lo único que puede cambiar el número de réplicas es el autoscaler que se está probando. Nada de `kubectl scale`, reinicios, `helm upgrade` ni otro comando del laboratorio en paralelo. Un comando del laboratorio a la vez.

6. **No inventes resultados.** Los números salen de `results/`. Si una serie está vacía, o el informe trae avisos en "Antes de leer los números", dilo tal cual: una corrida con avisos de calidad de datos se repite, no se interpreta. Una corrida no es una medición: hacen falta al menos tres por estrategia, alternando el orden (HPA, KEDA, KEDA, HPA…), y hay que mirar si la conclusión se sostiene entre pares.

7. **Cuida los secretos.** No muestres ni copies el contenido de `config/kubebolt.env` ni de `infra/terraform/terraform.tfvars`, y no pegues el token en un comando. Esos archivos y el estado de Terraform están en `.gitignore`: que sigan ahí.

8. **Arregla con método.** Puedes corregir lo que no funciona: scripts, nombres de métricas, valores de Helm, argumentos de Terraform, manifiestos. Por cada arreglo:
   - confirma la causa con evidencia (un log, una consulta), no la supongas;
   - deja `npm test` en verde, con una prueba nueva si el fallo era de lógica;
   - anótalo en `CHANGELOG.md`: qué falló, por qué y cómo se resolvió. Agrupa los arreglos de una sesión en una versión de parche nueva (`CHANGELOG.md`, `package.json` y la línea de versión del `README.md`);
   - haz un commit por arreglo. No hagas `git push` si no te lo piden.

   Si el arreglo toca algo de la regla 3, vale la regla 3.

9. **Vigila el costo.** El clúster ronda entre 1 y 1,5 USD por hora mientras exista. Al cerrar una sesión, o si va a quedar sin uso, pregúntale a Leafar si corresponde `infra-down`. `results/` queda en el disco y permite rehacer el informe sin clúster.

## Comandos largos

`infra-up`, `platform`, `calibrate` y `run` duran más que una llamada normal de terminal. Lánzalos en segundo plano, con la salida a un archivo (por ejemplo `/tmp/lab-run-hpa.log`), y consulta el avance; no los cortes por tiempo. Si una corrida se interrumpe, ejecuta `node scripts/lab.mjs clean`, anótala como inválida y repítela.

## Bitácora

Lleva `docs/bitacora.md` (créalo si no existe). Por cada paso relevante: fecha y hora, comando, id de la corrida, si vale para comparar, qué falló y cómo se arregló, y lo que hayas observado. Es el registro de qué corridas cuentan y la materia prima del artículo.

Para el artículo hacen falta además las capturas de `docs/03-guia-kubebolt.md` ("Capturas que cuentan la historia"). Al lanzar una corrida, dile a Leafar a qué hora del reloj caen la meseta y la ráfaga según el perfil de `config/experimento.env`, para que las tome.

## Cuando algo falla

| Síntoma | Dónde mirar |
|---|---|
| `smoke` marca una serie VACÍA | `node scripts/lab.mjs check` revisa los targets de Prometheus y cada consulta. Los nombres de las métricas están en `scripts/lib/queries.mjs` y salen de leer documentación, no de una ejecución: es el punto más probable de fallo |
| No hay `hubble_http_requests_total` | Visibilidad L7: `kubectl -n tienda get ciliumnetworkpolicies` y `kubectl -n kube-system exec ds/cilium -c cilium-agent -- hubble observe -n tienda -t l7 --last 10`. Se usa la métrica `http` (v1) de Hubble a propósito; no la cambies por `httpV2` (razón en `docs/04-decisiones.md`) |
| No llegan las series `k6_*` | La escritura remota de k6 a Prometheus: `loadtest/k6-job.yaml` y `results/<id>/k6.log` |
| El ScaledObject no queda activo | `kubectl -n tienda describe scaledobject` y los logs de `keda-operator` en el namespace `keda` |
| El CLI dice que kubectl apunta a otro clúster, o que falta `config/cluster.env` | Es el candado de contexto y está haciendo su trabajo. Avísale a Leafar: él decide si cambia de contexto o vuelve a ejecutar `infra-up` (que no modifica nada en Azure si el clúster ya existe) |
| Nodos NotReady después de `infra-up` | Es lo esperado hasta `platform`: el clúster nace sin CNI |
| Pods Pending durante una corrida | Los eventos del namespace `tienda`; el pool `app` es fijo |
| KubeBolt no muestra Reliability | `docs/03-guia-kubebolt.md`, "Antes de empezar" |
| Terraform o Helm rechazan un argumento | Las versiones están fijadas en `config/lab.env` e `infra/terraform/versions.tf`. Corrige el argumento; no subas una versión sin avisar |

## Mapa

```
config/        lab.env (versiones) · experimento.env (parámetros) · kubebolt.env (token) · cluster.env (lo escribe infra-up)
infra/         Terraform: AKS en modo BYO CNI + 3 node pools
platform/      Valores de Cilium, KEDA, kube-state-metrics, agente de KubeBolt · Prometheus
app/           La tienda y la política de visibilidad L7
autoscaling/   hpa/ y keda/, las dos estrategias como plantillas
loadtest/      Script de k6, perfil de carga y Job
scripts/       lab.mjs (CLI) · cmd/ (comandos) · lib/ (kubectl, Prometheus, consultas, corrida) · report/ (indicadores e informe) · docs/ (diagramas) · test/
docs/          01 análisis previo · 02 diseño del experimento · 03 guía de KubeBolt · 04 decisiones · img/ diagramas
results/       Salida de cada corrida (no se versiona)
```

## Cómo trabajar con Leafar

- Español neutro. Respuestas cortas, con el resultado primero.
- Precisión técnica: si no estás seguro de algo, dilo y verifícalo. No rellenes un hueco con algo que suene plausible.
- Valoración directa, sin optimismo de más.
- Ante un cambio grande, plantea opciones y deja que elija antes de ejecutar.
