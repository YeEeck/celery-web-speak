// Web 端频道语音与语音通话活跃态 → Android 壳桥接的上报（Ticket 03）。
// 把频道语音与语音通话的活跃态聚合成壳端需要的 (active, label)，并只在结果
// 实质变化时调用 window.celeryShell.setVoiceSessionState；普通浏览器与旧版壳
// 缺少该方法时经可选链静默跳过。
import { watch, type Ref } from 'vue'
import type { CallPeer, CallStatus } from './call-signal.ts'
import type { VoiceStatus } from './voice-mute-deafen.ts'

export interface VoiceShellReporterInput {
  channelStatus: VoiceStatus
  channelName: string
  callStatus: CallStatus
  callPeerName: string
}

export interface VoiceShellReporter {
  update(input: VoiceShellReporterInput): void
}

export type VoiceShellReport = (active: boolean, label: string) => void

const activeChannelStatuses: ReadonlySet<VoiceStatus> = new Set(['connecting', 'connected', 'reconnecting'])
const activeCallStatuses: ReadonlySet<CallStatus> = new Set(['outgoing', 'ringing', 'active'])

function reportToCeleryShell(active: boolean, label: string): void {
  window.celeryShell?.setVoiceSessionState?.(active, label)
}

export function createVoiceShellReporter(
  report: VoiceShellReport = reportToCeleryShell,
): VoiceShellReporter {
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
      // 标签优先级：同时活跃时优先语音通话对象名（通话是更聚焦的会话），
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

export interface VoiceShellReporterContext {
  readonly channelStatus: Ref<VoiceStatus>
  readonly channelName: Ref<string>
  readonly callStatus: Ref<CallStatus>
  readonly callPeer: Ref<CallPeer | null>
}

/**
 * 观察频道语音与语音通话状态并上报壳端（ADR-0037：副作用归模块，不进零测试的接线层）。
 * 构造时以空闲为基线，空闲启动不调用桥接；状态与标签未实质变化时由 reporter 去重。
 */
export function useVoiceShellReporter(ctx: VoiceShellReporterContext): VoiceShellReporter {
  const reporter = createVoiceShellReporter()
  watch(
    () => ({
      channelStatus: ctx.channelStatus.value,
      channelName: ctx.channelName.value,
      callStatus: ctx.callStatus.value,
      callPeerName: ctx.callPeer.value?.displayName ?? '',
    }),
    (input) => reporter.update(input),
    { immediate: true },
  )
  return reporter
}
