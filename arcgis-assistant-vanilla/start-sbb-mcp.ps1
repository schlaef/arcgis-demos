<#
.SYNOPSIS
  Starts the swiss-transport-mcp server used by the "SBB Fahrplan" agent in ai-assistant.html.

.DESCRIPTION
  Reads settings from .env next to this script (copy .env.example to .env and add your
  opentransportdata.swiss API key), then runs the server with uvx over Streamable HTTP
  at http://<MCP_HOST>:<MCP_PORT>/mcp. Stop it with Ctrl+C.
#>
[CmdletBinding()]
param(
  [string]$EnvFile = (Join-Path $PSScriptRoot ".env")
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $EnvFile)) {
  $example = Join-Path $PSScriptRoot ".env.example"
  Copy-Item $example $EnvFile
  Write-Warning "Created $EnvFile from .env.example. Add your TRANSPORT_API_KEY there and run this script again."
  exit 1
}

foreach ($line in Get-Content $EnvFile) {
  $line = $line.Trim()
  if (-not $line -or $line.StartsWith("#")) { continue }
  $name, $value = $line -split "=", 2
  if ($null -eq $value) { continue }
  $value = $value.Trim().Trim('"').Trim("'")
  if ($value) {
    Set-Item -Path "Env:$($name.Trim())" -Value $value
  }
}

if (-not $env:TRANSPORT_API_KEY) {
  Write-Error "TRANSPORT_API_KEY is empty in $EnvFile. Get a free key at https://api-manager.opentransportdata.swiss/ (subscribe to OJP 2.0)."
}

if (-not (Get-Command uvx -ErrorAction SilentlyContinue)) {
  Write-Error "uvx not found. Install uv first: winget install --id=astral-sh.uv -e"
}

$env:MCP_TRANSPORT = "streamable-http"
if (-not $env:MCP_HOST) { $env:MCP_HOST = "127.0.0.1" }
if (-not $env:MCP_PORT) { $env:MCP_PORT = "8000" }
if (-not $env:MCP_CORS_ORIGINS) { $env:MCP_CORS_ORIGINS = "http://127.0.0.1:5500,http://localhost:5500" }

Write-Host "Starting swiss-transport-mcp on http://$($env:MCP_HOST):$($env:MCP_PORT)/mcp (CORS: $env:MCP_CORS_ORIGINS)"
uvx swiss-transport-mcp
