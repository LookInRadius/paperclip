# Test-A19G538SeccompProbe.ps1
# G5.38 disposable seccomp proof using Docker Engine API 1.55.
# Default mode is read-only Plan. Execution requires -Execute and the exact
# approval token. Creates one no-network, no-mount, no-port, no-secret probe
# from the already-present Paperclip image; runs node to read Seccomp mode;
# verifies the stored SecurityOpt fingerprint; then removes only its own ID.
# Never touches App, Sidecar, PostgreSQL, networks, or persistent volumes.
# Windows PowerShell 5.1.

[CmdletBinding(SupportsShouldProcess=$false)]
param(
    [string]$ModulePath = (Join-Path $PSScriptRoot 'A19-DockerEngine.ps1'),
    [string]$ProfilePath = (Join-Path $env:TEMP 'a19-g513\seccomp.json'),
    [switch]$Execute,
    [string]$ApprovalToken
)
$ErrorActionPreference='Stop'
$imageId='sha256:dfba56a52eb50c1f849ee3f103aefc976cc52a948647331cb5c61af811c6fc9c'
$profileHashExpected='F0F97530C791C518AB96795145075C969A6FA5F500F8AB259E2005474A169FCF'
$name='paperclip-a19-g538-seccomp-probe'
$approvalExpected='A19-G538-DISPOSABLE-ONLY'
$baseline=@{
    App='3a1bbe03ec63a2f2803a06c62d9a4f88ce7ec0e232ff452b9384e8ebdb20cb16'
    Sidecar='8aa243f5345ddef3e0ce3662391491625039436b2a144be8223638309f4fb0d7'
    Postgres='eff69394bcafa6681afe44c4e97aca1076a59fac48ac760c48e24cb8258b47ff'
}
if (!(Test-Path -LiteralPath $ModulePath)) { throw 'DOCKER_ENGINE_MODULE_NOT_FOUND' }
if (!(Test-Path -LiteralPath $ProfilePath)) { throw 'SECCOMP_PROFILE_NOT_FOUND' }
. $ModulePath

function Get-A19G538Hash([byte[]]$Bytes) {
    $sha=[Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($Bytes))).Replace('-','') }
    finally { $sha.Dispose() }
}
function Get-A19G538Json([object]$Value) { return (ConvertTo-Json -InputObject $Value -Depth 100 -Compress) }
function Assert-A19G538Baseline {
    foreach($entry in $baseline.GetEnumerator()) {
        $response=Invoke-A19DockerApi -Method GET -Path ("/containers/{0}/json" -f $entry.Value) -TimeoutMs 10000
        if ($response.StatusCode -ne 200) { throw ("BASELINE_{0}_INSPECT_HTTP_{1}" -f $entry.Key,$response.StatusCode) }
        $record=ConvertFrom-A19DockerJson -Json $response.Body
        if ($record.Id -ne $entry.Value -or $record.State.Running -ne $true) { throw ("BASELINE_{0}_IDENTITY_OR_STATE_DRIFT" -f $entry.Key) }
    }
}

$profileBytes=[IO.File]::ReadAllBytes($ProfilePath)
if ((Get-A19G538Hash $profileBytes) -ne $profileHashExpected) { throw 'SECCOMP_PROFILE_HASH_MISMATCH' }
$profileObject=ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString($profileBytes)) -ErrorAction Stop
$profileCompact=Get-A19G538Json $profileObject
$securityOpt=@('seccomp=' + $profileCompact,'no-new-privileges=true')
$securityOptJson=Get-A19G538Json $securityOpt
$securityOptHash=Get-A19G538Hash ([Text.Encoding]::UTF8.GetBytes($securityOptJson))

$probeCode="const fs=require('fs');const s=fs.readFileSync('/proc/self/status','utf8');const m=(s.match(/^Seccomp:\s*(\d+)/m)||[])[1]||'missing';console.log('SECCOMP_MODE='+m);process.exit(m==='2'?0:41);"
$config=[ordered]@{
    Image=$imageId
    Entrypoint=@('node')
    Cmd=@('-e',$probeCode)
    WorkingDir='/app'
    User='node'
    Tty=$false
    Labels=@{'com.lookinradius.a19.probe'='g538'}
}
$hostConfig=[ordered]@{
    NetworkMode='none'
    CapDrop=@('ALL')
    SecurityOpt=$securityOpt
    ReadonlyRootfs=$true
    Privileged=$false
    Memory=268435456
    PidsLimit=64
    AutoRemove=$false
}
$body=[ordered]@{ Image=$imageId; HostConfig=$hostConfig }
foreach($k in $config.Keys) { $body[$k]=$config[$k] }
$bodyJson=Get-A19G538Json $body
$bodyHash=Get-A19G538Hash ([Text.Encoding]::UTF8.GetBytes($bodyJson))

Write-Host '=== A19 G5.38 DISPOSABLE SECCOMP PROBE ==='
if ($Execute) { Write-Host 'MODE=EXECUTE_DISPOSABLE_PROBE' } else { Write-Host 'MODE=PLAN_ONLY' }
Write-Host 'IMAGE_ID=PINNED'
Write-Host 'NETWORK=NONE'
Write-Host 'MOUNTS=NONE'
Write-Host 'PUBLISHED_PORTS=NONE'
Write-Host 'SECRETS=NONE'
Write-Host 'CAPABILITIES=DROP_ALL'
Write-Host 'READONLY_ROOTFS=TRUE'
Write-Host 'USER=node'
Write-Host ("SECCOMP_PROFILE_SHA256={0}" -f $profileHashExpected)
Write-Host ("SECURITYOPT_SHA256={0}" -f $securityOptHash)
Write-Host ("CREATE_BODY_SHA256={0}" -f $bodyHash)
Write-Host ("CREATE_BODY_UTF8_BYTES={0}" -f [Text.Encoding]::UTF8.GetByteCount($bodyJson))
Write-Host 'TARGET_RESOURCES=DISPOSABLE_PROBE_ONLY'
Write-Host 'APP_SIDECAR_POSTGRES_NETWORK_VOLUMES=OUT_OF_SCOPE'
if (!$Execute) { Write-Host 'DOCKER_MUTATIONS=NONE'; Write-Host 'RESULT=PASS_A19_G538_PLAN_ONLY'; return }
if ($ApprovalToken -cne $approvalExpected) { throw 'EXPLICIT_G538_APPROVAL_TOKEN_REQUIRED' }

$api=Get-A19DockerApiVersion -TimeoutMs 10000
if ($api -ne '1.55') { throw 'UNREVIEWED_DOCKER_API_VERSION' }
Assert-A19G538Baseline
Write-Host 'APP_SIDECAR_POSTGRES_BASELINE=PASS'
$existing=Invoke-A19DockerApi -Method GET -Path ("/containers/{0}/json" -f $name) -TimeoutMs 10000
if ($existing.StatusCode -eq 200) { throw 'PROBE_NAME_ALREADY_EXISTS; REFUSING_TO_TOUCH_EXISTING_CONTAINER' }
if ($existing.StatusCode -ne 404) { throw ("PROBE_NAME_LOOKUP_HTTP_{0}" -f $existing.StatusCode) }

$createdId=$null
$cleanupPassed=$false
$baselineAfterPassed=$false
try {
    $createResponse=Invoke-A19DockerApi -Method POST -Path ("/containers/create?name={0}" -f $name) -Body $bodyJson -TimeoutMs 15000
    if ($createResponse.StatusCode -ne 201) { throw ("PROBE_CREATE_HTTP_{0}" -f $createResponse.StatusCode) }
    $created=ConvertFrom-A19DockerJson -Json $createResponse.Body
    $createdId=[string]$created.Id
    if ($createdId -notmatch '^[0-9a-f]{64}$') { throw 'PROBE_CREATE_ID_INVALID' }
    Write-Host 'PROBE_CREATE=PASS'
    $startResponse=Invoke-A19DockerApi -Method POST -Path ("/containers/{0}/start" -f $createdId) -TimeoutMs 15000
    if ($startResponse.StatusCode -notin @(204,304)) {
        $startMessage=$null
        try {
            $startError=ConvertFrom-A19DockerJson -Json $startResponse.Body
            if ($startError -and $startError.message) { $startMessage=[string]$startError.message }
        } catch { }
        if ([string]::IsNullOrWhiteSpace($startMessage)) { $startMessage=$startResponse.Body }
        if ($startMessage.Length -gt 1600) { $startMessage=$startMessage.Substring(0,1600) }
        $startMessage=$startMessage -replace '[\r\n\t]+',' '
        Write-Host ("PROBE_START_ERROR={0}" -f $startMessage)
        throw ("PROBE_START_HTTP_{0}" -f $startResponse.StatusCode)
    }
    Write-Host 'PROBE_START=PASS'
    $deadline=[DateTime]::UtcNow.AddSeconds(30)
    do {
        Start-Sleep -Seconds 1
        $inspectResponse=Invoke-A19DockerApi -Method GET -Path ("/containers/{0}/json" -f $createdId) -TimeoutMs 10000
        if ($inspectResponse.StatusCode -ne 200) { throw 'PROBE_INSPECT_FAILED_DURING_POLL' }
        $inspect=ConvertFrom-A19DockerJson -Json $inspectResponse.Body
    } while ($inspect.State.Running -and [DateTime]::UtcNow -lt $deadline)
    if ($inspect.State.Running) { throw 'PROBE_EXECUTION_TIMEOUT' }
    if ($inspectResponse.StatusCode -ne 200) { throw 'PROBE_INSPECT_FAILED' }
    $inspect=ConvertFrom-A19DockerJson -Json $inspectResponse.Body
    if ($inspect.Config.Labels.'com.lookinradius.a19.probe' -ne 'g538') { throw 'PROBE_OWNERSHIP_LABEL_MISMATCH' }
    if ($inspect.Image -ne $imageId) { throw 'PROBE_IMAGE_MISMATCH' }
    if ($inspect.HostConfig.NetworkMode -ne 'none') { throw 'PROBE_NETWORK_NOT_NONE' }
    if (@($inspect.Mounts).Count -ne 0) { throw 'PROBE_HAS_MOUNTS' }
    if ((Get-A19G538Hash ([Text.Encoding]::UTF8.GetBytes((Get-A19G538Json $inspect.HostConfig.SecurityOpt)))) -ne $securityOptHash) { throw 'PROBE_SECURITYOPT_MISMATCH' }
    if (@($inspect.HostConfig.SecurityOpt) -notcontains 'no-new-privileges=true') { throw 'PROBE_NO_NEW_PRIVILEGES_MISMATCH' }
    if ([int]$inspect.State.ExitCode -ne 0) { throw ("SECCOMP_PROBE_PROCESS_FAILED; EXIT={0}" -f $inspect.State.ExitCode) }
    Write-Host 'INSPECT_IMAGE=PASS'
    Write-Host 'INSPECT_SECURITYOPT_EXACT=PASS'
    Write-Host 'INSPECT_NETWORK_NONE=PASS'
    Write-Host 'INSPECT_MOUNTS_NONE=PASS'
    Write-Host 'PROCESS_SECCOMP_MODE_ASSERTION=PASS (EXIT_ZERO_ONLY_IF_MODE_2)'
    Write-Host 'PROCESS_EXIT_CODE=0'
} finally {
    # If create succeeded but the HTTP response was lost/malformed before its
    # ID was parsed, recover only by the unique fixed name and ownership checks.
    $cleanupId=$createdId
    if (!$cleanupId) {
        $byName=Invoke-A19DockerApi -Method GET -Path ("/containers/{0}/json" -f $name) -TimeoutMs 10000
        if ($byName.StatusCode -eq 200) {
            $named=ConvertFrom-A19DockerJson -Json $byName.Body
            if ($named.Config.Labels.'com.lookinradius.a19.probe' -ne 'g538' -or $named.Image -ne $imageId) {
                throw 'NAMED_PROBE_OWNERSHIP_CHECK_FAILED; CONTAINER_LEFT_IN_PLACE'
            }
            $cleanupId=[string]$named.Id
            if ($cleanupId -notmatch '^[0-9a-f]{64}$') { throw 'NAMED_PROBE_ID_INVALID; CONTAINER_LEFT_IN_PLACE' }
        } elseif ($byName.StatusCode -eq 404) {
            $cleanupPassed=$true
        } else {
            throw ("PROBE_NAME_RECOVERY_HTTP_{0}; MANUAL_INSPECTION_REQUIRED" -f $byName.StatusCode)
        }
    }
    if ($cleanupId) {
        $deleteInspect=Invoke-A19DockerApi -Method GET -Path ("/containers/{0}/json" -f $cleanupId) -TimeoutMs 10000
        if ($deleteInspect.StatusCode -eq 200) {
            $owned=ConvertFrom-A19DockerJson -Json $deleteInspect.Body
            if ($owned.Config.Labels.'com.lookinradius.a19.probe' -ne 'g538' -or $owned.Image -ne $imageId -or $owned.Id -ne $cleanupId) { throw 'CLEANUP_OWNERSHIP_CHECK_FAILED; CONTAINER_LEFT_IN_PLACE' }
            $delete=Invoke-A19DockerApi -Method DELETE -Path ("/containers/{0}?force=true&v=false" -f $cleanupId) -TimeoutMs 15000
            if ($delete.StatusCode -notin @(204,404)) { throw ("PROBE_CLEANUP_HTTP_{0}; ID={1}" -f $delete.StatusCode,$cleanupId) }
            $cleanupPassed=$true
        } elseif ($deleteInspect.StatusCode -eq 404) { $cleanupPassed=$true }
        else { throw ("PROBE_CLEANUP_INSPECT_HTTP_{0}; ID={1}" -f $deleteInspect.StatusCode,$cleanupId) }
    }
    if ($cleanupPassed) { Write-Host 'PROBE_CLEANUP=PASS' }
    Assert-A19G538Baseline
    $baselineAfterPassed=$true
    Write-Host 'APP_SIDECAR_POSTGRES_UNCHANGED=LIVE_PREFLIGHTED_AND_RECHECKED'
}
if (!$cleanupPassed) { throw 'PROBE_CLEANUP_NOT_CONFIRMED' }
if (!$baselineAfterPassed) { throw 'BASELINE_POSTCHECK_NOT_CONFIRMED' }
Write-Host 'PERSISTENT_VOLUMES_UNCHANGED=BY_SCOPE'
Write-Host 'RESULT=PASS_A19_G538_SECCOMP_PROBE'
