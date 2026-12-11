# 用 Agent 配置 ChainPilot

面向能在目标 Windows 电脑上读文件、运行命令的 Agent。用户只要提供仓库链接和想接入的游戏。先读本页，再用同一次检出中的 [配置清单](game-setup/games.json) 和 [配置脚本](game-setup/Setup-ChainPilot.ps1)。

## 先确认用户要配哪些游戏

如果用户还没选，问一次，支持多选。用户已给出明确名单时直接采用名单。

| 游戏 | ID | 上游工具 |
| --- | --- | --- |
| 原神 | `genshin` | BetterGI |
| 绝区零 | `zzz` | ZenlessZoneZero-OneDragon |
| 崩坏：星穹铁道 | `hsr` | March7thAssistant |
| 鸣潮 | `ww` | ok-wuthering-waves |
| 异环 | `nte` | ok-nte |
| 崩坏3 | `hi3` | MAA_bbb |

## 预览，再应用

目标机器需要 Windows x64、Edge WebView2 和 PowerShell 7.5 或更新版本。用该电脑上的 PowerShell 7 运行，示例选了三款。`-Games` 传一个逗号分隔字符串。

~~~powershell
pwsh -NoLogo -NoProfile -NonInteractive -File .\game-setup\Setup-ChainPilot.ps1 -Games genshin,hsr,ww
pwsh -NoLogo -NoProfile -NonInteractive -File .\game-setup\Setup-ChainPilot.ps1 -Games genshin,hsr,ww -Apply
~~~

1. 先读预览的 JSON。`reused` 表示找到本机工具，`download_required` 表示应用时会从清单指定的上游 Release 下载。ChainPilot 本体也按同一规则处理。常见程序目录之外的安装、出现多份工具或使用备用版时，先查找本机路径，必要时请用户选一个，然后用 `-PathsFile` 传 JSON 对象，例如 `{"ww":"D:\\Tools\\ok-ww"}`。请传程序所在目录。待下载的鸣潮默认中国版，国际服可传 `-WwRegion Global`。已找到的本机版本优先复用。
2. 应用前等正在运行的任务结束，再从托盘正常退出 ChainPilot。脚本会核验下载文件的 SHA-256 并解压到独立目录，备份后合并步骤。若默认配置目录改变过，沿用同一个 `CHAINPILOT_CONFIG_DIR`，也可明确指定 `-ConfigDirectory`。用 `-InstallDirectory` 指定便携包目录时传绝对路径。
3. 读取 `results`。`added_disabled` 是新增且停用的任务，`existing` 表示沿用了已有任务，`blocked` 说明相应工具卡住了。退出码 2 仍可能已经导入其他游戏，请看各项结果。`chainpilot_path` 是启动用的路径。原有步骤顺序和设置保留，已有配置的备份路径见 `backup_path`。如需撤销，退出托盘后将该备份恢复为同目录的 `config.json`。

## 试跑和汇报

- 游戏本体和首次游戏登录由用户操作。复用工具保持现有的任务选择、账号和通知设置。新工具先按清单里的推荐日常准备。需要在工具里设置游戏路径、选择日常或完成上游首次使用提示时，Agent 可协助操作工具界面，账号登录、验证码、上游确认和 UAC 交给用户。
- 打开清单中的 `recommendation` 查看各游戏首次设置。尤其要检查上游的结束动作。原神和崩坏3要让工具在结束后退出，系统关机、重启或休眠动作保持关闭。三月七的推荐命令已为本次运行关闭结束动作。
- 按返回的路径启动 ChainPilot，并对所选游戏逐个点「试跑」。停用任务也可以试跑。试跑会占用游戏和桌面，用户尚未同意现在运行时先确认时间。运行游戏时避免同时启动相同工具的另一轮。
- 汇报每款的实际进度。只有任务日志出现 **日常已跑完**，或已有手工步骤有等效的本轮完成证据，才能说日常成功。工具已启动、等待登录、日志缺少完成记录等都应写明。尚未试跑成功的新增任务保持停用。已通过的任务按用户要求启用，定时和唤醒时间由用户决定。
- 分享结果时只写状态和需要用户处理的步骤，账户、Webhook、截图和工具原始日志留在本机。

清单里的版本是此试用版锁定的下载目标，来源和 Hash 可逐项核对。游戏版本、显示设置、服务器刷新时间和现有配置仍以目标电脑的实际试跑为准。
