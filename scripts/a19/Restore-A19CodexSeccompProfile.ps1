# Restore-A19CodexSeccompProfile.ps1
# A19 G5.21 profile reconstruction. READ-ONLY with respect to Docker and containers.
# Downloads the pinned Moby default profile, adds the audited namespace/mount rules,
# writes a BOM-free JSON profile under TEMP, and verifies the expected SHA256.
# PowerShell 5.1 compatible. Status: reconstructed, pending operator hash confirmation.

$ErrorActionPreference = 'Stop'

$profileUrl = 'https://raw.githubusercontent.com/moby/profiles/245180c51918481c0525424b3ee025d2b435d46c/seccomp/default.json'
$expectedSha256 = 'F0F97530C791C518AB96795145075C969A6FA5F500F8AB259E2005474A169FCF'
$work = Join-Path $env:TEMP 'a19-g513'
$profilePath = Join-Path $work 'seccomp.json'

New-Item -ItemType Directory -Path $work -Force | Out-Null

Write-Host '=== A19 G5.21 SECCOMP PROFILE RECONSTRUCTION ==='
Write-Host 'Docker/container changes: NONE'

$profile = Invoke-RestMethod -Uri $profileUrl
if ($profile.defaultAction -ne 'SCMP_ACT_ERRNO') {
    throw 'UNEXPECTED_DEFAULT_ACTION'
}

# Recovered verbatim from the G5.13 PowerShell history.
$rules = @(
    @{
        names = @('unshare')
        action = 'SCMP_ACT_ALLOW'
        args = @(@{
            index = 0
            value = 268435456
            valueTwo = 268435456
            op = 'SCMP_CMP_MASKED_EQ'
        })
    },
    @{
        names = @('clone')
        action = 'SCMP_ACT_ALLOW'
        args = @(@{
            index = 0
            value = 268435456
            valueTwo = 268435456
            op = 'SCMP_CMP_MASKED_EQ'
        })
    },
    @{ names = @('mount'); action = 'SCMP_ACT_ALLOW' },
    @{ names = @('umount2'); action = 'SCMP_ACT_ALLOW' },
    @{ names = @('pivot_root'); action = 'SCMP_ACT_ALLOW' }
)

$profile.syscalls = @($profile.syscalls) + $rules
$json = $profile | ConvertTo-Json -Depth 100
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($profilePath, $json, $utf8NoBom)

# Parse back and validate each required rule before accepting the hash.
$check = Get-Content -LiteralPath $profilePath -Raw | ConvertFrom-Json
if ($check.defaultAction -ne 'SCMP_ACT_ERRNO') {
    throw 'WRITTEN_PROFILE_DEFAULT_ACTION_INVALID'
}

foreach ($name in @('unshare','clone','mount','umount2','pivot_root')) {
    $found = @($check.syscalls | Where-Object {
        $_.names -contains $name -and $_.action -eq 'SCMP_ACT_ALLOW'
    })
    if ($found.Count -eq 0) {
        throw "MISSING_ALLOW_RULE=$name"
    }
}

foreach ($name in @('unshare','clone')) {
    $found = @($check.syscalls | Where-Object {
        $_.names -contains $name -and $_.action -eq 'SCMP_ACT_ALLOW'
    })
    $masked = @($found | Where-Object {
        $_.args -and $_.args.Count -eq 1 -and
        $_.args[0].index -eq 0 -and
        $_.args[0].value -eq 268435456 -and
        $_.args[0].valueTwo -eq 268435456 -and
        $_.args[0].op -eq 'SCMP_CMP_MASKED_EQ'
    })
    if ($masked.Count -eq 0) {
        throw "MASKED_USERNS_RULE_INVALID=$name"
    }
}

$bytes = [System.IO.File]::ReadAllBytes($profilePath)
if ($bytes.Length -ge 3 -and $bytes[0] -eq 239 -and $bytes[1] -eq 187 -and $bytes[2] -eq 191) {
    throw 'UTF8_BOM_DETECTED'
}

$actualSha256 = (Get-FileHash -LiteralPath $profilePath -Algorithm SHA256).Hash
Write-Host "PROFILE_PATH=$profilePath"
Write-Host "PROFILE_SHA256=$actualSha256"
Write-Host "EXPECTED_SHA256=$expectedSha256"

if ($actualSha256 -ne $expectedSha256) {
    Write-Host 'RESULT=PROFILE_RECONSTRUCTED_HASH_MISMATCH'
    throw 'SECCOMP_PROFILE_HASH_MISMATCH'
}

Write-Host 'RESULT=PASS_A19_G521_PROFILE_RECONSTRUCTION'
