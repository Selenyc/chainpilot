#requires -Version 5.1
[CmdletBinding()]
param(
    [string]$PackageDir,
    [switch]$PackageOnly
)
Set-StrictMode -Version Latest
if (!$PackageDir) {$PackageDir=Join-Path $PSScriptRoot '..\dist-release'}
$ErrorActionPreference='Stop'
function Assert-SetupTest {
    param([bool]$Condition,[string]$Message)
    if (!$Condition) {throw $Message}
}
function Assert-SetupFailure {
    param([scriptblock]$Action,[string]$Pattern)
    try { & $Action | Out-Null }
    catch {
        if ($_.Exception.Message -match $Pattern) {return}
        throw
    }
    throw "预期命令失败，未收到 $Pattern"
}

$version=([IO.File]::ReadAllText((Join-Path $PSScriptRoot '..\package.json')) | ConvertFrom-Json).version
$name="chainpilot-v$version-windows-x64-portable.zip"
$archive=Join-Path $PackageDir $name
$checksum=[IO.File]::ReadAllText((Join-Path $PackageDir 'SHA256SUMS.txt')).Trim()
$digest=(Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash
Assert-SetupTest ($checksum -eq "$digest  $name") '压缩包摘要不匹配'
Import-Module (Join-Path $PSScriptRoot '..\setup\Deployment.psm1') -Force
$parent=[IO.Path]::GetTempPath()
$work=New-WorkDirectory $parent
$previous=$env:CHAINPILOT_CONFIG_DIR
try {
    $bundle=Join-Path $work '解压 & source'
    $module=Get-Module Deployment
    & $module { param($File,$Folder) Expand-VerifiedArchive $File $Folder } $archive $bundle
    $installScript=Join-Path $bundle 'setup.ps1'
    $app=Join-Path $work 'ChainPilot & App'
    $exe=Join-Path $bundle 'chainpilot.exe'
    Assert-SetupTest ([Diagnostics.FileVersionInfo]::GetVersionInfo($exe).ProductVersion -eq $version) '程序版本不匹配'
    foreach ($file in 'AGENTS.md','setup.ps1','setup\Deployment.psm1','setup\catalog.json','README.zh-CN.md','config.example.json') {
        Assert-SetupTest ([IO.File]::Exists((Join-Path $bundle $file))) "缺少 $file"
    }
    $parseErrors=$null
    [void][Management.Automation.Language.Parser]::ParseFile($installScript,[ref]$null,[ref]$parseErrors)
    Assert-SetupTest (!$parseErrors.Count) 'PowerShell 语法检查失败'
    $module=Import-Module (Join-Path $bundle 'setup\Deployment.psm1') -PassThru -Force
    Assert-SetupFailure { & $module {param($f) Test-FileDigest $f ('0'*64)} $archive } 'SHA-256'
    foreach ($bad in '../escape','a/../../escape','C:\escape','\escape','aux.txt','a/b:stream','a/.. /b') {
        Assert-SetupFailure { & $module {param($s) Assert-ArchiveName $s} $bad } '路径不安全'
    }
    Assert-SetupFailure { Remove-WorkDirectory $bundle $parent } '临时目录不匹配'
    Assert-SetupFailure { Get-LocalDirectory 'C:\' } '整个磁盘'
    Assert-SetupFailure { Get-LocalDirectory '\\server\share\tools' } '绝对路径'
    Assert-SetupTest ((Get-LocalDirectory 'D:\ChainPilot\') -eq 'D:\ChainPilot') '自定义安装目录规范化失败'
    Assert-SetupTest ((Get-LocalDirectory ($app+'\')) -eq $app) '带空格的安装目录规范化失败'
    # Exercise fresh package configuration without executing a helper or using the network.
    foreach ($id in 'genshin','zzz') {
        $fake=Join-Path $work "fake-$id"
        [void][IO.Directory]::CreateDirectory($fake)
        [IO.File]::WriteAllText((Join-Path $fake 'demo.exe'),'fixture')
        $zip=Join-Path $work "$id.zip"
        [IO.Compression.ZipFile]::CreateFromDirectory($fake,$zip)
        $tool=Join-Path $work ('tools\'+$id)
        $game=Join-Path $work "游戏 ' 测试.exe"
        $item=[pscustomobject]@{id=$id;markers=@('demo.exe');games=@($game)}
        $asset=[pscustomobject]@{repo='test/test';tag='v1.0';asset='demo.zip';sha256=$digest;path=$zip}
        & $module {
            param($Item,$Asset,$Destination)
            function Receive-VerifiedFile {param($Asset,$Folder) return $Asset.path}
            Install-Assistant $Item $Asset $Destination
        } $item $asset $tool
        $receipt=[IO.File]::ReadAllText((Join-Path $tool 'chainpilot-install.json')) | ConvertFrom-Json
        Assert-SetupTest ($receipt.sha256 -eq $digest) '缺少安装记录'
        if ($id -eq 'genshin') {
            $cfg=[IO.File]::ReadAllText((Join-Path $tool 'User\config.json')) | ConvertFrom-Json
            Assert-SetupTest ($cfg.genshinStartConfig.installPath -eq $game) 'BetterGI 路径失效'
        } else {
            $cfg=[IO.File]::ReadAllText((Join-Path $tool 'config\01\game_account.yml'))
            Assert-SetupTest ($cfg.Trim() -eq ("game_path: '"+$game.Replace("'","''")+"'")) '一条龙路径失效'
        }
        Assert-SetupFailure {Install-Assistant $item $asset $tool} '目录已存在'
    }
    $testFiles=Join-Path $work 'backup-test'
    Install-ChainPilotFiles $bundle $testFiles
    $readme=Join-Path $testFiles 'README.md'
    [IO.File]::WriteAllText($readme,'earlier')
    Assert-SetupFailure { Install-ChainPilotFiles $bundle $testFiles } 'Upgrade'
    Install-ChainPilotFiles $bundle $testFiles -Upgrade
    $backups=@(Get-ChildItem -LiteralPath (Join-Path $testFiles 'backups') -Recurse -File)
    Assert-SetupTest ($backups.Count -eq 1 -and [IO.File]::ReadAllText($backups[0].FullName) -eq 'earlier') '升级前的文件备份丢失'
    Write-Host "PASS PowerShell $($PSVersionTable.PSVersion) / package, paths, checksums, fresh assistant configuration and file backup"
    $principal=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if ($PackageOnly -or $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        Write-Host 'The CLI requires an ordinary interactive user. Skipping the isolated CLI test on elevated runners or with -PackageOnly.'
        return
    }
    $env:CHAINPILOT_CONFIG_DIR=Join-Path $work '独立配置'
    $config=Join-Path $env:CHAINPILOT_CONFIG_DIR 'config.json'
    $sample=Join-Path $work '样本'
    [void][IO.Directory]::CreateDirectory($sample)
    foreach ($file in 'StarRail.exe','m7a.exe') {
        [IO.File]::WriteAllText((Join-Path $sample $file),'not executable')
    }
    $opts=@{InstallDir=($app+'\');Isolated=$true;Json=$true}
    Assert-SetupFailure { & $installScript @opts -Mode Apply -AllowElevatedWake } 'AllowElevatedWake'
    Assert-SetupFailure { & $installScript @opts -Mode Wake -AllowElevatedWake } '隔离测试'
    Write-Host 'Testing isolated plan and first installation...'
    $plan=& $installScript @opts -Mode Plan -Roots $sample | ConvertFrom-Json
    Assert-SetupTest (!$plan.app_installed -and !(Test-Path -LiteralPath $app) -and !(Test-Path -LiteralPath $config)) '检查阶段修改了安装或配置'
    Assert-SetupTest (@($plan.report.items | Where-Object state -eq available).Count -eq 1) '未正确识别样本'
    Assert-SetupTest ($plan.next_actions.action -contains 'install_app' -and $plan.next_actions.action -contains 'add_disabled_step') '预检缺少下一步'
    $main=& $installScript @opts -Mode Apply -AppOnly -Roots $sample | ConvertFrom-Json
    Assert-SetupTest ($main.app_installed -and !(Test-Path -LiteralPath $config)) '仅安装程序时不应生成步骤'
    Assert-SetupFailure {& $installScript @opts -Mode Apply -AppOnly -InstallTools} 'AppOnly'
    $a=& $installScript @opts -Mode Apply -Roots $sample | ConvertFrom-Json
    Assert-SetupTest ($a.next_actions.action -contains 'interactive_trial_only' -and !$a.report.schedule.allow_elevated) '缺少用户试跑提示'
    Assert-SetupTest ($a.app_installed -and $a.report.step_count -eq 1 -and !$a.report.enabled_count -and !$a.report.schedule.enabled) '新安装应默认停用'
    Write-Host 'Testing replay, activation and rollback...'
    $localScript=Join-Path $app 'setup.ps1'
    $b=& $localScript @opts -Mode Apply | ConvertFrom-Json
    Assert-SetupTest (!$b.report.changes.Count -and $b.report.step_count -eq 1) '重复安装改变了配置'
    Assert-SetupFailure {& $localScript @opts -Mode Apply -EnableWake} '隔离测试'
    Assert-SetupFailure {& $localScript @opts -Mode Apply -Weekdays 3 -Daily} '只能选一种'
    Assert-SetupFailure { & $localScript @opts -Mode Apply -Games starrail -Ready starrail } 'AllowElevatedWake'
    foreach ($file in 'ZenlessZoneZero.exe','OneDragon-Launcher.exe') {
        [IO.File]::WriteAllText((Join-Path $sample $file),'not executable')
    }
    $c=& $localScript @opts -Mode Apply -Roots $sample -Games zzz -Ready zzz -Time '06:07' -Weekdays 5,1,5 | ConvertFrom-Json
    Assert-SetupTest ($c.report.enabled_count -eq 1 -and ($c.report.schedule.weekdays -join ',') -eq '1,5' -and $c.report.schedule.time_hhmm -eq '06:07' -and !$c.report.wake_matches) '确认启用或设置时间失败'
    $d=& $localScript @opts -Mode Rollback | ConvertFrom-Json
    Assert-SetupTest ($d.report.enabled_count -eq 0 -and $d.report.schedule.time_hhmm -eq '' -and !$d.report.schedule.weekdays.Count) '配置回退失败'
    Write-Host 'Testing moved paths and repair...'
    $new=Join-Path $work '移动后'
    [void][IO.Directory]::CreateDirectory($new)
    [IO.File]::Move((Join-Path $sample 'm7a.exe'),(Join-Path $new 'm7a.exe'))
    $diag=& $localScript @opts -Mode Doctor | ConvertFrom-Json
    Assert-SetupTest ($diag.report.missing_steps.Count -eq 1 -and $diag.report.missing_steps[0] -eq 1) '未报告移动的程序'
    $fix=& $localScript @opts -Mode Repair -ToolPaths @{starrail=$new} | ConvertFrom-Json
    Assert-SetupTest (!$fix.report.missing_steps.Count -and !$fix.report.enabled_count -and $fix.report.changes[0] -eq 'repair:starrail') '修复未生效'
    [IO.File]::AppendAllText($config,' ')
    Assert-SetupFailure {& $localScript @opts -Mode Rollback} '没有与当前配置对应的备份'
    Write-Host 'PASS isolated CLI / plan, install, replay, custom paths, consent, wake guard, rollback, doctor, repair and manual edits'
} finally {
    $env:CHAINPILOT_CONFIG_DIR=$previous
    Remove-WorkDirectory $work $parent
}
