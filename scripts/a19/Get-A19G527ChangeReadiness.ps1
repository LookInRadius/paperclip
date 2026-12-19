# Get-A19G527ChangeReadiness.ps1
# Read-only preparation for the A19 app-container change.
# Captures exact Docker inspect records encrypted with Windows DPAPI for the current user.
# No stop/start/recreate/remove/network/volume operations are performed.
# Windows PowerShell 5.1.

$ErrorActionPreference = 'Stop'

$names = @(
    'paperclip-a19-test-app',
    'paperclip-a19-test-responses',
    'paperclip-a19-test-pg'
)
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$root = Join-Path $env:USERPROFILE "Downloads\a19-g527-readiness-$stamp"
New-Item -ItemType Directory -Path $root -Force | Out-Null

# Restrict this artifact directory to the current Windows identity.
$currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = New-Object System.Security.AccessControl.DirectorySecurity
$acl.SetOwner($currentSid)
$acl.SetAccessRuleProtection($true, $false)
$inheritance = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
$propagation = [System.Security.AccessControl.PropagationFlags]::None
$allow = [System.Security.AccessControl.AccessControlType]::Allow
$rule = New-Object System.Security.AccessControl.FileSystemAccessRule($currentSid, 'FullControl', $inheritance, $propagation, $allow)
$acl.AddAccessRule($rule)
Set-Acl -LiteralPath $root -AclObject $acl

$records = @()
foreach ($name in $names) {
    $raw = docker inspect $name 2>$null
    if ($LASTEXITCODE -ne 0 -or !$raw) { throw "CONTAINER_INSPECT_FAILED=$name" }
    $json = $raw -join "`n"
    $parsed = @($json | ConvertFrom-Json)
    if ($parsed.Count -ne 1) { throw "UNEXPECTED_INSPECT_RESULT=$name" }
    $records += $parsed[0]
}

# Encrypt the complete inspect payload. DPAPI CurrentUser means the encrypted
# file is decryptable only by this Windows user on this machine.
$bundleJson = ConvertTo-Json -InputObject $records -Depth 100
$secure = ConvertTo-SecureString -String $bundleJson -AsPlainText -Force
$encrypted = ConvertFrom-SecureString -SecureString $secure
$secretPath = Join-Path $root 'docker-inspect.dpapi.txt'
[System.IO.File]::WriteAllText($secretPath, $encrypted, (New-Object System.Text.UTF8Encoding($false)))

$summary = foreach ($c in $records) {
    $networkNames = @()
    if ($c.NetworkSettings -and $c.NetworkSettings.Networks) {
        $networkNames = @($c.NetworkSettings.Networks.PSObject.Properties.Name)
    }
    $envNames = @()
    foreach ($entry in @($c.Config.Env)) {
        if ($entry -match '^([^=]+)=') { $envNames += $matches[1] }
    }
    [pscustomobject]@{
        Name = $c.Name.TrimStart('/')
        Id = $c.Id
        Image = $c.Config.Image
        ImageId = $c.Image
        State = $c.State.Status
        Created = $c.Created
        NetworkMode = $c.HostConfig.NetworkMode
        Networks = $networkNames
        Ports = $c.HostConfig.PortBindings
        SecurityOpt = @($c.HostConfig.SecurityOpt)
        Privileged = $c.HostConfig.Privileged
        Mounts = @($c.Mounts | ForEach-Object {
            [pscustomobject]@{
                Type = $_.Type
                Name = $_.Name
                Destination = $_.Destination
                RW = $_.RW
            }
        })
        EnvironmentVariableNames = $envNames
    }
}
$summaryPath = Join-Path $root 'readiness-summary.json'
$summaryJson = ConvertTo-Json -InputObject @($summary) -Depth 12
[System.IO.File]::WriteAllText($summaryPath, $summaryJson, (New-Object System.Text.UTF8Encoding($false)))

$secretHash = (Get-FileHash -LiteralPath $secretPath -Algorithm SHA256).Hash
$summaryHash = (Get-FileHash -LiteralPath $summaryPath -Algorithm SHA256).Hash

Write-Host '=== A19 G5.27 CHANGE READINESS ==='
$summary | ConvertTo-Json -Depth 12
Write-Host "PROTECTED_DIR=$root"
Write-Host "ENCRYPTED_INSPECT_SHA256=$secretHash"
Write-Host "SUMMARY_SHA256=$summaryHash"
Write-Host 'DPAPI_SCOPE=CurrentUser'
Write-Host 'DOCKER_CHANGES=NONE'
Write-Host 'VOLUME_CHANGES=NONE'
Write-Host 'RESULT=PASS_A19_G527_READINESS_CAPTURE'
