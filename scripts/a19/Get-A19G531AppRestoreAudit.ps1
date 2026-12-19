# Get-A19G531AppRestoreAudit.ps1
# G5.31 READ-ONLY audit of the complete App restore configuration in the DPAPI bundle.
# Does not print environment values, labels, secrets, or connection strings.
# Does not call Docker and does not mutate any resource.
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
try { $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }

$parsed = ConvertFrom-Json -InputObject $plain
if ($parsed -is [array]) { $records = $parsed } else { $records = @($parsed) }
if ($records.Count -ne 3) { throw "EXPECTED_THREE_RECORDS_GOT_$($records.Count)" }

$app = @($records | Where-Object { $_.Name -eq '/paperclip-a19-test-app' })[0]
if (!$app) { throw 'APP_RECORD_NOT_FOUND' }

function Get-CanonicalHash([object]$Value) {
    $json = ConvertTo-Json -InputObject $Value -Depth 100 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $hash = $sha.ComputeHash($bytes)
        return ([BitConverter]::ToString($hash)).Replace('-', '')
    } finally { $sha.Dispose() }
}

$envEntries = @($app.Config.Env)
$labelEntries = $app.Config.Labels
$networkNames = @()
if ($app.NetworkSettings -and $app.NetworkSettings.Networks) {
    $networkNames = @($app.NetworkSettings.Networks.PSObject.Properties.Name)
}
$mounts = @($app.Mounts)
$portBindings = $app.HostConfig.PortBindings
$checks = [ordered]@{
    AppIdentity = ($app.Id -eq '3a1bbe03ec63a2f2803a06c62d9a4f88ce7ec0e232ff452b9384e8ebdb20cb16')
    ImageIdentity = ($app.Image -eq 'sha256:dfba56a52eb50c1f849ee3f103aefc976cc52a948647331cb5c61af811c6fc9c')
    Entrypoint = ((@($app.Config.Entrypoint) -join ' ') -eq '/usr/bin/tini -s -- docker-entrypoint.sh')
    Command = ((@($app.Config.Cmd) -join ' ') -eq 'node server/dist-runtime/index.mjs')
    WorkingDirectory = ($app.Config.WorkingDir -eq '/app')
    AppHomeVolume = (@($mounts | Where-Object { $_.Name -eq 'paperclip-a19-test-home' -and $_.Destination -eq '/paperclip' -and $_.RW }).Count -eq 1)
    NetworkMode = ($app.HostConfig.NetworkMode -eq 'paperclip-a19-test-net')
    PublishedPort = ($portBindings.'3100/tcp'[0].HostIp -eq '127.0.0.1' -and $portBindings.'3100/tcp'[0].HostPort -eq '13100')
    PrivateIpc = ($app.HostConfig.IpcMode -eq 'private')
    PrivateCgroup = ($app.HostConfig.CgroupnsMode -eq 'private')
    ShmSize = ($app.HostConfig.ShmSize -eq 67108864)
    NonPrivileged = ($app.HostConfig.Privileged -eq $false)
    EnvironmentPresent = ($envEntries.Count -ge 20)
    LabelsCaptured = ($null -ne $labelEntries)
    NetworkAttachmentCaptured = ($networkNames -contains 'paperclip-a19-test-net')
    MountMetadataCaptured = ($mounts.Count -ge 1)
    LogConfigCaptured = ($null -ne $app.HostConfig.LogConfig)
    RestartPolicyCaptured = ($null -ne $app.HostConfig.RestartPolicy)
}
Write-Host '=== A19 G5.31 APP RESTORE AUDIT ==='
foreach ($key in $checks.Keys) {
    Write-Host ("{0}={1}" -f $key, $(if ([bool]$checks[$key]) { 'PASS' } else { 'FAIL' }))
}
Write-Host ''
Write-Host '=== NON-SECRET CONFIGURATION INVENTORY ==='
Write-Host ("ENVIRONMENT_VARIABLE_COUNT={0}" -f $envEntries.Count)
Write-Host ("ENVIRONMENT_FINGERPRINT_SHA256={0}" -f (Get-CanonicalHash $envEntries))
Write-Host ("LABEL_COUNT={0}" -f @($labelEntries.PSObject.Properties).Count)
Write-Host ("LABEL_FINGERPRINT_SHA256={0}" -f (Get-CanonicalHash $labelEntries))
Write-Host ("ENTRYPOINT_SHA256={0}" -f (Get-CanonicalHash $app.Config.Entrypoint))
Write-Host ("CMD_SHA256={0}" -f (Get-CanonicalHash $app.Config.Cmd))
Write-Host ("HOSTCONFIG_FINGERPRINT_SHA256={0}" -f (Get-CanonicalHash $app.HostConfig))
Write-Host ("MOUNTS_FINGERPRINT_SHA256={0}" -f (Get-CanonicalHash $app.Mounts))
Write-Host ("NETWORK_NAMES={0}" -f ($networkNames -join ','))
Write-Host 'SECRET_VALUES_PRINTED=NO'

$failed = @($checks.Keys | Where-Object { !$checks[$_] })
if ($failed.Count -gt 0) {
    Write-Host ("FAILED_CHECKS=" + ($failed -join ','))
    Write-Host 'DOCKER_MUTATIONS=NONE'
    Write-Host 'RESULT=BLOCKED_A19_G531_RESTORE_AUDIT'
    throw 'APP_RESTORE_AUDIT_FAILED'
}
Write-Host 'DOCKER_MUTATIONS=NONE'
Write-Host 'VOLUME_MUTATIONS=NONE'
Write-Host 'RESULT=PASS_A19_G531_RESTORE_AUDIT'
