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
$fileCount = 82
function Expect-Conflict($action) {
    try { & $installer $action } catch {
        if ($_.Exception.Message -match 'left intact') { return }
        throw
    }
    throw "Expected conflict during $action"
}
function Assert-Package($folder, $count, $expectedVersion = $version) {
    $source = Join-Path $folder 'plugins'
    $contents = @(Get-ChildItem -LiteralPath $source -File -Recurse -Force)
    if ($contents.Count -ne $count) { throw 'Unexpected package contents' }
    foreach ($file in $contents) {
        $rel = $file.FullName.Substring($source.Length + 1)
        if ($file.Name -match '^(backend\.json|\.env.*|\.flightdeck-vector|\.opencode-plugin-pack)$') { throw "Unexpected profile data: $rel" }
        $installed = Join-Path $root $rel
        $hash = (Get-FileHash -LiteralPath $file.FullName).Hash
        if ((Get-FileHash -LiteralPath $installed).Hash -ne $hash) { throw "Bad file: $rel" }
        if ($file.Name -eq 'plugin.toml') {
            $marker = Join-Path $root (($rel -split '\\')[0] + '\.opencode-plugin-pack')
            $raw = [IO.File]::ReadAllText($marker)
            if ($raw.StartsWith('{')) {
                $index = $raw | ConvertFrom-Json
                if ($index.pack -ne $expectedVersion -or $index.files.PSObject.Properties[($rel -split '\\',2)[1]].Value -ne $hash) { throw "Bad index: $rel" }
            } elseif ($raw -ne $hash) { throw "Bad marker: $rel" }
        }
    }
}
try {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($zip, $temp)
    $payload = Join-Path $pack 'plugins\mirofish\review.js'
    $bytes = [IO.File]::ReadAllBytes($payload)
    [IO.File]::AppendAllText($payload, 'incomplete')
    try { & $installer Install; throw 'Unverified file accepted' } catch { if ($_.Exception.Message -notmatch 'Changed package file') { throw } }
    [IO.File]::Delete($payload)
    try { & $installer Install; throw 'Missing file accepted' } catch { if ($_.Exception.Message -notmatch 'Incomplete package') { throw } }
    if (Test-Path -LiteralPath $root) { throw 'Profile changed before package verification' }
    [IO.File]::WriteAllBytes($payload, $bytes)
    [void][IO.Directory]::CreateDirectory((Join-Path $root 'token-meter'))
    $conflict = Join-Path $root 'token-meter\init.ts'
    [IO.File]::WriteAllText($conflict, 'existing')
    Expect-Conflict Install
    if ((Test-Path -LiteralPath (Join-Path $root 'accelerator')) -or [IO.File]::ReadAllText($conflict) -ne 'existing') { throw 'Unsafe overwrite' }
    [IO.Directory]::Move((Join-Path $root 'token-meter'), (Join-Path $root 'unrelated'))
    & $installer Install
    & $installer Install
    Assert-Package $pack $fileCount
    node (Join-Path $PSScriptRoot 'installed.mjs') $root
    if ($LASTEXITCODE -ne 0) { throw 'Could not resolve installed plugins' }
    $changed = Join-Path $root 'token-meter\metrics.ts'
    [IO.File]::AppendAllText($changed, 'edit')
    Expect-Conflict Uninstall
    if (!(Test-Path -LiteralPath (Join-Path $root 'autopilot\server.js'))) { throw 'Partial removal' }
    [IO.File]::Copy((Join-Path $pack 'plugins\token-meter\metrics.ts'), $changed, $true)
    & $installer Uninstall
    & $installer Uninstall
    # Standalone copies have different ownership. Keep both on install and removal.
    $vector = Join-Path $root 'vector'
    $mirofish = Join-Path $root 'mirofish'
    [void][IO.Directory]::CreateDirectory($vector)
    [void][IO.Directory]::CreateDirectory($mirofish)
    [IO.File]::WriteAllText((Join-Path $vector '.flightdeck-vector'), 'standalone')
    [IO.File]::WriteAllText((Join-Path $mirofish 'backend.json'), 'private')
    & $installer Install
    if (!(Test-Path -LiteralPath (Join-Path $root 'swarm\server.js'))) { throw 'Missing core plugin' }
    & $installer Uninstall
    if ([IO.File]::ReadAllText((Join-Path $vector '.flightdeck-vector')) -ne 'standalone' -or
        [IO.File]::ReadAllText((Join-Path $mirofish 'backend.json')) -ne 'private') { throw 'Standalone configuration changed' }
    foreach ($folder in $vector,$mirofish) {
        if (@(Get-ChildItem -LiteralPath $folder -Force).Count -ne 1) { throw 'Standalone plugin modified' }
        Remove-Item -LiteralPath $folder -Recurse -Force
    }
    Write-Host 'PASS: standalone Vector and MiroFish preserved'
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
            '5a7f3cef2fae2f874ada88e8a52b7dde64b37b08fbcfff595cf9e94391b73c3c' { $from = '0.8.0'; $count = 52 }
            'ad7cb7482c5992d5571f05b5e7b18d2fe506816e60ee7f245685b0afe2cb6d6f' { $from = '0.8.1'; $count = 52 }
            'd42cf655f601eb6cff508fcfd68823381303983a728a689c74d3b556052dfbed' { $from = '0.9.0'; $count = 53 }
            '66f8bb4acaaf903dbb3a3ebcb219740d95c238932f8f07347c15aa2a3fe55b55' { $from = '0.10.0'; $count = 55 }
            '5a2a90955ae930c6e60b3d04f1635fb7f35742566c40048f67f5bdbf05eb682f' { $from = '0.11.0'; $count = 75 }
            'd3d5bac07976b4f06a2ba6ec0bd5df118c25ab126941cb48a93e1e4b84763183' { $from = '0.12.0'; $count = 81 }
            default { throw 'Unknown previous release archive' }
        }
        [IO.Compression.ZipFile]::ExtractToDirectory($previous, $temp)
        $old = Join-Path $temp "flightdeck-$from-windows"
        $oldInstaller = Join-Path $old 'Plugins.ps1'
        $config = Join-Path (Split-Path $root) 'opencode.jsonc'
        [IO.File]::WriteAllText($config, '{"plugins":[]}')
        $otherPlugin = Join-Path $root 'another-plugin'
        [void][IO.Directory]::CreateDirectory($otherPlugin)
        [IO.File]::WriteAllText((Join-Path $otherPlugin 'server.js'), 'existing')
        & $oldInstaller Install
        Expect-Conflict Install
        Assert-Package $old $count $from
        if ($count -lt 52 -and (Test-Path -LiteralPath (Join-Path $root 'injector'))) { throw 'Partial upgrade' }
        & $oldInstaller Uninstall
        & $installer Install
        Assert-Package $pack $fileCount
        & $installer Uninstall
        if (Test-Path -LiteralPath (Join-Path $root 'cortex')) { throw 'Cortex still installed' }
        if (Test-Path -LiteralPath (Join-Path $root 'injector')) { throw 'Injector still installed' }
        & $oldInstaller Install
        Assert-Package $old $count $from
        & $oldInstaller Uninstall
        if ([IO.File]::ReadAllText($config) -ne '{"plugins":[]}' -or [IO.File]::ReadAllText((Join-Path $otherPlugin 'server.js')) -ne 'existing') { throw 'Profile changed' }
        Remove-Item -LiteralPath $otherPlugin -Recurse -Force
        Write-Host "PASS: $from -> $version -> $from, verified files and markers, config and unrelated plugin preserved"
    }
    if (@(Get-ChildItem -Force -LiteralPath $root).Count -ne 1 -or [IO.File]::ReadAllText((Join-Path $root 'unrelated\init.ts')) -ne 'existing') { throw 'Bad cleanup' }
    $env:XDG_CONFIG_HOME = $null
    & $installer Install
    if (!(Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.config\opencode\plugins\mission-control\plugin.toml'))) { throw 'Wrong default path' }
    & $installer Uninstall
    Write-Host "PASS: checksum, paths, $fileCount files, server imports, conflicts, repeated install/removal, unrelated plugins"
} finally {
    $env:XDG_CONFIG_HOME = $beforeConfig
    $env:USERPROFILE = $beforeHome
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Recurse -Force }
}
