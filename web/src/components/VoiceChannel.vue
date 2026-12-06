<script setup lang="ts">
import { computed, ref } from 'vue'
import { ChevronRight, MicOff, Music2, Signal, Volume2, VolumeX } from '@lucide/vue'
import UserAvatar from './UserAvatar.vue'
import { useAppStore } from '../stores/app'
import { useVoiceStore, type VoiceParticipant } from '../stores/voice'
import { useToastStore } from '../stores/toast'
import { backgroundAudioStatusLabel, microphoneStatusLabel, voiceQualityDisplay } from '../stores/voice-utils'
import type { Channel, PresenceStatus } from '../types'

const props = defineProps<{ channel: Channel; actionMenuUserId?: number | null }>()
const emit = defineEmits<{
  channelMenu: [channel: Channel, trigger: HTMLElement, x: number, y: number]
  participantMenu: [channel: Channel, participant: VoiceParticipant, trigger: HTMLElement, x: number, y: number]
  participantCard: [channel: Channel, participant: VoiceParticipant, trigger: HTMLElement, x: number, y: number, onClose: () => void]
}>()
const app = useAppStore()
const voice = useVoiceStore()
const toast = useToastStore()
const selectedId = ref<number | null>(null)

const connected = computed(() => voice.joined && voice.connectedChannelId === props.channel.id)
const roomState = computed(() => app.voiceRooms.find((room) => room.channelId === props.channel.id))
const previewParticipants = computed(() => roomState.value?.participants ?? [])
const statusLabel = computed(() => {
  if (voice.connectedChannelId === props.channel.id && voice.status === 'connecting') return '正在连接'
  if (voice.connectedChannelId === props.channel.id && voice.status === 'reconnecting') return '正在重连'
  const count = connected.value ? voice.participants.length : previewParticipants.value.length
  if (count > 0) return `${count} 人已连接`
  if (voice.connectedChannelId === props.channel.id && voice.status === 'error') return '连接失败'
  return '点击加入'
})

function userFor(participant: VoiceParticipant | { userId: number }) {
  return app.users.find((user) => user.id === participant.userId)
}

// 通话中来频道邀请被拒（ticket 04 / ADR-0032）：通话进行中（呼出/振铃/通话中）
// 点击加入或切换语音频道被拒，提示「正在通话中」。语义判定放在组件层，不给
// voice-session 深模块灌注通话知识。
function joinChannel() {
  if (voice.callStatus !== 'idle') {
    toast.showWarning('正在通话中')
    return
  }
  void voice.join(props.channel.id)
}

function statusFor(participant: VoiceParticipant | { userId: number }): PresenceStatus | undefined {
  const user = userFor(participant)
  if (!user) return undefined
  if (user.id === app.user?.id) return voice.ownPresenceStatus
  return app.presenceStatuses[user.id]
}

function openContextMenu(event: MouseEvent) {
  emit('channelMenu', props.channel, event.currentTarget as HTMLElement, event.clientX, event.clientY)
}

function openKeyboardMenu(event: KeyboardEvent) {
  if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
  event.preventDefault()
  const trigger = event.currentTarget as HTMLElement
  const bounds = trigger.getBoundingClientRect()
  emit('channelMenu', props.channel, trigger, bounds.right + 4, bounds.top)
}

function openParticipantMenu(participant: VoiceParticipant, event: MouseEvent) {
  if (participant.isLocal) return
  const trigger = event.currentTarget as HTMLElement
  const bounds = trigger.getBoundingClientRect()
  emit('participantMenu', props.channel, participant, trigger, event.clientX || bounds.right + 4, event.clientY || bounds.top)
}

function openParticipantCard(participant: VoiceParticipant, event: MouseEvent) {
  const trigger = event.currentTarget as HTMLElement
  const bounds = trigger.getBoundingClientRect()
  selectedId.value = participant.userId
  emit('participantCard', props.channel, participant, trigger, event.clientX || (bounds.left + 1), event.clientY || (bounds.top + 1), () => { selectedId.value = null })
}

function openParticipantKeyboardMenu(participant: VoiceParticipant, event: KeyboardEvent) {
  if (participant.isLocal || (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))) return
  event.preventDefault()
  const trigger = event.currentTarget as HTMLElement
  const bounds = trigger.getBoundingClientRect()
  emit('participantMenu', props.channel, participant, trigger, bounds.right + 4, bounds.top)
}
</script>

<template>
  <section class="voice-channel-block">
    <button
      :class="['channel-row', { connected }]"
      :disabled="voice.status === 'connecting'"
      @click="joinChannel"
      @contextmenu.prevent="openContextMenu"
      @keydown="openKeyboardMenu"
    >
      <Volume2 :size="18" />
      <span class="channel-label">
        <strong>{{ channel.name }}</strong>
        <small>{{ statusLabel }}</small>
      </span>
      <ChevronRight v-if="!connected" :size="16" />
      <!-- 连接态（ADR-0046）：行尾点。过渡/重连跟语音面板一样走黄，只有真的
           走到 connected 才是「已连接」的绿——否则点着还没连上就先绿了。 -->
      <span v-else :class="['channel-connection-dot', { pending: voice.status !== 'connected' }]" />
    </button>

    <TransitionGroup v-if="connected" name="motion-list" tag="div" class="voice-members">
      <div v-for="participant in voice.participants" :key="participant.identity" class="voice-member">
        <button
          :class="['voice-member-main', { 'local-participant': participant.isLocal, active: selectedId === participant.userId }]"
          :title="participant.isLocal ? '查看自己的个人信息' : `${participant.name}的个人信息`"
          :aria-label="participant.isLocal ? `${participant.name}（你）` : `${participant.name}的个人信息`"
          :aria-haspopup="'dialog'"
          @click="openParticipantCard(participant, $event)"
          @contextmenu.prevent="openParticipantMenu(participant, $event)"
          @keydown="openParticipantKeyboardMenu(participant, $event)"
        >
          <UserAvatar :name="participant.name" :size="30" :status="statusFor(participant)" :user="userFor(participant)" />
          <span class="voice-member-name" :class="{ speaking: participant.isSpeaking }">
            {{ participant.name }}<small v-if="participant.isLocal">你</small>
          </span>
          <span v-if="microphoneStatusLabel(participant) || participant.deafened || participant.backgroundAudioAvailable" class="voice-status-icons">
            <span
              v-if="microphoneStatusLabel(participant)"
              :class="['voice-status-icon', { 'local-muted': participant.microphoneMuted }]"
              role="img"
              :aria-label="microphoneStatusLabel(participant)!"
              :title="microphoneStatusLabel(participant)!"
            >
              <MicOff :size="15" :class="{ 'muted-icon': !participant.microphoneMuted }" />
            </span>
            <span v-if="participant.deafened" class="voice-status-icon" role="img" aria-label="耳机已静音" title="耳机已静音">
              <VolumeX :size="15" class="muted-icon" />
            </span>
            <span
              v-if="participant.backgroundAudioAvailable"
              :class="['voice-status-icon', 'background-audio-status', { inactive: !participant.backgroundAudioActive, 'local-muted': participant.backgroundAudioMuted }]"
              role="img"
              :aria-label="backgroundAudioStatusLabel(participant)"
              :title="backgroundAudioStatusLabel(participant)"
            >
              <Music2 :size="15" />
            </span>
          </span>
          <span
            v-if="voiceQualityDisplay(participant.quality).unknown"
            class="quality-dot"
            role="img"
            :aria-label="voiceQualityDisplay(participant.quality).title"
            :title="voiceQualityDisplay(participant.quality).title"
          ></span>
          <span
            v-else
            class="quality-bars"
            role="img"
            :aria-label="voiceQualityDisplay(participant.quality).title"
            :title="voiceQualityDisplay(participant.quality).title"
          >
            <i v-for="bar in 3" :key="bar" :class="{ lit: bar <= voiceQualityDisplay(participant.quality).bars }" />
          </span>
        </button>
        <span v-if="userFor(participant)?.voiceMuted" class="guild-muted">已禁言</span>
      </div>
      <p v-if="voice.status === 'reconnecting'" class="voice-notice"><Signal :size="14" /> 正在恢复语音连接</p>
    </TransitionGroup>
    <div v-else-if="previewParticipants.length" class="voice-members voice-members-preview">
      <div v-for="participant in previewParticipants" :key="participant.identity" class="voice-member">
        <div class="voice-member-main">
          <UserAvatar :name="userFor(participant)?.displayName ?? participant.name" :size="30" :user="userFor(participant)" />
          <span class="voice-member-name">{{ userFor(participant)?.displayName ?? participant.name }}</span>
        </div>
      </div>
    </div>
    <p v-if="connected && voice.deafenedSyncError" class="voice-error">{{ voice.deafenedSyncError }}</p>
    <p v-if="voice.connectedChannelId === channel.id && voice.errorMessage" class="voice-error">{{ voice.errorMessage }}</p>
  </section>
</template>
