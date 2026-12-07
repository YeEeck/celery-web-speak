<script setup lang="ts">
import { computed } from 'vue'
import { LogOut } from '@lucide/vue'
import type { VoiceStatus } from '../stores/voice'

// 组件按词汇表叫「连接卡片」；根类名沿用 e2e 冻结的旧名 .voice-connection-panel。
// 连接卡片（票 02 从 AppShell 拆出）：只负责呈现这张卡片，并把「断开」抛给外壳，
// 不直接读 store。类名、DOM 层级与文案保持搬家前原样。
// status 取自 stores/voice（store 从 voice-mute-deafen 透出 VoiceStatus），不做窄化，外壳可以直接透传
// voice.status（joined 为真时实际只会是 connecting / connected / reconnecting）。
// connected 由 status 派生：同一个事实只留一处，避免两个 prop 互相矛盾。
const props = defineProps<{
  status: VoiceStatus
  guildName: string
  channelName: string
  audioBitrateKbps: number
  callChannelDeafened: boolean
  transmissionModeError: string
}>()
const emit = defineEmits<{ leave: [] }>()
const connected = computed(() => props.status === 'connected')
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
