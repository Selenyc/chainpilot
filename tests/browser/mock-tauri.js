import { mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import example from '../../config.example.json'

const steps = Array.from({ length: 24 }, (_, i) => ({
  ...example.steps[0], id: String(i), name: '步骤 ' + i, command: 'demo.exe', args: [],
}))
steps[7].name = '很长的示例名称'.repeat(180) // The delete confirmation must overflow.
let config = { ...example, steps }
if (window.isTauri) mockWindows('main')

mockIPC((command, args) => {
  // Only tests that explicitly opt in can complete a simulated write.
  if (command === 'save_config' && window.simulateSave) {
    return window.simulateSave().then(() => { config = args.config })
  }
  switch (command) {
    case 'launch_guide': return false
    case 'plugin:window|is_maximized': return false
    case 'set_window_theme': return
    case 'set_window_material': return null
    case 'get_environment_status': return {
      resolution: { width: 1920, height: 1080 }, muted: false,
      hdr_enabled: false, hdr_supported: true, errors: [], wake_task: null,
    }
    case 'get_wake_task_status': return null
    case 'get_state':
      return { config, running: false, history: [], latest_step_runs: [], logs: [] }
    case 'dashboard_health':
      return { warnings: [], missing: [], diagnostics: [], games: [], wake: null }
    case 'get_matrix_history': {
      const dates = Array.from({ length: args.days }, (_, i) => '2026-11-' + String(i + 1).padStart(2, '0'))
      return { dates, steps, cells: [{
        date: dates.at(-1), step_id: steps[12].id, status: 'failed', run_id: 'example',
        log_path: 'example.log', screenshot_path: 'example.png',
      }] }
    }
    case 'read_step_log': return '示例日志\n'.repeat(120)
    case 'read_screenshot_base64': {
      const canvas = document.createElement('canvas')
      canvas.width = 1920
      canvas.height = 1080
      return canvas.toDataURL()
    }
    default:
      console.error('Unexpected IPC: ' + command)
      throw new Error(command)
  }
}, { shouldMockEvents: true })

// Tests can delay or reject a specific bridge call, including event registration.
if (window.interceptIPC) {
  const bridge = window.__TAURI_INTERNALS__
  const original = bridge.invoke
  bridge.invoke = (...args) => window.interceptIPC(original, ...args)
}
