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
}

interface Report {
  active: boolean
  label: string
}

function installShell(shell: Shell | undefined): void {
  Object.defineProperty(globalThis, 'window', {
    value: shell ? { celeryShell: shell } : {},
    configurable: true,
    writable: true,
  })
}

function spyShell(): { shell: Shell; calls: Report[] } {
  const calls: Report[] = []
  return {
    calls,
    shell: {
      platform: () => 'android',
      version: () => '1.0.0',
      setVoiceSessionState: (active, label) => {
        calls.push({ active, label })
      },
    },
  }
}

const idle: VoiceShellReporterInput = {
  channelStatus: 'idle',
  channelName: '',
  callStatus: 'idle',
  callPeerName: '',
}

function callPeer(displayName: string): CallPeer {
  return { userId: 1, username: 'peer', displayName }
}

function makeWiringHarness() {
  const channelStatus = ref<VoiceStatus>('idle')
  const channelName = ref('')
  const callStatus = ref<CallStatus>('idle')
  const callPeer = ref<CallPeer | null>(null)
  useVoiceShellReporter({ channelStatus, channelName, callStatus, callPeer })
  return { channelStatus, channelName, callStatus, callPeer }
}

test('voice shell reporter: idle start is not reported and channel voice enters/exits once', () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellReporter()

  reporter.update(idle)
  assert.deepEqual(calls, [])

  reporter.update({ ...idle, channelStatus: 'connecting', channelName: '闲聊' })
  assert.deepEqual(calls, [{ active: true, label: '闲聊' }])

  reporter.update({ ...idle, channelStatus: 'connected', channelName: '闲聊' })
  reporter.update({ ...idle, channelStatus: 'reconnecting', channelName: '闲聊' })
  assert.equal(calls.length, 1)

  reporter.update(idle)
  assert.deepEqual(calls, [
    { active: true, label: '闲聊' },
    { active: false, label: '' },
  ])
})

test('voice shell reporter: call voice reports active across outgoing/ringing/active and exits', () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellReporter()

  reporter.update(idle)
  reporter.update({ ...idle, callStatus: 'outgoing', callPeerName: '小明' })
  assert.deepEqual(calls, [{ active: true, label: '小明' }])

  reporter.update({ ...idle, callStatus: 'ringing', callPeerName: '小明' })
  reporter.update({ ...idle, callStatus: 'active', callPeerName: '小明' })
  assert.equal(calls.length, 1)

  reporter.update(idle)
  assert.deepEqual(calls, [
    { active: true, label: '小明' },
    { active: false, label: '' },
  ])
})

test('voice shell reporter: call peer name wins when both are active and falls back to the channel name', () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellReporter()

  reporter.update({ ...idle, channelStatus: 'connected', channelName: '频道甲', callStatus: 'active' })
  assert.deepEqual(calls, [{ active: true, label: '频道甲' }])

  reporter.update({ ...idle, channelStatus: 'connected', channelName: '频道甲', callStatus: 'active', callPeerName: '小明' })
  reporter.update({ ...idle, channelStatus: 'connected', channelName: '频道甲', callStatus: 'active' })
  assert.deepEqual(calls, [
    { active: true, label: '频道甲' },
    { active: true, label: '小明' },
    { active: true, label: '频道甲' },
  ])

  reporter.update({ ...idle, callStatus: 'active' })
  assert.deepEqual(calls.at(-1), { active: true, label: '' })

  reporter.update(idle)
  assert.deepEqual(calls.at(-1), { active: false, label: '' })
})

test('voice shell reporter: both sessions active, call exits first, then channel exits', () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellReporter()
  const both: VoiceShellReporterInput = { ...idle, channelStatus: 'connected', channelName: '频道甲', callStatus: 'active', callPeerName: '小明' }

  reporter.update(both)
  reporter.update({ ...both, callStatus: 'idle', callPeerName: '' })
  reporter.update({ ...both, channelStatus: 'idle', channelName: '', callStatus: 'idle', callPeerName: '' })
  assert.deepEqual(calls, [
    { active: true, label: '小明' },
    { active: true, label: '频道甲' },
    { active: false, label: '' },
  ])
})

test('voice shell reporter: both sessions active, channel exits first, then call exits', () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellReporter()

  reporter.update({ ...idle, channelStatus: 'connected', channelName: '频道甲', callStatus: 'active', callPeerName: '小明' })
  reporter.update({ ...idle, channelStatus: 'idle', channelName: '', callStatus: 'active', callPeerName: '小明' })
  reporter.update(idle)
  assert.deepEqual(calls, [
    { active: true, label: '小明' },
    { active: false, label: '' },
  ])
})

test('voice shell reporter: both sessions exit together reports inactive once', () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellReporter()

  reporter.update({ ...idle, channelStatus: 'connected', channelName: '频道甲', callStatus: 'active', callPeerName: '小明' })
  reporter.update(idle)
  reporter.update(idle)
  assert.deepEqual(calls, [
    { active: true, label: '小明' },
    { active: false, label: '' },
  ])
})

test('voice shell reporter: hidden channel name change is not reported until call ends', () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellReporter()

  reporter.update({ ...idle, channelStatus: 'connected', channelName: '频道甲', callStatus: 'active', callPeerName: '小明' })
  reporter.update({ ...idle, channelStatus: 'connected', channelName: '频道乙', callStatus: 'active', callPeerName: '小明' })
  reporter.update({ ...idle, channelStatus: 'connected', channelName: '频道乙' })
  reporter.update({ ...idle, callPeerName: '张三' })
  assert.deepEqual(calls, [
    { active: true, label: '小明' },
    { active: true, label: '频道乙' },
    { active: false, label: '' },
  ])
})

test('voice shell reporter: absent celeryShell is a silent no-op', () => {
  installShell(undefined)
  const reporter = createVoiceShellReporter()
  assert.doesNotThrow(() => {
    reporter.update(idle)
    reporter.update({ ...idle, channelStatus: 'connected', channelName: '频道甲' })
    reporter.update(idle)
  })
  assert.deepEqual(Object.keys(globalThis.window as object), [])
})

test('voice shell reporter: old shell without setVoiceSessionState is a silent no-op', () => {
  const oldShell: Shell = { platform: () => 'android', version: () => '1.1.0' }
  installShell(oldShell)
  const reporter = createVoiceShellReporter()
  assert.doesNotThrow(() => {
    reporter.update(idle)
    reporter.update({ ...idle, callStatus: 'ringing', callPeerName: '小明' })
    reporter.update(idle)
  })
  assert.deepEqual(Object.keys(oldShell).sort(), ['platform', 'version'])
  assert.equal('setVoiceSessionState' in oldShell, false)
})

test('voice shell reporter: missing channel and peer names are reported as empty labels', () => {
  const channelShell = spyShell()
  installShell(channelShell.shell)
  const channelReporter = createVoiceShellReporter()
  channelReporter.update({ ...idle, channelStatus: 'connecting' })
  channelReporter.update(idle)
  assert.deepEqual(channelShell.calls, [
    { active: true, label: '' },
    { active: false, label: '' },
  ])

  const callShell = spyShell()
  installShell(callShell.shell)
  const callReporter = createVoiceShellReporter()
  callReporter.update({ ...idle, callStatus: 'outgoing' })
  callReporter.update(idle)
  assert.deepEqual(callShell.calls, [
    { active: true, label: '' },
    { active: false, label: '' },
  ])
})

test('voice shell reporter wiring: real refs report channel voice enter/exit once', async () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const h = makeWiringHarness()
  assert.deepEqual(calls, [])

  h.channelStatus.value = 'connecting'
  h.channelName.value = '闲聊'
  await nextTick()
  assert.deepEqual(calls, [{ active: true, label: '闲聊' }])

  h.channelStatus.value = 'connected'
  await nextTick()
  h.channelStatus.value = 'reconnecting'
  await nextTick()
  assert.equal(calls.length, 1)

  h.channelStatus.value = 'idle'
  h.channelName.value = ''
  await nextTick()
  assert.deepEqual(calls, [
    { active: true, label: '闲聊' },
    { active: false, label: '' },
  ])
})

test('voice shell reporter wiring: channel and call refs combine with voice call peer label priority', async () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const h = makeWiringHarness()

  h.channelStatus.value = 'connected'
  h.channelName.value = '频道甲'
  await nextTick()
  assert.deepEqual(calls, [{ active: true, label: '频道甲' }])

  h.callStatus.value = 'ringing'
  h.callPeer.value = callPeer('小明')
  await nextTick()
  assert.equal(calls.length, 2)
  assert.deepEqual(calls.at(-1), { active: true, label: '小明' })

  h.callStatus.value = 'idle'
  h.callPeer.value = null
  await nextTick()
  assert.deepEqual(calls.at(-1), { active: true, label: '频道甲' })

  h.channelStatus.value = 'idle'
  h.channelName.value = ''
  await nextTick()
  assert.deepEqual(calls, [
    { active: true, label: '频道甲' },
    { active: true, label: '小明' },
    { active: true, label: '频道甲' },
    { active: false, label: '' },
  ])
})

test('voice shell reporter wiring: ordinary browser and old shell stay silent', async () => {
  installShell(undefined)
  const absent = makeWiringHarness()
  await assert.doesNotReject(async () => {
    absent.channelStatus.value = 'connected'
    absent.channelName.value = '频道甲'
    await nextTick()
    absent.channelStatus.value = 'idle'
    absent.channelName.value = ''
    await nextTick()
  })
  assert.deepEqual(Object.keys(globalThis.window as object), [])

  const oldShell: Shell = { platform: () => 'android', version: () => '1.1.0' }
  installShell(oldShell)
  const old = makeWiringHarness()
  await assert.doesNotReject(async () => {
    old.callStatus.value = 'ringing'
    old.callPeer.value = callPeer('小明')
    await nextTick()
    old.callStatus.value = 'idle'
    old.callPeer.value = null
    await nextTick()
  })
  assert.equal('setVoiceSessionState' in oldShell, false)
})
