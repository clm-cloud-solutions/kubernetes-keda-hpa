output "resource_group_name" {
  description = "Grupo de recursos del laboratorio."
  value       = azurerm_resource_group.lab.name
}

output "cluster_name" {
  description = "Nombre del clúster AKS."
  value       = azurerm_kubernetes_cluster.lab.name
}

output "location" {
  description = "Región donde quedó desplegado."
  value       = azurerm_resource_group.lab.location
}

output "node_resource_group" {
  description = "Grupo de recursos administrado por AKS (VMSS, balanceador, discos)."
  value       = azurerm_kubernetes_cluster.lab.node_resource_group
}

output "get_credentials" {
  description = "Comando para apuntar kubectl al clúster."
  value       = "az aks get-credentials --resource-group ${azurerm_resource_group.lab.name} --name ${azurerm_kubernetes_cluster.lab.name} --overwrite-existing"
}
