<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Crown, ShieldCheck, MicOff, MessageSquareOff, Ban, Phone, Pointer } from '@lucide/vue'
import type { PresenceStatus, User, UserProfile } from '../types'
import { pokeUser } from '../api'
import { voiceLevelColorProgressPercent } from '../utils/voice-level'
import { useAppStore } from '../stores/app'
import { useToastStore } from '../stores/toast'
import { useVoiceStore } from '../stores/voice'
import { presenceStatusFor } from '../utils/presence-status'
import CallBlockMenu from './CallBlockMenu.vue'
import UserAvatar from './UserAvatar.vue'
import { layoutBoxOf } from '../utils/layout-box'

const app = useAppStore()
const voice = useVoiceStore()
const toast = useToastStore()

const props = defineProps<{
  userId: number
  profile: UserProfile | null
  member: User | null
  loading: boolean
  failed: boolean
  x: number
  y: number
  trigger: HTMLElement | null
  isSelf: boolean
  /** 卡片切换时跳过本次进场吸附：另一张卡的旧时钟不能把这张卡的弹簧推到终点。 */
  skipEnterSnap?: boolean
}>()
// 第二个参数「这次关闭是不是由另一个可交互控件上的 pointerdown 触发的」。
// 它不只是信息：在 pointerdown 里同步调 document.startViewTransition() 会让浏览器
// 吞掉紧随其后的 click（实测：pointerdown 里起视图转场，同一个按钮的 click 永不触发，
// 干净页面上也复现）。卡片是 document 上的指针监听（capture）关掉自己的，而用户此刻点的
// 往往是另一个控件——账户头像、用户设置、频道行。那条路径必须让 click 照常落地，
// 调用方据此跳过共享元素转场（点空白处关闭不受影响，收回头像的动效仍然照做）。
const emit = defineEmits<{ close: [restoreFocus?: boolean, blocksFollowingClick?: boolean] }>()

/** 指针落点是不是「点了要生效」的控件。空白处关闭不需要让路，控件上关闭必须让路。 */
function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return target.closest('button, a[href], input, select, textarea, summary, [role="menuitem"], [role="button"], [role="tab"], [role="switch"], [role="checkbox"]') !== null
}

const panel = ref<HTMLElement | null>(null)
const left = ref(props.x)
const top = ref(props.y)
const positioned = ref(false)
const originClass = ref('motion-origin-left')

function handleKeyDown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return
  event.preventDefault()
  emit('close', true)
}

function handlePointerDown(event: PointerEvent) {
  const target = event.target as Node
  if (panel.value?.contains(target) || props.trigger?.contains(target)) return
  emit('close', false, isInteractiveTarget(event.target))
}

function closeOnViewportChange(event: Event) {
  if (event.type === 'scroll' && event.target instanceof Node && panel.value?.contains(event.target)) return
  emit('close', false)
}

onMounted(async () => {
  document.addEventListener('pointerdown', handlePointerDown, true)
  window.addEventListener('resize', closeOnViewportChange)
  window.addEventListener('scroll', closeOnViewportChange, true)
  await nextTick()
  // 布局盒子而不是 rect：进场过渡的 scale 会让 rect 量到缩放后的尺寸（见 utils/layout-box.ts）。
  const triggerBounds = props.trigger?.getBoundingClientRect()
  const bounds = layoutBoxOf(panel.value)
  if (!triggerBounds || !bounds) return
  const margin = 8
  const gap = 8
  const maxWidth = window.innerWidth - bounds.width - margin
  const maxHeight = window.innerHeight - bounds.height - margin
  const center = triggerBounds.left + triggerBounds.width / 2
  const openRight = center <= window.innerWidth / 2
  originClass.value = openRight ? 'motion-origin-left' : 'motion-origin-right'
  const proposedLeft = openRight ? triggerBounds.right + gap : triggerBounds.left - gap - bounds.width
  left.value = Math.min(Math.max(margin, proposedLeft), maxWidth)
  top.value = Math.min(Math.max(margin, triggerBounds.top), maxHeight)
  positioned.value = true
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', handlePointerDown, true)
  window.removeEventListener('resize', closeOnViewportChange)
  window.removeEventListener('scroll', closeOnViewportChange, true)
  pokeAlive = false
  resetPokeButton()
})

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = Math.floor(seconds % 60)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(h)}:${pad(m)}:${pad(s)}`
}

function xpIntoLevel(value: NonNullable<UserProfile['voiceProgress']>): number {
  return Math.max(0, value.xp - value.levelStartXp)
}

function xpSpanForLevel(value: NonNullable<UserProfile['voiceProgress']>): number {
  return Math.max(0, value.levelEndXp - value.levelStartXp)
}

function xpFillPercent(value: NonNullable<UserProfile['voiceProgress']>): number {
  const span = xpSpanForLevel(value)
  if (span <= 0) return 0
  const pct = (xpIntoLevel(value) / span) * 100
  if (!Number.isFinite(pct)) return 0
  return Math.min(100, Math.max(0, pct))
}

function levelColorProgress(value: NonNullable<UserProfile['voiceProgress']>): string {
  return `${voiceLevelColorProgressPercent(value.level)}%`
}

function formatDate(value: string | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

const roleLabel = (role: string | undefined) => (role === 'owner' ? '服务器所有者' : role === 'admin' ? '服务器管理员' : '普通成员')

// 「语音通话」入口：仅当目标是同服成员（member 非空）且非自己时显示（spec 02）。
const callable = computed(() => props.member !== null && !props.isSelf)

function guildBanActive(member: User): boolean {
  if (member.permanentlyBanned) return true
  if (!member.temporaryBanUntil) return false
  const until = new Date(member.temporaryBanUntil).getTime()
  return Number.isFinite(until) && until > Date.now()
}

const pokeable = computed(() => props.member !== null && !props.isSelf && !guildBanActive(props.member))
const pokeBusy = ref(false)
const pokeDone = ref(false)
let pokeDoneTimer: number | undefined
let pokeAlive = true

function resetPokeButton() {
  if (pokeDoneTimer !== undefined) {
    window.clearTimeout(pokeDoneTimer)
    pokeDoneTimer = undefined
  }
  pokeBusy.value = false
  pokeDone.value = false
}

watch(() => props.userId, resetPokeButton)

async function poke() {
  if (pokeBusy.value || pokeDone.value) return
  const targetUserId = props.userId
  pokeBusy.value = true
  try {
    await pokeUser(targetUserId)
    if (!pokeAlive || props.userId !== targetUserId) return
    pokeDone.value = true
    pokeDoneTimer = window.setTimeout(() => {
      pokeDone.value = false
      pokeBusy.value = false
      pokeDoneTimer = undefined
    }, 10_000)
  } catch (error) {
    if (pokeAlive && props.userId === targetUserId) pokeBusy.value = false
    toast.showError(error instanceof Error ? error.message : '操作失败')
  }
}

function startCall() {
  const member = props.member
  if (!member) return
  emit('close', false)
  void voice.startCall({ userId: member.id, username: member.username, displayName: member.displayName })
}

function statusOf(userId: number): PresenceStatus {
  return presenceStatusFor(userId, app.user?.id ?? null, voice.ownPresenceStatus, app.presenceStatuses)
}

function remainingBan(member: User): string {
  if (!member.temporaryBanUntil) return ''
  const ms = new Date(member.temporaryBanUntil).getTime() - Date.now()
  if (ms <= 0) return ''
  const minutes = Math.ceil(ms / 60000)
  if (minutes < 60) return `${minutes} 分钟后解除`
  const hours = Math.ceil(minutes / 60)
  if (hours < 24) return `${hours} 小时后解除`
  return `${Math.ceil(hours / 24)} 天后解除`
}
</script>

<template>
  <!-- data-motion-key 让吸附时钟按用户分账（见 utils/motion-snap.ts）：切换成另一个人的卡时，
       旧卡的退场不会把新卡的弹簧吸附掉；同一张卡快速重开仍复用同一个键。
       data-motion-skip-snap 只在卡片切换时出现，让这张卡本次的进场不被自己的旧时钟吸附。 -->
  <section
    ref="panel"
    class="profile-card"
    :data-motion-key="'profile-card:' + userId"
    :data-motion-skip-snap="skipEnterSnap ? '' : undefined"
    :class="[originClass, { positioned }]"
    :style="{ left: `${left}px`, top: `${top}px` }"
    role="dialog"
    :aria-label="`${profile?.displayName ?? '用户'}的个人信息卡片`"
    @keydown="handleKeyDown"
  >
    <header class="profile-card-header">
      <UserAvatar :name="profile?.displayName ?? '用户'" :size="56" :status="statusOf(props.userId)" :user="member ?? undefined" />
      <div class="profile-card-id">
        <strong>{{ profile?.displayName ?? '用户' }}</strong>
        <div v-if="profile?.voiceProgress" class="profile-card-xp">
          <div class="profile-card-xp-head">
            <span class="profile-card-xp-level" :style="{ '--profile-level-color-progress': levelColorProgress(profile.voiceProgress) }">Lv.{{ profile.voiceProgress.level }}</span>
            <span class="profile-card-xp-num">{{ xpIntoLevel(profile.voiceProgress) }}/{{ xpSpanForLevel(profile.voiceProgress) }}</span>
          </div>
          <div class="profile-card-xp-track">
            <div class="profile-card-xp-fill" :style="{ width: xpFillPercent(profile.voiceProgress) + '%' }"></div>
          </div>
        </div>
        <small>@{{ profile?.username ?? '—' }}</small>
      </div>
      <div class="profile-card-flags">
        <span v-if="isSelf" class="profile-card-self">你</span>
        <Crown v-else-if="member?.role === 'owner'" :size="16" class="guild-role" aria-label="服务器所有者" />
        <ShieldCheck v-else-if="member?.role === 'admin'" :size="16" class="channel-role" aria-label="服务器管理员" />
      </div>
    </header>

    <div v-if="callable" class="profile-card-call-row">
      <button
        class="profile-card-call-button primary"
        type="button"
        title="语音通话"
        aria-label="语音通话"
        @click="startCall"
      >
        <Phone :size="16" />
        <span>语音通话</span>
      </button>
      <button
        v-if="pokeable"
        class="profile-card-call-button poke"
        :class="{ poked: pokeDone }"
        type="button"
        :title="pokeDone ? '已戳' : '戳一下'"
        :aria-label="pokeDone ? '已戳' : '戳一下'"
        :disabled="pokeBusy || pokeDone"
        @click="poke"
      >
        <span v-if="pokeDone">已戳</span>
        <Pointer v-else :size="16" />
      </button>
      <CallBlockMenu :user-id="props.userId" />
    </div>

    <div v-if="loading" class="profile-card-status">正在加载…</div>
    <div v-else-if="failed || !profile" class="profile-card-status">无法查看该用户的资料</div>
    <template v-else>
      <section class="profile-card-block">
        <h4>个人简介</h4>
        <p v-if="profile.bio" class="profile-card-bio">{{ profile.bio }}</p>
        <p v-else class="profile-card-empty">未填写简介</p>
      </section>
      <section class="profile-card-block">
        <h4>平台信息</h4>
        <dl class="profile-card-facts">
          <div><dt>在线时长</dt><dd>{{ formatDuration(profile.onlineSecondsTotal) }}</dd></div>
          <div><dt>账号创建</dt><dd>{{ formatDate(profile.createdAt) }}</dd></div>
        </dl>
      </section>
      <section v-if="member" class="profile-card-block">
        <h4>服务器权限信息</h4>
        <dl class="profile-card-facts">
          <div><dt>角色</dt><dd>{{ roleLabel(member.role) }}</dd></div>
          <div><dt>入服时间</dt><dd>{{ formatDate(member.createdAt) }}</dd></div>
          <div v-if="profile.voiceSecondsTotal != null"><dt>语音时长</dt><dd>{{ formatDuration(profile.voiceSecondsTotal) }}</dd></div>
        </dl>
        <div class="profile-card-badges">
          <span v-if="member.voiceMuted" class="profile-card-pill danger"><MicOff :size="14" />语音禁言</span>
          <span v-if="member.textMuted" class="profile-card-pill danger"><MessageSquareOff :size="14" />文字禁言</span>
          <span v-if="member.permanentlyBanned" class="profile-card-pill danger"><Ban :size="14" />永久封禁</span>
          <span v-else-if="member.temporaryBanUntil" class="profile-card-pill danger"><Ban :size="14" />临时封禁 · {{ remainingBan(member) }}</span>
        </div>
      </section>
      <section v-else class="profile-card-block">
        <h4>服务器权限信息</h4>
        <p class="profile-card-empty">不在当前服务器或已离服</p>
      </section>
    </template>
  </section>
</template>