# 定时补跑接口 v1

本接口供同一台 Windows 电脑上的独立程序使用。ChainPilot 负责选择步骤、核对状态和执行原有命令。客户端只能针对当前请求答复等待、跳过或再试一次。ChainPilot 不启动客户端，也不要求客户端常驻。

## 开启和关闭

「环境与设置 → 定时与唤醒 → 启动失败后自动补跑」控制普通补跑。只用普通补跑时，保持外部接口关闭即可。两个选项均默认关闭。

要接入客户端，请退出 ChainPilot，备份配置，在已有 `config.json` 的 `schedule` 对象里设置以下两项，然后重新启动。请保留原有的定时、星期和授权字段。

```json
{
  "recover_launch_failures": true,
  "allow_external_retry": true
}
```

删除 `allow_external_retry` 或将它设为 `false` 即可单独关闭接口。关闭普通补跑时，外部接口也不会工作。

## 触发条件

- 仅限已启用的定时整链。手动、单步、继续运行不会触发。
- 当前支持绝区零、星穹铁道、鸣潮和异环的已知助手启动方式。只处理有明确启动失败日志且本轮仅有一个对应步骤的游戏。已有步骤级重试、前后置命令或允许子进程脱离的步骤不参与。
- 所有游戏首轮结束后，在收尾步骤之前，先对符合条件的游戏依次普通补跑一次。普通补跑未通过才有机会产生外部请求。若不能确认仍处于启动阶段，请求会标记为 `can_retry: false`，客户端只能跳过。
- 每一步最多接受一次外部补跑。补跑共用整链开始后 3 小时的时间窗口，最晚截止到北京时间当天结束。剩余不足 12 分钟不再开跑。单次超时取原步骤超时、剩余整分钟和 40 分钟中的最小值。

## 文件交换

默认目录为 `%APPDATA%\chainpilot`。指定过 `CHAINPILOT_CONFIG_DIR` 时使用该绝对路径。客户端应独立启动，监听同一目录。文件使用 UTF-8 JSON，写入临时文件后在同目录原子改名，避免读到半份内容。

1. 程序持有运行锁，发布 `retry-offer.json`，同一时间仅有一份请求。示例中的时间和标识仅用于演示。
2. 客户端在 15 秒内创建 `retry-response-{ticket}.json`。可直接答复 `retry` 或 `skip`。若需更多时间，先答复 `pending`，处理后原子替换为最终答复。首次写入应使用独占创建，已有答复时不要接管。
3. 总时限自发布起最多 210 秒，并受请求中的 `expires` 限制。`pending` 不会刷新时限。无人响应时，程序结束等待并继续处理后续步骤。
4. 程序会再次核对配置、日志、剩余时间和取消状态。只执行原步骤已有的命令和参数。等待结束后程序尝试移除两个交换文件。不要复用旧请求或写入历史文件。

### 请求示例

```json
{
  "version": 1,
  "ticket": "0123456789abcdef",
  "run_id": "20260101T210100.000000000Z-1234",
  "step_id": "game-step",
  "index": 2,
  "attempt_start_ms": 1767304800000,
  "attempt_end_ms": 1767304920000,
  "initial_reason": "进入游戏超时",
  "retry_reason": "进入游戏超时",
  "can_retry": true,
  "expires": 1767305130
}
```

`ticket` 是本次请求的 16 位小写十六进制标识。`index` 从 0 开始，定位本轮已启用的步骤。`attempt_start_ms` 和 `attempt_end_ms` 是普通补跑的 Unix 毫秒时间，`expires` 使用 Unix 秒。`retry_reason` 可能为 `null`。客户端应以 `can_retry` 判断能否申请补跑，不应解析原因文案来推断权限。

### 答复示例

文件名为 `retry-response-0123456789abcdef.json`。只允许以下五个字段，前四项原样返回，文件最大 2048 字节。额外字段、过期请求、错误标识和越权的补跑请求均不会执行。

```json
{
  "version": 1,
  "ticket": "0123456789abcdef",
  "run_id": "20260101T210100.000000000Z-1234",
  "step_id": "game-step",
  "decision": "retry"
}
```

接口依赖当前 Windows 用户目录的访问权限。`ticket` 用于关联请求，不提供身份认证。仅允许可信客户端写入该目录。答复不能指定命令、参数、目标、路径或提升权限。

## 核对结果

历史中仍只有一条定时运行记录。步骤的 `launch_recovery` 保存首次失败信息，`launch_recovery.external_retry` 保存 `ticket`、`state` 和普通补跑的状态、退出码、日志路径及错误信息。

| state | 含义 |
| --- | --- |
| `retried` | 已接受外部请求并进入补跑，最终成败以步骤的 `status`、`exit_code` 和日志为准 |
| `skipped` | 客户端选择跳过 |
| `unavailable` | 接口不可用或客户端未及时响应 |
| `expired` | 请求超时或剩余时间不足 |
| `blocked` | 请求无效、条件不满足或配置已变化 |
| `cancelled` | 运行中止 |

步骤日志默认位于 `%LOCALAPPDATA%\chainpilot\logs`，可用 `CHAINPILOT_LOG_DIR` 覆盖。同一轮的三次日志分别为 `{run_id}.step-{index}.log`、`{run_id}.step-{index}.recovery.log`、`{run_id}.step-{index}.external_retry.log`。
