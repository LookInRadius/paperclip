# Test-A19DockerEngineTransport.ps1
# G5.35 read-only transport smoke test. Only GET /_ping and GET /version.
# Does not list containers, inspect resources, or mutate Docker.
# Windows PowerShell 5.1.

[CmdletBinding()]
param(
    [string]$ModulePath = (Join-Path $PSScriptRoot 'A19-DockerEngine.ps1')
)
$ErrorActionPreference = 'Stop'
if (!(Test-Path -LiteralPath $ModulePath)) { throw 'DOCKER_ENGINE_MODULE_NOT_FOUND' }
. $ModulePath

Write-Host '=== A19 DOCKER ENGINE TRANSPORT SMOKE TEST ==='
$apiVersion = Get-A19DockerApiVersion -TimeoutMs 10000
Write-Host 'PING=PASS'
Write-Host ("API_VERSION_HEADER={0}" -f $apiVersion)

$versionResponse = Invoke-A19DockerApi -Method GET -Path '/version' -TimeoutMs 10000
if ($versionResponse.StatusCode -ne 200) { throw ("DOCKER_VERSION_HTTP_{0}" -f $versionResponse.StatusCode) }
$version = ConvertFrom-A19DockerJson -Json $versionResponse.Body
if ([string]::IsNullOrWhiteSpace([string]$version.ApiVersion)) { throw 'DOCKER_VERSION_PAYLOAD_INVALID' }
if ([string]$version.ApiVersion -ne $apiVersion) { throw 'DOCKER_API_VERSION_HEADER_MISMATCH' }

Write-Host 'VERSION_ENDPOINT=PASS'
Write-Host ("ENGINE_API_VERSION={0}" -f $version.ApiVersion)
Write-Host ("ENGINE_VERSION={0}" -f $version.Version)
Write-Host ("OS_TYPE={0}" -f $version.Os)
Write-Host 'CONTAINER_DATA_READ=NO'
Write-Host 'DOCKER_MUTATIONS=NONE'
Write-Host 'RESULT=PASS_A19_G535_TRANSPORT_SMOKE'
