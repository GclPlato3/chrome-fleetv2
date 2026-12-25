param(
    [string]$OutDir = (Join-Path $PSScriptRoot '..\dist')
)

$ErrorActionPreference = 'Stop'

$SourceFile = Join-Path $PSScriptRoot 'chrome-router.cs'
if (-not (Test-Path $SourceFile)) {
    throw "Source file not found: $SourceFile"
}

$CscCandidates = @(
    "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe",
    "$env:WINDIR\Microsoft.NET\Framework\v4.0.30319\csc.exe"
)
$Csc = $CscCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $Csc) {
    throw "Could not locate .NET Framework csc.exe (v4.0.30319)."
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutExe = Join-Path (Resolve-Path $OutDir) 'chrome-router.exe'

& $Csc /nologo /target:winexe /optimize+ /out:$OutExe `
    /r:System.dll `
    /r:System.Drawing.dll `
    /r:System.Management.dll `
    /r:System.Web.Extensions.dll `
    /r:System.Windows.Forms.dll `
    $SourceFile

if ($LASTEXITCODE -ne 0) {
    throw "csc.exe failed with exit code $LASTEXITCODE"
}

Write-Output "Built: $OutExe"
