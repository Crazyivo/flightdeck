#Requires -Version 5.1
param([string]$PreviousZip)
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot
$version = (Get-Content -LiteralPath (Join-Path $repo 'package.json') -Raw | ConvertFrom-Json).version
$name = "flightdeck-$version-windows"
$zip = Join-Path $repo "dist\$name.zip"
if ((Get-FileHash -LiteralPath $zip).Hash -ne ([IO.File]::ReadAllText("$zip.sha256") -split ' ')[0]) { throw 'Bad checksum' }
$beforeConfig = $env:XDG_CONFIG_HOME
$beforeHome = $env:USERPROFILE
$temp = Join-Path ([IO.Path]::GetTempPath()) ('OpenCode test ' + [guid]::NewGuid().ToString('N'))
$pack = Join-Path $temp $name
$installer = Join-Path $pack 'Plugins.ps1'
$env:USERPROFILE = Join-Path $temp 'Test User'
$env:XDG_CONFIG_HOME = Join-Path $temp 'Test Config'
$root = Join-Path $env:XDG_CONFIG_HOME 'opencode\plugins'
function Expect-Conflict($action) {
    try { & $installer $action } catch {
        if ($_.Exception.Message -match 'left intact') { return }
        throw
    }
    throw "Expected conflict during $action"
}
function Assert-Package($folder, $count) {
    $source = Join-Path $folder 'plugins'
    $contents = @(Get-ChildItem -LiteralPath $source -File -Recurse -Force)
    if ($contents.Count -ne $count) { throw 'Unexpected package contents' }
    foreach ($file in $contents) {
        $rel = $file.FullName.Substring($source.Length + 1)
        $installed = Join-Path $root $rel
        $hash = (Get-FileHash -LiteralPath $file.FullName).Hash
        if ((Get-FileHash -LiteralPath $installed).Hash -ne $hash) { throw "Bad file: $rel" }
        if ($file.Name -eq 'plugin.toml') {
            $marker = Join-Path $root (($rel -split '\\')[0] + '\.opencode-plugin-pack')
            if ([IO.File]::ReadAllText($marker) -ne $hash) { throw "Bad marker: $rel" }
        }
    }
}
try {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($zip, $temp)
    [void][IO.Directory]::CreateDirectory((Join-Path $root 'token-meter'))
    $conflict = Join-Path $root 'token-meter\init.ts'
    [IO.File]::WriteAllText($conflict, 'existing')
    Expect-Conflict Install
    if ((Test-Path -LiteralPath (Join-Path $root 'accelerator')) -or [IO.File]::ReadAllText($conflict) -ne 'existing') { throw 'Unsafe overwrite' }
    [IO.Directory]::Move((Join-Path $root 'token-meter'), (Join-Path $root 'unrelated'))
    & $installer Install
    & $installer Install
    Assert-Package $pack 52
    node (Join-Path $PSScriptRoot 'installed.mjs') $root
    if ($LASTEXITCODE -ne 0) { throw 'Could not resolve installed plugins' }
    $changed = Join-Path $root 'token-meter\metrics.ts'
    [IO.File]::AppendAllText($changed, 'edit')
    Expect-Conflict Uninstall
    if (!(Test-Path -LiteralPath (Join-Path $root 'autopilot\server.js'))) { throw 'Partial removal' }
    [IO.File]::Copy((Join-Path $pack 'plugins\token-meter\metrics.ts'), $changed, $true)
    & $installer Uninstall
    & $installer Uninstall
    if ($PreviousZip) {
        $previous = (Resolve-Path -LiteralPath $PreviousZip).Path
        switch ((Get-FileHash -LiteralPath $previous).Hash) {
            '44e5915f3cd878c9bf0fdaaa657715ee5d002430c09df4d398ffb9562848792f' { $from = '0.3.1'; $count = 35 }
            'cfd7017db4371bc20e7383089e505fec789af10ddf8cb25888b739fdde1cf428' { $from = '0.4.0'; $count = 37 }
            '6e802a9a7c954c7f1d183b2ab99c043e0e17991d6020f96a34a9ab08ed50817d' { $from = '0.4.1'; $count = 37 }
            'b9fb977d25b6e61d6a1f181c6690eede093b077fd4c16c4d2db0602c77a8cc91' { $from = '0.5.0'; $count = 38 }
            '6a8c3cfb946bfe1bccc4e2a914f31a68b8298d402dda0769e4757015fcfa5808' { $from = '0.5.1'; $count = 38 }
            '28c2da5044f5ed3568876bd1466981b9391a7de4845609fcf116511fe4ab9956' { $from = '0.5.2'; $count = 38 }
            'd121db9c877dc517e8272eb0cb162eccb1ae644ffc38bc8b6c0d611a7ac4d2ec' { $from = '0.6.0'; $count = 45 }
            '6b682f404e6cec6a87b9746f639802dc85e9f0ab4bfd2d5cbf75e1b2341fb537' { $from = '0.6.1'; $count = 45 }
            default { throw 'Unknown previous release archive' }
        }
        [IO.Compression.ZipFile]::ExtractToDirectory($previous, $temp)
        $old = Join-Path $temp "flightdeck-$from-windows"
        $oldInstaller = Join-Path $old 'Plugins.ps1'
        $config = Join-Path (Split-Path $root) 'opencode.jsonc'
        [IO.File]::WriteAllText($config, '{"plugins":[]}')
        $vector = Join-Path $root 'vector'
        [void][IO.Directory]::CreateDirectory($vector)
        [IO.File]::WriteAllText((Join-Path $vector 'server.js'), 'existing')
        & $oldInstaller Install
        # Swarm and Cortex have changed. Preflight must leave the old pack intact.
        Expect-Conflict Install
        Assert-Package $old $count
        if (Test-Path -LiteralPath (Join-Path $root 'injector')) { throw 'Partial upgrade' }
        & $oldInstaller Uninstall
        & $installer Install
        Assert-Package $pack 52
        & $installer Uninstall
        if (Test-Path -LiteralPath (Join-Path $root 'cortex')) { throw 'Cortex still installed' }
        if (Test-Path -LiteralPath (Join-Path $root 'injector')) { throw 'Injector still installed' }
        & $oldInstaller Install
        Assert-Package $old $count
        & $oldInstaller Uninstall
        if ([IO.File]::ReadAllText($config) -ne '{"plugins":[]}' -or [IO.File]::ReadAllText((Join-Path $vector 'server.js')) -ne 'existing') { throw 'Profile changed' }
        Remove-Item -LiteralPath $vector -Recurse -Force
        Write-Host "PASS: $from -> $version -> $from, verified files and markers, config and unrelated plugin preserved"
    }
    if (@(Get-ChildItem -Force -LiteralPath $root).Count -ne 1 -or [IO.File]::ReadAllText((Join-Path $root 'unrelated\init.ts')) -ne 'existing') { throw 'Bad cleanup' }
    $env:XDG_CONFIG_HOME = $null
    & $installer Install
    if (!(Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.config\opencode\plugins\mission-control\plugin.toml'))) { throw 'Wrong default path' }
    & $installer Uninstall
    Write-Host 'PASS: checksum, paths, 52 files, server imports, conflicts, repeated install/removal, unrelated plugins'
} finally {
    $env:XDG_CONFIG_HOME = $beforeConfig
    $env:USERPROFILE = $beforeHome
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Recurse -Force }
}
