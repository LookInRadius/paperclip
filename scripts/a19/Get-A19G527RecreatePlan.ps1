# Get-A19G527RecreatePlan.ps1
# Read-only analysis of the DPAPI-protected G5.27 inspect bundle.
# Does not call Docker and does not print environment-variable values or secrets.
# Must run as the same Windows user on the same machine that created the bundle.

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

$records = @($plain | ConvertFrom-Json)
if ($records.Count -ne 3) { throw "EXPECTED_THREE_CONTAINER_RECORDS_GOT_$($records.Count)" }

$report = foreach ($c in $records) {
    $envNames = @()
    foreach ($entry in @($c.Config.Env)) {
        if ($entry -match '^([^=]+)=') { $envNames += $matches[1] }
    }

    $networks = @()
    if ($c.NetworkSettings -and $c.NetworkSettings.Networks) {
        foreach ($p in $c.NetworkSettings.Networks.PSObject.Properties) {
            $n = $p.Value
            $networks += [pscustomobject]@{
                Name = $p.Name
                IPAddress = $n.IPAddress
                Gateway = $n.Gateway
                Aliases = @($n.Aliases)
                NetworkID = $n.NetworkID
            }
        }
    }

    $host = $c.HostConfig
    [pscustomobject]@{
        Name = $c.Name.TrimStart('/')
        Id = $c.Id
        Image = $c.Config.Image
        ImageId = $c.Image
        State = $c.State.Status
        Config = [pscustomobject]@{
            User = $c.Config.User
            WorkingDir = $c.Config.WorkingDir
            Entrypoint = @($c.Config.Entrypoint)
            Cmd = @($c.Config.Cmd)
            Hostname = $c.Config.Hostname
            Domainname = $c.Config.Domainname
            Tty = $c.Config.Tty
            OpenStdin = $c.Config.OpenStdin
            Labels = $c.Config.Labels
            Healthcheck = $c.Config.Healthcheck
            EnvNames = $envNames
        }
        HostConfig = [pscustomobject]@{
            NetworkMode = $host.NetworkMode
            PortBindings = $host.PortBindings
            RestartPolicy = $host.RestartPolicy
            SecurityOpt = @($host.SecurityOpt)
            Privileged = $host.Privileged
            CapAdd = @($host.CapAdd)
            CapDrop = @($host.CapDrop)
            ReadonlyRootfs = $host.ReadonlyRootfs
            Init = $host.Init
            IpcMode = $host.IpcMode
            PidMode = $host.PidMode
            UTSMode = $host.UTSMode
            UsernsMode = $host.UsernsMode
            CgroupnsMode = $host.CgroupnsMode
            ShmSize = $host.ShmSize
            Tmpfs = $host.Tmpfs
            StorageOpt = $host.StorageOpt
            Sysctls = $host.Sysctls
            Dns = @($host.Dns)
            ExtraHosts = @($host.ExtraHosts)
            GroupAdd = @($host.GroupAdd)
            Devices = @($host.Devices)
            DeviceRequests = @($host.DeviceRequests)
            Ulimits = @($host.Ulimits)
            Mounts = @($host.Mounts | ForEach-Object {
                [pscustomobject]@{
                    Type = $_.Type
                    Source = $_.Source
                    Target = $_.Target
                    ReadOnly = $_.ReadOnly
                    VolumeOptions = $_.VolumeOptions
                    BindOptions = $_.BindOptions
                    TmpfsOptions = $_.TmpfsOptions
                }
            })
            Binds = @($host.Binds)
            LogConfig = $host.LogConfig
            Resources = $host.Resources
        }
        Mounts = @($c.Mounts | ForEach-Object {
            [pscustomobject]@{
                Type = $_.Type
                Name = $_.Name
                Destination = $_.Destination
                RW = $_.RW
            }
        })
        Networks = $networks
    }
}

Write-Host '=== A19 G5.27 RECREATE PLAN REVIEW ==='
$report | ConvertTo-Json -Depth 30
Write-Host 'SECRETS_PRINTED=NO'
Write-Host 'DOCKER_COMMANDS_EXECUTED=NO'
Write-Host 'RESULT=PASS_A19_G527_PLAN_REVIEW'
