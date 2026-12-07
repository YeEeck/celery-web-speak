<script setup lang="ts">
import { LogOut } from '@lucide/vue'

// 组件按词汇表叫「连接卡片」；根类名沿用 e2e 冻结的旧名 .voice-connection-panel。
// 语音连接区（票 02 从 AppShell 拆出）：只负责呈现这张连接卡片，并把「断开」抛给外壳，
// 不直接读 store。类名、DOM 层级与文案保持搬家前原样。
// status 取值与 stores/voice-session.ts 的 VoiceStatus 一致，不做窄化，外壳可以直接透传
// voice.status（joined 为真时实际只会是 connecting / connected / reconnecting）。
type VoiceStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error'

defineProps<{
  connected: boolean
  status: VoiceStatus
  guildName: string
  channelName: string
  audioBitrateKbps: number
  callChannelDeafened: boolean
  transmissionModeError: string
}>()
const emit = defineEmits<{ leave: [] }>()
</script>

<template>
  <div :class="['voice-connection-panel', { connected }]">
    <div class="voice-connection-summary">
      <span class="connection-indicator" />
      <span>
        <strong>{{ status === 'connecting' ? '正在连接' : status === 'connected' ? '语音已连接' : '正在重连' }}</strong>
        <small class="voice-connection-detail">
          <span class="voice-connection-location">{{ guildName }} / {{ channelName }}</span>
          <span class="voice-connection-bitrate">· {{ audioBitrateKbps }} kbps</span>
        </small>
      </span>
      <button
        class="icon-button danger voice-disconnect-button"
        type="button"
        :title="status === 'connecting' ? '取消语音连接' : '断开语音'"
        :aria-label="status === 'connecting' ? '取消语音连接' : '断开语音'"
        @click="emit('leave')"
      ><LogOut :size="18" /></button>
    </div>
    <p v-if="callChannelDeafened" class="voice-call-deafen-notice" role="status">
      通话中 · 频道已静音
      <small>挂断后恢复</small>
    </p>
    <p v-if="transmissionModeError" class="voice-control-error" role="alert">{{ transmissionModeError }}</p>
  </div>
</template>
