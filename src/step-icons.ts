export const stepIconPaths = {
  gamepad: 'M7.5 7h9a4.3 4.3 0 0 1 4.2 3.5l1 4.8a2.2 2.2 0 0 1-3.6 2L15 15H9l-3.1 2.3a2.2 2.2 0 0 1-3.6-2l1-4.8A4.3 4.3 0 0 1 7.5 7ZM8 9.5v4m-2-2h4m5.5 1h.01m2-2h.01',
  terminal: 'M3.5 5h17v14h-17zM7 9l3 3-3 3m6 0h4',
  wrench: 'M14 6a5 5 0 0 0-6 6L3.8 16.2a2.8 2.8 0 0 0 4 4L12 16a5 5 0 0 0 6-6l-3 3-3-3z',
  box: 'm3 8 9-4 9 4v9l-9 4-9-4zm0 0 9 4 9-4m-9 4v9m-4-15 9 4',
  bolt: 'm13 3-8 11h6l-1 7 9-11h-6z',
  shield: 'M12 3 4 6v5c0 5 4 8 8 10 4-2 8-5 8-10V6zM8 12l3 3 5-6',
  target: 'M20 12a8 8 0 1 0-16 0 8 8 0 0 0 16 0Zm-5 0a3 3 0 1 0-6 0 3 3 0 0 0 6 0ZM12 2v2m0 16v2M2 12h2m16 0h2',
  monitor: 'M3 5h18v12H3zm9 12v4m-4 0h8',
  clock: 'M21 12a9 9 0 1 0-18 0 9 9 0 0 0 18 0ZM12 7v5l3 2',
  sparkles: 'M12 3c0 5-2 7-7 9 5 1 7 3 7 9 1-6 3-8 8-9-5-1-7-4-8-9ZM5 4v4M3 6h4',
  sword: 'm5 19 4-4m-3-3 6 6m-2-4 8-8 2-2-1 5-7 7M5 19l-1 1',
  rocket: 'M10 8c3-4 7-5 11-5 0 5-2 9-6 12l-5 1-3-3 3-5Zm0 0H6l-3 5 4 0m8 2v4l-5 2v-5M7 17c-2 0-3 1-4 4 3-1 4-2 4-4Zm9-8h.01',
  star: 'm12 3 2.7 5.6 6.3.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.5l6.3-.9L12 3Z',
  flame: 'M12 3c1 5-5 6-5 11 0 1 .4 2 1 3-2-.6-3-2.2-3-4a7 7 0 1 0 14 1c0-5-4-8-7-11Zm0 18c-2-1-2-4 0-6 1 2 4 4 0 6Z',
} as const

export type StepIconName = keyof typeof stepIconPaths

export const stepIcons = {
  gamepad: '手柄', terminal: '终端', wrench: '维护', sparkles: '日常', sword: '剑',
  shield: '环境守护', rocket: '火箭', star: '星标', flame: '火焰', clock: '定时',
  box: '启动器', bolt: '快速任务', target: '目标', monitor: '桌面',
} satisfies Record<StepIconName, string>

export function resolveStepIcon(icon?: string | null): StepIconName {
  if (icon === 'spark') return 'sparkles'
  return icon && Object.hasOwn(stepIconPaths, icon) ? icon as StepIconName : 'terminal'
}
