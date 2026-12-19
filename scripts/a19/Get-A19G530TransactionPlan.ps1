# Get-A19G530TransactionPlan.ps1
# G5.30 READ-ONLY transaction-plan generator.
# Reads the DPAPI-protected inspect bundle created by Get-A19G527ChangeReadiness.ps1.
# Does NOT stop/remove/create/start containers, networks, or volumes.
# Does NOT print environment-variable values or secrets.
# Windows PowerShell 5.1; run as the same Windows user on the same machine.

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$ProtectedDirectory
)

$ErrorActionPreference = 'Stop'
$secretPath = Join-Path $ProtectedDirectory 'docker-inspect.dpapi.txt'
if (!(Test-Path -LiteralPath $secretPath)) { throw 'DPAPI_BUNDLE_NOT_FOUND' }

$encrypted = Get-Content -LiteralPath $secretPath -Raw
$secure = ConvertTo-SecureString -String $encrypted
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
}

# IMPORTANT: assign ConvertFrom-Json directly. In Windows PowerShell 5.1,
# piping the JSON text through ConvertFrom-Json and then wrapping in @()
# can collapse a top-level JSON array into one pipeline object.
$parsed = ConvertFrom-Json -InputObject $plain
if ($parsed -is [array]) {
    $records = $parsed
} else {
    $records = @($parsed)
}
if ($records.Count -ne 3) {
    $rootType = if ($null -eq $parsed) { 'NULL' } else { $parsed.GetType().FullName }
    $rootProperties = @()
    if ($null -ne $parsed -and $parsed -isnot [array]) {
        $rootProperties = @($parsed.PSObject.Properties | ForEach-Object { $_.Name })
    }
    throw ("EXPECTED_THREE_RECORDS_GOT_{0}; ROOT_TYPE={1}; PROPERTIES={2}" -f $records.Count, $rootType, ($rootProperties -join ','))
}
# Validate parser behavior independently using the same PS 5.1 JSON APIs.
$parserProbeInput = @(
    [pscustomobject]@{ Name = '/probe-one'; Id = 'one' },
    [pscustomobject]@{ Name = '/probe-two'; Id = 'two' },
    [pscustomobject]@{ Name = '/probe-three'; Id = 'three' }
)
$parserProbeJson = ConvertTo-Json -InputObject $parserProbeInput -Depth 5
$parserProbeResult = ConvertFrom-Json -InputObject $parserProbeJson
if ($parserProbeResult -isnot [array] -or $parserProbeResult.Count -ne 3) {
    throw 'POWERSHELL_JSON_ARRAY_SELFTEST_FAILED'
}

$app = @($records | Where-Object { $_.Name -eq '/paperclip-a19-test-app' })[0]
$side = @($records | Where-Object { $_.Name -eq '/paperclip-a19-test-responses' })[0]
$pg = @($records | Where-Object { $_.Name -eq '/paperclip-a19-test-pg' })[0]
if (!$app -or !$side -or !$pg) { throw 'EXPECTED_CONTAINER_SET_NOT_FOUND' }

$expectedAppId = '3a1bbe03ec63a2f2803a06c62d9a4f88ce7ec0e232ff452b9384e8ebdb20cb16'
$expectedSideId = '8aa243f5345ddef3e0ce3662391491625039436b2a144be8223638309f4fb0d7'
$expectedPgId = 'eff69394bcafa6681afe44c4e97aca1076a59fac48ac760c48e24cb8258b47ff'
$expectedProfileHash = 'F0F97530C791C518AB96795145075C969A6FA5F500F8AB259E2005474A169FCF'
$expectedSidecarHash = 'ECEC31CBB1A2E9D02F97CDC056545832189E599BB92A1FD3726D064AFA059074'

$profilePath = Join-Path $env:TEMP 'a19-g513\seccomp.json'
$sidecarPath = Join-Path $env:USERPROFILE 'Downloads\a19-g523\a19-responses.mjs'
$appHomeMountCount = @($app.Mounts | Where-Object { $_.Name -eq 'paperclip-a19-test-home' -and $_.Destination -eq '/paperclip' -and $_.RW }).Count
$pgDataMountCount = @($pg.Mounts | Where-Object { $_.Name -eq 'paperclip-a19-test-pgdata' -and $_.Destination -eq '/var/lib/postgresql/data' -and $_.RW }).Count

$checks = [ordered]@{
    AppId = ($app.Id -eq $expectedAppId)
    SidecarId = ($side.Id -eq $expectedSideId)
    PostgresId = ($pg.Id -eq $expectedPgId)
    AppRunning = ($app.State.Status -eq 'running')
    SidecarRunning = ($side.State.Status -eq 'running')
    PostgresRunning = ($pg.State.Status -eq 'running')
    AppImage = ($app.Config.Image -eq 'paperclip:a19-test-b46478882-wiki')
    AppNetwork = ($app.HostConfig.NetworkMode -eq 'paperclip-a19-test-net')
    AppPort = ($app.HostConfig.PortBindings.'3100/tcp'[0].HostIp -eq '127.0.0.1' -and $app.HostConfig.PortBindings.'3100/tcp'[0].HostPort -eq '13100')
    AppHomeVolume = ($appHomeMountCount -eq 1)
    PgVolume = ($pgDataMountCount -eq 1)
    SidecarCapDropAll = (@($side.HostConfig.CapDrop) -contains 'ALL')
    SidecarNoNewPrivileges = (@($side.HostConfig.SecurityOpt) -contains 'no-new-privileges')
    SidecarNetworkNamespace = ($side.HostConfig.NetworkMode -eq "container:$expectedAppId")
    ProfileExists = (Test-Path -LiteralPath $profilePath)
    SidecarSourceExists = (Test-Path -LiteralPath $sidecarPath)
}

if ($checks.ProfileExists) {
    $checks['ProfileHash'] = ((Get-FileHash -LiteralPath $profilePath -Algorithm SHA256).Hash -eq $expectedProfileHash)
}
if ($checks.SidecarSourceExists) {
    $checks['SidecarSourceHash'] = ((Get-FileHash -LiteralPath $sidecarPath -Algorithm SHA256).Hash -eq $expectedSidecarHash)
}

Write-Host '=== A19 G5.30 TRANSACTION PLAN PREFLIGHT ==='
foreach ($key in $checks.Keys) {
    $value = [bool]$checks[$key]
    Write-Host ("{0}={1}" -f $key, $(if ($value) { 'PASS' } else { 'FAIL' }))
}
$failed = @($checks.Keys | Where-Object { !$checks[$_] })
if ($failed.Count -gt 0) {
    Write-Host ("FAILED_CHECKS=" + ($failed -join ','))
    Write-Host 'RESULT=BLOCKED_A19_G530_PREFLIGHT'
    throw 'TRANSACTION_PREFLIGHT_FAILED'
}

Write-Host ''
Write-Host '=== PROPOSED TRANSACTION (NOT EXECUTED) ==='
Write-Host '1. Verify current app, sidecar, PostgreSQL identities again immediately before change.'
Write-Host '2. Stop Sidecar only; preserve its container metadata and verified source.'
Write-Host '3. Stop App; retain old App container under a rollback name; do not remove it.'
Write-Host '4. Create replacement App on the existing internal network with exact image, env, labels, port, mount, IPC/Cgroup settings and G5.21 seccomp profile.'
Write-Host '5. Start replacement App and require healthy HTTP /api/health (or verified health endpoint) before proceeding.'
Write-Host '6. Recreate Sidecar from verified source with user=node, CapDrop=ALL, no-new-privileges, and network=container:<new-app-id>.'
Write-Host '7. Verify Sidecar /v1/models and bounded fixture response; verify PostgreSQL and Paperclip health.'
Write-Host '8. On any failure, stop/remove only the failed replacement containers, restore old App name/start state, and recreate Sidecar against old App ID.'
Write-Host '9. Never remove/recreate PostgreSQL, Docker network, paperclip-a19-test-home, or paperclip-a19-test-pgdata.'
Write-Host ''
Write-Host 'SECRETS_PRINTED=NO'
Write-Host 'DOCKER_MUTATIONS=NONE'
Write-Host 'RESULT=PASS_A19_G530_PLAN_PREFLIGHT'
