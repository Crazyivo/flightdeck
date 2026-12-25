#Requires -Version 5.1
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
try {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($zip, $temp)
    $files = @(Get-ChildItem -LiteralPath (Join-Path $pack 'plugins') -File -Recurse -Force)
    if ($files.Count -ne 37) { throw 'Unexpected package contents' }
    [void][IO.Directory]::CreateDirectory((Join-Path $root 'token-meter'))
    $conflict = Join-Path $root 'token-meter\init.ts'
    [IO.File]::WriteAllText($conflict, 'existing')
    Expect-Conflict Install
    if ((Test-Path -LiteralPath (Join-Path $root 'accelerator')) -or [IO.File]::ReadAllText($conflict) -ne 'existing') { throw 'Unsafe overwrite' }
    [IO.Directory]::Move((Join-Path $root 'token-meter'), (Join-Path $root 'unrelated'))
    & $installer Install
    & $installer Install
    foreach ($plugin in 'accelerator','autopilot','swarm') {
        $server = Join-Path $root "$plugin\server.js"
        node --input-type=module -e "import { pathToFileURL } from 'node:url'; const {default: plugin} = await import(pathToFileURL(process.argv[1])); if (plugin.id !== process.argv[2] || typeof plugin.setup !== 'function') throw Error('Invalid plugin')" $server $plugin
        if ($LASTEXITCODE -ne 0) { throw "Could not load installed plugin: $plugin" }
    }
    foreach ($file in $files) {
        $rel = $file.FullName.Substring((Join-Path $pack 'plugins').Length + 1)
        $installed = Join-Path $root $rel
        if ((Get-FileHash -LiteralPath $installed).Hash -ne (Get-FileHash -LiteralPath $file.FullName).Hash) { throw "Bad file: $rel" }
    }
    $changed = Join-Path $root 'token-meter\metrics.ts'
    [IO.File]::AppendAllText($changed, 'edit')
    Expect-Conflict Uninstall
    if (!(Test-Path -LiteralPath (Join-Path $root 'autopilot\server.js'))) { throw 'Partial removal' }
    [IO.File]::Copy((Join-Path $pack 'plugins\token-meter\metrics.ts'), $changed, $true)
    & $installer Uninstall
    & $installer Uninstall
    if (@(Get-ChildItem -Force -LiteralPath $root).Count -ne 1 -or [IO.File]::ReadAllText((Join-Path $root 'unrelated\init.ts')) -ne 'existing') { throw 'Bad cleanup' }
    $env:XDG_CONFIG_HOME = $null
    & $installer Install
    if (!(Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.config\opencode\plugins\mission-control\plugin.toml'))) { throw 'Wrong default path' }
    & $installer Uninstall
    Write-Host 'PASS: checksum, paths, 37 files, server imports, conflicts, repeated install/removal, unrelated plugins'
} finally {
    $env:XDG_CONFIG_HOME = $beforeConfig
    $env:USERPROFILE = $beforeHome
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Recurse -Force }
}
