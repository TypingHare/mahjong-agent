# Convenience launcher for this Windows checkout. Standard `bun run dev` also works.
$ErrorActionPreference = 'Stop'
$previousPath = $env:PATH
Push-Location $PSScriptRoot
try {
    $localRuntime = Join-Path $PSScriptRoot '.tools\bun.exe'
    $installedRuntime = Get-Command bun -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $localRuntime) {
        $runtimePath = $localRuntime
    } elseif ($installedRuntime) {
        $runtimePath = $installedRuntime.Source
    } else {
        throw 'Install Bun 1.4.4 or newer, then run bun install and bun run dev.'
    }
    $env:PATH = (Split-Path -Parent $runtimePath) + ';' + $env:PATH
    & $runtimePath run dev
    if ($LASTEXITCODE -ne 0) { throw "The app exited with code $LASTEXITCODE." }
} finally {
    $env:PATH = $previousPath
    Pop-Location
}
