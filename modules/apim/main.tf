resource "azurerm_api_management" "this" {
  name                          = var.name
  resource_group_name           = var.resource_group_name
  location                      = var.location
  publisher_name                = var.publisher_name
  publisher_email               = var.publisher_email
  sku_name                      = "${var.sku}_${var.capacity}"
  public_network_access_enabled = var.public_network_access
  min_api_version               = "2021-08-01"
  tags                          = var.tags

  identity {
    type = "SystemAssigned"
  }

  protocols {
    http2_enabled = true
  }

  security {
    backend_ssl30_enabled  = false
    backend_tls10_enabled  = false
    backend_tls11_enabled  = false
    frontend_ssl30_enabled = false
    frontend_tls10_enabled = false
    frontend_tls11_enabled = false
  }

  timeouts {
    create = "3h"
    update = "3h"
  }

  lifecycle {
    prevent_destroy = true

    # Azure Policy copies the resource group's ServiceCode tag onto its resources.
    ignore_changes = [tags["ServiceCode"]]
  }
}

resource "azurerm_role_assignment" "telemetry" {
  scope              = var.application_insights_id
  role_definition_id = var.telemetry_role_definition_id
  principal_id       = azurerm_api_management.this.identity[0].principal_id
  principal_type     = "ServicePrincipal"
}

resource "azurerm_api_management_logger" "this" {
  name                = var.names.logger
  api_management_name = azurerm_api_management.this.name
  resource_group_name = var.resource_group_name
  resource_id         = var.application_insights_id

  application_insights {
    connection_string  = var.application_insights_connection_string
    identity_client_id = "SystemAssigned"
  }

  depends_on = [azurerm_role_assignment.telemetry]
}

# azapi because azurerm_api_management_diagnostic does not expose `metrics`,
# which llm-emit-token-metric needs. Bodies are never logged: prompts and
# completions are captured only after a DPIA (design G #audit-capture).
resource "azapi_resource" "diagnostic" {
  type      = "Microsoft.ApiManagement/service/diagnostics@2024-05-01"
  name      = "applicationinsights"
  parent_id = azurerm_api_management.this.id

  body = {
    properties = {
      loggerId                = azurerm_api_management_logger.this.id
      alwaysLog               = "allErrors"
      httpCorrelationProtocol = "W3C"
      verbosity               = "information"
      logClientIp             = false
      metrics                 = true
      operationNameFormat     = "Name"
      sampling = {
        samplingType = "fixed"
        percentage   = var.sampling_percentage
      }
      frontend = {
        request  = { body = { bytes = 0 }, headers = [] }
        response = { body = { bytes = 0 }, headers = [] }
      }
      backend = {
        request  = { body = { bytes = 0 }, headers = [] }
        response = { body = { bytes = 0 }, headers = [] }
      }
    }
  }
}

# Token usage per request reaches ApiManagementGatewayLlmLog, the table the billing record
# and the Portal's usage pages read, only when this diagnostic turns LLM logging on. It also
# captures each prompt and completion (up to 32 KB each, as chosen for this PR); those hold
# personal data, so the DPIA and the table's access conditions (design G #audit-capture)
# must be in place before a real environment applies this.
# azapi_update_resource because Azure's own `azuremonitor` diagnostic already exists.
resource "azapi_update_resource" "llm_logging" {
  type      = "Microsoft.ApiManagement/service/diagnostics@2024-06-01-preview"
  name      = "azuremonitor"
  parent_id = azurerm_api_management.this.id

  body = {
    properties = {
      loggerId = "${azurerm_api_management.this.id}/loggers/azuremonitor"
      largeLanguageModel = {
        logs      = "enabled"
        requests  = { maxSizeInBytes = 32768 }
        responses = { maxSizeInBytes = 32768 }
      }
    }
  }
}

resource "azurerm_api_management_named_value" "tenant_id" {
  name                = var.names.tenant_id
  display_name        = var.names.tenant_id
  api_management_name = azurerm_api_management.this.name
  resource_group_name = var.resource_group_name
  value               = var.tenant_id
}

resource "azurerm_api_management_named_value" "api_audience" {
  name                = var.names.api_audience
  display_name        = var.names.api_audience
  api_management_name = azurerm_api_management.this.name
  resource_group_name = var.resource_group_name
  value               = coalesce(var.api_audience_client_id, "none")
}

# The emergency deny list is written by the Portal API for a Platform Admin;
# Terraform creates it empty and never changes its value.
resource "azurerm_api_management_named_value" "deny_list" {
  name                = var.names.deny_list
  display_name        = var.names.deny_list
  api_management_name = azurerm_api_management.this.name
  resource_group_name = var.resource_group_name
  value               = "none"

  lifecycle {
    ignore_changes = [value]
  }
}

resource "azurerm_api_management_policy_fragment" "authorise" {
  name              = var.names.fragments.authorise
  api_management_id = azurerm_api_management.this.id
  format            = "rawxml"
  description       = "Generic OAuth checks for every token API, G3 to G6: header guards, validate-jwt, token claims and the deny list. Holds no team data (design E)."
  value = templatefile("${path.module}/policies/aip-authorise.xml", {
    tenant_id_named_value    = var.names.tenant_id
    api_audience_named_value = var.names.api_audience
    deny_list_named_value    = var.names.deny_list
    delegated_paths          = join(",", var.delegated_paths)
  })

  depends_on = [
    azurerm_api_management_named_value.tenant_id,
    azurerm_api_management_named_value.api_audience,
    azurerm_api_management_named_value.deny_list,
  ]

  # The name is ForceNew in azurerm, so a rename replaces the fragment and the apply workflow
  # refuses any destroy (INF-6). The generic checks update this fragment in place, then the
  # global policy (which reads this resource's name) is updated with the gate.
}

# The fragments the global policy and every team API include; each file is
# plain XML with no template values.
locals {
  shared_fragments = {
    key_guard     = { name = var.names.fragments.key_guard, file = "aip-key-guard.xml", description = "Key tier guard: refuses a subscription past its end date (design C)." }
    team_grant    = { name = var.names.fragments.team_grant, file = "aip-team-grant.xml", description = "Team layer T1 and T2: the caller is on the team's client list and its access window is open. A team policy only narrows access (design E)." }
    whoami        = { name = var.names.fragments.whoami, file = "aip-whoami.xml", description = "GET /whoami for every team API." }
    request_model = { name = var.names.fragments.request_model, file = "aip-request-model.xml", description = "Refuses an unauthenticated call, then reads the requested catalogue slug." }
    backend_foundry = {
      name        = var.names.fragments.backend.foundry
      file        = "aip-backend-foundry.xml"
      description = "Last steps for a model on Microsoft Foundry: strip caller credentials, authenticate as the gateway, map the slug to the deployment."
    }
  }
}

resource "azurerm_api_management_policy_fragment" "shared" {
  for_each = local.shared_fragments

  name              = each.value.name
  api_management_id = azurerm_api_management.this.id
  format            = "rawxml"
  description       = each.value.description
  value             = file("${path.module}/policies/${each.value.file}")
}

# The global layer: every API is authenticated here, generically, with the tier
# taken from its path (design E #enforcement). The global policy is replaced only
# after the fragments it includes exist.
resource "azurerm_api_management_policy" "global" {
  api_management_id = azurerm_api_management.this.id
  xml_content = templatefile("${path.module}/policies/global.xml", {
    authorise_fragment = azurerm_api_management_policy_fragment.authorise.name
    key_guard_fragment = azurerm_api_management_policy_fragment.shared["key_guard"].name
    key_tier_paths     = join(",", var.key_tier_paths)
  })
}
