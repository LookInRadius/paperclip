# Invoke-A19G536Plan.ps1
# G5.36 read-only Plan stage for the consolidated A19 transaction.
# Performs Docker Engine GET /containers/{id}/json only. Never sends POST/PUT/DELETE.
# Decrypts the approved DPAPI inspect snapshot in memory; emits no secrets.
# Windows PowerShell 5.1.

[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$ProtectedDirectory,
    [string]$ModulePath = (Join-Path $PSScriptRoot 'A19-DockerEngine.ps1'),
    [string]$ProfilePath = (Join-Path $env:TEMP 'a19-g513\seccomp.json'),
    [string]$SidecarSourcePath = (Join-Path $env:USERPROFILE 'Downloads\a19-g523\a19-responses.mjs')
)
$ErrorActionPreference = 'Stop'
if (!(Test-Path -LiteralPath $ModulePath)) { throw 'DOCKER_ENGINE_MODULE_NOT_FOUND' }
. $ModulePath

$expected = @{
    AppId = '3a1bbe03ec63a2f2803a06c62d9a4f88ce7ec0e232ff452b9384e8ebdb20cb16'
    SidecarId = '8aa243f5345ddef3e0ce3662391491625039436b2a144be8223638309f4fb0d7'
    PgId = 'eff69394bcafa6681afe44c4e97aca1076a59fac48ac760c48e24cb8258b47ff'
    ImageId = 'sha256:dfba56a52eb50c1f849ee3f103aefc976cc52a948647331cb5c61af811c6fc9c'
    ProfileHash = 'F0F97530C791C518AB96795145075C969A6FA5F500F8AB259E2005474A169FCF'
    SidecarHash = 'ECEC31CBB1A2E9D02F97CDC056545832189E599BB92A1FD3726D064AFA059074'
}

function Get-A19Sha256([byte[]]$Bytes) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($Bytes))).Replace('-','') }
    finally { $sha.Dispose() }
}
function Get-A19CanonicalHash([object]$Value) {
    $json = ConvertTo-Json -InputObject $Value -Depth 100 -Compress
    return (Get-A19Sha256 -Bytes ([Text.Encoding]::UTF8.GetBytes($json)))
}
function Get-A19Snapshot {
    param([string]$Directory)
    $p = Join-Path $Directory 'docker-inspect.dpapi.txt'
    if (!(Test-Path -LiteralPath $p)) { throw 'DPAPI_BUNDLE_NOT_FOUND' }
    $enc = Get-Content -LiteralPath $p -Raw
    $secure = ConvertTo-SecureString -String $enc
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { $json = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
    $parsed = ConvertFrom-Json -InputObject $json
    if ($parsed -is [array]) { return ,$parsed }
    return ,@($parsed)
}

Write-Host '=== A19 G5.36 TRANSACTION PLAN ==='
$snapshot = Get-A19Snapshot -Directory $ProtectedDirectory
if ($snapshot.Count -ne 3) { throw "EXPECTED_THREE_SNAPSHOT_RECORDS_GOT_$($snapshot.Count)" }
$snapApp = @($snapshot | Where-Object { $_.Id -eq $expected.AppId })[0]
$snapSide = @($snapshot | Where-Object { $_.Id -eq $expected.SidecarId })[0]
$snapPg = @($snapshot | Where-Object { $_.Id -eq $expected.PgId })[0]
if (!$snapApp -or !$snapSide -or !$snapPg) { throw 'APPROVED_SNAPSHOT_CONTAINER_SET_MISMATCH' }

$apiVersion = Get-A19DockerApiVersion -TimeoutMs 10000
Write-Host ("DOCKER_ENGINE_API={0}" -f $apiVersion)
$live = @{}
foreach ($item in @(@{Key='App';Id=$expected.AppId},@{Key='Sidecar';Id=$expected.SidecarId},@{Key='Postgres';Id=$expected.PgId})) {
    $response = Invoke-A19DockerApi -Method GET -Path ("/containers/{0}/json" -f $item.Id) -TimeoutMs 10000
    if ($response.StatusCode -ne 200) { throw ("LIVE_INSPECT_{0}_HTTP_{1}" -f $item.Key,$response.StatusCode) }
    $live[$item.Key] = ConvertFrom-A19DockerJson -Json $response.Body
}
$liveApp = $live.App; $liveSide = $live.Sidecar; $livePg = $live.Postgres

$checks = [ordered]@{
    SnapshotAppIdentity = ($snapApp.Id -eq $expected.AppId)
    SnapshotSidecarIdentity = ($snapSide.Id -eq $expected.SidecarId)
    SnapshotPostgresIdentity = ($snapPg.Id -eq $expected.PgId)
    LiveAppIdentity = ($liveApp.Id -eq $expected.AppId)
    LiveSidecarIdentity = ($liveSide.Id -eq $expected.SidecarId)
    LivePostgresIdentity = ($livePg.Id -eq $expected.PgId)
    LiveAppRunning = ($liveApp.State.Running -eq $true)
    LiveSidecarRunning = ($liveSide.State.Running -eq $true)
    LivePostgresRunning = ($livePg.State.Running -eq $true)
    AppImageUnchanged = ($liveApp.Image -eq $expected.ImageId -and $snapApp.Image -eq $expected.ImageId)
    AppEntrypointUnchanged = ((Get-A19CanonicalHash $liveApp.Config.Entrypoint) -eq (Get-A19CanonicalHash $snapApp.Config.Entrypoint))
    AppCommandUnchanged = ((Get-A19CanonicalHash $liveApp.Config.Cmd) -eq (Get-A19CanonicalHash $snapApp.Config.Cmd))
    AppEnvironmentUnchanged = ((Get-A19CanonicalHash $liveApp.Config.Env) -eq (Get-A19CanonicalHash $snapApp.Config.Env))
    AppHostConfigUnchanged = ((Get-A19CanonicalHash $liveApp.HostConfig) -eq (Get-A19CanonicalHash $snapApp.HostConfig))
    AppMountsUnchanged = ((Get-A19CanonicalHash $liveApp.Mounts) -eq (Get-A19CanonicalHash $snapApp.Mounts))
    AppNetworkUnchanged = ($liveApp.HostConfig.NetworkMode -eq $snapApp.HostConfig.NetworkMode -and $liveApp.HostConfig.NetworkMode -eq 'paperclip-a19-test-net')
    AppPublishedPortUnchanged = ((Get-A19CanonicalHash $liveApp.HostConfig.PortBindings) -eq (Get-A19CanonicalHash $snapApp.HostConfig.PortBindings))
    AppPrivateIpc = ($liveApp.HostConfig.IpcMode -eq 'private')
    AppPrivateCgroup = ($liveApp.HostConfig.CgroupnsMode -eq 'private')
    SidecarEnvironmentUnchanged = ((Get-A19CanonicalHash $liveSide.Config.Env) -eq (Get-A19CanonicalHash $snapSide.Config.Env))
    SidecarEntrypointUnchanged = ((Get-A19CanonicalHash $liveSide.Config.Entrypoint) -eq (Get-A19CanonicalHash $snapSide.Config.Entrypoint))
    SidecarCommandUnchanged = ((Get-A19CanonicalHash $liveSide.Config.Cmd) -eq (Get-A19CanonicalHash $snapSide.Config.Cmd))
    SidecarRunsAsNode = ($liveSide.Config.User -eq 'node')
    SidecarDropsAllCapabilities = (@($liveSide.HostConfig.CapDrop) -contains 'ALL')
    SidecarNoNewPrivileges = (@($liveSide.HostConfig.SecurityOpt) -contains 'no-new-privileges')
    SidecarSharesAppNetworkNamespace = ($liveSide.HostConfig.NetworkMode -eq "container:$($liveApp.Id)")
    SidecarSourceHash = ((Test-Path -LiteralPath $SidecarSourcePath) -and ((Get-FileHash -LiteralPath $SidecarSourcePath -Algorithm SHA256).Hash -eq $expected.SidecarHash))
    SeccompProfileHash = ((Test-Path -LiteralPath $ProfilePath) -and ((Get-FileHash -LiteralPath $ProfilePath -Algorithm SHA256).Hash -eq $expected.ProfileHash))
}

$profileText = $null
$seccompOption = $null
$profileInlineHash = $null
if ($checks.SeccompProfileHash) {
    $profileText = Get-Content -LiteralPath $ProfilePath -Raw
    try {
        $null = ConvertFrom-Json -InputObject $profileText -ErrorAction Stop
        $checks['SeccompProfileJsonValid'] = $true
        $seccompOption = 'seccomp=' + $profileText
        $profileInlineHash = Get-A19Sha256 -Bytes ([Text.Encoding]::UTF8.GetBytes($seccompOption))
        $checks['SeccompInlineOptionPrepared'] = $seccompOption.StartsWith('seccomp={')
    } catch {
        $checks['SeccompProfileJsonValid'] = $false
        $checks['SeccompInlineOptionPrepared'] = $false
    }
} else {
    $checks['SeccompProfileJsonValid'] = $false
    $checks['SeccompInlineOptionPrepared'] = $false
}

foreach ($key in $checks.Keys) {
    Write-Host ("{0}={1}" -f $key,$(if ([bool]$checks[$key]) {'PASS'} else {'FAIL'}))
}
Write-Host ("APP_ENVIRONMENT_COUNT={0}" -f @($liveApp.Config.Env).Count)
Write-Host ("APP_LABEL_COUNT={0}" -f @($liveApp.Config.Labels.PSObject.Properties).Count)
Write-Host ("APP_ENTRYPOINT_SHA256={0}" -f (Get-A19CanonicalHash $liveApp.Config.Entrypoint))
Write-Host ("APP_CMD_SHA256={0}" -f (Get-A19CanonicalHash $liveApp.Config.Cmd))
Write-Host ("APP_HOSTCONFIG_SHA256={0}" -f (Get-A19CanonicalHash $liveApp.HostConfig))
Write-Host ("APP_MOUNTS_SHA256={0}" -f (Get-A19CanonicalHash $liveApp.Mounts))
Write-Host 'SECRET_VALUES_PRINTED=NO'
Write-Host 'DOCKER_METHODS_USED=GET_ONLY'
Write-Host 'DOCKER_MUTATIONS=NONE'

$failed = @($checks.Keys | Where-Object { !$checks[$_] })
if ($failed.Count -gt 0) {
    Write-Host ("FAILED_CHECKS={0}" -f ($failed -join ','))
    Write-Host 'RESULT=BLOCKED_A19_G536_LIVE_DRIFT'
    throw 'G536_LIVE_PREFLIGHT_FAILED'
}

# Docker CLI reads a custom profile on the client and sends its JSON contents in
# HostConfig.SecurityOpt as "seccomp=<profile-json>". Prepare the same value in
# memory for the Engine API; do not send it in Plan mode.
if ($checks.SeccompInlineOptionPrepared) {
    Write-Host 'SECCOMP_PROFILE_DELIVERY=INLINE_JSON_PREPARED'
    Write-Host 'SECCOMP_OPTION_TARGET=HostConfig.SecurityOpt'
    Write-Host ("SECCOMP_OPTION_UTF8_BYTES={0}" -f [Text.Encoding]::UTF8.GetByteCount($seccompOption))
    Write-Host ("SECCOMP_OPTION_SHA256={0}" -f $profileInlineHash)
} else {
    Write-Host 'SECCOMP_PROFILE_DELIVERY=BLOCKED_PROFILE_INVALID'
}
Write-Host 'CREATE_PAYLOADS=NOT_SUBMITTED'
Write-Host 'EXECUTE_MODE=NOT_IMPLEMENTED'
Write-Host 'DOCKER_MUTATIONS=NONE'
if ($checks.SeccompInlineOptionPrepared) {
    Write-Host 'RESULT=PASS_A19_G536_INLINE_SECCOMP_PLAN'
} else {
    Write-Host 'RESULT=BLOCKED_A19_G536_SECCOMP_PROFILE'
}
