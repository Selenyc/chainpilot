import { invoke } from '@tauri-apps/api/core'
import type {
  Config, EnvironmentStatus, MatrixHistory, NotificationConfig, Snapshot, Theme, Trigger, WakeTaskStatus, WindowMaterial,
} from './model.ts'

type LogLocation = { path: string | null; runId: string | null }

type Game = import('./guide-model.ts').GuideItem
type Manual = { trigger: Exclude<Trigger, 'schedule'>; stepId: string | null }
interface Commands {
  manual_access: [Manual, string | null]
  run_once: [Manual & { confirmed: string }, void]
  configure_auto: [{ expected: Config; schedule: Config['schedule']; replaceExisting: boolean }, WakeTaskStatus]
  find_game: [{ id: string; game: string | null; tool: string | null; pick: 'game' | 'tool' | null }, Game | null]
  install_tool: [{ id: string; game: string }, Game]
  open_assistant: [{ id: string }, void]
  dashboard_health: [undefined, import('./guide-model.ts').DashboardHealth]
  launch_guide: [undefined, boolean]
  setup_guide: [undefined, import('./guide-model.ts').GuideReport]
  open_setup_location: [{ id: string; website: boolean }, void]
  get_state: [undefined, Snapshot]
  save_config: [{ config: Config }, void]
  quit_app: [undefined, void]
  set_window_theme: [{ theme: Theme }, void]
  set_window_material: [{ material: WindowMaterial }, string | null]
  read_step_avatar: [{ path: string }, string]
  pick_step_avatar: [{ stepId: string }, string | null]
  extract_exe_icon: [{ exePath: string; stepId: string; workingDir: string | null }, string]
  start_run: [{ trigger: Exclude<Trigger, 'schedule'>; stepId: string | null }, void]
  abort_run: [undefined, void]
  cancel_post_action: [undefined, void]
  clear_logs: [undefined, number]
  open_log_dir: [undefined, void]
  open_config_dir: [undefined, void]
  open_history_log: [{ id: string }, void]
  get_matrix_history: [{ days: number }, MatrixHistory]
  read_screenshot_base64: [{ path: string }, string]
  read_step_log: [LogLocation & { tailLines: number | null }, string]
  reveal_step_log: [LogLocation, void]
  get_environment_status: [undefined, EnvironmentStatus]
  get_wake_task_status: [undefined, WakeTaskStatus]
  register_wake_task: [{ time: string; daysOfWeek: number[]; replaceExisting: boolean }, WakeTaskStatus]
  remove_wake_task: [undefined, WakeTaskStatus]
  test_notification: [{ config: NotificationConfig }, void]
}

export function call<K extends keyof Commands>(
  command: K, ...[args]: Commands[K][0] extends undefined ? [] : [Commands[K][0]]
): Promise<Commands[K][1]> {
  return invoke<Commands[K][1]>(command, args)
}
