import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createVoiceShellSessionReporter,
  type VoiceShellSessionInput,
} from '../src/stores/voice-shell-session.ts'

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

const idle: VoiceShellSessionInput = {
  channelStatus: 'idle',
  channelName: '',
  callStatus: 'idle',
  callPeerName: '',
}

test('voice shell session: idle start is not reported and channel voice enters/exits once', () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellSessionReporter()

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

test('voice shell session: call voice reports active across outgoing/ringing/active and exits', () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellSessionReporter()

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

test('voice shell session: call peer name wins when both are active and falls back to the channel name', () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellSessionReporter()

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

test('voice shell session: both sessions active, call exits first, then channel exits', () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellSessionReporter()
  const both: VoiceShellSessionInput = { ...idle, channelStatus: 'connected', channelName: '频道甲', callStatus: 'active', callPeerName: '小明' }

  reporter.update(both)
  reporter.update({ ...both, callStatus: 'idle', callPeerName: '' })
  reporter.update({ ...both, channelStatus: 'idle', channelName: '', callStatus: 'idle', callPeerName: '' })
  assert.deepEqual(calls, [
    { active: true, label: '小明' },
    { active: true, label: '频道甲' },
    { active: false, label: '' },
  ])
})

test('voice shell session: both sessions active, channel exits first, then call exits', () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellSessionReporter()

  reporter.update({ ...idle, channelStatus: 'connected', channelName: '频道甲', callStatus: 'active', callPeerName: '小明' })
  reporter.update({ ...idle, channelStatus: 'idle', channelName: '', callStatus: 'active', callPeerName: '小明' })
  reporter.update(idle)
  assert.deepEqual(calls, [
    { active: true, label: '小明' },
    { active: false, label: '' },
  ])
})

test('voice shell session: both sessions exit together reports inactive once', () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellSessionReporter()

  reporter.update({ ...idle, channelStatus: 'connected', channelName: '频道甲', callStatus: 'active', callPeerName: '小明' })
  reporter.update(idle)
  reporter.update(idle)
  assert.deepEqual(calls, [
    { active: true, label: '小明' },
    { active: false, label: '' },
  ])
})

test('voice shell session: hidden channel name change is not reported until call ends', () => {
  const { shell, calls } = spyShell()
  installShell(shell)
  const reporter = createVoiceShellSessionReporter()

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

test('voice shell session: absent celeryShell is a silent no-op', () => {
  installShell(undefined)
  const reporter = createVoiceShellSessionReporter()
  assert.doesNotThrow(() => {
    reporter.update(idle)
    reporter.update({ ...idle, channelStatus: 'connected', channelName: '频道甲' })
    reporter.update(idle)
  })
  assert.deepEqual(Object.keys(globalThis.window as object), [])
})

test('voice shell session: old shell without setVoiceSessionState is a silent no-op', () => {
  const oldShell: Shell = { platform: () => 'android', version: () => '1.1.0' }
  installShell(oldShell)
  const reporter = createVoiceShellSessionReporter()
  assert.doesNotThrow(() => {
    reporter.update(idle)
    reporter.update({ ...idle, callStatus: 'ringing', callPeerName: '小明' })
    reporter.update(idle)
  })
  assert.deepEqual(Object.keys(oldShell).sort(), ['platform', 'version'])
  assert.equal('setVoiceSessionState' in oldShell, false)
})

test('voice shell session: missing channel and peer names are reported as empty labels', () => {
  const channelShell = spyShell()
  installShell(channelShell.shell)
  const channelReporter = createVoiceShellSessionReporter()
  channelReporter.update({ ...idle, channelStatus: 'connecting' })
  channelReporter.update(idle)
  assert.deepEqual(channelShell.calls, [
    { active: true, label: '' },
    { active: false, label: '' },
  ])

  const callShell = spyShell()
  installShell(callShell.shell)
  const callReporter = createVoiceShellSessionReporter()
  callReporter.update({ ...idle, callStatus: 'outgoing' })
  callReporter.update(idle)
  assert.deepEqual(callShell.calls, [
    { active: true, label: '' },
    { active: false, label: '' },
  ])
})
