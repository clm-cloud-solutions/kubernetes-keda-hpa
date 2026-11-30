variable "subscription_id" {
  description = "Suscripción de Azure. null = la que tenga activa `az login` (o ARM_SUBSCRIPTION_ID)."
  type        = string
  default     = null
}

variable "location" {
  description = "Región de Azure (p. ej. spaincentral, westeurope, eastus2). Sin valor por defecto a propósito: depende de tu cuota y de dónde haya SKU disponible."
  type        = string
}

variable "prefix" {
  description = "Prefijo para nombrar los recursos: rg-<prefix>, aks-<prefix>."
  type        = string
  default     = "hpa-vs-keda"

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$", var.prefix))
    error_message = "Usa minúsculas, números y guiones (3 a 32 caracteres), sin empezar ni terminar en guion."
  }
}

variable "kubernetes_version" {
  description = "Versión menor de Kubernetes. 1.36 es la más alta probada a la vez por Cilium 1.20 y KEDA 2.21."
  type        = string
  default     = "1.36"
}

variable "sku_tier" {
  description = "Tier del plano de control de AKS. Free alcanza para el laboratorio."
  type        = string
  default     = "Free"

  validation {
    condition     = contains(["Free", "Standard", "Premium"], var.sku_tier)
    error_message = "Valores posibles: Free, Standard, Premium."
  }
}

# ── Node pools ──────────────────────────────────────────────────────────────
# Tres pools para que nada contamine la medición:
#   system  → kube-system, Prometheus, KEDA, relay/UI de Hubble
#   app     → la tienda (lo único que se autoescala)
#   loadgen → k6, con taint para que nadie más aterrice ahí

variable "system_vm_size" {
  description = "Tamaño de VM del pool de sistema."
  type        = string
  default     = "Standard_D4as_v5"
}

variable "system_node_count" {
  description = "Nodos del pool de sistema."
  type        = number
  default     = 2
}

variable "app_vm_size" {
  description = "Tamaño de VM del pool de la aplicación."
  type        = string
  default     = "Standard_D4as_v5"
}

variable "app_node_count" {
  description = "Nodos del pool de la aplicación. Fijo por defecto: así se mide el escalado de pods sin mezclarlo con el de nodos."
  type        = number
  default     = 3
}

variable "app_autoscaling_enabled" {
  description = "Activa el cluster autoscaler en el pool app (variante del experimento; por defecto apagado)."
  type        = bool
  default     = false
}

variable "app_max_count" {
  description = "Máximo de nodos del pool app cuando app_autoscaling_enabled = true."
  type        = number
  default     = 6
}

variable "loadgen_vm_size" {
  description = "Tamaño de VM del pool del generador de carga. El Job de k6 pide 6 vCPU: hace falta uno de 8."
  type        = string
  default     = "Standard_D8as_v5"
}

variable "loadgen_node_count" {
  description = "Nodos del pool del generador de carga."
  type        = number
  default     = 1
}

# ── Opcionales ──────────────────────────────────────────────────────────────

variable "authorized_ip_ranges" {
  description = "CIDRs con acceso al API server. Vacío = abierto a Internet (igual exige credenciales)."
  type        = list(string)
  default     = []
}

variable "keda_addon_enabled" {
  description = "Usar el add-on administrado de KEDA de AKS en vez del chart de Helm. Por defecto false: el laboratorio fija la versión de KEDA con Helm."
  type        = bool
  default     = false
}

variable "tags" {
  description = "Etiquetas adicionales para los recursos."
  type        = map(string)
  default     = {}
}
