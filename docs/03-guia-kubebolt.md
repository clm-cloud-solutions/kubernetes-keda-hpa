# 3. Qué mirar en KubeBolt

Prometheus es el registrador del experimento: de ahí salen los números del informe. KubeBolt es donde se ve lo que está pasando mientras pasa, y donde mejor se cuenta después.

## Antes de empezar

`make agent` instala el agente 1.4.10 con `hubble.enabled=true` y `rbac.mode=reader`.

- **Por qué `reader`.** En este modo el agente no puede modificar nada en el clúster. Durante el experimento, lo único que debe cambiar el número de réplicas es el autoscaler que se está probando. Si pasas el agente a `operator`, deja Autopilot en modo "solo sugerir" para este clúster mientras corren las pruebas.
- **Reliability aparece con tráfico.** La pestaña Reliability del Dashboard solo se muestra cuando llegan flujos L7 de Hubble. Tras `make smoke` debería estar visible. Si no lo está:

```bash
# ¿El agente habla con el relay?
kubectl -n kubebolt-system logs ds/kubebolt-agent | grep -i hubble

# ¿Cilium ve HTTP en la tienda?
kubectl -n kube-system exec ds/cilium -c cilium-agent -- hubble observe -n tienda -t l7 --last 10

# ¿Está la política que activa la visibilidad L7?
kubectl -n tienda get ciliumnetworkpolicies
```

## Durante una corrida

Conviene tener dos vistas abiertas y dejar que `make run-…` vaya anunciando las fases en la terminal.

### Cluster Map, filtrado al namespace `tienda`

Con los flujos de Hubble, el mapa dibuja las aristas L7 entre workloads: `store-front` hacia `order-service` y hacia `product-service`. Qué observar:

- **Rampa y meseta:** aparecen pods nuevos de `order-service` de a poco.
- **Ráfaga:** aquí está la diferencia entre escenarios. Fíjate cuánto tarda en aparecer el primer pod nuevo y cuántos llegan juntos en cada tanda.
- **Descenso:** los pods se van retirando por tandas después de la ventana de estabilización.

Los halos señalan recursos con problemas: si un pod reinicia o no pasa sus sondas durante la ráfaga, se ve aquí antes que en ningún gráfico.

### Dashboard → Reliability

Es la vista de las señales doradas a partir de los flujos de Hubble: tasa de error, tráfico y latencia por workload, caídas de red y focos de error.

- **Tasa de error del clúster:** debería quedar plana salvo en la ráfaga. La altura y la duración de ese escalón es, en una imagen, el costo de reaccionar tarde.
- **Top de tráfico:** confirma que `order-service` recibe la demanda esperada en cada fase.
- **Top de latencia:** `order-service` debería encabezarlo durante la ráfaga y dejar de hacerlo cuando la capacidad alcanza a la demanda.
- **Caídas de red:** deberían ser cero. Si aparecen, hay un problema ajeno a las estrategias (política de red, nodo saturado).

### Dashboard → Capacity

Uso de CPU y memoria por nodo y por workload. Sirve para dos comprobaciones:

- Que los nodos del pool `app` tengan margen durante la ráfaga. Si un nodo se queda sin CPU, los pods nuevos quedan Pending y el resultado deja de hablar de las estrategias.
- Que el nodo `loadgen` no esté saturado. Si k6 se queda sin CPU, no genera la demanda planeada.

### Detalle de `order-service` (Deployment)

- **Monitor:** CPU y memoria del workload. En el escenario HPA verás la CPU pegada al tope durante la ráfaga hasta que llegan las réplicas: es la saturación de la señal de la que habla el análisis previo.
- **Pods:** cuándo nació cada pod y en qué nodo.
- **Events:** los `ScalingReplicaSet` del Deployment, con la hora de cada cambio de réplicas. El motivo de cada decisión (`SuccessfulRescale`) está en los eventos del HPA, que también quedan guardados en `results/<corrida>/hpa-describe.txt`.

Repite con `makeline-service` para el tramo asíncrono.

### Insights

Durante la ráfaga pueden aparecer avisos de presión de CPU o de un HPA en su máximo. Si aparece el de HPA en el máximo, esa corrida tocó el techo de réplicas: revisa `ORDER_MAX_REPLICAS` o el tamaño de la ráfaga antes de comparar.

## Después de cada corrida

Preguntas útiles para Kobi con el clúster conectado:

- "¿Qué pasó en el namespace tienda entre las HH:MM y las HH:MM?"
- "¿Por qué order-service tardó en escalar durante la ráfaga?"
- "Compara el uso de CPU de order-service con sus requests en la última media hora."
- "¿Hubo pods de order-service o makeline-service reiniciados o con sondas fallidas?"

Las horas exactas de cada fase están en `results/<corrida>/meta.json` (`t0Ms` más los desplazamientos de `profile.phases`).

## Capturas que cuentan la historia

Si vas a usar el experimento como material, estas cuatro bastan para explicarlo:

1. **Cluster Map en la meseta:** el sistema estable, antes de la ráfaga.
2. **Reliability durante la ráfaga, un escenario junto al otro:** el escalón de la tasa de error.
3. **Monitor de `order-service` en el escenario HPA:** la CPU al tope mientras las réplicas todavía no llegan.
4. **El gráfico de réplicas del informe** (`informe.html`): HPA y KEDA contra las réplicas ideales.

## Vistas complementarias

```bash
# Hubble UI: mapa de servicios en vivo
kubectl -n kube-system port-forward svc/hubble-ui 12000:80        # http://localhost:12000

# Prometheus: las mismas consultas que usa el informe (scripts/lib/queries.mjs)
kubectl -n monitoring port-forward svc/prometheus 9090:9090       # http://localhost:9090

# La señal de KEDA para order-service, en vivo
#   sum(rate(hubble_http_requests_total{destination_namespace="tienda",destination_workload="order-service",method="POST"}[20s]))

# Lo que decide el HPA, en vivo
kubectl -n tienda get hpa -w
```
