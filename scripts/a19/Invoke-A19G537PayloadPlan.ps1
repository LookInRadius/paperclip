# Invoke-A19G537PayloadPlan.ps1
# G5.37 read-only Docker create-payload builder. No POST/PUT/DELETE calls.
# Builds App create payload in memory from the approved DPAPI inspect snapshot
# and current live inspect. Prints only field names, counts and fingerprints.
# Windows PowerShell 5.1.

[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$ProtectedDirectory,
    [string]$ModulePath = (Join-Path $PSScriptRoot 'A19-DockerEngine.ps1'),
    [string]$ProfilePath = (Join-Path $env:TEMP 'a19-g513\seccomp.json')
)
$ErrorActionPreference = 'Stop'
if (!(Test-Path -LiteralPath $ModulePath)) { throw 'DOCKER_ENGINE_MODULE_NOT_FOUND' }
if (!(Test-Path -LiteralPath $ProfilePath)) { throw 'SECCOMP_PROFILE_NOT_FOUND' }
. $ModulePath

$ids = @{ App='3a1bbe03ec63a2f2803a06c62d9a4f88ce7ec0e232ff452b9384e8ebdb20cb16'; Sidecar='8aa243f5345ddef3e0ce3662391491625039436b2a144be8223638309f4fb0d7'; Pg='eff69394bcafa6681afe44c4e97aca1076a59fac48ac760c48e24cb8258b47ff' }
$imageId = 'sha256:dfba56a52eb50c1f849ee3f103aefc976cc52a948647331cb5c61af811c6fc9c'
$profileHash = 'F0F97530C791C518AB96795145075C969A6FA5F500F8AB259E2005474A169FCF'

function Get-A19Hash([string]$Text) {
    $sha=[Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Text)))).Replace('-','') }
    finally { $sha.Dispose() }
}
function Get-A19Json([object]$Value) { return (ConvertTo-Json -InputObject $Value -Depth 100 -Compress) }
function Get-A19Snapshot([string]$Directory) {
    $p=Join-Path $Directory 'docker-inspect.dpapi.txt'
    if (!(Test-Path -LiteralPath $p)) { throw 'DPAPI_BUNDLE_NOT_FOUND' }
    $secure=ConvertTo-SecureString -String (Get-Content -LiteralPath $p -Raw)
    $ptr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { $json=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
    $v=ConvertFrom-Json -InputObject $json
    if ($v -is [array]) { return ,$v }; return ,@($v)
}
function Copy-A19Fields([object]$Source,[string[]]$Names) {
    $out=[ordered]@{}
    foreach($n in $Names) {
        $p=$Source.PSObject.Properties[$n]
        if ($null -ne $p) { $out[$n]=$p.Value }
    }
    return $out
}

Write-Host '=== A19 G5.37 APP CREATE PAYLOAD PLAN ==='
$snapshot=Get-A19Snapshot -Directory $ProtectedDirectory
if ($snapshot.Count -ne 3) { throw 'SNAPSHOT_RECORD_COUNT_INVALID' }
$snapApp=@($snapshot | Where-Object { $_.Id -eq $ids.App })[0]
if (!$snapApp) { throw 'APPROVED_APP_SNAPSHOT_NOT_FOUND' }
$api=Get-A19DockerApiVersion -TimeoutMs 10000
if ($api -ne '1.55') { throw 'UNREVIEWED_DOCKER_API_VERSION' }
$r=Invoke-A19DockerApi -Method GET -Path ("/containers/{0}/json" -f $ids.App) -TimeoutMs 10000
if ($r.StatusCode -ne 200) { throw 'LIVE_APP_INSPECT_FAILED' }
$live=ConvertFrom-A19DockerJson -Json $r.Body
if ($live.Id -ne $ids.App -or $live.Image -ne $imageId -or $live.State.Running -ne $true) { throw 'LIVE_APP_IDENTITY_OR_STATE_DRIFT' }
if ($snapApp.Image -ne $imageId) { throw 'SNAPSHOT_APP_IMAGE_DRIFT' }

$profileBytes=[IO.File]::ReadAllBytes($ProfilePath)
$profileSha=([BitConverter]::ToString(([Security.Cryptography.SHA256]::Create()).ComputeHash($profileBytes))).Replace('-','')
if ($profileSha -ne $profileHash) { throw 'SECCOMP_PROFILE_HASH_MISMATCH' }
$profileJson=[Text.Encoding]::UTF8.GetString($profileBytes)
$profile=ConvertFrom-Json -InputObject $profileJson -ErrorAction Stop
$compactProfile=Get-A19Json $profile
$seccompOption='seccomp=' + $compactProfile

$configFields=@('User','AttachStdin','AttachStdout','AttachStderr','ExposedPorts','Tty','OpenStdin','StdinOnce','Env','Cmd','WorkingDir','Entrypoint','OnBuild','Labels','StopSignal','Healthcheck')
$config=Copy-A19Fields -Source $snapApp.Config -Names $configFields
$config['Image']=$imageId
if (@($config.Env).Count -ne 24) { throw 'APP_ENVIRONMENT_COUNT_NOT_24' }
if ((Get-A19Json $config.Entrypoint) -ne (Get-A19Json $snapApp.Config.Entrypoint)) { throw 'APP_ENTRYPOINT_ARRAY_CHANGED' }
if ((Get-A19Json $config.Cmd) -ne (Get-A19Json $snapApp.Config.Cmd)) { throw 'APP_CMD_ARRAY_CHANGED' }

# Fail closed on unknown non-default Config fields too. Hostname is generated
# by Docker when not explicitly set; the captured value equals the old container
# short ID and must not be replayed into the replacement.
$configKnown=@{}; foreach($n in $configFields + @('Image','Hostname','Domainname','MacAddress','NetworkDisabled','StopTimeout','Shell','Volumes')) { $configKnown[$n]=$true }
$configUnknown=@($snapApp.Config.PSObject.Properties | Where-Object {
    !$configKnown.ContainsKey($_.Name) -and $null -ne $_.Value -and
    (Get-A19Json $_.Value) -notin @('null','false','0','[]','{}','""')
} | ForEach-Object { $_.Name })
if ($configUnknown.Count -gt 0) {
    Write-Host ('UNREVIEWED_CONFIG_FIELDS=' + ($configUnknown -join ','))
    throw 'APP_CONFIG_HAS_UNREVIEWED_NONDEFAULT_FIELDS'
}
if ($snapApp.Config.PSObject.Properties['Hostname']) {
    $oldShortId=[string]$snapApp.Id.Substring(0,12)
    if ([string]$snapApp.Config.Hostname -ne $oldShortId) { throw 'APP_HOSTNAME_NOT_DOCKER_GENERATED_DEFAULT' }
    Write-Host 'DOCKER_GENERATED_HOSTNAME_OMITTED=PASS'
}

$hostFields=@('Binds','LogConfig','NetworkMode','PortBindings','RestartPolicy','CgroupnsMode','IpcMode','ShmSize','Runtime','CapAdd','CapDrop','Privileged','ReadonlyRootfs')
$hostConfig=Copy-A19Fields -Source $snapApp.HostConfig -Names $hostFields
$hostConfig['SecurityOpt']=@($seccompOption)
if ($hostConfig.NetworkMode -ne 'paperclip-a19-test-net') { throw 'APP_NETWORK_MODE_UNEXPECTED' }
if ($hostConfig.IpcMode -ne 'private' -or $hostConfig.CgroupnsMode -ne 'private') { throw 'APP_NAMESPACE_SETTINGS_UNEXPECTED' }
if ($hostConfig.ShmSize -ne 67108864) { throw 'APP_SHM_SIZE_UNEXPECTED' }
if (@($hostConfig.Binds).Count -ne 1 -or $hostConfig.Binds[0] -notmatch 'paperclip-a19-test-home:/paperclip') { throw 'APP_HOME_BIND_UNEXPECTED' }
if ($hostConfig.PortBindings.'3100/tcp'[0].HostIp -ne '127.0.0.1' -or $hostConfig.PortBindings.'3100/tcp'[0].HostPort -ne '13100') { throw 'APP_PORT_BINDING_UNEXPECTED' }

$known=@{}; foreach($n in $hostFields + @('SecurityOpt')) { $known[$n]=$true }
# These are daemon/runtime inspection metadata, not create-request HostConfig fields.
# Validate their shape and snapshot/live parity, then deliberately omit them.
$runtimeMetadata=@('MaskedPaths','ReadonlyPaths')
foreach($n in $runtimeMetadata) {
    $sp=$snapApp.HostConfig.PSObject.Properties[$n]
    $lp=$live.HostConfig.PSObject.Properties[$n]
    if ($null -ne $sp -or $null -ne $lp) {
        if ($null -eq $sp -or $null -eq $lp) { throw ("RUNTIME_METADATA_PRESENCE_DRIFT_{0}" -f $n) }
        if ($sp.Value -isnot [array] -or $lp.Value -isnot [array]) { throw ("RUNTIME_METADATA_TYPE_INVALID_{0}" -f $n) }
        if ((Get-A19Json $sp.Value) -ne (Get-A19Json $lp.Value)) { throw ("RUNTIME_METADATA_DRIFT_{0}" -f $n) }
        if (@($sp.Value | Where-Object { $_ -isnot [string] }).Count -gt 0) { throw ("RUNTIME_METADATA_ENTRY_TYPE_INVALID_{0}" -f $n) }
        $pathCount = @($sp.Value).Count
        Write-Host ("{0}_RUNTIME_METADATA_OMITTED=PASS;COUNT={1}" -f $n,$pathCount)
    }
}
if ($snapApp.Config.Tty -ne $true -and $snapApp.HostConfig.PSObject.Properties['ConsoleSize']) { Write-Host 'INACTIVE_CONSOLE_SIZE_OMITTED=PASS' }
if ($snapApp.Config.Tty -eq $true -and $snapApp.HostConfig.PSObject.Properties['ConsoleSize']) { throw 'TTY_ENABLED_CONSOLE_SIZE_REQUIRES_EXPLICIT_REVIEW' }
$known['MaskedPaths']=$true; $known['ReadonlyPaths']=$true
$unknown=@($snapApp.HostConfig.PSObject.Properties | Where-Object { !$known.ContainsKey($_.Name) -and !($_.Name -eq 'ConsoleSize' -and $snapApp.Config.Tty -eq $false) -and $null -ne $_.Value -and (Get-A19Json $_.Value) -notin @('null','false','0','[]','{}','""') } | ForEach-Object { $_.Name })
if ($unknown.Count -gt 0) { Write-Host ('UNREVIEWED_HOSTCONFIG_FIELDS=' + ($unknown -join ',')); throw 'APP_HOSTCONFIG_HAS_UNREVIEWED_NONDEFAULT_FIELDS' }

$create=[ordered]@{ Image=$imageId; name='paperclip-a19-test-app-g537-candidate'; HostConfig=$hostConfig; NetworkingConfig=@{ EndpointsConfig=@{ 'paperclip-a19-test-net'=@{} } } }
foreach($k in $config.Keys) { $create[$k]=$config[$k] }
$configJson=Get-A19Json $config
$hostJson=Get-A19Json $hostConfig
$networkJson=Get-A19Json $create.NetworkingConfig
$createJson=Get-A19Json $create

Write-Host 'SNAPSHOT_APP_ID=PASS'
Write-Host 'LIVE_APP_ID=PASS'
Write-Host 'LIVE_APP_RUNNING=PASS'
Write-Host 'IMAGE_ID=PASS'
Write-Host 'CONFIG_ENV_COUNT=24'
Write-Host 'ENTRYPOINT_PRESERVED_AS_ARRAY=PASS'
Write-Host 'CMD_PRESERVED_AS_ARRAY=PASS'
Write-Host 'HOSTCONFIG_ALLOWLIST=PASS'
Write-Host 'UNKNOWN_NONDEFAULT_HOSTCONFIG_FIELDS=0'
Write-Host 'PERSISTENT_BIND_PRESERVED=PASS'
Write-Host 'NETWORK_AND_PORT_PRESERVED=PASS'
Write-Host 'PRIVATE_IPC_CGROUP_AND_SHM_PRESERVED=PASS'
Write-Host 'CUSTOM_SECCOMP_INLINE=PASS'
Write-Host ("CONFIG_SHA256={0}" -f (Get-A19Hash $configJson))
Write-Host ("HOSTCONFIG_SHA256={0}" -f (Get-A19Hash $hostJson))
Write-Host ("NETWORKINGCONFIG_SHA256={0}" -f (Get-A19Hash $networkJson))
Write-Host ("CREATE_BODY_SHA256={0}" -f (Get-A19Hash $createJson))
Write-Host ("CREATE_BODY_UTF8_BYTES={0}" -f [Text.Encoding]::UTF8.GetByteCount($createJson))
Write-Host 'SECRETS_PRINTED=NO'
Write-Host 'CREATE_REQUESTS_SENT=0'
Write-Host 'DOCKER_METHODS_USED=GET_ONLY'
Write-Host 'DOCKER_MUTATIONS=NONE'
Write-Host 'NOTE=APP_PAYLOAD_ONLY; SIDECAR_REQUIRES_NEW_APP_ID_AND_IS_NOT_BUILT'
Write-Host 'RESULT=PASS_A19_G537_APP_PAYLOAD_PLAN'
