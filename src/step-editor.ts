import { defaultGroup, parseArgs } from './model.ts'
import type { Step } from './model.ts'

export const stepNumbers = [
  { key: 'timeout_minutes', label: '超时（分钟）', min: 1, max: 1440 },
  { key: 'retry_count', label: '重试次数', min: 0, max: 20 },
  { key: 'retry_delay_secs', label: '重试间隔（秒）', min: 0, max: 3600 },
] as const

// Keep raw input until save, including incomplete JSON and blank numeric fields.
export function stepDraft(step: Step) {
  return {
    ...step, needs_admin: !!step.needs_admin, working_dir: step.working_dir ?? '',
    args: JSON.stringify(step.args), cleanup_processes: step.cleanup_processes.join('\n'),
  }
}
export type StepDraft = ReturnType<typeof stepDraft>

export function stepEdited(step: Step, draft: StepDraft) {
  const initial = stepDraft(step)
  return (Object.keys(initial) as (keyof StepDraft)[]).some(key => !Object.is(draft[key], initial[key]))
}

export function prepareStep(draft: StepDraft) {
  const errors: Partial<Record<keyof StepDraft, string>> = {}
  const name = draft.name.trim()
  const command = draft.command.trim()
  const working_dir = draft.working_dir.trim() || null
  const cleanup_processes = draft.cleanup_processes.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  if (!name) errors.name = '请填写步骤名称。'
  if (!command) errors.command = '请填写程序的绝对路径或 PATH 中的程序名。'
  else if (command.includes('\0')) errors.command = '程序路径含有无效字符。'
  let args: string[] = []
  try {
    args = parseArgs(draft.args)
    if (args.some(arg => arg.includes('\0'))) errors.args = '参数含有无效字符。'
  } catch {
    errors.args = '请填写 JSON 字符串数组，没有参数时填 []。'
  }
  if (working_dir && !/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(working_dir)) {
    errors.working_dir = '请填写绝对路径，或留空使用配置目录。'
  }
  for (const { key, min, max } of stepNumbers) {
    const value = draft[key]
    if (!Number.isInteger(value) || value < min || value > max) {
      errors[key] = '请填写 ' + min + ' 至 ' + max + ' 的整数。'
    }
  }
  if (cleanup_processes.some(item => !/^[^\\/:*?"<>|\p{Cc}]+\.exe$/iu.test(item))) {
    errors.cleanup_processes = '每行填写一个完整的 .exe 文件名，不含路径或通配符。'
  }
  const step: Step | null = Object.keys(errors).length ? null : {
    ...draft, name, command, args, working_dir, cleanup_processes, group: draft.group.trim() || defaultGroup,
  }
  return { errors, step }
}
