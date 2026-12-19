# Get-A19G532CreateCompatibility.ps1
# G5.32 READ-ONLY inventory of Docker create-time fields needed to reproduce App.
# Reads the DPAPI inspect bundle only. No Docker commands or resource mutations.
# Never prints environment values, labels, or secret-bearing data.
# Windows PowerShell 5.1.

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

$hostFields = @(
    'Binds','ContainerIDFile','LogConfig','NetworkMode','PortBindings','RestartPolicy',
    'AutoRemove','VolumeDriver','VolumesFrom','ConsoleSize','CapAdd','CapDrop','CgroupnsMode',
    'Dns','DnsOptions','DnsSearch','ExtraHosts','GroupAdd','IpcMode','Cgroup','Links',
    'OomScoreAdj','PidMode','Privileged','PublishAllPorts','ReadonlyRootfs','SecurityOpt',
    'StorageOpt','Tmpfs','UTSMode','UsernsMode','ShmSize','Sysctls','Runtime','Isolation',
    'CpuShares','Memory','NanoCpus','CgroupParent','BlkioWeight','Devices','DeviceRequests',
    'KernelMemory','MemoryReservation','MemorySwap','MemorySwappiness','OomKillDisable',
    'PidsLimit','Ulimits','CpuCount','CpuPercent','IOMaximumIOps','IOMaximumBandwidth',
    'Mounts'
)
$configFields = @(
    'Hostname','Domainname','User','AttachStdin','AttachStdout','AttachStderr','ExposedPorts',
    'Tty','OpenStdin','StdinOnce','Env','Cmd','Healthcheck','ArgsEscaped','Image','Volumes',
    'WorkingDir','Entrypoint','NetworkDisabled','MacAddress','OnBuild','Labels','StopSignal',
    'StopTimeout','Shell'
)

function Test-NonDefault([object]$Value) {
    if ($null -eq $Value) { return $false }
    if ($Value -is [string]) { return ($Value.Length -gt 0) }
    if ($Value -is [bool]) { return $Value }
    if ($Value -is [ValueType]) { return ($Value -ne 0) }
    if ($Value -is [System.Collections.IDictionary]) { return ($Value.Count -gt 0) }
    if ($Value -is [array]) { return ($Value.Count -gt 0) }
    if ($Value.PSObject.Properties.Count -gt 0) { return $true }
    return $false
}

$hostPresent = @()
foreach ($name in $hostFields) {
    $property = $app.HostConfig.PSObject.Properties[$name]
    if ($null -ne $property -and (Test-NonDefault $property.Value)) { $hostPresent += $name }
}
$configPresent = @()
foreach ($name in $configFields) {
    $property = $app.Config.PSObject.Properties[$name]
    if ($null -ne $property -and (Test-NonDefault $property.Value)) { $configPresent += $name }
}
$unsupportedReview = @('ContainerIDFile','ConsoleSize','Cgroup','KernelMemory','CpuCount','CpuPercent','IOMaximumIOps','IOMaximumBandwidth','MacAddress')
$reviewPresent = @($hostPresent | Where-Object { $unsupportedReview -contains $_ })

Write-Host '=== A19 G5.32 CREATE COMPATIBILITY INVENTORY ==='
Write-Host ("APP_CONFIG_NONDEFAULT_FIELDS={0}" -f ($configPresent -join ','))
Write-Host ("APP_HOSTCONFIG_NONDEFAULT_FIELDS={0}" -f ($hostPresent -join ','))
Write-Host ("FIELDS_REQUIRING_EXPLICIT_CREATE_API_REVIEW={0}" -f ($reviewPresent -join ','))
Write-Host ("ENVIRONMENT_VARIABLE_COUNT={0}" -f @($app.Config.Env).Count)
Write-Host ("LABEL_COUNT={0}" -f @($app.Config.Labels.PSObject.Properties).Count)
Write-Host ("MOUNT_COUNT={0}" -f @($app.Mounts).Count)
Write-Host 'ENVIRONMENT_VALUES_PRINTED=NO'
Write-Host 'LABEL_VALUES_PRINTED=NO'
Write-Host 'DOCKER_COMMANDS_EXECUTED=NO'
Write-Host 'DOCKER_MUTATIONS=NONE'
Write-Host 'RESULT=PASS_A19_G532_CREATE_COMPATIBILITY_INVENTORY'
