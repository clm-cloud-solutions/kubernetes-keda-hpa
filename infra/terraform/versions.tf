terraform {
  required_version = ">= 1.9.0"

  required_providers {
    azurerm = {
      source = "hashicorp/azurerm"
      # Escrito y revisado contra el esquema de la 5.14.0 (nov-2026).
      # Ojo si bajas a 4.x: node_provisioning_profile no es obligatorio allí.
      version = "~> 5.14"
    }
  }
}
