import { invoke } from '@tauri-apps/api/core'
import type {
  Config, EnvironmentStatus, MatrixHistory, NotificationConfig, Snapshot, Theme, Trigger, WakeTaskStatus,
} from './model.ts'

type LogLocation = { path: string | null; runId: string | null }

interface Commands {
  dashboard_health: [undefined, import('./guide-model.ts').DashboardHealth]
  relaunch_as_admin: [{ guide?: boolean }, boolean]
  launch_guide: [undefined, boolean]
  setup_guide: [undefined, import('./guide-model.ts').GuideReport]
  open_setup_location: [{ id: string; website: boolean }, void]
  get_state: [undefined, Snapshot]
  save_config: [{ config: Config }, void]
  set_window_theme: [{ theme: Theme }, void]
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
