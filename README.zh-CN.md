# ChainPilot · 链航

[![CI](https://github.com/Selenyc/chainpilot/actions/workflows/ci.yml/badge.svg)](https://github.com/Selenyc/chainpilot/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Selenyc/chainpilot?label=release)](https://github.com/Selenyc/chainpilot/releases)
[![MIT](https://img.shields.io/badge/license-MIT-176557.svg)](LICENSE)

[English](README.md)

链航是一个 Windows 桌面自动化串行调度器。把程序和脚本排成一条任务链，手动或定时运行，在托盘查看入口，并在主窗口查看日志和历史战报。

## 下载便携包

在 [Releases](https://github.com/Selenyc/chainpilot/releases) 从同一版本下载 `chainpilot-v1.0.0-windows-x64-portable.zip` 和 `SHA256SUMS.txt`。用 PowerShell 计算 ZIP 的 SHA-256，与校验表中同名文件的值比对。

```powershell
Get-FileHash .\chainpilot-v1.0.0-windows-x64-portable.zip -Algorithm SHA256
Get-Content .\SHA256SUMS.txt
```

解压后双击 `chainpilot.exe`。需要 Windows 10 或 11 x64，以及 Microsoft Edge WebView2 Evergreen Runtime。未签名的版本可能触发 SmartScreen。先核对下载来源和 SHA-256，再决定是否继续运行。

## 首次配置

1. 在「任务链」里点「新增步骤」。填写程序的绝对路径，或 PATH 中的程序名。运行 PowerShell 脚本时，执行程序可填 `powershell.exe`，参数填 `["-NoProfile","-File","C:\\Scripts\\task.ps1"]`。
2. 「试跑」只跑指定步骤。「运行全部」按顺序运行已启用步骤。「从此续跑」从所选位置开始，跳过停用步骤。结果可在「实时日志」和「历史战报」中查看。
3. 在「设置」配置定时、开机自启、通知和收尾动作。关闭主窗口会隐藏到托盘。需要结束程序时，在托盘菜单点「退出」。

也可以试用便携包里的示例。先从设置打开配置目录，然后从托盘退出链航。在备份现有配置后，将 `config.example.json` 复制到配置目录并改名为 `config.json`。重新打开链航，试跑示例步骤即可看到一行输出。

| 用途 | 默认位置 | 可覆盖的环境变量 |
| --- | --- | --- |
| 配置和历史 | `%APPDATA%\chainpilot\config.json`、`history.json` | `CHAINPILOT_CONFIG_DIR` |
| 运行日志 | `%LOCALAPPDATA%\chainpilot\logs` | `CHAINPILOT_LOG_DIR` |

覆盖路径须为绝对路径。工作目录留空时，命令从配置目录启动。配置损坏时会备份为 `*.broken` 并回退到默认值。历史保留最近 200 次，磁盘日志可自行按需清理。

## 运行规则

- 每步可以设置前置命令、主命令和后置命令。前后置由 `cmd.exe` 执行。超时分别应用到每次调用。前置命令失败时跳过主命令。后置命令仍会执行，已中止时跳过。仅主命令会重试。
- 单步用完重试后失败，整链继续运行后续已启用步骤。超时或中止会终结 Job Object 内的进程树。正常结束时会等同一 Job 中的后代进程退出。请避免在步骤里启动需要长期驻留的程序。
- 可选的残留进程清理按完整的 `.exe` 文件名匹配，限于同一用户与会话。当前会话里与清理项同名的其他程序也可能被结束。
- 定时需要用户已登录且链航在托盘运行。按本地时钟匹配分钟，同一天最多触发一次。任务忙时跳过当次，错过时段时不补跑。星期留空表示每天。
- 整链成功后才执行收尾动作，倒计时可设为 5 至 3600 秒，期间可取消。`sleep` 对应 Windows 休眠，是否可用取决于系统电源设置。单步试跑只记结果，不触发完成通知或收尾动作。

## Webhook 示例

在「设置 → 通知」填入 HTTP(S) 地址。链航会通过 HTTP POST 发送 JSON。可以按服务要求填写请求头，保存前可用「发送测试通知」验证当前填写的字段。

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

需要 Node.js 22.18 以上版本、Rust stable x86_64 MSVC、Visual Studio C++ Build Tools 和 Windows SDK。

```powershell
npm ci
npm test
npm run build
Push-Location src-tauri
cargo test --locked
cargo build --release --locked --features custom-protocol
Pop-Location
node scripts/pack-release.mjs --tag v1.0.0
```

打包脚本校对三个版本清单和 EXE 的 x64 格式，将便携包与 SHA-256 校验表写到 `dist-release`。[发布工作流](.github/workflows/release.yml) 校验标签、构建提交和校验表后，创建 Release 草稿。

链航源码和原创图标使用 MIT 协议。第三方依赖保留上游许可与声明，见 [LICENSE](LICENSE) 和依赖锁文件。
