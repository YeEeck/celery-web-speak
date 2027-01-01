import assert from 'node:assert/strict'
import test from 'node:test'
import { nextTick, ref } from 'vue'
import {
  createVoiceShellReporter,
  useVoiceShellReporter,
  type VoiceShellReporterInput,
} from '../src/stores/voice-shell-reporter.ts'
import type { CallPeer, CallStatus } from '../src/stores/call-signal.ts'
import type { VoiceStatus } from '../src/stores/voice-mute-deafen.ts'

interface Shell {
  platform: () => string
  version: () => string
  setVoiceSessionState?: (active: boolean, label: string) => void
  setVoiceSessionDetails?: (active: boolean, title: string, subtitle: string) => void
}

interface LegacyReport {
  active: boolean
  label: string
}

interface DetailsReport {
  active: boolean
  title: string
  subtitle: string
}

function installShell(shell: Shell | undefined): void {
  Object.defineProperty(globalThis, 'window', {
    value: shell ? { celeryShell: shell } : {},
    configurable: true,
    writable: true,
  })
}

function spyShell(): { shell: Shell; calls: DetailsReport[]; legacyCalls: LegacyReport[] } {
  const calls: DetailsReport[] = []
  const legacyCalls: LegacyReport[] = []
  return {
    calls,
    legacyCalls,
    shell: {
      platform: () => 'android',
      version: () => '1.3.0',
      setVoiceSessionDetails: (active, title, subtitle) => {
        calls.push({ active, title, subtitle })
      },
      setVoiceSessionState: (active, label) => {
        legacyCalls.push({ active, label })
      },
    },
  }
}

function spyLegacyShell(): { shell: Shell; calls: LegacyReport[] } {
  const calls: LegacyReport[] = []
  return {
    calls,
    shell: {
      platform: () => 'android',
      version: () => '1.2.1',
      setVoiceSessionState: (active, label) => {
        calls.push({ active, label })
      },
    },
  }
}

const idle: VoiceShellReporterInput = {
  channelStatus: 'idle',
  channelName: '',
  guildName: '',
  callStatus: 'idle',
  callPeerName: '',
}

function callPeer(displayName: string): CallPeer {
  return { userId: 1, username: 'peer', displayName }
}

function makeWiringHarness() {
  const channelStatus = ref<VoiceStatus>('idle')
  const channelName = ref('')
  const guildName = ref('')
  const callStatus = ref<CallStatus>('idle')
  const peer = ref<CallPeer | null>(null)
  useVoiceShellReporter({
    channelStatus,
    channelName,
    guildName,
    callStatus,
    callPeer: peer,
  })
  return { channelStatus, channelName, guildName, callStatus, callPeer: peer }
}

test('voice shell reporter: idle start is not reported and channel voice reports details across three states with guild name and empty fallback', () => {
  const { shell, calls, legacyCalls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellReporter()

  reporter.update(idle)
  assert.deepEqual(calls, [])

  reporter.update({ ...idle, channelStatus: 'connecting', channelName: '闲聊', guildName: '测试服务器' })
  reporter.update({ ...idle, channelStatus: 'connected', channelName: '闲聊', guildName: '测试服务器' })
  reporter.update({ ...idle, channelStatus: 'reconnecting', channelName: '闲聊', guildName: '测试服务器' })
  reporter.update({ ...idle, channelStatus: 'connected', channelName: '闲聊', guildName: '  ' })
  reporter.update({ ...idle, channelStatus: 'connecting', channelName: '闲聊', guildName: '' })
  reporter.update({ ...idle, channelStatus: 'reconnecting', channelName: '闲聊', guildName: '' })
  reporter.update({ ...idle, channelStatus: 'connected', channelName: '闲聊', guildName: '  修剪服务器  ' })
  reporter.update(idle)

  assert.deepEqual(legacyCalls, [])
  assert.deepEqual(calls, [
    { active: true, title: '闲聊', subtitle: '测试服务器 · 正在连接语音频道' },
    { active: true, title: '闲聊', subtitle: '测试服务器 · 正在语音频道中' },
    { active: true, title: '闲聊', subtitle: '测试服务器 · 语音重连中' },
    { active: true, title: '闲聊', subtitle: '正在语音频道中' },
    { active: true, title: '闲聊', subtitle: '正在连接语音频道' },
    { active: true, title: '闲聊', subtitle: '语音重连中' },
    { active: true, title: '闲聊', subtitle: '修剪服务器 · 正在语音频道中' },
    { active: false, title: '', subtitle: '' },
  ])
})

test('voice shell reporter: voice call reports details across outgoing/ringing/active and exits', () => {
  const { shell, calls, legacyCalls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellReporter()

  reporter.update(idle)
  reporter.update({ ...idle, callStatus: 'outgoing', callPeerName: '小明' })
  reporter.update({ ...idle, callStatus: 'ringing', callPeerName: '小明' })
  reporter.update({ ...idle, callStatus: 'active', callPeerName: '小明' })
  reporter.update(idle)

  assert.deepEqual(legacyCalls, [])
  assert.deepEqual(calls, [
    { active: true, title: '小明', subtitle: '正在呼叫…' },
    { active: true, title: '小明', subtitle: '语音来电中' },
    { active: true, title: '小明', subtitle: '正在语音通话' },
    { active: false, title: '', subtitle: '' },
  ])
})

test('voice shell reporter: voice call wins over voice channel as a complete pair and does not borrow channel title when peer name is empty', () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellReporter()

  reporter.update({ ...idle, channelStatus: 'connected', channelName: '频道甲', guildName: '服务器甲', callStatus: 'active' })
  reporter.update({ ...idle, channelStatus: 'connected', channelName: '频道甲', guildName: '服务器甲', callStatus: 'active', callPeerName: '小明' })
  reporter.update({ ...idle, channelStatus: 'connected', channelName: '频道甲', guildName: '服务器甲', callStatus: 'active' })
  reporter.update({ ...idle, callStatus: 'active' })
  reporter.update(idle)

  assert.deepEqual(calls, [
    { active: true, title: '', subtitle: '正在语音通话' },
    { active: true, title: '小明', subtitle: '正在语音通话' },
    { active: true, title: '', subtitle: '正在语音通话' },
    { active: false, title: '', subtitle: '' },
  ])
})

test('voice shell reporter: both sessions active, call exits first and restores channel details, then channel exits', () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellReporter()
  const both: VoiceShellReporterInput = {
    channelStatus: 'connected',
    channelName: '频道甲',
    guildName: '服务器甲',
    callStatus: 'active',
    callPeerName: '小明',
  }

  reporter.update(both)
  reporter.update({ ...both, callStatus: 'idle', callPeerName: '' })
  reporter.update(idle)

  assert.deepEqual(calls, [
    { active: true, title: '小明', subtitle: '正在语音通话' },
    { active: true, title: '频道甲', subtitle: '服务器甲 · 正在语音频道中' },
    { active: false, title: '', subtitle: '' },
  ])
})

test('voice shell reporter: both sessions active, channel exits first, then call exits', () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellReporter()

  reporter.update({
    channelStatus: 'connected',
    channelName: '频道甲',
    guildName: '服务器甲',
    callStatus: 'active',
    callPeerName: '小明',
  })
  reporter.update({ ...idle, callStatus: 'active', callPeerName: '小明' })
  reporter.update(idle)

  assert.deepEqual(calls, [
    { active: true, title: '小明', subtitle: '正在语音通话' },
    { active: false, title: '', subtitle: '' },
  ])
})

test('voice shell reporter: both sessions exit together reports inactive once', () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellReporter()

  reporter.update({
    channelStatus: 'connected',
    channelName: '频道甲',
    guildName: '服务器甲',
    callStatus: 'active',
    callPeerName: '小明',
  })
  reporter.update(idle)
  reporter.update(idle)

  assert.deepEqual(calls, [
    { active: true, title: '小明', subtitle: '正在语音通话' },
    { active: false, title: '', subtitle: '' },
  ])
})

test('voice shell reporter: deduplicates unchanged tuple and reports when title, guild, or status changes', () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellReporter()

  reporter.update({ ...idle, channelStatus: 'connected', channelName: '频道甲', guildName: '服务器甲' })
  reporter.update({ ...idle, channelStatus: 'connected', channelName: '频道甲', guildName: '服务器甲' })
  reporter.update({ ...idle, channelStatus: 'connected', channelName: '频道甲', guildName: '服务器乙' })
  reporter.update({ ...idle, channelStatus: 'connected', channelName: '频道乙', guildName: '服务器乙' })
  reporter.update({ ...idle, channelStatus: 'reconnecting', channelName: '频道乙', guildName: '服务器乙' })
  reporter.update({ ...idle, channelStatus: 'reconnecting', channelName: '频道乙', guildName: '服务器乙' })

  assert.deepEqual(calls, [
    { active: true, title: '频道甲', subtitle: '服务器甲 · 正在语音频道中' },
    { active: true, title: '频道甲', subtitle: '服务器乙 · 正在语音频道中' },
    { active: true, title: '频道乙', subtitle: '服务器乙 · 正在语音频道中' },
    { active: true, title: '频道乙', subtitle: '服务器乙 · 语音重连中' },
  ])
})

test('voice shell reporter: hidden channel changes are deferred until voice call ends', () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellReporter()

  reporter.update({
    channelStatus: 'connected',
    channelName: '频道甲',
    guildName: '服务器甲',
    callStatus: 'active',
    callPeerName: '小明',
  })
  reporter.update({
    channelStatus: 'reconnecting',
    channelName: '频道乙',
    guildName: '服务器乙',
    callStatus: 'active',
    callPeerName: '小明',
  })
  reporter.update({
    ...idle,
    channelStatus: 'reconnecting',
    channelName: '频道乙',
    guildName: '服务器乙',
  })
  reporter.update({ ...idle, callPeerName: '张三' })

  assert.deepEqual(calls, [
    { active: true, title: '小明', subtitle: '正在语音通话' },
    { active: true, title: '频道乙', subtitle: '服务器乙 · 语音重连中' },
    { active: false, title: '', subtitle: '' },
  ])
})

test('voice shell reporter: legacy shell without setVoiceSessionDetails falls back to setVoiceSessionState(active, title)', () => {
  const { shell, calls } = spyLegacyShell()
  installShell(shell)
  const reporter = createVoiceShellReporter()

  reporter.update(idle)
  reporter.update({ ...idle, channelStatus: 'connected', channelName: '频道甲', guildName: '服务器甲' })
  reporter.update({ ...idle, callStatus: 'ringing', callPeerName: '小明' })
  reporter.update(idle)

  assert.deepEqual(calls, [
    { active: true, label: '频道甲' },
    { active: true, label: '小明' },
    { active: false, label: '' },
  ])
})

test('voice shell reporter: absent celeryShell and very old shell without any report method are silent no-ops', () => {
  installShell(undefined)
  const absentReporter = createVoiceShellReporter()
  assert.doesNotThrow(() => {
    absentReporter.update(idle)
    absentReporter.update({ ...idle, channelStatus: 'connected', channelName: '频道甲', guildName: '服务器甲' })
    absentReporter.update(idle)
  })
  assert.deepEqual(Object.keys(globalThis.window as object), [])

  const oldShell: Shell = { platform: () => 'android', version: () => '1.1.0' }
  installShell(oldShell)
  const oldReporter = createVoiceShellReporter()
  assert.doesNotThrow(() => {
    oldReporter.update(idle)
    oldReporter.update({ ...idle, callStatus: 'ringing', callPeerName: '小明' })
    oldReporter.update(idle)
  })
  assert.deepEqual(Object.keys(oldShell).sort(), ['platform', 'version'])
  assert.equal('setVoiceSessionDetails' in oldShell, false)
  assert.equal('setVoiceSessionState' in oldShell, false)
})

test('voice shell reporter: missing channel and peer names are reported as empty title with subtitle intact', () => {
  const channelShell = spyShell()
  installShell(channelShell.shell)
  const channelReporter = createVoiceShellReporter()
  channelReporter.update({ ...idle, channelStatus: 'connecting', guildName: '服务器甲' })
  channelReporter.update(idle)
  assert.deepEqual(channelShell.calls, [
    { active: true, title: '', subtitle: '服务器甲 · 正在连接语音频道' },
    { active: false, title: '', subtitle: '' },
  ])

  const callShell = spyShell()
  installShell(callShell.shell)
  const callReporter = createVoiceShellReporter()
  callReporter.update({ ...idle, callStatus: 'outgoing' })
  callReporter.update(idle)
  assert.deepEqual(callShell.calls, [
    { active: true, title: '', subtitle: '正在呼叫…' },
    { active: false, title: '', subtitle: '' },
  ])
})

test('voice shell reporter wiring: real refs report channel voice states, guild name updates, and exit', async () => {
  const { shell, calls, legacyCalls } = spyShell()
  installShell(shell)
  const h = makeWiringHarness()
  assert.deepEqual(calls, [])

  h.channelStatus.value = 'connecting'
  h.channelName.value = '闲聊'
  h.guildName.value = '服务器甲'
  await nextTick()
  assert.deepEqual(calls, [{ active: true, title: '闲聊', subtitle: '服务器甲 · 正在连接语音频道' }])

  h.channelStatus.value = 'connected'
  await nextTick()
  h.channelStatus.value = 'reconnecting'
  await nextTick()
  h.guildName.value = ''
  await nextTick()
  h.channelStatus.value = 'idle'
  h.channelName.value = ''
  await nextTick()

  assert.deepEqual(legacyCalls, [])
  assert.deepEqual(calls, [
    { active: true, title: '闲聊', subtitle: '服务器甲 · 正在连接语音频道' },
    { active: true, title: '闲聊', subtitle: '服务器甲 · 正在语音频道中' },
    { active: true, title: '闲聊', subtitle: '服务器甲 · 语音重连中' },
    { active: true, title: '闲聊', subtitle: '语音重连中' },
    { active: false, title: '', subtitle: '' },
  ])
})

test('voice shell reporter wiring: channel and call refs combine with voice call priority and fallback', async () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const h = makeWiringHarness()

  h.channelStatus.value = 'connected'
  h.channelName.value = '频道甲'
  h.guildName.value = '服务器甲'
  await nextTick()
  assert.deepEqual(calls, [{ active: true, title: '频道甲', subtitle: '服务器甲 · 正在语音频道中' }])

  h.callStatus.value = 'ringing'
  h.callPeer.value = callPeer('小明')
  await nextTick()
  h.callStatus.value = 'active'
  await nextTick()
  h.callStatus.value = 'idle'
  h.callPeer.value = null
  await nextTick()
  h.channelStatus.value = 'idle'
  h.channelName.value = ''
  h.guildName.value = ''
  await nextTick()

  assert.deepEqual(calls, [
    { active: true, title: '频道甲', subtitle: '服务器甲 · 正在语音频道中' },
    { active: true, title: '小明', subtitle: '语音来电中' },
    { active: true, title: '小明', subtitle: '正在语音通话' },
    { active: true, title: '频道甲', subtitle: '服务器甲 · 正在语音频道中' },
    { active: false, title: '', subtitle: '' },
  ])
})

test('voice shell reporter wiring: ordinary browser and legacy shells behave safely', async () => {
  installShell(undefined)
  const absent = makeWiringHarness()
  await assert.doesNotReject(async () => {
    absent.channelStatus.value = 'connected'
    absent.channelName.value = '频道甲'
    absent.guildName.value = '服务器甲'
    await nextTick()
    absent.channelStatus.value = 'idle'
    absent.channelName.value = ''
    absent.guildName.value = ''
    await nextTick()
  })
  assert.deepEqual(Object.keys(globalThis.window as object), [])

  const legacy = spyLegacyShell()
  installShell(legacy.shell)
  const legacyHarness = makeWiringHarness()
  legacyHarness.callStatus.value = 'ringing'
  legacyHarness.callPeer.value = callPeer('小明')
  await nextTick()
  legacyHarness.callStatus.value = 'idle'
  legacyHarness.callPeer.value = null
  await nextTick()
  assert.deepEqual(legacy.calls, [
    { active: true, label: '小明' },
    { active: false, label: '' },
  ])

  const oldShell: Shell = { platform: () => 'android', version: () => '1.1.0' }
  installShell(oldShell)
  const old = makeWiringHarness()
  await assert.doesNotReject(async () => {
    old.callStatus.value = 'outgoing'
    old.callPeer.value = callPeer('小明')
    await nextTick()
    old.callStatus.value = 'idle'
    old.callPeer.value = null
    await nextTick()
  })
  assert.equal('setVoiceSessionDetails' in oldShell, false)
  assert.equal('setVoiceSessionState' in oldShell, false)
})
