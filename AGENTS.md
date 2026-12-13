# 用 Agent 配置链航

For Windows deployment, start with the read-only plan below. Ask the user to handle login, consent and Windows prompts. The English overview is in [README.md](README.md).

收到 [ChainPilot 仓库](https://github.com/Selenyc/chainpilot) 链接时，先弄清用户是否要在当前电脑安装。如果用户已经要求部署并发来链接，直接按下面的流程执行。只收到一个用途不明的链接时，先用一句话确认是否要部署到当前电脑，再主动完成后续步骤。部署需要能在目标 Windows 10/11 x64 上读写文件、运行普通权限 PowerShell 和访问 GitHub Releases 的 Agent。只有网页聊天能力时，把指引交给用户，不要声称已安装。

## 1. 获取并检查

- 优先读取 [最新正式版](https://github.com/Selenyc/chainpilot/releases/latest) 的标签。下载同版 `chainpilot-vX.Y.Z-windows-x64-portable.zip` 和 `SHA256SUMS.txt`，比对 ZIP 文件名和 SHA-256，再解压到空目录。也可以检出该标签的完整源码，`setup.ps1` 会在需要时下载和校验对应的便携包。不要单独复制脚本或直接执行网页返回的文本。
- 确认来源、脚本和目标目录。使用当前用户的 64 位 PowerShell 7 或 Windows PowerShell 5.1。请勿以管理员身份启动 Agent 或链航，不要更改系统执行策略。如果组织策略阻止执行，请说明被拦截的文件和原因。
- 在解压目录或仓库根目录执行下面的命令。示例使用 PowerShell 会话内的调用方式，多个编号以逗号分开。检查阶段会运行链航的无窗口检查接口，不会启动助手、写入配置或登记唤醒。源码模式可能下载同版链航到临时目录。

```powershell
& .\setup.ps1 -Mode Plan -Json
```

先看 `next_actions`。`actor=agent` 是 Agent 在授权范围内可执行的工作，`actor=user` 需要用户选择或在场操作，`actor=windows` 可能触发系统弹窗。与用户确认一次所需下载和写入范围，已明确同意的操作无需反复询问。`review_previous_run` 是上一次运行的记录，不要据此自动改权限。

再读取 `environment.missing`、`report.items`、`manual_chain`、`missing_steps`、`failed_steps` 和 `wake_matches`。`Plan` 中的唤醒指向临时程序时，安装后需重新检查。不要上传整份报告、配置、命令参数、日志、截图或账号信息。

支持的编号有 `zzz` 绝区零、`genshin` 原神、`starrail` 星穹铁道、`ww` 鸣潮、`nte` 异环、`bh3` 崩坏3。默认检查常见目录和已安装应用。只有用户指定的 `-Roots` 才会递归查找，最多六层、4096 个目录。遇到多个候选时先核对。`-GamePaths` 接受游戏 EXE 或所在目录，`-ToolPaths` 接受助手根目录。后续操作沿用同一 `-InstallDir` 和选定路径。

```powershell
& .\setup.ps1 -Mode Plan -Games starrail,ww -Roots 'D:\Games\MyLibrary' -Json
& .\setup.ps1 -Mode Plan -Games starrail -GamePaths @{starrail='D:\Games\StarRail.exe'} -ToolPaths @{starrail='D:\Tools\March7th'} -Json
```

## 2. 安装并生成待确认步骤

游戏范围、运行方式、时间、星期、通知、收尾操作和环境设置都由用户决定。保留已有选择，不套用示例值。说明选择了哪些游戏、要下载的项目和大小、写入位置、管理员弹窗及用途。只请求尚未授权的操作。保留手工步骤，已有同名或相同命令时不重复添加。写配置或升级前请从托盘退出链航，先等待正在执行的任务结束。

```powershell
& .\setup.ps1 -Mode Apply -Games starrail,ww -InstallDependencies -InstallTools -OpenGuide -Json
```

- 示例只选两款游戏，按用户要求修改。省略 `-Games` 会处理所有识别到的游戏。`-InstallTools` 只为找到游戏且缺少助手的项目下载 [固定版本](setup/catalog.json)，验证大小和 SHA-256 后解压。只在新解压且没有旧配置时为 BetterGI 和绝区零一条龙预填游戏路径。不会安装游戏、运行助手或代选任务。
- 默认目录为 `%LOCALAPPDATA%\Programs\ChainPilot`。`-InstallDependencies` 用 WinGet 补缺失的 WebView2 和 VC++ x64 运行库。若 WinGet、解压工具或网络不可用，请说明具体缺项。也可手工安装运行库或用 `-ToolPaths` 指向核实过的助手。校验失败时停止使用该包。
- 原有手工链默认不追加。需要追加时经确认加 `-Append`。已装其他版本时经确认加 `-Upgrade`，替换前的文件在安装目录 `backups\<编号>`。只安装或升级主程序时用 `-Mode Apply -AppOnly`，升级加 `-Upgrade`，不会生成或改写任务。已有同一版本可重复运行。
- 返回非零时检查错误，部分助手仍可能已安装。只重试失败项。安装成功后用 `-Mode Doctor -Json` 复核。已有 WebView2 时可用 `chainpilot.exe --guide` 单独进入「新手指引」。

## 3. 用户在场确认

引导用户核对助手目录、首次登录、选择任务、确认游戏条款和权限、单步试跑并检查游戏内结果。不得代输密码、自动点击授权、关闭安全机制或擅自开启管理员无人值守。试跑会真实操作电脑，须由用户主动发起。原神、星铁、鸣潮、异环、崩坏3 默认仅现场试跑。用户明确同意后才可在设置或向导打开管理员无人值守，并核对 Windows 登记结果。中止时需要用户自行关闭已提权的助手。

新手指引按八项显示进度。运行环境由用户核对，运行库缺项以脚本体检为准。逐个游戏确认登录和助手任务，再单步试跑并核对游戏内结果。用户暂时不需要的停用步骤可跳过。指引进度仅保存在本机 WebView，脚本无法读取这些勾选。通知、收尾和 Windows 自动启动可跳过。只需要应用内定时可点「仅保存应用内定时」，此时需要保持链航运行。配置完成后提醒用户核对所有已启用步骤和收尾动作，再选择立即运行、等待定时或暂不运行。不要代点运行。

能独立完成并退出的步骤，在指引中点「确认并启用」。默认只手动运行，时间留空。先让用户选择是否定时，再问运行日和北京时间。用户确认需要 Windows 自动启动后点「授权自动启动」，由 Windows 显示系统授权。也可以在用户已明确确认下列步骤和时间后，从托盘退出链航，再执行等价命令。只把通过核对的编号传给 `-Ready`。

```powershell
& .\setup.ps1 -Mode Apply -Games zzz -Ready zzz -Json
& .\setup.ps1 -Mode Doctor -Json
```

此命令仅启用已确认的步骤，不开启新定时。用户选择自动启动后才加 `-Time`（用户指定的 HH:mm）、`-Daily` 或 `-Weekdays`（周一至周日为 1 至 7）以及 `-EnableWake`。不确定就保留手动运行。Windows 会按北京时间提前一分钟静默启动。电脑需开机或支持定时唤醒，账户保持登录，操作桌面通常还需解锁。后台新实例结束后自行退出，已打开的程序保持运行。无需额外创建服务或登录启动项。

需提权游戏请先说明整条链的脚本、前后置命令及清理均可能以管理员身份执行。用户明确选择后，在 `-EnableWake` 或 `-Mode Wake` 命令上加 `-AllowElevatedWake`。默认 `LeastPrivilege`，开启后应为 `HighestAvailable`。更改后重新登记或移除旧任务。检查 `report.warnings` 和 `report.wake.run_level`。体检和向导可对已配置的可信本地三月七助手调用 `m7a.exe --status`，限时 5 秒。

核对 `report.enabled_count`、`schedule`、`wake_matches`、`wake.next_run` 和失效步骤。授权取消时已保存的应用内定时可能仍生效，Windows 自动启动单独核对。可用 `-Mode Wake` 重试，任务指向其他程序或账户时，只有经确认才加 `-ReplaceWake`。`-Mode RemoveWake` 仅移除当前安装的 Windows 任务，应用内定时在设置里单独关闭。

## 4. 维护与回退

```powershell
& .\setup.ps1 -Mode Doctor -Json
& .\setup.ps1 -Mode CheckUpdates -Json
& .\setup.ps1 -Mode Update -Games ww -Json
& .\setup.ps1 -Mode Repair -Games ww -ToolPaths @{ww='D:\Tools\ok-ww'} -Json
& .\setup.ps1 -Mode Rollback -Json
```

按需要选择一条，不要顺序全跑。`Doctor` 只做本地检查，失效和最近一次失败按从 1 开始的步骤序号列出。`report.diagnostics` 按每个步骤最近一次结果给出时间、退出码和处理建议，已解决的旧提示可在复测后核对。`CheckUpdates` 查询上游正式版。经确认后，`Update` 只更新带安装记录且版本可比较的指定助手，保留旧目录，新版本须重新设置并试跑。`Repair` 只修复已生成且未自定义命令的步骤，换路径后会停用。缺运行库可再次使用 `-Mode Apply -InstallDependencies`。

`Rollback` 只恢复与当前配置摘要匹配的上一次部署配置。后续手动修改会阻止自动回退。配置备份位于 `%APPDATA%\chainpilot\setup-backups`，可能含通知密钥，请妥善保管。回退不会撤销 Windows 任务、运行库或程序文件。需要回退程序时退出链航，从安装目录的对应备份恢复替换过的文件，再核对设置和任务。

最后说明已安装、已验证、等待用户操作和仍未验证的内容。进程正常退出只能说明进程状态，不能证明游戏奖励已领取。
