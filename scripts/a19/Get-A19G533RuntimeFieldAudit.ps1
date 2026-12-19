# Get-A19G533RuntimeFieldAudit.ps1
# G5.33 READ-ONLY check of Docker runtime fields and their actual semantics.
# Reads the DPAPI inspect bundle only. No Docker commands or mutations.
# Safe output only: Hostname, Runtime, Tty and ConsoleSize (no env/labels/secrets).
# Windows PowerShell 5.1.

[CmdletBinding()]
param([Parameter(Mandatory = $true)][string]$ProtectedDirectory)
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

$hostname = [string]$app.Config.Hostname
$runtime = [string]$app.HostConfig.Runtime
$tty = [bool]$app.Config.Tty
$consoleSize = @($app.HostConfig.ConsoleSize)
$checks = [ordered]@{
    HostnameCaptured = ($null -ne $app.Config.PSObject.Properties['Hostname'])
    RuntimeCaptured = ($null -ne $app.HostConfig.PSObject.Properties['Runtime'])
    ConsoleSizeCaptured = ($null -ne $app.HostConfig.PSObject.Properties['ConsoleSize'])
    TtyCaptured = ($null -ne $app.Config.PSObject.Properties['Tty'])
    ConsoleSizeInactiveWhenTtyDisabled = ((!$tty) -or ($consoleSize.Count -eq 0))
}
Write-Host '=== A19 G5.33 RUNTIME FIELD AUDIT ==='
Write-Host ("HOSTNAME_VALUE={0}" -f $(if ([string]::IsNullOrWhiteSpace($hostname)) { '<empty>' } else { $hostname }))
Write-Host ("RUNTIME_VALUE={0}" -f $(if ([string]::IsNullOrWhiteSpace($runtime)) { '<default>' } else { $runtime }))
Write-Host ("TTY={0}" -f $tty)
Write-Host ("CONSOLE_SIZE={0}" -f $(if ($consoleSize.Count -eq 0) { '<unset>' } else { $consoleSize -join 'x' }))
Write-Host ("HOSTNAME_IS_DEFAULT_CONTAINER_ID={0}" -f ($hostname -eq $app.Id.Substring(0,12)))
Write-Host 'NOTE=TTY_FALSE_MAKES_CONSOLE_SIZE_INACTIVE; HOSTNAME_MATCHING_CONTAINER_ID_IS_GENERATED_DEFAULT; RUNTIME_RUNC_IS_DOCKER_DEFAULT'
foreach ($key in $checks.Keys) {
    Write-Host ("{0}={1}" -f $key, $(if ([bool]$checks[$key]) { 'PASS' } else { 'FAIL' }))
}
Write-Host 'SECRET_VALUES_PRINTED=NO'
Write-Host 'DOCKER_COMMANDS_EXECUTED=NO'
Write-Host 'DOCKER_MUTATIONS=NONE'
if (@($checks.Keys | Where-Object { !$checks[$_] }).Count -gt 0) {
    Write-Host 'RESULT=BLOCKED_A19_G533_RUNTIME_AUDIT'
    throw 'RUNTIME_FIELD_AUDIT_FAILED'
}
Write-Host 'RESULT=PASS_A19_G533_RUNTIME_AUDIT'
