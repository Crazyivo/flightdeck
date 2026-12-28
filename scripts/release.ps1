#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot
$version = (Get-Content -Raw -LiteralPath (Join-Path $repo 'package.json') | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid version' }
$name = "flightdeck-$version-windows"
$dist = Join-Path $repo 'dist'
[void][IO.Directory]::CreateDirectory($dist)
$stage = Join-Path $dist ([guid]::NewGuid().ToString('N'))
$out = Join-Path $stage $name
$zip = Join-Path $dist "$name.zip"
$versions = Get-Content -Raw -LiteralPath (Join-Path $repo 'versions.json') | ConvertFrom-Json
if ($versions.version -ne $version -or !(Select-String -LiteralPath (Join-Path $repo 'token-meter\updates.js') -SimpleMatch "current = '$version'")) { throw 'Version mismatch' }
node (Join-Path $PSScriptRoot 'vector.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Could not bundle Vector' }
$files = @{
    'vector' = 'package.json','server.js','THIRD_PARTY.txt','gui/init.ts','gui/view.ts','gui/types.ts','gui/plugin.toml','gui/tsconfig.json'
    'mirofish' = 'package.json','chat.js','engine.js','review.js','server.js','opencode_review.py','LICENSE','NOTICE.txt','gui/init.ts','gui/panel.ts','gui/plugin.toml','gui/tsconfig.json'
    'injector' = 'package.json','server.js','gui/init.ts','gui/prompt.ts','gui/plugin.toml','gui/tsconfig.json'
    'cortex' = 'package.json','memory.js','server.js','gui/init.ts','gui/view.ts','gui/plugin.toml','gui/tsconfig.json'
    'accelerator' = 'package.json','project.js','discovery.js','context.js','insights.js','run.js','server.js','gui/init.ts','gui/plugin.toml','gui/tsconfig.json','gui/view.ts','gui/advisor.ts','gui/activation.js'
    'autopilot' = 'package.json','run.js','server.js','gui/init.ts','gui/plugin.toml','gui/tsconfig.json','gui/budget.ts','gui/view.ts'
    'swarm' = 'package.json','team.js','adaptive.js','intelligence.js','checkpoint.js','server.js','gui/init.ts','gui/plugin.toml','gui/tsconfig.json','gui/map.ts','gui/panel.ts','gui/state.ts'
    'mission-control' = 'init.ts','plugin.toml','sessions.ts','tsconfig.json','view.ts'
    'token-meter' = 'init.ts','plugin.toml','metrics.ts','panels.ts','preferences.ts','package.json','server.js','pricing.js','updates.js','update.ps1','versions.json'
}
try {
    [void][IO.Directory]::CreateDirectory($out)
    $hashes = [ordered]@{}
    foreach ($file in 'Install.bat','Uninstall.bat','Plugins.ps1','README.txt') {
        $src = Join-Path $repo "windows\$file"
        $text = [IO.File]::ReadAllText($src) -replace '\r?\n', "`r`n"
        [IO.File]::WriteAllText((Join-Path $out $file), $text, [Text.UTF8Encoding]::new($file -eq 'README.txt'))
    }
    foreach ($plugin in $files.Keys) {
        $hashes[$plugin] = [ordered]@{}
        $src = Join-Path $repo $plugin
        if ($plugin -eq 'mission-control') { $src = Join-Path $src 'gui' }
        foreach ($file in $files[$plugin]) {
            $dest = Join-Path $out "plugins\$plugin\$file"
            [void][IO.Directory]::CreateDirectory((Split-Path $dest))
            $from = if ($plugin -eq 'vector' -and $file -in 'server.js','THIRD_PARTY.txt') { Join-Path $dist 'vector' } else { $src }
            if ($file -eq 'versions.json') { continue }
            [IO.File]::Copy((Join-Path $from $file), $dest)
            $hashes[$plugin][$file.Replace('/','\')] = (Get-FileHash -LiteralPath $dest).Hash
            if ($file -like '*plugin.toml' -and !(Select-String -LiteralPath $dest -SimpleMatch ('version = "' + $versions.plugins.$plugin + '"'))) { throw "Wrong version for $plugin" }
        }
    }
    # The release asset digest covers this index. It enumerates everything
    # except itself, so an incomplete plugin can never be staged as complete.
    $versions | Add-Member -NotePropertyName files -NotePropertyValue $hashes
    [IO.File]::WriteAllText((Join-Path $out 'plugins\token-meter\versions.json'), ($versions | ConvertTo-Json -Depth 5))
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    if (Test-Path -LiteralPath $zip) { [IO.File]::Delete($zip) }
    [IO.Compression.ZipFile]::CreateFromDirectory($stage, $zip)
    $hash = (Get-FileHash -LiteralPath $zip).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText("$zip.sha256", "$hash  $name.zip`n")
    Write-Host "$hash  $zip"
} finally {
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
}
