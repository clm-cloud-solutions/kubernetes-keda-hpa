# 4. Decisiones y alternativas

Cada decisión de diseño, con su motivo y con lo que habría que cambiar para tomar el otro camino. Las versiones se verificaron el 22 de noviembre de 2026 contra los repositorios oficiales.

## Infraestructura con Terraform

Terraform solo crea lo de Azure: grupo de recursos, AKS y tres node pools. Lo que va dentro del clúster (Cilium, KEDA, Prometheus, la tienda) lo instala el CLI con Helm y `kubectl`.

Se separa así porque mezclar en un mismo `apply` la creación del clúster con proveedores que dependen de sus credenciales (helm, kubernetes) es frágil al destruir y al refrescar. Con la CLI de `az` habría hecho falta el mismo número de pasos, sin estado ni `destroy` limpio.

El proveedor `azurerm` va en 5.14. Dos cosas cambiaron respecto de la 4.x y ya están contempladas: `node_provisioning_profile` es obligatorio, y el proveedor ya no registra Resource Providers por su cuenta (`make preflight` revisa `Microsoft.ContainerService`).

## Cilium por Helm (BYO CNI) y no "Azure CNI Powered by Cilium"

Es la decisión con más consecuencias. AKS ofrece Cilium administrado, pero ahí Hubble solo está disponible a través de Advanced Container Networking Services (ACNS), y las diferencias pesan para este laboratorio:

| | Cilium por Helm (elegido) | Azure CNI Powered by Cilium + ACNS |
|---|---|---|
| Hubble Relay | Puerto 80, sin TLS | Puerto 443, mTLS obligatorio |
| Agente de KubeBolt | Funciona con sus valores por defecto | Hay que copiar el Secret de certificados a `kubebolt-system` y configurar dirección, TLS y `serverName` |
| Visibilidad L7 | `CiliumNetworkPolicy` con regla HTTP | Requiere además activar las políticas L7 de ACNS |
| Métricas de Hubble | Configurables (aquí, `http` con etiquetas por workload) | Las gestiona la plataforma, con menos control |
| Soporte del CNI | Tuyo | Microsoft |
| Costo | Ninguno adicional | ACNS es de pago |

El agente de KubeBolt usa por defecto `hubble-relay.kube-system.svc.cluster.local:80` sin TLS, y la pestaña Reliability depende de que existan flujos L7. La guía del chart documenta el caso de mTLS para GKE Dataplane V2; para ACNS no hay guía. Con Cilium por Helm todo eso coincide sin configurar nada.

**Para probar el otro camino** habría que: crear el clúster con `network_plugin = "azure"`, `network_plugin_mode = "overlay"`, `network_data_plane = "cilium"` y el bloque `advanced_networking`; omitir la instalación de Cilium; replicar el Secret `hubble-relay-client-certs` en el namespace del agente; e instalarlo con `hubble.relay.address`, `hubble.relay.tls.existingSecret` y `hubble.relay.tls.serverName`. No está implementado ni probado aquí. Sería, de paso, una buena base para una guía de KubeBolt sobre ACNS.

Kubernetes va en 1.36 porque es la versión más alta que prueban a la vez Cilium 1.20 (1.33–1.36) y KEDA 2.21 (1.34–1.36). AKS ya ofrece 1.37.

## La métrica `http` de Hubble y no `httpV2`

Son excluyentes. La documentación de Cilium 1.20 marca `http` como deprecada en favor de `httpV2`, pero para este experimento hace falta la primera:

- `http` expone `hubble_http_requests_total`, que incrementa cuando la petición **llega**, y `hubble_http_responses_total`, que incrementa al responder.
- `httpV2` consolida ambos en un único contador que solo incrementa al **responder**.

Para autoescalar se necesita la demanda. Un contador de respuestas se estanca en la capacidad del servicio justo cuando hacen falta más réplicas. Esto se comprobó en el código de Cilium 1.20.5 (`pkg/hubble/metrics/http/handler.go`).

**Riesgo:** una versión futura de Cilium puede retirar `http`. Al subir de versión, revisa esto primero. La alternativa sería obtener las llegadas de otra fuente (un gateway o métricas de la propia aplicación).

Un detalle derivado: en `http`, los contadores de respuesta y el histograma de duración llevan origen y destino invertidos respecto a la petición (quien responde figura como `source`). Las consultas del laboratorio aceptan las dos orientaciones.

## El ritmo de makeline-service se mide con Hubble, no con `MessageRate` de RabbitMQ

El `ScaledObject` de makeline-service combina dos disparadores: uno de ritmo, que sostiene la capacidad en régimen, y otro de profundidad de cola, que drena el atraso. Para el primero, el scaler de RabbitMQ ofrece el modo `MessageRate`, que lee la tasa de publicación de la API de gestión.

La tienda publica y consume por AMQP 1.0, y no pude comprobar que RabbitMQ 4 registre esas tasas por cola para clientes de ese protocolo. Si no las registra, el disparador devolvería siempre cero sin dar error, y el escenario KEDA quedaría cojo sin que nada lo avisara. Por eso el ritmo se toma de la serie de Hubble que ya usa order-service: las órdenes que llegan son las que se van a publicar. La profundidad de la cola sí es una propiedad de la cola y no depende del protocolo.

## AKS Store Demo como eCommerce

Se eligió por tres razones: es la aplicación de referencia de Microsoft para AKS, tiene un tramo síncrono y otro asíncrono dentro de la misma transacción, y habla HTTP/1.1 entre servicios.

Lo último importa. Online Boutique y OpenTelemetry Demo usan gRPC con conexiones HTTP/2 de larga vida; un Service de Kubernetes balancea por conexión, así que los pods nuevos apenas reciben tráfico hasta que los clientes reconectan. En un experimento de autoescalado eso distorsiona todo, salvo que se añada balanceo L7.

Se despliega recortada: sin `store-admin`, `virtual-customer`, `virtual-worker` ni `ai-service`. La carga la genera k6 y nada más debe meter ruido.

### Cambios sobre los manifiestos originales

Iguales en los dos escenarios:

| Cambio | Motivo |
|---|---|
| MongoDB en lugar de `documentdb-local` | El original es un emulador para desarrollo, limitado a 25m de CPU. La base de datos no es objeto de estudio y no debe ser el cuello de botella. `makeline-service` usa el mismo protocolo |
| `request = limit` de CPU en `order-service` (200m) y `makeline-service` (50m) | Capacidad por pod determinista. Con `limit` mayor que `request`, depende de la CPU libre del nodo |
| Recursos reales en RabbitMQ y en los tiers estáticos | Los originales están pensados para una demo sin carga |
| `startupProbe` de `order-service` sin la espera fija de 20 s | Ese tiempo se sumaría a cada escalado en las dos estrategias y taparía la diferencia |
| `preStop` de 5 s en `order-service` | Evita cortar peticiones en vuelo al reducir réplicas |
| Sin `replicas` en los Deployment autoescalados | Las fija el autoscaler; reaplicar la tienda no las pisa |
| `store-front` como `ClusterIP` | La carga se genera dentro del clúster; no hace falta IP pública |

El límite de 50m de `makeline-service` es una suposición: se busca que un solo consumidor no alcance para la ráfaga. La calibración lo confirma o lo corrige, y avisa en los dos sentidos (si un pod alcanza para todo, o si ni el máximo de réplicas alcanza).

## k6 dentro del clúster, en su propio node pool

El generador de carga corre como Job en el pool `loadgen`, que lleva un taint. Así no compite por CPU con la tienda y ningún otro pod compite con él.

Las métricas de k6 llegan a Prometheus con la salida `experimental-prometheus-rw`. k6 2.4 la marca como deprecada (se retira en v3, a favor de OpenTelemetry), pero sigue funcionando y la imagen está fijada. Se prefirió porque escribe directamente los nombres finales de las series, sin capa de traducción intermedia. **Al pasar a k6 v3 habrá que migrar** a la salida OpenTelemetry y al receptor OTLP de Prometheus, y ajustar los nombres en `scripts/lib/queries.mjs`.

No se pasa por un Ingress ni un Gateway: añadiría otro componente que dimensionar, y la demanda se mide igual en el proxy de cada pod.

## Prometheus con manifiestos propios, sin chart

Un Deployment, un ConfigMap y los permisos, todo en `platform/prometheus/prometheus.yaml`. El chart de la comunidad instala por defecto Alertmanager, node-exporter y Pushgateway, y su configuración de scrape cambió bastante entre versiones. Para un laboratorio conviene ver exactamente qué se raspa y cada cuánto: seis trabajos, la mayoría cada 5 s.

Los datos van en `emptyDir`. Cada corrida se exporta a `results/` al terminar, así que el análisis no depende de que Prometheus siga vivo.

## KEDA por Helm y no el add-on de AKS

El add-on es más simple, pero AKS decide la versión. En un experimento sobre el comportamiento de KEDA conviene fijarla (2.21.1) y tener sus métricas internas. Si prefieres el add-on, pon `keda_addon_enabled = true` en Terraform: `make platform` lo detecta y no instala el chart.

## Nodos fijos

El pool `app` no usa el cluster autoscaler. El objetivo es medir el escalado de pods; aprovisionar un nodo en AKS lleva minutos y enterraría la diferencia entre señales. Es una variante interesante para después (`app_autoscaling_enabled = true`).

## Scripts en Node, sin dependencias

El CLI es JavaScript moderno con tipos en JSDoc y revisado con el compilador de TypeScript. No hay `npm install`: solo hace falta Node 20 o superior. Se evitó bash porque la versión que trae macOS es antigua y varias utilidades (`sed`, `date`) se comportan distinto que en Linux.

El perfil de carga está en un único archivo (`loadtest/k6/perfil.js`) que usan tanto k6 como el análisis, para que las fases no puedan desalinearse.

## Candado de contexto

`kubectl` y Helm actúan sobre el contexto activo del kubeconfig, que es global: lo comparten todas las terminales. Un `make platform` con el contexto equivocado instalaría Cilium en otro clúster, y un cambio de contexto en otra terminal durante una corrida de 25 minutos desviaría la limpieza final.

Por eso `infra-up` anota en `config/cluster.env` el contexto y la URL del servidor del clúster que creó Terraform, y el CLI:

- se niega a correr un comando de clúster si falta ese registro, si el contexto ya no está en el kubeconfig, si su servidor cambió o si kubectl apunta a otro;
- pasa `--context` a cada `kubectl` y `--kube-context` a cada `helm`, de modo que el contexto activo deja de importar una vez que el comando arrancó;
- no ejecuta nada si una función interna intenta hablar con el clúster sin haber pasado por esa comprobación.

No hay variable de entorno para saltárselo: la única forma de registrar un clúster es `infra-up`, que lo toma de las salidas de Terraform. Se compara también el servidor, y no solo el nombre, porque un contexto puede conservar el nombre y apuntar a otro clúster. `infra-down` borra el registro cuando el estado de Terraform queda vacío.

Límite: protege de errores, no de alguien que edite el archivo a propósito, y no cubre los `kubectl` escritos a mano.

## Qué quedó fuera

- **Ingress o Gateway API.** No aporta a la pregunta del experimento.
- **Dashboards de Grafana.** KubeBolt y el informe HTML cubren la visualización.
- **Escalado a cero y `fallback` de KEDA.** Listados como variantes en el análisis previo.
- **Repeticiones automáticas.** Cada corrida se lanza a mano; el informe compara un par.
- **El scrape adicional del agente de KubeBolt** (`scrape.enabled`, para enviar kube-state-metrics a KubeBolt). El agente se instala con la configuración mínima más Hubble; actívalo si quieres esas métricas también allí.

## Limitaciones conocidas

- Nada de esto se ejecutó contra un clúster real al escribirlo. El detalle de qué se verificó y cómo está en el LÉEME.
- Los percentiles por fase los calcula k6 sobre todas las muestras de la fase. La latencia en ventanas de 20 s del informe viene de Hubble (lado servidor), cuyo histograma usa los intervalos por defecto de Prometheus, de 5 ms a 10 s: por encima de 10 s no distingue.
- Las series se exportan cada 5 s: los tiempos de reacción tienen esa resolución.
- El HPA por memoria no se pudo ejercitar con datos reales; la plantilla valida contra el esquema de Kubernetes 1.36 en sus tres variantes.
