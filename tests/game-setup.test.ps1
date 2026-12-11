#requires -Version 7.5
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$source = Join-Path $PSScriptRoot '../game-setup'
$setup = Join-Path $source 'Setup-ChainPilot.ps1'
$temp = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath([IO.Path]::GetTempPath()))
$fixture = Join-Path $temp ('chainpilot-setup-test-' + [guid]::NewGuid().ToString('N'))
$null = [IO.Directory]::CreateDirectory($fixture)
$packages = (Get-Content -Raw -LiteralPath (Join-Path $source 'games.json') | ConvertFrom-Json -AsHashtable).packages

function Assert-That([bool] $Condition, [string] $Message) {
    if (!$Condition) { throw $Message }
}

function Write-Json([string] $Path, $Content) {
    [IO.File]::WriteAllText($Path, (ConvertTo-Json -InputObject $Content -Depth 30))
}

try {
    $gameIds = @($packages.Keys | Where-Object { $_ -ne 'chainpilot' })
    Assert-That (($gameIds -join ',') -eq 'genshin,zzz,hsr,ww,nte,hi3') 'Expected six selectable games.'
    foreach ($entry in $packages.Values) {
        Assert-That ($entry.sha256 -cmatch '^[0-9a-f]{64}$') "Invalid package digest: $($entry.name)."
    }
    $paths = [ordered]@{}
    foreach ($id in $packages.Keys) {
        $path = Join-Path $fixture "tools/$id with spaces"
        $null = [IO.Directory]::CreateDirectory($path)
        [IO.File]::WriteAllText((Join-Path $path $packages[$id].executables[0]), 'fixture executable')
        $paths[$id] = $path
    }
    $pathsFile = Join-Path $fixture 'paths.json'
    Write-Json $pathsFile $paths
    $configDir = Join-Path $fixture 'existing config'
    $null = [IO.Directory]::CreateDirectory($configDir)
    $configFile = Join-Path $configDir 'config.json'
    $installedDir = Join-Path $fixture 'managed downloads'
    $existing = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot '../config.example.json') |
        ConvertFrom-Json -AsHashtable
    $existing.schedule.enabled = $true
    $existing.schedule.time_hhmm = '09:17'
    $existing.extra_timestamp = '2026-11-01T02:30:00-08:00'
    $existing.steps[1].command = Join-Path $paths.ww 'ok-ww.exe'
    $existing.steps[1].name = 'Existing daily'
    Write-Json $configFile $existing
    $originalHash = (Get-FileHash -LiteralPath $configFile).Hash
    $setupArgs = @{
        Games = 'genshin,hsr,ww'
        PathsFile = $pathsFile
        ConfigDirectory = $configDir
        InstallDirectory = $installedDir
    }
    $preview = & $setup @setupArgs | ConvertFrom-Json
    Assert-That ($preview.results.Count -eq 4) 'Preview included an unselected game or missed a selection.'
    Assert-That (($preview.results | Where-Object id -eq 'ww').task -eq 'existing') 'Hand-written task was missed.'
    Assert-That ((Get-FileHash -LiteralPath $configFile).Hash -eq $originalHash) 'Preview changed config.'
    Assert-That (!(Test-Path -LiteralPath $installedDir)) 'Preview created a download folder.'

    $applied = & $setup @setupArgs -Apply | ConvertFrom-Json
    $new = Get-Content -Raw -LiteralPath $configFile | ConvertFrom-Json -DateKind String
    Assert-That ((Get-FileHash -LiteralPath $applied.backup_path).Hash -eq $originalHash) 'Backup differs from original.'
    Assert-That (($new.steps.id -join ',') -eq 'daily,maintenance,game-genshin,game-hsr') 'Unexpected task order.'
    Assert-That ($new.steps[0].enabled -and !$new.steps[2].enabled -and !$new.steps[3].enabled) 'Wrong enable states.'
    Assert-That ($new.schedule.enabled -and $new.schedule.time_hhmm -eq '09:17') 'Existing schedule changed.'
    Assert-That ($new.extra_timestamp -ceq '2026-11-01T02:30:00-08:00') 'An extension property changed.'
    Assert-That (($new.steps[2].args[-1]) -eq (Join-Path $paths.genshin 'BetterGI.exe')) 'Tool path lost its spaces.'
    Assert-That (Test-Path -LiteralPath $new.steps[2].args[4] -PathType Leaf) 'Saved runner path is missing.'
    Assert-That (Test-Path -LiteralPath (Join-Path (Split-Path $new.steps[2].args[4]) 'Run-Ok.py')) 'OK bootstrap missing.'
    $hash = (Get-FileHash -LiteralPath $configFile).Hash
    $second = & $setup @setupArgs -Apply | ConvertFrom-Json
    Assert-That (!$second.backup_path -and (Get-FileHash -LiteralPath $configFile).Hash -eq $hash) 'Retry changed config.'
    Write-Output 'PASS preview, selected subset, existing manual task, backup, schedule, and idempotence'

    $fresh = Join-Path $fixture 'fresh config'
    # Some complete OK archives ship the embedded app without the generic launcher.
    [IO.File]::Delete((Join-Path $paths.ww 'ok-ww.exe'))
    $python = Join-Path $paths.ww 'data/apps/ok-ww/python/python.exe'
    $entry = Join-Path $paths.ww 'data/apps/ok-ww/working/main.py'
    foreach ($file in @($python, $entry)) {
        [IO.Directory]::CreateDirectory((Split-Path $file)) | Out-Null
        [IO.File]::WriteAllText($file, 'fixture entry')
    }
    $all = & $setup -Games ($gameIds -join ',') -PathsFile $pathsFile -ConfigDirectory $fresh -InstallDirectory $installedDir -Apply |
        ConvertFrom-Json
    $steps = (Get-Content -Raw -LiteralPath $all.config_path | ConvertFrom-Json).steps
    Assert-That (($steps.id -join ',') -eq (($gameIds | ForEach-Object { "game-$_" }) -join ',')) 'Fresh config missed a game.'
    Assert-That (@($steps | Where-Object enabled).Count -eq 0) 'Fresh steps must all be disabled.'
    $wwStep = $steps | Where-Object id -eq 'game-ww'
    Assert-That ($wwStep.working_dir -eq $paths.ww -and $wwStep.args[-1] -eq [IO.Path]::GetFullPath($python)) 'Embedded OK entry or working directory is wrong.'
    Write-Output 'PASS fresh config contains all six disabled steps'

    $fixtureScripts = Join-Path $fixture 'scripts'
    $null = [IO.Directory]::CreateDirectory($fixtureScripts)
    foreach ($name in @('Setup-ChainPilot.ps1', 'Invoke-Game.ps1', 'Run-Ok.py')) {
        Copy-Item -LiteralPath (Join-Path $source $name) -Destination $fixtureScripts
    }
    $fixtureArchivePath = Join-Path $fixture 'fake download.zip'
    Compress-Archive -LiteralPath (Join-Path $paths.genshin 'BetterGI.exe') -DestinationPath $fixtureArchivePath
    function Invoke-WebRequest($Uri, $OutFile, $TimeoutSec, $MaximumRedirection) {
        Copy-Item -LiteralPath $fixtureArchivePath -Destination $OutFile
        (Get-Item -LiteralPath $OutFile).IsReadOnly = $true
    }
    # The same download/install path handles both the good archive and the wrong digest.
    $packages.genshin.prefixes = @('ChainPilot-No-Such-Tool-Fixture')
    $packages.genshin.sha256 = (Get-FileHash -LiteralPath $fixtureArchivePath).Hash.ToLowerInvariant()
    $packages.hi3.prefixes = @('ChainPilot-No-Such-Tool-Fixture')
    $fixtureManifest = Join-Path $fixtureScripts 'games.json'
    Write-Json $fixtureManifest @{ version = 1; packages = $packages }
    $fixtureOverrides = Join-Path $fixture 'download overrides.json'
    Write-Json $fixtureOverrides @{ chainpilot = $paths.chainpilot }
    $fixtureSetup = Join-Path $fixtureScripts 'Setup-ChainPilot.ps1'
    $downloadArgs = @{
        Games = 'genshin,hi3'
        PathsFile = $fixtureOverrides
        ConfigDirectory = (Join-Path $fixture 'download config')
        InstallDirectory = $installedDir
    }
    $downloaded = & $fixtureSetup @downloadArgs -Apply | ConvertFrom-Json
    Assert-That ($LASTEXITCODE -eq 2) 'Partial error should produce exit code 2.'
    $genshinResult = $downloaded.results | Where-Object id -eq 'genshin'
    Assert-That ($genshinResult.tool -eq 'installed') "Matching archive was not installed: $($genshinResult.message)"
    Assert-That (($downloaded.results | Where-Object id -eq 'hi3').message -match 'SHA-256 mismatch') 'Wrong digest was not rejected.'
    Assert-That (@((Get-Content -Raw -LiteralPath $downloaded.config_path | ConvertFrom-Json).steps).Count -eq 1) 'One failed tool should not prevent another game.'
    Assert-That (@(Get-ChildItem -LiteralPath $installedDir -Force -Directory -Filter '.staging-*').Count -eq 0) 'Staging folders were left behind.'
    Write-Output 'PASS checksum, extraction, isolated install, and partial failure'

    $testGameDir = Join-Path $fixture 'running game'
    $null = [IO.Directory]::CreateDirectory($testGameDir)
    $testGame = Join-Path $testGameDir 'chainpilot-fixture-tool.exe'
    Copy-Item -LiteralPath (Join-Path $env:SystemRoot 'System32\cmd.exe') -Destination $testGame
    $log = Join-Path $testGameDir 'result.log'
    $packages.genshin.executables = @('chainpilot-fixture-tool.exe')
    $packages.genshin.args = @('/d', '/c', 'run.cmd')
    $packages.genshin.logs = @('./result.log')
    $packages.genshin.start = 'started'
    $packages.genshin.done = 'finished'
    $packages.genshin.failure = 'failed'
    Write-Json $fixtureManifest @{ version = 1; packages = $packages }
    [IO.File]::WriteAllLines($log, @('started', 'finished'))
    $fixtureRunner = Join-Path $fixtureScripts 'Invoke-Game.ps1'
    $childScript = Join-Path $testGameDir 'run.cmd'

    $PSNativeCommandUseErrorActionPreference = $false
    [IO.File]::WriteAllText($childScript, '@exit /b 0')
    $stale = & (Join-Path $PSHOME 'pwsh.exe') -NoLogo -NoProfile -NonInteractive -File $fixtureRunner -Game genshin -Executable $testGame
    Assert-That ($LASTEXITCODE -eq 1 -and ($stale -join ' ') -match '缺少完成记录') 'Stale completion was counted as success.'

    [IO.File]::WriteAllLines($childScript, @('@echo off', 'echo started>>result.log', 'echo finished>>result.log', 'exit /b 0'))
    $passed = & (Join-Path $PSHOME 'pwsh.exe') -NoLogo -NoProfile -NonInteractive -File $fixtureRunner -Game genshin -Executable $testGame
    Assert-That ($LASTEXITCODE -eq 0 -and ($passed -join ' ') -match '日常已跑完') 'New completion was not recognized.'

    [IO.File]::WriteAllLines($childScript, @('@echo off', 'echo started>>result.log', 'echo failed>>result.log', 'echo finished>>result.log'))
    $failed = & (Join-Path $PSHOME 'pwsh.exe') -NoLogo -NoProfile -NonInteractive -File $fixtureRunner -Game genshin -Executable $testGame
    Assert-That ($LASTEXITCODE -eq 1 -and ($failed -join ' ') -match '日志记录了任务失败') 'A failed daily was counted as done.'
    Write-Output 'PASS stale log, fresh completion, and failure overriding completion'
} finally {
    if ([IO.Path]::GetDirectoryName($fixture) -eq $temp) { [IO.Directory]::Delete($fixture, $true) }
}
