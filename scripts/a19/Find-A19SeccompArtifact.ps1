# A19 G5.26 — locate the exact previously audited seccomp profile
# Status: READ-ONLY. No Docker/container/volume changes.
# Windows PowerShell 5.1.

$ErrorActionPreference = 'Stop'
$expected = 'F0F97530C791C518AB96795145075C969A6FA5F500F8AB259E2005474A169FCF'
$roots = @(
    (Join-Path $env:TEMP 'a19-*'),
    (Join-Path $env:USERPROFILE 'Downloads\a19-*')
)
$candidates = @()
foreach ($pattern in $roots) {
    $parent = Split-Path -Parent $pattern
    $leaf = Split-Path -Leaf $pattern
    if (!(Test-Path -LiteralPath $parent)) { continue }
    Get-ChildItem -LiteralPath $parent -Directory -Filter $leaf -ErrorAction SilentlyContinue |
        ForEach-Object {
            Get-ChildItem -LiteralPath $_.FullName -File -Recurse -ErrorAction SilentlyContinue |
                Where-Object { $_.Extension -in @('.json', '.profile', '.seccomp') } |
                ForEach-Object { $candidates += $_ }
        }
}
$candidates = @($candidates | Sort-Object FullName -Unique)
$matches = @()
foreach ($file in $candidates) {
    try {
        $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash
        if ($hash -eq $expected) {
            $matches += [pscustomobject]@{ Path = $file.FullName; SHA256 = $hash }
        }
    } catch {}
}
Write-Host '=== A19 G5.26 READ-ONLY PROFILE SEARCH ==='
Write-Host "CANDIDATES=$($candidates.Count)"
Write-Host "EXPECTED_SHA256=$expected"
if ($matches.Count) {
    $matches | Format-List
    Write-Host 'PROFILE_MATCH=PASS'
} else {
    Write-Host 'PROFILE_MATCH=NOT_FOUND'
}
Write-Host 'NO_DOCKER_OR_VOLUME_CHANGES=PASS'
