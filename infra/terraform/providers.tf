provider "azurerm" {
  features {}

  # null → toma ARM_SUBSCRIPTION_ID o la suscripción por defecto de `az login`.
  subscription_id = var.subscription_id

  # Desde la 5.0 el proveedor ya no registra Resource Providers por su cuenta.
  # `make preflight` comprueba que Microsoft.ContainerService esté registrado.
}
