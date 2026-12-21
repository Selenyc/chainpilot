// Only used by color-audit. Keep data and desktop IPC in the browser fixture.
export function paletteFixture(running) {
  window.isTauri = true
  const now = new Date('2026-12-19T12:00:00Z')
  const names = ['检查运行环境', '同步本地索引', '备份工作目录', '清理临时文件', '生成日报', '归档附件', '校验副本']
  const statuses = ['succeeded', 'warning', 'failed', 'timed_out', 'aborted', null]
  const logs = [
    ['info', null, '环境检查完成，等待本轮步骤。'],
    ['stdout', 0, '显示器已就绪。'],
    ['warning', 1, '有两条记录未同步。'],
    ['stderr', 2, '目标目录无法写入。'],
    ['error', null, '示例步骤失败，请检查目录权限。'],
  ]
  window.interceptIPC = async (invoke, command, ...args) => {
    const result = await invoke(command, ...args)
    if (command !== 'get_state' && command !== 'get_matrix_history') return result
    const steps = (result.config ?? result).steps.map((step, i) => ({
      ...step, enabled: i !== 6, name: names[i] ?? '示例步骤 ' + (i + 1),
      group: i < 3 ? '日常任务' : '文件维护',
    }))
    if (command === 'get_matrix_history') {
      const n = result.dates.length
      const dates = Array.from({ length: n }, (_, i) =>
        new Date(now.getTime() - (n - 1 - i) * 86400000).toISOString().slice(0, 10))
      const cells = dates.flatMap((date, col) => steps.slice(0, 10).flatMap(({ id }, row) => {
        // All six states down today's column, a weekday and a weekend.
        const status = statuses[(row + (col === n - 1 ? 0 : col % 6)) % 6]
        return status && col >= n - 10 ? [{
          date, step_id: id, status, run_id: 'fixture', duration_ms: 18500, log_path: 'sample.log',
          screenshot_path: row === 2 && col === n - 1 ? 'sample.png' : null,
        }] : []
      }))
      return { steps, dates, cells }
    }
    const results = [...statuses, null, ...Array(9).fill('failed'), 'warning']
    return {
      // The baseline audit has no compositor. The window suite exercises
      // transparent surfaces with explicit backgrounds under the WebView.
      ...result, config: { ...result.config, steps, ui: { ...result.config.ui, material: 'solid' } }, running,
      history: statuses.filter(Boolean).map((status, i) => ({
        id: 'record-' + i, trigger: 'manual', status, duration_ms: 18500, log_file: 'sample.log',
        started_at: new Date(now.getTime() - i * 86400000).toISOString(),
        succeeded: Number(status === 'succeeded'), failed: Number(status === 'failed'), error: null,
        steps: [{ id: steps[i].id, name: names[i], status, phase: 'main', attempts: 1, duration_ms: 18500 }],
      })),
      current_step: running ? names[5] : null,
      run_progress: running ? { step_id: steps[5].id, completed: 5, total: 23, started_at: now.toISOString() } : null,
      latest_step_runs: [{
        id: 'fixture', started_at: now.toISOString(), trigger: 'manual',
        steps: results.flatMap((status, i) => status ? [{
          id: steps[i].id, status, duration_ms: (i + 1) * 15200, exit_code: null, step_log_path: 'sample.log',
        }] : []),
      }],
      logs: logs.map(([level, step, message], seq) => ({
        seq: seq + 1, level, step: names[step] ?? null, message, time: new Date(now.getTime() + seq * 1000).toISOString(),
      })),
    }
  }
}
