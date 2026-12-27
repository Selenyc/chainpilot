# ChainPilot

[![CI](https://github.com/Selenyc/chainpilot/actions/workflows/ci.yml/badge.svg)](https://github.com/Selenyc/chainpilot/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Selenyc/chainpilot?label=release)](https://github.com/Selenyc/chainpilot/releases)
[![MIT](https://img.shields.io/badge/license-MIT-176557.svg)](LICENSE)

[English](README.md)

ChainPilot是一个 Windows 桌面自动化串行调度器。把程序和脚本排成一条任务链，手动或定时运行，在托盘查看入口，并在主窗口查看日志和历史战报。

## 第一次使用

解压便携包，在准备长期保存的文件夹里双击 `chainpilot.exe`。第一次打开就能选游戏。已有配置时，首页会优先显示需要处理的游戏或「修复自动运行」。点击提示即可继续，原有任务无需重建。

## 把链接发给 Agent

把下面这句话发给能操作目标 Windows 电脑的 Agent，即可开始部署。

> 请按 https://github.com/Selenyc/chainpilot 的 AGENTS.md 安装最新正式版。先检查这台电脑的游戏和助手，列出需要下载和授权的内容。保留已有任务，需要我登录、试跑或点 Windows 授权时打开新手指引。先让我选择手动或定时运行。如果选定时，再问我运行日、北京时间和是否授权 Windows 自动启动。最后复查结果。

[完整部署说明](AGENTS.md) 中列出了检查、安装、授权、更新和回退命令。在已校验的便携包或同版本源码目录，用普通权限的 64 位 PowerShell 7 或 Windows PowerShell 5.1 运行。第一行只检查。确认要安装后再执行第二行，示例选择星铁和鸣潮。

```powershell
.\setup.ps1 -Mode Plan -Json
.\setup.ps1 -Mode Apply -Games starrail,ww -InstallDependencies -InstallTools -OpenGuide
```

默认安装到 `%LOCALAPPDATA%\Programs\ChainPilot`。脚本只为已识别的游戏准备助手。新步骤默认停用，在「新手指引」里完成登录和单步试跑，确认能独立结束后再启用。需提权游戏默认仅现场试跑，定时权限须另行开启。自动启动使用当前登录账户，游戏操作通常需要桌面解锁。

新手指引可以查找本机游戏、连接已有助手，或按你选择的游戏下载并校验助手。打开助手完成登录和任务选择后，回到原页试跑。核对游戏内结果后再点启用。选择自动运行时，ChainPilot根据所选游戏申请权限并检查 Windows 的答复。也可选「只在我点的时候运行」。

## 下载便携包

从 [发布页](https://github.com/Selenyc/chainpilot/releases) 的同一版本下载 `chainpilot-v1.5.2-windows-x64-portable.zip` 和 `SHA256SUMS.txt`。用 PowerShell 计算 ZIP 的 SHA-256，与校验表中同名文件的值比对。

```powershell
Get-FileHash .\chainpilot-v1.5.2-windows-x64-portable.zip -Algorithm SHA256
Get-Content .\SHA256SUMS.txt
```

解压后双击 `chainpilot.exe`。需要 Windows 10 或 11 x64，以及 Microsoft Edge WebView2 Evergreen Runtime。未签名的版本可能触发 SmartScreen。先核对下载来源和 SHA-256，再决定是否继续运行。

## 首次配置

1. 在「任务链」里点「新增步骤」或「从模板新增」。填写程序的绝对路径，或 PATH 中的程序名。运行 PowerShell 脚本时，执行程序可填 `powershell.exe`，参数填 `["-NoProfile","-File","C:\\Scripts\\task.ps1"]`。
2. 「试跑」选择一个步骤。「一键运行全部」按顺序运行已启用步骤。「继续未完成」选择北京时间今天最近一次未成功的已启用步骤，包括未跑和有警告的步骤。「从此续跑」从所选位置开始。启用重试的游戏还可能带上环境准备和恢复，具体见下方运行规则。结果可在「实时日志」和「历史战报」中查看。
3. 在「环境与设置」里调整定时、开机自启、通知和收尾动作，改完会自动保存。关闭主窗口时会弹窗问你是缩小到托盘还是退出程序，可勾选「下次不再询问」，之后可在「环境与设置」里改回。任务运行或收尾倒计时期间退出会再要求确认一次。需要结束程序时，也可以在托盘菜单点「退出」。

也可以试用便携包里的示例。先从设置打开配置目录，然后从托盘退出ChainPilot。在备份现有配置后，将 `config.example.json` 复制到配置目录并改名为 `config.json`。重新打开ChainPilot，试跑示例步骤即可看到一行输出。

| 用途 | 默认位置 | 可覆盖的环境变量 |
| --- | --- | --- |
| 配置和历史 | `%APPDATA%\chainpilot\config.json`、`history.json` | `CHAINPILOT_CONFIG_DIR` |
| 已导入头像 | `%APPDATA%\chainpilot\icons` | 随配置目录变化 |
| 运行日志 | `%LOCALAPPDATA%\chainpilot\logs` | `CHAINPILOT_LOG_DIR` |
| 失败截图 | `%LOCALAPPDATA%\chainpilot\screenshots` | 使用 `LOCALAPPDATA` |

覆盖路径须为绝对路径。工作目录留空时，命令从配置目录启动。配置损坏时会备份为 `*.broken` 并回退到默认值。ChainPilot保留最近 200 次运行和 366 天窗口内的其他记录。磁盘日志可按需清理。头像可以通过文件选择器导入，也可以从执行程序提取图标。旧配置若指向外部图片，请重新选择该图片以导入。

## 运行规则

- 游戏步骤的重试次数设为 1 时，主命令失败后会按设置的间隔完整重跑一次，其他游戏不会因此重跑。已识别的游戏助手即使返回退出码 0，日志中明确的失败记录也会触发重试。请留意游戏内可能重复消耗的资源。
- 「试跑」「继续未完成」「从此续跑」选中了已启用且重试次数大于 0 的游戏时，如果同时启用了 `01-prepare` 和 `09-finish`，ChainPilot 会在整组任务开始前执行一次准备，结束后执行一次恢复。准备开始后中止运行，也会尝试执行恢复步骤。
- 定时整链可在其他游戏结束后，对有明确启动失败记录的游戏自动补跑一次。这个选项默认关闭，可在「定时与唤醒」中开启。需要独立客户端处理仍然失败的步骤时，参见[定时补跑接口](docs/retry-interface.md)。
- 每步可以设置前置命令、主命令和后置命令。前后置由 `cmd.exe` 执行。超时分别应用到每次调用。前置命令失败时跳过主命令。后置命令仍会执行，已中止时跳过。仅主命令会重试。
- 单步用完重试后失败，整链继续运行后续已启用步骤。默认会等待同一 Job Object 中的后代进程，超时或中止时会结束该进程树。开启 `detached_children` 后，主程序退出即继续，不等待已脱离后台进程。
- 可选的残留进程清理按完整的 `.exe` 文件名匹配，限于同一用户与会话。当前会话里与清理项同名的其他程序也可能被结束。
- 「环境与设置」会自动保存。开关和选项立即生效，输入框在暂停输入或离开时保存。内容无效或写入失败时，切页前会提示你处理未保存的修改。
- 定时运行使用北京时间。修改时间或星期后，如需同步 Windows 计划任务，请在设置里单独授权更新自动启动。Windows 提前一分钟静默启动ChainPilot，定时任务和倒计时结束后退出，正在查看的窗口会保留。注册或移除时需要管理员确认。默认使用已登录用户的普通权限。能否从休眠唤醒取决于 Windows 和硬件的唤醒计时器。星期留空表示每天。
- 收到定时触发时若正在运行或倒计时，会等到当天空闲再启动。运行线程启动后才消耗当天名额。错过的触发不补跑。应用管理的 Windows 唤醒任务是 `\\ChainPilot\\DailyWake`。修改权限或实例策略后，请在设置中重新登记。旧版停用任务统一使用 `ChainPilot停止`、`ChainPilot单独运行` 和 `ChainPilot启动` 这三个名称。
- 失败截图默认关闭。全局和步骤开关同时打开时，失败、超时或强制结束前仅截取主屏，保存在默认日志旁的本机 `screenshots` 目录，默认保留 14 天。静音、HDR 和蓝牙只做尽力恢复，强制结束ChainPilot或设备变动时可能无法恢复。
- 整链成功后才执行收尾动作，倒计时可设为 5 至 3600 秒，期间可取消。`sleep` 对应 Windows 休眠，是否可用取决于系统电源设置。单步试跑只记结果，不触发完成通知或收尾动作。

## 支持的游戏助手

ChainPilot可以单独编排任意程序和脚本。下列助手按需从各自的 GitHub Releases 下载，便携包内不包含游戏或助手。使用前请检查项目许可、游戏条款和账号风险。

| 编号 | 游戏 | 上游项目 | 常用入口 |
| --- | --- | --- | --- |
| `zzz` | 绝区零 | [OneDragon](https://github.com/OneDragon-Anything/ZenlessZoneZero-OneDragon) | `OneDragon-RuntimeLauncher.exe --onedragon --close-game` |
| `genshin` | 原神 | [BetterGI](https://github.com/babalae/better-genshin-impact) | `BetterGI.exe startOneDragon` |
| `starrail` | 崩坏：星穹铁道 | [March7thAssistant](https://github.com/moesnow/March7thAssistant) | `m7a.exe main --after-finish None` |
| `ww` | 鸣潮 | [ok-wuthering-waves](https://github.com/ok-oldking/ok-wuthering-waves) | `python.exe main.py -t DailyTask -e` |
| `nte` | 异环 | [ok-nte](https://github.com/BnanZ0/ok-nte) | `ok-nte.exe -t DailyRoutineTask -e` |
| `bh3` | 崩坏3 | [Maa_bbb](https://github.com/miaojiuqing/Maa_bbb) | `mab.exe --direct-run` |

具体版本、摘要、工作目录和备用入口见 [助手清单](setup/catalog.json)。鸣潮和部分异环版本使用助手自带的 Python。新安装的绝区零一条龙和 BetterGI 会在没有旧配置时预填游戏路径。需要手动完成助手初始化并选择账号、日常任务与退出方式。

### 让需提权游戏按时运行

原神、星铁、鸣潮、异环、崩坏3 需要管理员权限。绝区零默认按普通权限处理。先逐个试跑，核对游戏内结果。固定模板的单步授权只管这一次，超时或中止后需自行关闭已提权的助手。手工命令不会因名称匹配自动申请管理员权限。

选好时间后点「开启自动运行」，核对游戏和结束动作。如果 Windows 弹出授权窗口，请检查程序后自行决定是否允许。指引会先检查登记结果，取消授权时保留原有定时。到点自动运行需要当前账户已具备所需权限，并保持登录。

手动运行需要管理员权限时，ChainPilot 会直接请求 Windows 授权。确认后立即开始，取消后本次不运行。主窗口保持普通权限，定时设置不变。授权范围包括随游戏运行的环境准备和恢复脚本，请事先核对。

「环境与设置」会单独自动保存应用内定时。普通托盘无法独立调度需要管理员权限的游戏。更改权限后请更新或移除旧的 Windows 定时。

**风险**　整条链都可能以管理员身份运行，包括自定义脚本、前后置命令、助手更新及清理操作。以后不会逐次询问。请保护程序、助手和配置目录，避免其他人或不可信程序修改它们。

安装到自定义目录时，每次都传同一个 `-InstallDir`。以下两条命令任选其一，先退出托盘。第一条假设已确认启用相关步骤，第二条用于已保存的定时。时间仅为示例。

```powershell
.\setup.ps1 -Mode Apply -InstallDir D:\Apps\ChainPilot -Time 06:30 -Daily -EnableWake -AllowElevatedWake
.\setup.ps1 -Mode Wake -InstallDir D:\Apps\ChainPilot -AllowElevatedWake
```

脚本体检会对已配置的本地三月七入口运行 `m7a.exe --status`，最多等 5 秒。首次使用请自行打开 March7th Launcher 阅读并确认免责声明。只检测已知问题，不能证明奖励已领取。即使退出码为 0，步骤日志最后 64 KiB 出现明确失败时也会标记「有警告」，本轮不执行成功收尾。每个步骤的诊断保留到它下一次运行，单步试跑不影响其他步骤。

如果有自己的辅助脚本，可以按「准备环境 → 检查更新 → 各游戏 → 恢复环境」编排。先分别试跑，避免重复操作同一设备或按进程名批量关闭程序。没有额外脚本时可直接使用表中的助手。已有手工任务默认保留，不需要其他仓库。

要检查已安装的助手，退出托盘后在安装目录执行 `.\setup.ps1 -Mode CheckUpdates`。需要时用 `-Mode Update -Games ww` 将指定助手装到独立版本目录，用 `-Mode Repair` 修复失效路径。更换入口后重新试跑和确认。维护命令按需运行。

## Webhook 示例

在「环境与设置 → 通知」填入 HTTP(S) 地址，按服务要求填写请求头。ChainPilot会通过 HTTP POST 发送 JSON。点击「发送测试通知」可验证当前填写的字段，自动保存不会发送测试通知。

请求头示例

```json
{"Authorization":"Bearer REPLACE_ME"}
```

请求体模板示例

```json
{"text":"{{summary}}","status":"{{status}}","elapsed":"{{duration}}","ok":{{succeeded}},"failed":{{failed}},"failed_steps":"{{failed_steps}}"}
```

字符串内的变量会做 JSON 转义。写在引号外的文本变量会自动添加引号，计数变量会保留为数字。模板留空时发送默认战报。Webhook 鉴权信息随配置保存在本机，分享配置前请清理密钥。

## 本地构建

需要 Node.js 22.18 以上版本、Rust stable x86_64 MSVC、Visual Studio C++ Build Tools 和 Windows SDK。用 `rustup component add rust-docs` 安装对应工具链的标准库许可声明。

```powershell
npm ci
npm test
npm run build
Push-Location src-tauri
cargo test --locked
Pop-Location
node scripts/build-release.mjs
node scripts/pack-release.mjs --tag v1.5.2
.\tests\setup.test.ps1
```

构建脚本为 `cargo build --release --locked --features custom-protocol` 设置 Rust 路径重映射。打包脚本校对清单与锁文件版本，检查 EXE 的 x64 格式并扫描本机构建路径，再将便携包和 SHA-256 校验表写到 `dist-release`。发布工作流校验标签、构建提交和校验表后创建 Release 草稿。[发布工作流](.github/workflows/release.yml)

ChainPilot源码和原创图标使用 MIT 许可证。便携包内附第三方依赖及 Rust 标准库的版权和许可声明。[LICENSE](LICENSE) · [第三方许可声明](THIRD_PARTY_NOTICES.md) · [安全政策](SECURITY.md)
