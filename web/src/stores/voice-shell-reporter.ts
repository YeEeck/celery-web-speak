// Web 端语音频道与语音通话活跃态 → Android 壳桥接的上报。
// 把语音频道与语音通话的状态聚合成壳端需要的 (active, title, subtitle)，仅在三元组
// 实质变化时优先调用 window.celeryShell.setVoiceSessionDetails；旧版壳缺少该方法时
// 降级调用 setVoiceSessionState(active, title)；普通浏览器下经可选链静默跳过。
import { watch, type Ref } from 'vue'
import type { CallPeer, CallStatus } from './call-signal.ts'
import type { VoiceStatus } from './voice-mute-deafen.ts'

export interface VoiceShellReporterInput {
  channelStatus: VoiceStatus
  channelName: string
  guildName: string
  callStatus: CallStatus
  callPeerName: string
}

export interface VoiceShellReporter {
  update(input: VoiceShellReporterInput): void
}

export type VoiceShellReport = (active: boolean, title: string, subtitle: string) => void

const channelSubtitleByStatus: Partial<Record<VoiceStatus, string>> = {
  connecting: '正在连接语音频道',
  connected: '正在语音频道中',
  reconnecting: '语音重连中',
}

const callSubtitleByStatus: Partial<Record<CallStatus, string>> = {
  outgoing: '正在呼叫…',
  ringing: '语音来电中',
  active: '正在语音通话',
}

function formatChannelSubtitle(statusText: string, guildName: string): string {
  const trimmedGuildName = guildName.trim()
  return trimmedGuildName ? `${trimmedGuildName} · ${statusText}` : statusText
}

function reportToCeleryShell(active: boolean, title: string, subtitle: string): void {
  const shell = window.celeryShell
  if (typeof shell?.setVoiceSessionDetails === 'function') {
    shell.setVoiceSessionDetails(active, title, subtitle)
    return
  }
  shell?.setVoiceSessionState?.(active, title)
}

export function createVoiceShellReporter(
  report: VoiceShellReport = reportToCeleryShell,
): VoiceShellReporter {
  // 壳端初始处于基础连接状态（无语音）。以 (false, '', '') 为基线，空闲启动不调用桥接，
  // 也保证从空闲进入语音时只上报一次。
  let lastActive = false
  let lastTitle = ''
  let lastSubtitle = ''
  return {
    update(input) {
      const callSubtitle = callSubtitleByStatus[input.callStatus]
      const channelStatusText = channelSubtitleByStatus[input.channelStatus]
      let title: string
      let subtitle: string
      if (callSubtitle) {
        // 优先级：同时活跃时语音通话完整优先（通话是更聚焦的会话），
        // 避免把语音频道名错配给语音通话副标题；标题为空时由壳端回退默认文案。
        title = input.callPeerName
        subtitle = callSubtitle
      } else if (channelStatusText) {
        title = input.channelName
        subtitle = formatChannelSubtitle(channelStatusText, input.guildName)
      } else {
        if (!lastActive) return
        lastActive = false
        lastTitle = ''
        lastSubtitle = ''
        report(false, '', '')
        return
      }
      if (lastActive && lastTitle === title && lastSubtitle === subtitle) return
      lastActive = true
      lastTitle = title
      lastSubtitle = subtitle
      report(true, title, subtitle)
    },
  }
}

export interface VoiceShellReporterContext {
  readonly channelStatus: Ref<VoiceStatus>
  readonly channelName: Ref<string>
  readonly guildName: Ref<string>
  readonly callStatus: Ref<CallStatus>
  readonly callPeer: Ref<CallPeer | null>
}

/**
 * 观察语音频道与语音通话状态并上报壳端（ADR-0037：副作用归模块，不进零测试的接线层）。
 * 构造时以空闲为基线，空闲启动不调用桥接；状态三元组未实质变化时由 reporter 去重。
 */
export function useVoiceShellReporter(ctx: VoiceShellReporterContext): VoiceShellReporter {
  const reporter = createVoiceShellReporter()
  watch(
    () => ({
      channelStatus: ctx.channelStatus.value,
      channelName: ctx.channelName.value,
      guildName: ctx.guildName.value,
      callStatus: ctx.callStatus.value,
      callPeerName: ctx.callPeer.value?.displayName ?? '',
    }),
    (input) => reporter.update(input),
    { immediate: true },
  )
  return reporter
}
