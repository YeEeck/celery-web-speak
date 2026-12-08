import { ref } from 'vue'
import { defineStore } from 'pinia'

export type ThemeMode = 'light' | 'gray' | 'dark'
export type AccentPreset = 'indigo' | 'green' | 'rose' | 'amber'

const MODE_KEY = 'cws.theme.mode'
const ACCENT_KEY = 'cws.theme.accent'
const DEFAULT_MODE: ThemeMode = 'dark'
const DEFAULT_ACCENT: AccentPreset = 'indigo'

export const useThemeStore = defineStore('theme', () => {
  // 读存储是纯的：需要迁移时只在这里**显式**写回一次，读与写不在同一个函数里。
  const saved = readSavedMode()
  if (saved.migrated) localStorage.setItem(MODE_KEY, saved.mode)

  const mode = ref<ThemeMode>(saved.mode)
  const accent = ref<AccentPreset>(readSavedAccent())

  // 选择即结果：三档各自就是 token 表里的一块完整快照，没有「模式 → 解析后主题」的中间层。
  function apply() {
    document.documentElement.setAttribute('data-theme', mode.value)
    document.documentElement.setAttribute('data-accent', accent.value)
  }

  function initialize() {
    apply()
  }

  function setMode(next: ThemeMode) {
    mode.value = next
    localStorage.setItem(MODE_KEY, next)
    apply()
  }

  function setAccent(next: AccentPreset) {
    accent.value = next
    localStorage.setItem(ACCENT_KEY, next)
    apply()
  }

  return { mode, accent, initialize, setMode, setAccent }
})

function isThemeMode(value: string): value is ThemeMode {
  return value === 'light' || value === 'gray' || value === 'dark'
}

function isAccentPreset(value: string): value is AccentPreset {
  return value === 'indigo' || value === 'green' || value === 'rose' || value === 'amber'
}

// 存量迁移：light / gray / dark 原样保留；读到别的值（含已删除的 system）时按当时的系统偏好
// 一次性定型，要不要写回由返回的 migrated 显式说明，写回动作在 store 工厂里。此后不再跟随。
// 没存过值的用户没有「当时的偏好」可言，仍取默认黑色，也不需要写回。
function readSavedMode(): { mode: ThemeMode; migrated: boolean } {
  const saved = localStorage.getItem(MODE_KEY)
  if (saved === null) return { mode: DEFAULT_MODE, migrated: false }
  if (isThemeMode(saved)) return { mode: saved, migrated: false }
  // 迁移是 matchMedia 在这个文件里唯一的用处；非浏览器环境（无 matchMedia）按其余档处理。
  const prefersLight = typeof window !== 'undefined' && window.matchMedia
    ? window.matchMedia('(prefers-color-scheme: light)').matches
    : false
  return { mode: prefersLight ? 'light' : 'dark', migrated: true }
}

function readSavedAccent(): AccentPreset {
  const saved = localStorage.getItem(ACCENT_KEY)
  return saved !== null && isAccentPreset(saved) ? saved : DEFAULT_ACCENT
}
