# A19 G5.26 — reproduce the previously audited seccomp profile
# Status: EXPERIMENTAL until output hash matches the G5.21 audited hash.
# Windows PowerShell 5.1. This script only downloads/builds a profile file.
# It does not change Docker settings or restart/create containers.

$ErrorActionPreference = 'Stop'
$work = Join-Path $env:TEMP 'a19-g526'
$profilePath = Join-Path $work 'seccomp.json'
$profileUrl = 'https://raw.githubusercontent.com/moby/profiles/245180c51918481c0525424b3ee025d2b435d46c/seccomp/default.json'
$expectedHash = 'F0F97530C791C518AB96795145075C969A6FA5F500F8AB259E2005474A169FCF'

New-Item -ItemType Directory -Force -Path $work | Out-Null
Write-Host '=== A19 G5.26 PROFILE REPRODUCTION ==='
Invoke-WebRequest -Uri $profileUrl -OutFile $profilePath
if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { throw 'PROFILE_DOWNLOAD_FAILED' }

$profile = Get-Content -LiteralPath $profilePath -Raw | ConvertFrom-Json
if ($profile.defaultAction -ne 'SCMP_ACT_ERRNO') { throw 'UNEXPECTED_SECCOMP_DEFAULT_ACTION' }

# CLONE_NEWUSER = 0x10000000. Restrict clone/unshare allowance to this flag.
$userNamespaceRule = @{
    names = @('unshare')
    action = 'SCMP_ACT_ALLOW'
    args = @(@{
        index = 0
        value = 268435456
        valueTwo = 268435456
        op = 'SCMP_CMP_MASKED_EQ'
    })
}
$cloneUserNamespaceRule = @{
    names = @('clone')
    action = 'SCMP_ACT_ALLOW'
    args = @(@{
        index = 0
        value = 268435456
        valueTwo = 268435456
        op = 'SCMP_CMP_MASKED_EQ'
    })
}
$mountRules = @(
    @{ names = @('mount'); action = 'SCMP_ACT_ALLOW' },
    @{ names = @('umount2'); action = 'SCMP_ACT_ALLOW' },
    @{ names = @('pivot_root'); action = 'SCMP_ACT_ALLOW' }
)

$profile.syscalls = @($profile.syscalls) + @(
    $userNamespaceRule,
    $cloneUserNamespaceRule
) + $mountRules

$json = $profile | ConvertTo-Json -Depth 100
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($profilePath, $json, $utf8NoBom)

$check = Get-Content -LiteralPath $profilePath -Raw | ConvertFrom-Json
if ($check.defaultAction -ne 'SCMP_ACT_ERRNO') { throw 'PROFILE_JSON_VALIDATION_FAILED' }

$hash = (Get-FileHash -LiteralPath $profilePath -Algorithm SHA256).Hash
Write-Host "PROFILE_PATH=$profilePath"
Write-Host "PROFILE_SHA256=$hash"
Write-Host "EXPECTED_SHA256=$expectedHash"

if ($hash -ne $expectedHash) {
    Write-Host 'RESULT=PROFILE_REPRODUCTION_HASH_MISMATCH'
    throw 'Do not use this profile. Reproduction did not match the G5.21 audited artifact.'
}

Write-Host 'PROFILE_RULES=unshare(CLONE_NEWUSER),clone(CLONE_NEWUSER),mount,umount2,pivot_root'
Write-Host 'RESULT=PASS_A19_G526_PROFILE_REPRODUCED'
