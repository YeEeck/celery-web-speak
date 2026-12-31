import { computed, markRaw, ref, watch } from 'vue'
import {
  Room,
  RoomEvent,
  Track,
  type LocalTrackPublication,
  type Participant,
  RemoteAudioTrack,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
  type RoomOptions,
} from 'livekit-client'
import { TrackActivityMonitor } from '../audio/TrackActivityMonitor.ts'
import { MicrophonePublishOrchestrator } from '../audio/MicrophonePublishOrchestrator.ts'
import { MutedSpeakingReminderMonitor } from '../audio/MutedSpeakingReminderMonitor.ts'
import type { SpeechDetectionEngine, SpeechDetectionEngineCallbacks } from '../audio/SpeechDetectionEngine.ts'
import { VoiceAudioContextController } from '../audio/VoiceAudioContextController.ts'
import { VoiceBalanceController } from '../audio/VoiceBalanceController.ts'
import type { ApplicationSoundOccurrence, ApplicationSoundPlaybackContext } from '../application-sounds/core.ts'
import type { Channel, User, VoiceCredentials } from '../types.ts'
import {
  DEFAULT_AUDIO_BITRATE_KBPS,
  DEAFENED_ATTRIBUTE,
  MUTED_SPEAKING_REMINDER_KEY,
  compareParticipants,
  defaultConnectedPublishSettings,
  getSavedBackgroundAudioVolume,
  getSavedBoolean,
  getSavedMuted,
  getSavedTransmissionMode,
  getSavedVolume,
  hasBackgroundAudio,
  participantJoinedAt,
  participantRole,
  participantUserId,
  saveBoolean,
  saveTransmissionMode,
  type NoiseSuppressionOption,
  type VoiceParticipant,
  type VoiceTransmissionMode,
} from './voice-utils.ts'

type VoiceStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error'

interface LeaveOptions {
  notifyGuild?: boolean
  intent?: 'active'
}

interface EndedVoiceSession {
  guildId: number
  channelId: number
  deafened: boolean
  endedAt: number
}

interface OwnedAudioResources {
  controller: VoiceAudioContextController | null
  capture: AudioContext | null
}

const MODERATOR_DISCONNECT_MATCH_WINDOW_MS = 5_000

// 背景音活动指示的熄灭保持时长（ADR-0029）：音符检测到真实声音立即亮起，
// 持续约 5 秒无声音后熄灭变灰，覆盖曲间停顿与对白换气。
const BACKGROUND_AUDIO_ACTIVITY_HOLD_MS = 5_000

export interface VoiceSessionContext {
  findChannel(channelId: number): Channel | undefined
  activeGuildInfo(): { id: number; name: string } | null
  currentUser(): Pick<User, 'id' | 'voiceMuted'> | null
  connectedUsers(): User[]
  requestVoiceRoomsRefresh(): void

  muted(): boolean
  deafened(): boolean
  guildMuted(): boolean
  microphoneEnabledPreference(): boolean
  deafenedPreference(): boolean
  channelDeafened(): boolean
  muteChanging(): boolean
  deafenChanging(): boolean
  refreshGuildMuted(): void
  setMuted(value: boolean): void
  applyConnectionPreferences(): Promise<void>
  connectionReset(): void
  transportRecovered(): Promise<void>
  notifyPreferenceChange(): void

  // 当前应跟随的输入：有活动语音连接时为会话输入，否则为解析后的首选。
  followInputDeviceId(): string
  resolvedPreferredOutputDeviceId(): string
  // 当前应跟随的输出：有活动语音连接时为会话输出，否则为解析后的首选。
  followOutputDeviceId(): string
  outputRoutingGeneration(): number
  activeOutputDeviceId(): string | null
  devicePermissionState(): 'idle' | 'requesting' | 'granted' | 'denied'
  supportsOutputSelection(): boolean
  initializeDevices(): Promise<boolean>
  refreshDevices(force: boolean): Promise<void>
  applyPreferredDevicesToRoom(room: Room, voiceSession: number): Promise<void>
  // 本机麦克风发布轨 ended → 语音设备管理全局入口（模块自己不抓轨）
  notifyCaptureTrackEnded(): void
  beginCaptureSelfStop(): void
  endCaptureSelfStop(): void

  stopApplicationAudio(): Promise<void>
  republishBackgroundAudio(): Promise<void>
  applicationAudioHasActiveTrack(): boolean

  applyAllVolumes(): void
  applyVolume(userId: number): void

  autoVoiceBalanceEnabled(): boolean
  // DOM 可观测标记（data-voice-balance-gain）写入，供 e2e 与 manual-verification；
  // gainDb 为 null 时移除标记。走 ctx 保持会话层无 DOM。
  updateVoiceBalanceMarker(userId: number, gainDb: number | null): void

  signal(occurrence: ApplicationSoundOccurrence): void
  followPlayback(options: ApplicationSoundPlaybackContext): void
  mutedSpeakingReminderAudible(): boolean

  microphoneGainInitial(): number
  echoCancellation(): boolean
  noiseSuppression(): boolean
  noiseSuppressionOption(): NoiseSuppressionOption
  loadRnnoiseBinary(): Promise<ArrayBuffer | null>

  fetchVoiceToken(guildId: number, channelId: number, deafened: boolean): Promise<VoiceCredentials>
  postVoiceLeave(guildId: number, generation?: string | null): Promise<void>
  createRoom(options: RoomOptions): Room
  createVoiceAudioContexts(): { playback: AudioContext | null, capture: AudioContext | null }
  audioInteractionTarget(): EventTarget
  createSpeechDetectionEngine(callbacks: SpeechDetectionEngineCallbacks): SpeechDetectionEngine
  appendAudioElement(element: HTMLAudioElement): void
  removeAllAudioElements(): void
  applyAudioSink(element: HTMLAudioElement, deviceId: string): void
  subscribePageHide(callback: () => void): void
  sendBeacon(url: string): void
  isAndroidShell(): boolean
}

export function useVoiceSession(ctx: VoiceSessionContext) {
  const status = ref<VoiceStatus>('idle')
  const connectedChannelId = ref<number | null>(null)
  const connectedGuildId = ref<number | null>(null)
  const connectedGuildName = ref('')
  const connectedChannelName = ref('')
  const connectedPublishSettings = ref(defaultConnectedPublishSettings())
  const errorMessage = ref('')
  const participantStates = ref<VoiceParticipant[]>([])
  const mutedSpeakingReminderEnabled = ref(getSavedBoolean(MUTED_SPEAKING_REMINDER_KEY, true))
  const mutedSpeakingReminderVisible = ref(false)
  const transmissionMode = ref<VoiceTransmissionMode>(getSavedTransmissionMode())
  const transmissionModeChanging = ref(false)
  const transmissionModeError = ref('')
  let captureAudioContext: AudioContext | null = null
  // 麦克风发布链编排器：启用/重发布/降噪切换/回退的单一入口，会话守卫与
  // 竞态防护内化（见 MicrophonePublishOrchestrator）。join/leave 经
  // invalidate/beginSession/endSession 声明会话边界。
  const microphoneOrchestrator = new MicrophonePublishOrchestrator({
    gain: ctx.microphoneGainInitial(),
    noiseSuppressionOption: () => ctx.noiseSuppressionOption(),
    webRtcNoiseSuppression: () => ctx.noiseSuppression(),
    inputDeviceId: () => ctx.followInputDeviceId(),
    beginCaptureSelfStop: () => ctx.beginCaptureSelfStop(),
    endCaptureSelfStop: () => ctx.endCaptureSelfStop(),
    echoCancellation: () => ctx.echoCancellation(),
    publishSettings: () => connectedPublishSettings.value,
    isAudioContextAvailable: () => captureAudioContext !== null && captureAudioContext.state !== 'closed',
    transmissionMode: () => transmissionMode.value,
    isSessionLive: () => status.value === 'connected' || status.value === 'connecting',
    loadRnnoiseBinary: () => ctx.loadRnnoiseBinary(),
    onError: (message) => { errorMessage.value = message },
  })
  const bindParticipantActivity = (field: 'isSpeaking' | 'backgroundAudioActive') => (identity: string, active: boolean) => {
    const participant = participantStates.value.find((item) => item.identity === identity)
    if (participant) participant[field] = active
  }
  const microphoneActivity = new TrackActivityMonitor(bindParticipantActivity('isSpeaking'))
  // 背景音活动指示（ADR-0029）：对背景音轨道做同样的能量分析，但熄灭由真实
  // 静默驱动（muted 恒 false，不把发送端静音动作直接映射为灰色），保持 5 秒。
  const backgroundAudioActivity = new TrackActivityMonitor(bindParticipantActivity('backgroundAudioActive'), BACKGROUND_AUDIO_ACTIVITY_HOLD_MS)
  // 自动音量平衡：逐参与者播放端 AGC（ADR-0026）。analyser 经 SDK 实验扩展点
  // 插在手动增益之前，修正系数变化时经 applyVolume 合成（voiceBalanceGain）。
  const voiceBalance = new VoiceBalanceController({
    getAudioContext: () => voiceAudioContextController?.context ?? null,
    enabled: () => ctx.autoVoiceBalanceEnabled(),
    onChange: (userId) => {
      ctx.applyVolume(userId)
      ctx.updateVoiceBalanceMarker(userId, voiceBalance.balanceGainDbOf(userId))
    },
  })
  let room: Room | null = null
  let voiceAudioContextController: VoiceAudioContextController | null = null
  let participantSoundsReady = false
  let voiceSession = 0
  let connectedGeneration: string | null = null
  let mutedSpeakingReminderTimer: number | null = null
  let recentEndedSession: EndedVoiceSession | null = null

  const joined = computed(() => status.value !== 'idle' && status.value !== 'error')
  const connectedAudioBitrateKbps = computed(() => connectedPublishSettings.value.audioBitrateKbps)
  const dtxEnabled = computed(() => transmissionMode.value === 'voice-activity')

  const shouldRunMutedSpeakingReminder = computed(() => (
    status.value === 'connected'
    && !ctx.microphoneEnabledPreference()
    && !ctx.deafenedPreference()
    && !ctx.guildMuted()
    && mutedSpeakingReminderEnabled.value
    && ctx.mutedSpeakingReminderAudible()
    && ctx.devicePermissionState() === 'granted'
  ))
  const speechDetection = ctx.createSpeechDetectionEngine({
    onError: (error) => console.warn('静音说话检测已停用', error),
  })
  const mutedSpeakingReminder = new MutedSpeakingReminderMonitor(speechDetection, {
    onReminder: showMutedSpeakingReminder,
  })

  // 门控翻转时只重置提醒状态机（武装延迟与冷却从零开始）；引擎本身由应用级
  // 生命周期驱动（ADR-0024），不随提醒门控启停。
  watch(
    shouldRunMutedSpeakingReminder,
    (enabled, previous) => {
      if (!enabled) {
        clearMutedSpeakingReminder()
        return
      }
      if (!previous) mutedSpeakingReminder.reset()
    },
    { flush: 'sync' },
  )

  const participants = computed(() => {
    const connectedUsers = ctx.connectedUsers()
    return [...participantStates.value].sort((a, b) => compareParticipants(a, b, connectedUsers))
  })

  // 页面关闭时主动通知后端离开语音频道，避免依赖 LiveKit 的断开检测延迟（关闭标签页/窗口时
  // LiveKit 可能需要数十秒才能通过心跳超时发现连接已断开，导致成员列表出现幽灵状态）。
  ctx.subscribePageHide(() => {
    if (ctx.isAndroidShell()) return
    const guildId = connectedGuildId.value
    if (!joined.value || guildId === null || (!room && !connectedGeneration)) return
    const query = connectedGeneration ? `?generation=${encodeURIComponent(connectedGeneration)}` : ''
    ctx.sendBeacon(`/api/guilds/${guildId}/voice/leave${query}`)
  })

  function showMutedSpeakingReminder() {
    if (!shouldRunMutedSpeakingReminder.value) return
    mutedSpeakingReminderVisible.value = true
    if (mutedSpeakingReminderTimer !== null) clearTimeout(mutedSpeakingReminderTimer)
    mutedSpeakingReminderTimer = setTimeout(() => {
      mutedSpeakingReminderVisible.value = false
      mutedSpeakingReminderTimer = null
    }, 3_000)
    ctx.signal('muted-speaking-reminder')
  }

  function clearMutedSpeakingReminder() {
    mutedSpeakingReminderVisible.value = false
    if (mutedSpeakingReminderTimer !== null) clearTimeout(mutedSpeakingReminderTimer)
    mutedSpeakingReminderTimer = null
  }

  function setMutedSpeakingReminderEnabled(value: boolean) {
    mutedSpeakingReminderEnabled.value = value
    saveBoolean(MUTED_SPEAKING_REMINDER_KEY, value)
  }

  async function settle(action: () => unknown) {
    try {
      await action()
    } catch {
      // 清理步骤尽力而为，后续步骤仍需继续执行。
    }
  }

  function detachVoiceAudioContext(): OwnedAudioResources {
    const owned = { controller: voiceAudioContextController, capture: captureAudioContext }
    voiceAudioContextController = null
    captureAudioContext = null
    microphoneOrchestrator.setCaptureAudioContext(null)
    return owned
  }

  async function destroyOwnedAudio(resources: OwnedAudioResources) {
    if (resources.controller) await resources.controller.destroy().catch(() => undefined)
    if (resources.capture && resources.capture.state !== 'closed') {
      await resources.capture.close().catch(() => undefined)
    }
  }

  async function destroyVoiceAudioContext() {
    await destroyOwnedAudio(detachVoiceAudioContext())
  }

  async function releaseJoinAttempt(
    target: Room,
    controller: VoiceAudioContextController | null,
    capture: AudioContext | null,
  ) {
    if (room === target) room = null
    const ownsController = controller !== null && voiceAudioContextController === controller
    const ownsCapture = capture !== null && captureAudioContext === capture
    if (ownsController) voiceAudioContextController = null
    if (ownsCapture) captureAudioContext = null
    await settle(() => target.disconnect())
    await destroyOwnedAudio({ controller, capture })
    if (ownsCapture) microphoneOrchestrator.setCaptureAudioContext(null)
  }

  let leaveInFlight: Promise<void> | null = null

  async function join(channelId: number) {
    if (leaveInFlight) await leaveInFlight
    if (room && connectedChannelId.value === channelId) return
    if (status.value === 'connecting') return
    if (room) await leave({ intent: 'active' })
    voiceSession += 1
    const session = voiceSession
    microphoneOrchestrator.invalidate()
    clearMutedSpeakingReminder()
    recentEndedSession = null
    participantSoundsReady = false
    status.value = 'connecting'
    errorMessage.value = ''
    transmissionModeError.value = ''
    ctx.connectionReset()
    syncApplicationSoundPlayback()
    let nextRoom: Room | null = null
    let nextController: VoiceAudioContextController | null = null
    let nextCapture: AudioContext | null = null
    try {
      await destroyVoiceAudioContext()
      if (session !== voiceSession) return
      const channel = ctx.findChannel(channelId)
      if (!channel) throw new Error('语音频道不存在')
      const guild = ctx.activeGuildInfo()
      if (!guild) throw new Error('未选择服务器')
      const guildId = guild.id
      ctx.refreshGuildMuted()
      connectedChannelId.value = channelId
      connectedGuildId.value = guildId
      connectedGuildName.value = guild.name
      connectedChannelName.value = channel.name
      setConnectedChannelSettings(channel)
      await ctx.initializeDevices()
      if (session !== voiceSession) return
      const tokenDeafened = ctx.deafenedPreference()
      const credentials = await ctx.fetchVoiceToken(guildId, channelId, tokenDeafened)
      if (session !== voiceSession) return
      connectedGeneration = credentials.generation ?? null
      const { playback: playbackContext, capture } = ctx.createVoiceAudioContexts()
      nextCapture = capture
      captureAudioContext = capture
      if (captureAudioContext?.state === 'suspended') void captureAudioContext.resume()
      microphoneOrchestrator.setCaptureAudioContext(captureAudioContext)
      const createdRoom = markRaw(ctx.createRoom({
        adaptiveStream: true,
        dynacast: true,
        // 安卓壳(Android shell)后台保活:页面在 WebView 里被隐藏/重载时不应触发
        // pagehide 断连,会话由壳的前台服务保活,断连交给 LiveKit 自身的重连逻辑。
        // 其他平台需要让 LiveKit 在关页/刷新时主动发送 LeaveRequest。
        disconnectOnPageLeave: !ctx.isAndroidShell(),
        webAudioMix: playbackContext ? { audioContext: playbackContext } : true,
        audioCaptureDefaults: microphoneOrchestrator.buildCaptureOptions(),
        publishDefaults: {
          audioPreset: { maxBitrate: (channel.audioBitrateKbps ?? DEFAULT_AUDIO_BITRATE_KBPS) * 1000 },
          dtx: dtxEnabled.value,
          red: channel.audioRedEnabled ?? true,
          forceStereo: false,
        },
        audioOutput: ctx.supportsOutputSelection()
          ? { deviceId: ctx.resolvedPreferredOutputDeviceId() }
          : undefined,
      }))
      nextRoom = createdRoom
      room = createdRoom
      microphoneOrchestrator.beginSession(createdRoom)
      if (playbackContext) {
        nextController = new VoiceAudioContextController(playbackContext, {
          startAudio: () => createdRoom.startAudio(),
          shouldResume: () => room === createdRoom && status.value === 'connected' && !ctx.deafened(),
          interactionTarget: ctx.audioInteractionTarget(),
          onError: (error) => console.warn('语音音频自动恢复失败', error),
        })
        voiceAudioContextController = nextController
      }
      bindRoom(createdRoom)
      await createdRoom.connect(credentials.url, credentials.token, { autoSubscribe: true, maxRetries: 5 })
      if (session !== voiceSession || room !== createdRoom) {
        await releaseJoinAttempt(createdRoom, nextController, nextCapture)
        return
      }
      await ctx.refreshDevices(false)
      if (session !== voiceSession || room !== createdRoom) {
        await releaseJoinAttempt(createdRoom, nextController, nextCapture)
        return
      }
      await ctx.applyConnectionPreferences()
      if (session !== voiceSession || room !== createdRoom) {
        await releaseJoinAttempt(createdRoom, nextController, nextCapture)
        return
      }
      status.value = 'connected'
      voiceAudioContextController?.resumeIfNeeded()
      await ctx.refreshDevices(false)
      if (session !== voiceSession || room !== createdRoom) {
        await releaseJoinAttempt(createdRoom, nextController, nextCapture)
        return
      }
      syncParticipants()
      participantSoundsReady = true
      ctx.signal('voice-self-joined')
      ctx.requestVoiceRoomsRefresh()
    } catch (error) {
      if (nextRoom) await releaseJoinAttempt(nextRoom, nextController, nextCapture)
      if (session !== voiceSession) return
      participantSoundsReady = false
      microphoneOrchestrator.endSession()
      if (room) {
        const abandonedRoom = room
        room = null
        await settle(() => abandonedRoom.disconnect())
      }
      await destroyVoiceAudioContext()
      clearConnectedChannelSummary()
      participantStates.value = []
      status.value = 'error'
      ctx.connectionReset()
      syncApplicationSoundPlayback()
      errorMessage.value = error instanceof Error ? error.message : '无法连接语音频道'
      throw error
    }
  }

  async function performLeave(options: LeaveOptions) {
    const targetRoom = room
    const guildId = connectedGuildId.value
    const generation = connectedGeneration
    const wasJoined = targetRoom !== null
    rememberEndedSession()
    clearMutedSpeakingReminder()
    // 先让所有在途 join 失效并取得当前资源所有权，任何 await 都不能延迟这一步。
    voiceSession += 1
    room = null
    microphoneOrchestrator.endSession()
    participantSoundsReady = false
    const ownedAudio = detachVoiceAudioContext()
    let localStateReset = false
    const resetLocalState = () => {
      if (localStateReset) return
      localStateReset = true
      clearConnectedChannelSummary()
      ctx.removeAllAudioElements()
      participantStates.value = []
      status.value = 'idle'
      ctx.connectionReset()
      transmissionModeError.value = ''
      microphoneActivity.destroy()
      backgroundAudioActivity.destroy()
      voiceBalance.destroy()
      if (wasJoined && options.intent === 'active') ctx.signal('voice-self-left')
      syncApplicationSoundPlayback()
    }
    try {
      resetLocalState()
      await settle(() => ctx.stopApplicationAudio())
      if (targetRoom) await settle(() => targetRoom.disconnect())
    } finally {
      resetLocalState()
      await destroyOwnedAudio(ownedAudio)
      if (wasJoined && guildId !== null && options.notifyGuild !== false) {
        await settle(() => ctx.postVoiceLeave(guildId, generation))
        ctx.requestVoiceRoomsRefresh()
      }
    }
  }

  async function leave(options: LeaveOptions = {}) {
    if (leaveInFlight) return leaveInFlight
    const operation = performLeave(options)
    leaveInFlight = operation
    try {
      await operation
    } finally {
      if (leaveInFlight === operation) leaveInFlight = null
    }
  }

  function applyMicrophoneGain(volume: number) {
    microphoneOrchestrator.setGain(volume)
  }

  // 降噪选项切换的薄包装：编排器内做方向性序列（先拆后建 + 重发布），
  // 失败在这里落到错误消息。未接入会话时编排器只更新处理器级选项。
  function applyNoiseSuppressionOption(option: NoiseSuppressionOption) {
    void microphoneOrchestrator.applyMicrophoneState({ noiseSuppression: option }).catch((error) => {
      errorMessage.value = error instanceof Error
        ? `无法应用降噪选项：${error.message}`
        : '无法应用降噪选项'
    })
  }

  async function toggleTransmissionMode() {
    if (transmissionModeChanging.value || ctx.muteChanging() || ctx.deafenChanging()) return
    const previous = transmissionMode.value
    const next: VoiceTransmissionMode = previous === 'voice-activity' ? 'continuous' : 'voice-activity'
    transmissionMode.value = next
    saveTransmissionMode(next)
    ctx.notifyPreferenceChange()
    transmissionModeError.value = ''

    if (!room || status.value !== 'connected' || ctx.muted() || ctx.deafened() || ctx.guildMuted()) return
    const target = room
    const session = voiceSession
    transmissionModeChanging.value = true
    try {
      await microphoneOrchestrator.applyMicrophoneState({ transmissionMode: next })
      if (session !== voiceSession || room !== target) return
      syncParticipants()
    } catch (error) {
      if (session !== voiceSession || room !== target) return
      transmissionMode.value = previous
      saveTransmissionMode(previous)
      ctx.notifyPreferenceChange()
      try {
        await microphoneOrchestrator.applyMicrophoneState({ transmissionMode: previous })
      } catch {
        ctx.setMuted(!target.localParticipant.isMicrophoneEnabled)
      }
      transmissionModeError.value = error instanceof Error ? `无法切换传输模式：${error.message}` : '无法切换传输模式'
      syncParticipants()
    } finally {
      transmissionModeChanging.value = false
    }
  }

  async function applyPublishSettingsChange(microphoneChanged: boolean, backgroundAudioChanged: boolean) {
    if (!room) return
    if (microphoneChanged && !ctx.muted() && !ctx.guildMuted()) {
      await microphoneOrchestrator.applyMicrophoneState({ forceRepublish: true })
    }
    if (backgroundAudioChanged && ctx.applicationAudioHasActiveTrack()) {
      await ctx.republishBackgroundAudio()
    }
    syncParticipants()
  }

  function updateConnectedChannelSettings(channel: Channel) {
    if (channel.id !== connectedChannelId.value) return { microphoneChanged: false, backgroundAudioChanged: false }
    const previous = connectedPublishSettings.value
    const next = {
      audioBitrateKbps: channel.audioBitrateKbps ?? DEFAULT_AUDIO_BITRATE_KBPS,
      backgroundAudioBitrateKbps: channel.backgroundAudioBitrateKbps ?? 128,
      audioRedEnabled: channel.audioRedEnabled ?? true,
      backgroundAudioRedEnabled: channel.backgroundAudioRedEnabled ?? false,
    }
    setConnectedChannelSettings(channel)
    return {
      microphoneChanged: previous.audioBitrateKbps !== next.audioBitrateKbps || previous.audioRedEnabled !== next.audioRedEnabled,
      backgroundAudioChanged: previous.backgroundAudioBitrateKbps !== next.backgroundAudioBitrateKbps || previous.backgroundAudioRedEnabled !== next.backgroundAudioRedEnabled,
    }
  }

  function syncApplicationSoundPlayback() {
    ctx.followPlayback({
      // 全局耳机静音偏好单独传递：通话提示音只受它约束，不受频道作用域叠加约束。
      deafened: ctx.deafenedPreference(),
      channelDeafened: ctx.channelDeafened(),
      // 跟随会话输出（有活动连接）或解析后的首选；入会中首选重现也不切回。
      outputDeviceId: ctx.followOutputDeviceId(),
      outputRoutingGeneration: ctx.outputRoutingGeneration(),
    })
  }

  const watchedCaptureTracks = new WeakSet<MediaStreamTrack>()

  function watchLocalMicCaptureEnded(publication: LocalTrackPublication, target: Room) {
    if (publication.source !== Track.Source.Microphone) return
    const mediaTrack = publication.track?.mediaStreamTrack
    if (!mediaTrack || watchedCaptureTracks.has(mediaTrack)) return
    watchedCaptureTracks.add(mediaTrack)
    mediaTrack.addEventListener('ended', () => {
      if (room !== target) return
      ctx.notifyCaptureTrackEnded()
    })
  }

  function bindRoom(target: Room) {
    const existingMic = target.localParticipant.getTrackPublication(Track.Source.Microphone)
    if (existingMic) watchLocalMicCaptureEnded(existingMic, target)
    target
      .on(RoomEvent.TrackSubscribed, attachTrack)
      .on(RoomEvent.TrackUnsubscribed, detachTrack)
      .on(RoomEvent.ParticipantConnected, () => handleParticipantChange(target, 'join'))
      .on(RoomEvent.ParticipantDisconnected, () => handleParticipantChange(target, 'leave'))
      .on(RoomEvent.ActiveSpeakersChanged, syncParticipants)
      .on(RoomEvent.TrackPublished, syncParticipants)
      .on(RoomEvent.TrackUnpublished, syncParticipants)
      .on(RoomEvent.TrackMuted, syncParticipants)
      .on(RoomEvent.TrackUnmuted, syncParticipants)
      .on(RoomEvent.LocalTrackPublished, (publication) => {
        watchLocalMicCaptureEnded(publication, target)
        syncParticipants()
      })
      .on(RoomEvent.LocalTrackUnpublished, syncParticipants)
      .on(RoomEvent.ParticipantAttributesChanged, syncParticipants)
      .on(RoomEvent.ConnectionQualityChanged, syncParticipants)
      .on(RoomEvent.Reconnecting, () => {
        participantSoundsReady = false
        status.value = 'reconnecting'
      })
      .on(RoomEvent.Reconnected, () => {
        if (room !== target) return
        status.value = 'connected'
        voiceAudioContextController?.resumeIfNeeded()
        void ctx.transportRecovered().then(() => {
          if (room !== target) return
          syncParticipants()
          participantSoundsReady = true
          ctx.requestVoiceRoomsRefresh()
        })
      })
      .on(RoomEvent.Disconnected, () => {
        if (room !== target) return
        void leave({ notifyGuild: false })
        ctx.requestVoiceRoomsRefresh()
      })
  }

  function handleParticipantChange(target: Room, sound: 'join' | 'leave') {
    if (room !== target) return
    syncParticipants()
    ctx.requestVoiceRoomsRefresh()
    if (participantSoundsReady && status.value === 'connected') {
      ctx.signal(sound === 'join' ? 'voice-participant-joined' : 'voice-participant-left')
    }
  }

  function attachTrack(track: RemoteTrack, publication: RemoteTrackPublication, participant: RemoteParticipant) {
    if (track.kind !== Track.Kind.Audio || !(track instanceof RemoteAudioTrack)) return
    const element = track.attach()
    element.dataset.userId = String(participantUserId(participant))
    element.dataset.trackSource = publication.source
    element.autoplay = true
    element.style.display = 'none'
    ctx.appendAudioElement(element)
    if (ctx.activeOutputDeviceId()) void ctx.applyAudioSink(element, ctx.activeOutputDeviceId() ?? '')
    ctx.applyVolume(participantUserId(participant))
    syncParticipants()
  }

  function detachTrack(track: RemoteTrack) {
    track.detach().forEach((element) => element.remove())
    syncParticipants()
  }

  function syncParticipants() {
    if (!room) return
    const user = ctx.currentUser()
    const values: VoiceParticipant[] = []
    if (user) values.push(toVoiceParticipant(room.localParticipant, true, user.id))
    room.remoteParticipants.forEach((participant) => {
      values.push(toVoiceParticipant(participant, false, participantUserId(participant)))
    })
    participantStates.value = values
    microphoneActivity.sync([room.localParticipant, ...room.remoteParticipants.values()].flatMap((participant) => {
      const publication = participant.getTrackPublication(Track.Source.Microphone)
      const track = publication?.audioTrack
      return track ? [{
        identity: participant.identity,
        mediaTrack: track.mediaStreamTrack,
        muted: publication.isMuted,
      }] : []
    }))
    backgroundAudioActivity.sync([room.localParticipant, ...room.remoteParticipants.values()].flatMap((participant) => {
      const publication = participant.getTrackPublication(Track.Source.ScreenShareAudio)
      const track = publication?.audioTrack
      return track ? [{
        identity: participant.identity,
        mediaTrack: track.mediaStreamTrack,
        muted: false,
      }] : []
    }))
    voiceBalance.sync([...room.remoteParticipants.values()].flatMap((participant) => {
      const publication = participant.getTrackPublication(Track.Source.Microphone)
      const track = publication?.audioTrack
      return track instanceof RemoteAudioTrack ? [{ userId: participantUserId(participant), track }] : []
    }))
    room.remoteParticipants.forEach((participant) => {
      ctx.updateVoiceBalanceMarker(participantUserId(participant), voiceBalance.balanceGainDbOf(participantUserId(participant)))
    })
  }

  function toVoiceParticipant(participant: Participant, isLocal: boolean, userId: number): VoiceParticipant {
    const existing = participantStates.value.find((item) => item.identity === participant.identity)
    return {
      identity: participant.identity,
      userId,
      name: participant.name || participant.identity,
      isLocal,
      isSpeaking: microphoneActivity.isActive(participant.identity),
      microphoneEnabled: participant.isMicrophoneEnabled,
      backgroundAudioAvailable: hasBackgroundAudio(participant),
      backgroundAudioActive: backgroundAudioActivity.isActive(participant.identity),
      deafened: isLocal ? ctx.deafened() : participant.attributes[DEAFENED_ATTRIBUTE] === 'true',
      quality: participant.connectionQuality,
      microphoneVolume: getSavedVolume(userId),
      backgroundAudioVolume: getSavedBackgroundAudioVolume(userId),
      microphoneMuted: getSavedMuted(`cws.muted.${userId}`),
      backgroundAudioMuted: getSavedMuted(`cws.backgroundAudioMuted.${userId}`),
      role: participantRole(participant),
      joinedAt: existing ? existing.joinedAt : participantJoinedAt(participant),
    }
  }

  function setConnectedChannelSettings(channel: Channel) {
    connectedPublishSettings.value = {
      audioBitrateKbps: channel.audioBitrateKbps ?? DEFAULT_AUDIO_BITRATE_KBPS,
      backgroundAudioBitrateKbps: channel.backgroundAudioBitrateKbps ?? 128,
      audioRedEnabled: channel.audioRedEnabled ?? true,
      backgroundAudioRedEnabled: channel.backgroundAudioRedEnabled ?? false,
    }
  }

  function clearConnectedChannelSummary() {
    connectedChannelId.value = null
    connectedGuildId.value = null
    connectedGuildName.value = ''
    connectedChannelName.value = ''
    connectedGeneration = null
    connectedPublishSettings.value = defaultConnectedPublishSettings()
  }

  function rememberEndedSession() {
    if (connectedGuildId.value === null || connectedChannelId.value === null) return
    recentEndedSession = {
      guildId: connectedGuildId.value,
      channelId: connectedChannelId.value,
      deafened: ctx.deafened(),
      endedAt: Date.now(),
    }
  }

  function handleModeratorDisconnect(guildId: number, channelId: number) {
    const matchesCurrent = connectedGuildId.value === guildId && connectedChannelId.value === channelId
    const matchesRecent = recentEndedSession?.guildId === guildId
      && recentEndedSession.channelId === channelId
      && Date.now() - recentEndedSession.endedAt <= MODERATOR_DISCONNECT_MATCH_WINDOW_MS
    if (!matchesCurrent && !matchesRecent) return false

    const wasDeafened = matchesCurrent ? ctx.deafened() : recentEndedSession?.deafened === true
    recentEndedSession = null
    if (!wasDeafened) ctx.signal('voice-moderator-disconnected')
    return true
  }

  function resumeVoiceAudioContext() {
    return voiceAudioContextController?.resumeIfNeeded()
  }

  // 门控式 startAudio（ADR-0031）：自定义音频上下文存在时按上下文状态决定
  // 是否调用 SDK room.startAudio——running 跳过（避免远端轨道路由重建导致
  // 按参与者播放控制的静音短暂失效），未运行才调用恢复播放；控制器缺失
  // （SDK 自建上下文）时回退原行为。错误不吞：与无控制器分支一致上抛。
  async function startAudioIfNeeded() {
    const controller = voiceAudioContextController
    if (controller) {
      await controller.ensureRunning()
      return
    }
    await room?.startAudio()
  }

  function applyPreferredDevicesToCurrentRoom() {
    return room ? ctx.applyPreferredDevicesToRoom(room, voiceSession) : Promise.resolve()
  }

  return {
    status,
    connectedChannelId,
    connectedGuildId,
    connectedGuildName,
    connectedChannelName,
    connectedPublishSettings,
    connectedAudioBitrateKbps,
    errorMessage,
    participantStates,
    joined,
    participants,
    mutedSpeakingReminderEnabled,
    mutedSpeakingReminderVisible,
    transmissionMode,
    transmissionModeChanging,
    transmissionModeError,
    dtxEnabled,
    join,
    leave,
    setMutedSpeakingReminderEnabled,
    toggleTransmissionMode,
    applyPublishSettingsChange,
    updateConnectedChannelSettings,
    handleModeratorDisconnect,
    applyMicrophoneGain,
    applyNoiseSuppressionOption,
    applyMicrophoneState: microphoneOrchestrator.applyMicrophoneState,
    voiceBalanceGain: (userId: number) => voiceBalance.balanceGainLinearOf(userId),
    syncApplicationSoundPlayback,
    syncParticipants,
    resumeVoiceAudioContext,
    startAudioIfNeeded,
    applyPreferredDevicesToCurrentRoom,
    room: () => room,
    voiceSession: () => voiceSession,
    statusValue: () => status.value,
    joinedValue: () => joined.value,
    connectedChannelIdValue: () => connectedChannelId.value,
    connectedGuildIdValue: () => connectedGuildId.value,
    transmissionModeValue: () => transmissionMode.value,
  }
}
