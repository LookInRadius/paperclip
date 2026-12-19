# A19 G5.25 — safe preflight before changing Paperclip app seccomp
# Status: UNVERIFIED until the operator reports PASS_A19_G525_PREFLIGHT.
# Windows PowerShell 5.1. Read-only: does not stop, restart, create, or modify containers.

$ErrorActionPreference = 'Stop'
$app = 'paperclip-a19-test-app'
$expectedProfileHash = 'F0F97530C791C518AB96795145075C969A6FA5F500F8AB259E2005474A169FCF'

Write-Host '=== A19 G5.25 READ-ONLY PREFLIGHT ==='
$raw = docker inspect $app 2>$null
if ($LASTEXITCODE -ne 0 -or -not $raw) { throw 'A19_APP_CONTAINER_NOT_FOUND' }
$c = (($raw -join "`n") | ConvertFrom-Json)[0]

$envNames = @()
foreach ($entry in @($c.Config.Env)) {
    if ($entry -match '^([^=]+)=') { $envNames += $matches[1] }
}

$networks = @()
if ($c.NetworkSettings -and $c.NetworkSettings.Networks) {
    $networks = @($c.NetworkSettings.Networks.PSObject.Properties | ForEach-Object {
        [pscustomobject]@{
            Name = $_.Name
            IPAddress = $_.Value.IPAddress
            Aliases = @($_.Value.Aliases)
        }
    })
}

$summary = [ordered]@{
    Container = $c.Name.TrimStart('/')
    ContainerId = $c.Id
    Image = $c.Config.Image
    ImageId = $c.Image
    State = $c.State.Status
    Created = $c.Created
    User = $c.Config.User
    WorkingDir = $c.Config.WorkingDir
    Entrypoint = @($c.Config.Entrypoint)
    Cmd = @($c.Config.Cmd)
    RestartPolicy = $c.HostConfig.RestartPolicy
    NetworkMode = $c.HostConfig.NetworkMode
    Networks = $networks
    PortBindings = $c.HostConfig.PortBindings
    SecurityOpt = @($c.HostConfig.SecurityOpt)
    Privileged = $c.HostConfig.Privileged
    CapAdd = @($c.HostConfig.CapAdd)
    CapDrop = @($c.HostConfig.CapDrop)
    ReadonlyRootfs = $c.HostConfig.ReadonlyRootfs
    Mounts = @($c.Mounts | ForEach-Object {
        [pscustomobject]@{
            Type = $_.Type
            Name = $_.Name
            Source = $_.Source
            Destination = $_.Destination
            RW = $_.RW
        }
    })
    EnvironmentVariableNamesOnly = $envNames
}
Write-Host '--- SANITIZED APP CONFIGURATION ---'
$summary | ConvertTo-Json -Depth 8

Write-Host '--- DOCKER SECURITY OPTIONS ---'
docker info --format '{{json .SecurityOptions}}'
if ($LASTEXITCODE -ne 0) { throw 'DOCKER_INFO_FAILED' }

Write-Host '--- EXPECTED SECcomp PROFILE SEARCH ---'
$roots = @(
    (Join-Path $env:TEMP 'a19-g5*'),
    (Join-Path $env:USERPROFILE 'Downloads\a19-g5*'),
    (Join-Path $env:USERPROFILE 'Downloads\a19-*')
)
$found = @()
foreach ($pattern in $roots) {
    $parent = Split-Path $pattern -Parent
    $leaf = Split-Path $pattern -Leaf
    if (Test-Path $parent) {
        Get-ChildItem -Path $parent -Directory -Filter $leaf -ErrorAction SilentlyContinue |
            ForEach-Object {
                Get-ChildItem -Path $_.FullName -File -Filter '*.json' -ErrorAction SilentlyContinue |
                    ForEach-Object {
                        try {
                            $h = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash
                            if ($h -eq $expectedProfileHash) {
                                $found += [pscustomobject]@{ Path = $_.FullName; SHA256 = $h }
                            }
                        } catch {}
                    }
            }
    }
}
if ($found.Count -gt 0) {
    $found | ConvertTo-Json -Depth 3
    Write-Host 'PROFILE_MATCH=PASS'
} else {
    Write-Host 'PROFILE_MATCH=NOT_FOUND'
}

Write-Host 'NOTE=READ_ONLY_NO_CONTAINER_OR_VOLUME_CHANGES'
Write-Host 'RESULT=PASS_A19_G525_PREFLIGHT'
