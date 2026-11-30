locals {
  tags = merge(
    {
      proyecto = "hpa-vs-keda"
      entorno  = "laboratorio"
      efimero  = "true"
    },
    var.tags,
  )
}

resource "azurerm_resource_group" "lab" {
  name     = "rg-${var.prefix}"
  location = var.location
  tags     = local.tags
}

# ─────────────────────────────────────────────────────────────────────────────
# AKS en modo "Bring Your Own CNI" (network_plugin = "none").
#
# El clúster nace SIN CNI: los nodos quedan NotReady hasta que `make platform`
# instala Cilium con Helm. Es deliberado: con Cilium OSS controlamos Hubble
# Relay (puerto 80, sin TLS), la UI, las métricas L7 y el proxy L7, que es lo
# que el agente de KubeBolt espera encontrar. Ver docs/04-decisiones.md.
# ─────────────────────────────────────────────────────────────────────────────
resource "azurerm_kubernetes_cluster" "lab" {
  name                = "aks-${var.prefix}"
  location            = azurerm_resource_group.lab.location
  resource_group_name = azurerm_resource_group.lab.name
  dns_prefix          = var.prefix
  kubernetes_version  = var.kubernetes_version
  sku_tier            = var.sku_tier

  default_node_pool {
    name                        = "system"
    vm_size                     = var.system_vm_size
    node_count                  = var.system_node_count
    orchestrator_version        = var.kubernetes_version
    temporary_name_for_rotation = "systemtmp"

    node_labels = {
      "lab/pool" = "system"
    }
  }

  identity {
    type = "SystemAssigned"
  }

  # Obligatorio en azurerm 5.x. Manual = sin Node Auto Provisioning (Karpenter).
  node_provisioning_profile {
    mode = "Manual"
  }

  network_profile {
    network_plugin    = "none"
    load_balancer_sku = "standard"
    outbound_type     = "loadBalancer"
    # service_cidr y dns_service_ip quedan en los valores por defecto de AKS
    # (10.0.0.0/16 y 10.0.0.10). Los pods usan 192.168.0.0/16 (IPAM de Cilium).
  }

  dynamic "api_server_access_profile" {
    for_each = length(var.authorized_ip_ranges) > 0 ? [1] : []
    content {
      authorized_ip_ranges = var.authorized_ip_ranges
    }
  }

  dynamic "workload_autoscaler_profile" {
    for_each = var.keda_addon_enabled ? [1] : []
    content {
      keda_enabled = true
    }
  }

  tags = local.tags
}

resource "azurerm_kubernetes_cluster_node_pool" "app" {
  name                  = "app"
  kubernetes_cluster_id = azurerm_kubernetes_cluster.lab.id
  mode                  = "User"
  vm_size               = var.app_vm_size
  orchestrator_version  = var.kubernetes_version

  node_count           = var.app_node_count
  auto_scaling_enabled = var.app_autoscaling_enabled
  min_count            = var.app_autoscaling_enabled ? var.app_node_count : null
  max_count            = var.app_autoscaling_enabled ? var.app_max_count : null

  node_labels = {
    "lab/pool" = "app"
  }

  tags = local.tags
}

resource "azurerm_kubernetes_cluster_node_pool" "loadgen" {
  name                  = "loadgen"
  kubernetes_cluster_id = azurerm_kubernetes_cluster.lab.id
  mode                  = "User"
  vm_size               = var.loadgen_vm_size
  # azurerm exige un pool temporal para cambiar vm_size (lo rota en el sitio).
  temporary_name_for_rotation = "loadgentmp"
  orchestrator_version        = var.kubernetes_version
  node_count                  = var.loadgen_node_count

  node_labels = {
    "lab/pool" = "loadgen"
  }

  # Solo k6 tolera este taint. Los DaemonSets que deben correr en todos los
  # nodos (Cilium, agente de KubeBolt) ya toleran cualquier taint.
  node_taints = ["lab/pool=loadgen:NoSchedule"]

  tags = local.tags
}
