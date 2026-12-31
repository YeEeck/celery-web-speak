// Web 端语音会话 → Android 壳桥接的聚合上报（Ticket 03）。
// 把频道语音与 1:1 通话的活跃态聚合成壳端需要的 (active, label)，并只在结果
// 实质变化时调用 window.celeryShell.setVoiceSessionState；普通浏览器与旧版壳
// 缺少该方法时经可选链静默跳过。
import type { VoiceStatus } from './voice-mute-deafen.ts'
import type { CallStatus } from './call-signal.ts'

export interface VoiceShellSessionInput {
  channelStatus: VoiceStatus
  channelName: string
  callStatus: CallStatus
  callPeerName: string
}

export interface VoiceShellSessionReporter {
  update(input: VoiceShellSessionInput): void
}

export type VoiceShellSessionReport = (active: boolean, label: string) => void

const activeChannelStatuses: ReadonlySet<VoiceStatus> = new Set(['connecting', 'connected', 'reconnecting'])
const activeCallStatuses: ReadonlySet<CallStatus> = new Set(['outgoing', 'ringing', 'active'])

function reportToCeleryShell(active: boolean, label: string): void {
  window.celeryShell?.setVoiceSessionState?.(active, label)
}

export function createVoiceShellSessionReporter(
  report: VoiceShellSessionReport = reportToCeleryShell,
): VoiceShellSessionReporter {
  // 壳端初始处于基础保活层（无语音）。以 (false, '') 为基线，空闲启动不调用桥接，
  // 也保证从空闲进入语音时只上报一次。
  let lastActive = false
  let lastLabel = ''
  return {
    update(input) {
      const channelActive = activeChannelStatuses.has(input.channelStatus)
      const callActive = activeCallStatuses.has(input.callStatus)
      if (!channelActive && !callActive) {
        if (!lastActive) return
        lastActive = false
        lastLabel = ''
        report(false, '')
        return
      }
      // 标签优先级：同时活跃时优先 1:1 通话对象名（通话是更聚焦的会话），
      // 通话名为空则回退频道名；都没有时上报空字符串，由壳端回退默认文案。
      const callLabel = callActive ? input.callPeerName : ''
      const channelLabel = channelActive ? input.channelName : ''
      const label = callLabel || channelLabel || ''
      if (lastActive && lastLabel === label) return
      lastActive = true
      lastLabel = label
      report(true, label)
    },
  }
}
