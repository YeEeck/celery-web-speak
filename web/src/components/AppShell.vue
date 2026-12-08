<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { EllipsisVertical, Gamepad2, Hash, Plus, Radio, ServerCog, Settings2, X } from '@lucide/vue'
import AccountMenu from './AccountMenu.vue'
import ChannelActionMenu from './ChannelActionMenu.vue'
import MessageActionMenu from './MessageActionMenu.vue'
import GuildAdminPanel from './GuildAdminPanel.vue'
import PlatformAdminPanel from './PlatformAdminPanel.vue'
import ChangelogModal from './ChangelogModal.vue'
import CallOverlay from './CallOverlay.vue'
import ChatPane from './ChatPane.vue'
import LeaveGuildDialog from './LeaveGuildDialog.vue'
import LogoutDialog from './LogoutDialog.vue'
import MemberList from './MemberList.vue'
import PlatformGuildsPanel from './PlatformGuildsPanel.vue'
import ProfileCard from './ProfileCard.vue'
import ProfilePanel from './ProfilePanel.vue'
import GuildActionMenu from './GuildActionMenu.vue'
import GuildIcon from './GuildIcon.vue'
import UserControls from './UserControls.vue'
import UserAvatar from './UserAvatar.vue'
import VoiceChannel from './VoiceChannel.vue'
import VoiceConnectionCard from './VoiceConnectionCard.vue'
import VoiceParticipantActionMenu from './VoiceParticipantActionMenu.vue'
import { getUserProfile, request } from '../api'
import { useAppStore } from '../stores/app'
import { usePokePromptStore } from '../stores/poke-prompt'
import { useToastStore } from '../stores/toast'
import { useVoiceStore, type VoiceParticipant } from '../stores/voice'
import { useVoiceShortcuts } from '../stores/voice-shortcuts'
import {
  nameSharedElement,
  profileCardElement,
  runSharedTransition,
  sharedAvatarOf,
  sharedTransitionStart,
} from '../utils/view-transition'
import type { Channel, GuildSummary, Message, UserProfile, User, VersionResponse } from '../types'

const LAST_SEEN_VERSION_KEY = 'cws.lastSeenVersion'

const app = useAppStore()
const voice = useVoiceStore()
const toast = useToastStore()
const pokePrompts = usePokePromptStore()
// 展示顺序与数组顺序相反：最新的一条排在最上面，新的一条插进来时旧的才需要往下让位
// （TransitionGroup 的 move 过渡在这时才真的有事可做）。数组本身保持「旧 → 新」，
// 因为超出上限时淘汰的是数组里的第一条，也就是最旧的那条。
const toastsNewestFirst = computed(() => [...toast.toasts].reverse())
useVoiceShortcuts()
const channelsOpen = ref(false)
const membersOpen = ref(false)
const desktopMembersVisible = ref(true)
const wideMemberLayout = ref(window.matchMedia('(min-width: 1141px)').matches)
const profileOpen = ref(false)
const profileInitialTab = ref<'account' | 'audio'>('account')
const profileInitialAudioSubNav = ref<'input' | 'output'>('input')
const profileFocusReturn = ref<HTMLElement | null>(null)
const adminOpen = ref(false)
const adminInitialTab = ref<'guild' | 'channel' | 'users' | undefined>()
const adminInitialChannelId = ref<number | null>(null)
const changelogOpen = ref(false)
const platformOpen = ref(false)
const platformInitialGuildId = ref<number | null>(null)
const platformCreateOnOpen = ref(false)
const platformAdminOpen = ref(false)
const leavingGuild = ref(false)
const leaveTarget = ref<GuildSummary | null>(null)
const leaveDialogTrigger = ref<HTMLElement | null>(null)
const guildActionMenu = ref<{
  guild: GuildSummary
  x: number
  y: number
  align: 'start' | 'end'
  trigger: HTMLElement | null
} | null>(null)
const guildActionTrigger = ref<HTMLButtonElement | null>(null)
const channelActionMenu = ref<{
  channel: Channel
  x: number
  y: number
  trigger: HTMLElement | null
} | null>(null)
const messageActionMenu = ref<{
  message: Message
  x: number
  y: number
  trigger: HTMLElement | null
} | null>(null)
const voiceParticipantActionMenu = ref<{
  guildId: number
  channelId: number
  userId: number
  x: number
  y: number
  trigger: HTMLElement | null
} | null>(null)
const participantManagementPending = ref(false)
const profileCard = ref<{ userId: number; x: number; y: number; trigger: HTMLElement | null; onClose: (() => void) | null; guildId: number | null; skipEnterSnap: boolean } | null>(null)
// 卡片切换的判定窗口：pointerdown 已经把旧卡送进 120ms 退场，click 才打开新卡。
// 退场可能被吸附成一帧、卡片先于 click 从 DOM 移除；所以「刚关过一张卡」也按切换处理，
// 让新卡走普通 CSS 进场，并跳过它自己的吸附时钟。
const PROFILE_CARD_SWITCH_WINDOW_MS = 400
let lastClosedProfileCard: { userId: number; at: number } | null = null
const profileCardData = ref<UserProfile | null>(null)
// 共享元素（票 10）只在「真的起了一次视图转场」的那次开合里关掉 Vue 的进出场：
// 视图转场期间页面自己的 DOM 不被绘制，画面上只有两张快照，而 Vue 的进场第一帧是
// opacity 0 / scale(.96)——留着它，新快照拍到的就是「头像长成一个看不见的盒子」。
// 不支持与减少动态效果的路径上 start 为 null，这个标志恒为 false，motion-popover 照常播。
const profileCardViewTransition = ref(false)
const profileCardLoading = ref(false)
const profileCardFailed = ref(false)
let profileCardVersion = 0
const profileCardMember = computed(() => {
  if (!profileCard.value) return null
  return app.users.find((user) => user.id === profileCard.value!.userId) ?? null
})
const settingsTrigger = ref<HTMLButtonElement | null>(null)
const accountTrigger = ref<HTMLButtonElement | null>(null)
const accountMenuOpen = ref(false)
const logoutOpen = ref(false)
const loggingOut = ref(false)
const currentVersion = ref('')
let wideMemberQuery: MediaQueryList | null = null
let mobileQuery: MediaQueryList | null = null

const membersVisible = computed(() => wideMemberLayout.value ? desktopMembersVisible.value : membersOpen.value)
const voiceParticipantMenuTarget = computed(() => {
  const menu = voiceParticipantActionMenu.value
  if (!menu || voice.connectedGuildId !== menu.guildId || voice.connectedChannelId !== menu.channelId) return null
  return voice.participants.find((participant) => !participant.isLocal && participant.userId === menu.userId) ?? null
})
const voiceParticipantMenuMember = computed(() => {
  const target = voiceParticipantMenuTarget.value
  return target ? app.users.find((member) => member.id === target.userId) ?? null : null
})
const canManageVoiceParticipant = computed(() => {
  const target = voiceParticipantMenuMember.value
  const guild = app.activeGuild
  if (!target || !guild || !app.isGuildAdmin || target.id === app.user?.id || target.role === 'owner') return false
  return target.role !== 'admin' || app.isPlatformAdmin || guild.role === 'owner'
})

watch(() => {
  if (app.activeGuildId !== voice.connectedGuildId) return null
  const channel = app.voiceChannels.find((item) => item.id === voice.connectedChannelId)
  if (!channel) return null
  return channel
}, (channel) => {
  if (!channel) return
  const changes = voice.updateConnectedChannelSettings(channel)
  if (voice.joined && (changes.microphoneChanged || changes.backgroundAudioChanged)) {
    void voice.applyPublishSettingsChange(changes.microphoneChanged, changes.backgroundAudioChanged)
  }
})
watch(() => app.activeGuildId === voice.connectedGuildId && app.voiceChannels.some((channel) => channel.id === voice.connectedChannelId), (exists) => {
  if (!exists && voice.joined && app.activeGuildId === voice.connectedGuildId) void voice.leave()
})
watch(() => voice.connectedGuildId === null || app.guilds.some((guild) => guild.id === voice.connectedGuildId && guild.joined), (hasMembership) => {
  if (!hasMembership && voice.joined) void voice.leave({ notifyGuild: false })
})
watch(() => app.activeGuildId, () => {
  closeGuildActionMenu()
  closeChannelActionMenu()
  closeMessageActionMenu()
  closeVoiceParticipantActionMenu()
  closeProfileCard()
})
watch(() => channelActionMenu.value === null || app.channels.some((channel) => channel.id === channelActionMenu.value?.channel.id), (exists) => {
  if (!exists) closeChannelActionMenu()
})
watch(() => app.activeTextChannelId, () => {
  closeMessageActionMenu()
})
watch(() => messageActionMenu.value === null || app.messages.some((message) => message.id === messageActionMenu.value?.message.id), (exists) => {
  if (!exists) closeMessageActionMenu()
})
watch(voiceParticipantMenuTarget, (target) => {
  if (!target && voiceParticipantActionMenu.value) closeVoiceParticipantActionMenu()
})
watch(() => app.moderatorVoiceDisconnect, (event) => {
  if (!event || !voice.handleModeratorDisconnect(event.guildId, event.channelId)) return
  toast.showWarning('你已被服务器管理员断开语音')
})
watch(() => leaveTarget.value === null || app.guilds.some((guild) => guild.id === leaveTarget.value?.id && guild.joined), (hasMembership) => {
  if (!hasMembership && !leavingGuild.value) closeLeaveGuildDialog()
})
onMounted(() => {
  wideMemberQuery = window.matchMedia('(min-width: 1141px)')
  mobileQuery = window.matchMedia('(max-width: 760px)')
  wideMemberQuery.addEventListener('change', handleWideMemberLayout)
  mobileQuery.addEventListener('change', closeTemporaryDrawers)
  void voice.initializeDevices()
  void voice.initializeVoiceOverlay()
  void checkVersionAndShowChangelog()
})
onBeforeUnmount(() => {
  wideMemberQuery?.removeEventListener('change', handleWideMemberLayout)
  mobileQuery?.removeEventListener('change', closeTemporaryDrawers)
  void voice.leave()
})

function toggleMembers() {
  if (wideMemberLayout.value) {
    desktopMembersVisible.value = !desktopMembersVisible.value
  } else {
    membersOpen.value = !membersOpen.value
  }
}

function handleWideMemberLayout(event: MediaQueryListEvent) {
  wideMemberLayout.value = event.matches
  closeTemporaryDrawers()
}

function closeTemporaryDrawers() {
  channelsOpen.value = false
  membersOpen.value = false
  closeAccountMenu()
  closeVoiceParticipantActionMenu()
  closeProfileCard()
}

function selectTextChannel(channelId: number) {
  void app.selectTextChannel(channelId)
  channelsOpen.value = false
}

function openPlatformGuilds(guildId: number | null = null, create = false) {
  platformInitialGuildId.value = guildId
  platformCreateOnOpen.value = create
  platformOpen.value = true
}

function openGuild(guild: GuildSummary) {
  closeAccountMenu()
  if (!guild.joined) {
    openPlatformGuilds(guild.id)
    return
  }
  if (!mobileQuery?.matches) {
    void app.selectGuild(guild.id)
    return
  }
  if (guild.id === app.activeGuildId) {
    channelsOpen.value = !channelsOpen.value
    return
  }
  void selectMobileRailGuild(guild.id)
}

async function selectMobileRailGuild(guildId: number) {
  await app.selectGuild(guildId)
  channelsOpen.value = true
}

function toggleAccountMenu() {
  if (accountMenuOpen.value) {
    closeAccountMenu(true)
    return
  }
  closeGuildActionMenu()
  closeChannelActionMenu()
  closeMessageActionMenu()
  closeVoiceParticipantActionMenu()
  channelsOpen.value = false
  accountMenuOpen.value = true
}

function closeAccountMenu(restoreFocus = false) {
  accountMenuOpen.value = false
  if (restoreFocus) void nextTick(() => accountTrigger.value?.focus())
}

function openProfile(trigger: HTMLElement | null = accountTrigger.value) {
  closeAccountMenu()
  channelsOpen.value = false
  profileInitialTab.value = 'account'
  profileInitialAudioSubNav.value = 'input'
  profileFocusReturn.value = trigger ?? accountTrigger.value
  profileOpen.value = true
}

function openVoiceSettings(kind: 'input' | 'output', trigger: HTMLButtonElement) {
  profileInitialTab.value = 'audio'
  profileInitialAudioSubNav.value = kind
  profileFocusReturn.value = trigger
  profileOpen.value = true
}

function closeProfile() {
  profileOpen.value = false
  const target = profileFocusReturn.value ?? accountTrigger.value
  profileFocusReturn.value = null
  void nextTick(() => target?.focus())
}

function openLogoutDialog() {
  closeAccountMenu()
  logoutOpen.value = true
}

function closeLogoutDialog() {
  if (loggingOut.value) return
  logoutOpen.value = false
  void nextTick(() => accountTrigger.value?.focus())
}

async function logout() {
  if (loggingOut.value) return
  loggingOut.value = true
  try {
    await voice.leave({ intent: 'active' })
    await app.logout()
  } catch (error) {
    toast.showError(error instanceof Error ? error.message : '退出登录失败')
  } finally {
    loggingOut.value = false
  }
}

function openGuildActionMenu(guild: GuildSummary, trigger: HTMLElement, x: number, y: number, align: 'start' | 'end') {
  closeChannelActionMenu()
  closeMessageActionMenu()
  closeVoiceParticipantActionMenu()
  guildActionMenu.value = { guild, trigger, x, y, align }
}

function openHeaderGuildActions(event: MouseEvent) {
  const guild = app.activeGuild
  const trigger = event.currentTarget as HTMLElement
  if (!guild) return
  if (guildActionMenu.value?.trigger === trigger) {
    closeGuildActionMenu(true)
    return
  }
  const bounds = trigger.getBoundingClientRect()
  const headerBounds = mobileQuery?.matches ? trigger.closest('.guild-title')?.getBoundingClientRect() : null
  openGuildActionMenu(guild, trigger, headerBounds ? headerBounds.right - 10 : bounds.right, (headerBounds?.bottom ?? bounds.bottom) + 4, 'end')
}

function openGuildContextMenu(guild: GuildSummary, event: MouseEvent) {
  openGuildActionMenu(guild, event.currentTarget as HTMLElement, event.clientX, event.clientY, 'start')
}

function openGuildKeyboardMenu(guild: GuildSummary, event: KeyboardEvent) {
  if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
  event.preventDefault()
  const trigger = event.currentTarget as HTMLElement
  const bounds = trigger.getBoundingClientRect()
  openGuildActionMenu(guild, trigger, bounds.right + 4, bounds.top, 'start')
}

function closeGuildActionMenu(restoreFocus = false) {
  const trigger = guildActionMenu.value?.trigger
  guildActionMenu.value = null
  if (restoreFocus) void nextTick(() => trigger?.focus())
}

async function openGuildAdmin(guild: GuildSummary) {
  const trigger = guildActionMenu.value?.trigger ?? null
  closeGuildActionMenu()
  const previousGuildId = app.activeGuildId
  try {
    if (guild.id !== previousGuildId) await app.selectGuild(guild.id)
  } catch (error) {
    try {
      if (previousGuildId !== null && app.guilds.some((item) => item.id === previousGuildId && item.joined)) await app.selectGuild(previousGuildId)
      else await app.bootstrap()
    } catch {
      // 保留原始切换错误。
    }
    window.alert(error instanceof Error ? error.message : '服务器加载失败')
    void nextTick(() => trigger?.focus())
    return
  }
  adminInitialTab.value = undefined
  adminInitialChannelId.value = null
  adminOpen.value = true
  channelsOpen.value = false
}

function openChannelActionMenu(channel: Channel, trigger: HTMLElement, x: number, y: number) {
  closeAccountMenu()
  closeGuildActionMenu()
  closeMessageActionMenu()
  closeVoiceParticipantActionMenu()
  channelActionMenu.value = { channel, trigger, x, y }
}

function openTextChannelContextMenu(channel: Channel, event: MouseEvent) {
  openChannelActionMenu(channel, event.currentTarget as HTMLElement, event.clientX, event.clientY)
}

function openTextChannelKeyboardMenu(channel: Channel, event: KeyboardEvent) {
  if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
  event.preventDefault()
  const trigger = event.currentTarget as HTMLElement
  const bounds = trigger.getBoundingClientRect()
  openChannelActionMenu(channel, trigger, bounds.right + 4, bounds.top)
}

function closeChannelActionMenu(restoreFocus = false) {
  const trigger = channelActionMenu.value?.trigger
  channelActionMenu.value = null
  if (restoreFocus) void nextTick(() => trigger?.focus())
}

function openMessageActionMenu(message: Message, trigger: HTMLElement | null, x: number, y: number) {
  closeAccountMenu()
  closeGuildActionMenu()
  closeChannelActionMenu()
  closeVoiceParticipantActionMenu()
  messageActionMenu.value = { message, trigger, x, y }
}

function closeMessageActionMenu() {
  messageActionMenu.value = null
}

const messageMenuCanDelete = computed(() => {
  const menu = messageActionMenu.value
  if (!menu) return false
  return app.isGuildAdmin || menu.message.userId === app.user?.id
})

async function copyMessageText(message: Message) {
  closeMessageActionMenu()
  try {
    await navigator.clipboard.writeText(message.content)
    toast.showSuccess('文本已复制')
  } catch {
    toast.showError('复制失败，请重试')
  }
}

async function deleteMenuMessage(message: Message) {
  closeMessageActionMenu()
  const guildId = app.activeGuildId
  if (guildId === null) return
  try {
    await request<void>(`/api/guilds/${guildId}/channels/${message.channelId}/messages/${message.id}`, { method: 'DELETE' })
  } catch (error) {
    toast.showError(error instanceof Error ? error.message : '删除消息失败')
  }
}

function openVoiceParticipantActionMenu(channel: Channel, participant: VoiceParticipant, trigger: HTMLElement, x: number, y: number) {
  if (participant.isLocal || voice.connectedGuildId === null || voice.connectedChannelId !== channel.id) return
  if (voiceParticipantActionMenu.value?.userId === participant.userId) {
    closeVoiceParticipantActionMenu(true)
    return
  }
  closeAccountMenu()
  closeGuildActionMenu()
  closeChannelActionMenu()
  closeMessageActionMenu()
  voiceParticipantActionMenu.value = {
    guildId: voice.connectedGuildId,
    channelId: channel.id,
    userId: participant.userId,
    x,
    y,
    trigger,
  }
}

function closeVoiceParticipantActionMenu(restoreFocus = false) {
  const trigger = voiceParticipantActionMenu.value?.trigger
  voiceParticipantActionMenu.value = null
  if (restoreFocus) void nextTick(() => trigger?.focus())
}

async function setParticipantServerMute(participant: VoiceParticipant, muted: boolean) {
  const menu = voiceParticipantActionMenu.value
  const member = voiceParticipantMenuMember.value
  if (!menu || !member || participantManagementPending.value) return
  participantManagementPending.value = true
  closeVoiceParticipantActionMenu(true)
  try {
    await request(`/api/guilds/${menu.guildId}/members/${participant.userId}/mute`, {
      method: 'PATCH',
      body: JSON.stringify({ voiceMuted: muted, textMuted: member.textMuted }),
    })
    toast.showSuccess(muted ? `已对 ${participant.name} 启用服务器语音禁言` : `已解除 ${participant.name} 的服务器语音禁言`)
  } catch (error) {
    toast.showError(error instanceof Error ? error.message : '服务器语音禁言操作失败')
  } finally {
    participantManagementPending.value = false
  }
}

async function disconnectVoiceParticipant(participant: VoiceParticipant) {
  const menu = voiceParticipantActionMenu.value
  if (!menu || participantManagementPending.value) return
  participantManagementPending.value = true
  closeVoiceParticipantActionMenu(true)
  try {
    await request(`/api/guilds/${menu.guildId}/channels/${menu.channelId}/voice/participants/${participant.userId}/disconnect`, { method: 'POST' })
    toast.showSuccess(`已断开 ${participant.name} 的语音`)
  } catch (error) {
    toast.showError(error instanceof Error ? error.message : '断开语音失败')
  } finally {
    participantManagementPending.value = false
  }
}

function openProfileCard(userId: number, trigger: HTMLElement, x: number, y: number, onClose: (() => void) | null, guildId: number | null) {
  if (profileCard.value?.userId === userId) {
    closeProfileCard(true)
    return
  }
  // 键盘 Enter 等没有 pointerdown 的入口不会先关掉旧卡；这里补上它的清理回调。
  // 卡片本身仍交给同一次 <Transition> 的 key 变化：旧卡退场、新卡进场。
  profileCard.value?.onClose?.()
  closeAccountMenu()
  closeGuildActionMenu()
  closeChannelActionMenu()
  closeMessageActionMenu()
  closeVoiceParticipantActionMenu()
  // 卡片切换（旧卡还在文档里，通常正由 pointerdown 送进退场）不再起共享元素转场：
  // 视图转场只拍一次旧快照，而此刻旧卡还没收完——它会被冻在画面里；新卡这半程又被
  // :css="false" 关掉进场；共享元素的新侧还会挂到旧卡上（见 profileCardElement 的取法）。
  // 两张卡各走 motion-popover：旧卡收回、新卡弹出。
  // 「刚关过一张卡」也算切换：旧卡可能被吸附成一帧、在 click 前就离开 DOM。
  const recentlyClosedCard = lastClosedProfileCard !== null
    && performance.now() - lastClosedProfileCard.at <= PROFILE_CARD_SWITCH_WINDOW_MS
  const switchingCards = profileCard.value !== null || profileCardElement(document) !== null || recentlyClosedCard
  // 同一张卡快速重开仍走吸附（票 08）；切换到另一张卡时给本次进场挂免吸附标记，
  // 否则吸附时钟里 old B 的结束时刻会把新 B 的弹簧一帧推到终点，观感只剩淡入。
  const reopeningSameCard = recentlyClosedCard && lastClosedProfileCard!.userId === userId
  const skipEnterSnap = switchingCards && !reopeningSameCard
  // 共享元素（票 10 / 12）：触发头像 → 资料卡内自己的 56px 头像。
  // 三条判据在这里现取：不支持或开了减少动态效果时 start 为 null，
  // runSharedTransition 退化成「只做更新」，motion-popover 照常播。
  const start = switchingCards ? null : sharedTransitionStart(document, window.matchMedia.bind(window))
  const avatar = switchingCards ? null : sharedAvatarOf(trigger)
  let cardElement: HTMLElement | null = null
  profileCardViewTransition.value = runSharedTransition({
    markOld: () => nameSharedElement(avatar),
    // 新侧必须在**截新图之前**就位：更新回调里 DOM 一落定浏览器就拍照，等下一帧太晚。
    // 新侧是卡片内自己的头像（56px），不是整张卡片——挂卡片根会让头像快照被形变到 340px 外框。
    markNew: () => nameSharedElement(profileCardAvatar(cardElement)),
    update: async () => {
      profileCard.value = { userId, x, y, trigger, onClose, guildId, skipEnterSnap }
      profileCardData.value = null
      profileCardFailed.value = false
      profileCardLoading.value = true
      const version = ++profileCardVersion
      void fetchProfileCard(userId, version)
      cardElement = await mountProfileCardElement()
    },
    settle: () => {
      profileCardViewTransition.value = false
    },
  }, { start })
}

// 资料卡里要当共享元素的那颗头像。找不到就返回 null——**绝不回退成整张卡片**：
// 一旦命名 .profile-card 根节点，浏览器就会把触发头像的快照拉伸到 340px 卡片外框。
function profileCardAvatar(card: HTMLElement | null): HTMLElement | null {
  return card?.querySelector<HTMLElement>('.avatar') ?? null
}

// 等资料卡真的落到「可见且已定位」的那一帧。
// ProfileCard 的定位在 onMounted 里还要过一次 nextTick 才翻 positioned，而 .profile-card
// 在 positioned 之前是 visibility: hidden。差这一拍，截新图会拍到一张看不见的卡片。
// 最多等几拍就放弃（浏览器会退回普通过渡，功能不受影响），不无限循环。
async function mountProfileCardElement(): Promise<HTMLElement | null> {
  let element: HTMLElement | null = null
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await nextTick()
    element = profileCardElement(document)
    if (element && getComputedStyle(element).visibility === 'visible') return element
  }
  return element
}

async function fetchProfileCard(userId: number, version: number) {
  try {
    const result = await getUserProfile(userId, profileCard.value?.guildId ?? undefined)
    if (version !== profileCardVersion) return
    profileCardData.value = result
    profileCardFailed.value = false
  } catch {
    if (version !== profileCardVersion) return
    profileCardFailed.value = true
  } finally {
    if (version === profileCardVersion) profileCardLoading.value = false
  }
}

function closeProfileCard(restoreFocus = false, blocksFollowingClick = false) {
  // 没有开着的卡片就没有共享元素可讲，也不该为此起一次视图转场。
  // 这个函数被多个 watch 调用（切服务器、缩窄视口、离开抽屉……），用与不用都一样。
  if (profileCard.value === null) return
  const trigger = profileCard.value.trigger
  const closeAction = profileCard.value.onClose ?? null
  // 旧侧是**此刻还在页面上**的卡片节点；新侧是触发点里的头像。两侧都必须活着且可见：
  // 离场中的卡片副本不是有效的新侧（它此刻正走退场，拍下来是一片空白）。
  const cardElement = profileCardElement(document)
  const avatar = sharedAvatarOf(trigger)
  // 关闭是被**另一个控件**上的 pointerdown 触发的（点头像开菜单、点设置、点频道行）
  // → 不启用共享元素转场，直接走普通过渡。
  // 原因不是审美：指针序列还没走完（click 尚未派发），此刻同步调用
  // document.startViewTransition() 会让浏览器把那次 click 整个吞掉。实测症状是
  // 「卡片开着时点头像/设置/频道 → 卡片关了，但那个控件毫无反应」——点一下等于点空。
  // 在干净页面上单独复现过：pointerdown 里起视图转场，同一个按钮的 click 永不触发。
  // 点空白处关闭（blocksFollowingClick 为 false）没有这个问题，收回头像的动效照做。
  const start = blocksFollowingClick
    ? null
    : sharedTransitionStart(document, window.matchMedia.bind(window))
  // 视图转场的更新回调要等浏览器截完旧图才跑；期间用户可能已经打开了另一张卡
  // （例如键盘切人：先 focus 滚动触发关闭，再按 Enter）。那次打开会同步换掉
  // profileCard.value——这个时候旧的关闭回调不能再把新卡清掉。
  const closingCard = profileCard.value
  lastClosedProfileCard = { userId: closingCard.userId, at: performance.now() }
  const resetCard = () => {
    if (profileCard.value !== closingCard) return
    closeAction?.()
    if (profileCard.value) profileCard.value.onClose = null
    ++profileCardVersion
    profileCard.value = null
    profileCardData.value = null
    profileCardLoading.value = false
    profileCardFailed.value = false
    if (restoreFocus) void nextTick(() => trigger?.focus())
  }

  // 共享元素（票 10 / 12）：卡片内头像 → 触发头像。
  // 状态清空一律挪进 update()：清空会把卡片内容改成空壳（高度当场变），放在 start()
  // 之前会被拍进**旧**快照——「收回头像」会变成「卡片先自己塌掉再收回」。
  // 支持路径上卡片在 update() 里同步卸载（Vue 在没有 css 过渡时立即摘），
  // 所以截新图时它已经不在文档里，「卡片收回头像」不会留一个原地鬼影。
  profileCardViewTransition.value = runSharedTransition({
    markOld: () => nameSharedElement(profileCardAvatar(cardElement)),
    update: async () => {
      resetCard()
    },
    markNew: () => nameSharedElement(avatar),
    settle: () => {
      profileCardViewTransition.value = false
    },
  }, { start })
}

function openMemberCard(user: User, trigger: HTMLElement, x: number, y: number, onClose: () => void) {
  openProfileCard(user.id, trigger, x, y, onClose, app.activeGuildId)
}

function openVoiceParticipantCard(channel: Channel, participant: VoiceParticipant, trigger: HTMLElement, x: number, y: number, onClose: () => void) {
  openProfileCard(participant.userId, trigger, x, y, onClose, channel.guildId ?? app.activeGuildId)
}

function openProfileFromMessage(userId: number, trigger: HTMLElement | null, x: number, y: number) {
  openProfileCard(userId, trigger ?? (document.activeElement as HTMLElement) ?? null, x, y, null, app.activeGuildId)
}

// 离场项一脱流（motion.css 把 leave-active 改成 position: absolute）就不再归 flex 管，
// 静态位置会落到栈顶：每条自然到期的提示都会先飞到栈顶再淡出。离开前把纵向位置钉成内联
// top，它才在原地淡出。横向不钉——left 留 auto 时静态位置仍按 align-items: center 居中，
// 栈宽变化也不会横跳。before-leave 在脱流之前调用，此时 offsetTop 还是布局位置。
function pinLeavingToastTop(element: Element) {
  const toastElement = element as HTMLElement
  toastElement.style.top = `${toastElement.offsetTop}px`
}

async function copyChannelName(channel: Channel) {
  closeChannelActionMenu(true)
  try {
    await navigator.clipboard.writeText(channel.name)
    toast.showSuccess('频道名称已复制')
  } catch {
    toast.showError('复制失败，请重试')
  }
}

async function markChannelRead(channel: Channel) {
  closeChannelActionMenu(true)
  try {
    await app.markChannelRead(channel.id)
  } catch (error) {
    toast.showError(error instanceof Error ? error.message : '标记为已读失败，请重试')
  }
}

function editChannel(channel: Channel) {
  closeChannelActionMenu()
  adminInitialTab.value = 'channel'
  adminInitialChannelId.value = channel.id
  adminOpen.value = true
  channelsOpen.value = false
}

function closeGuildAdmin() {
  adminOpen.value = false
  adminInitialTab.value = undefined
  adminInitialChannelId.value = null
}

function openGuildPlatformManagement(guild: GuildSummary) {
  closeGuildActionMenu()
  openPlatformGuilds(guild.id)
  channelsOpen.value = false
}

function confirmLeaveGuild(guild: GuildSummary) {
  leaveDialogTrigger.value = guildActionMenu.value?.trigger ?? null
  closeGuildActionMenu()
  leaveTarget.value = guild
}

function closeLeaveGuildDialog() {
  if (leavingGuild.value) return
  const trigger = leaveDialogTrigger.value
  leaveTarget.value = null
  leaveDialogTrigger.value = null
  void nextTick(() => trigger?.focus())
}

function openPlatformAccounts() {
  platformOpen.value = false
  platformAdminOpen.value = true
}

async function leaveGuild() {
  const guild = leaveTarget.value
  if (!guild || guild.role === 'owner' || leavingGuild.value) return
  leavingGuild.value = true
  try {
    await request(`/api/guilds/${guild.id}/leave`, { method: 'POST' })
    if (voice.connectedGuildId === guild.id) {
      try {
        await voice.leave({ notifyGuild: false, intent: 'active' })
      } catch {
        // 后端已经清理目标服务器的语音参与者，继续刷新成员状态。
      }
    }
    await app.bootstrap()
    leaveTarget.value = null
    leaveDialogTrigger.value = null
    channelsOpen.value = false
  } catch (error) {
    toast.showError(error instanceof Error ? error.message : '离开服务器失败')
  } finally {
    leavingGuild.value = false
  }
}

async function checkVersionAndShowChangelog() {
  try {
    const data = await request<VersionResponse>('/api/version')
    currentVersion.value = data.version
    const lastSeen = localStorage.getItem(LAST_SEEN_VERSION_KEY)
    if (lastSeen !== data.version) {
      changelogOpen.value = true
    }
  } catch {
    // 静默跳过，不弹窗
  }
}

function closeChangelog() {
  changelogOpen.value = false
  if (currentVersion.value) {
    localStorage.setItem(LAST_SEEN_VERSION_KEY, currentVersion.value)
  }
}
</script>

<template>
  <main :class="['app-shell', { 'members-collapsed': wideMemberLayout && !desktopMembersVisible }]">
    <nav class="guild-rail" aria-label="服务器">
      <span class="rail-logo" title="Celery Web Speak"><img class="guild-icon" src="/favicon.svg" alt="" /></span>
      <span class="rail-status" :class="app.socketStatus" title="业务连接状态"><Radio :size="18" /></span>
      <span class="rail-divider" />
      <button v-if="app.isPlatformAdmin" class="guild-button platform-manage" type="button" title="平台服务器管理" @click="openPlatformGuilds()"><ServerCog :size="20" /></button>
      <span v-if="app.isPlatformAdmin" class="rail-divider" />
      <div class="rail-scroll">
        <button
          v-for="guild in app.guilds"
          :key="guild.id"
          :class="['guild-button', { active: guild.id === app.activeGuildId, 'metadata-only': !guild.joined }]"
          type="button"
          :title="guild.joined ? guild.name : `${guild.name}（仅管理信息）`"
          :aria-label="guild.joined ? guild.name : `${guild.name}（仅管理信息）`"
          @click="openGuild(guild)"
          @contextmenu.prevent="openGuildContextMenu(guild, $event)"
          @keydown="openGuildKeyboardMenu(guild, $event)"
        >
          <GuildIcon :name="guild.name" :guild="guild" />
          <span v-if="guild.unreadCount" class="guild-unread" />
        </button>
        <button v-if="app.isPlatformAdmin" class="guild-button add-guild" type="button" title="创建服务器" @click="openPlatformGuilds(null, true)"><Plus :size="20" /></button>
      </div>
      <div class="rail-account">
        <button
          ref="settingsTrigger"
          class="icon-button settings-trigger"
          type="button"
          title="用户设置"
          aria-label="用户设置"
          aria-haspopup="dialog"
          @click="openProfile(settingsTrigger)"
        ><Settings2 :size="20" /></button>
        <button
          ref="accountTrigger"
          class="account-trigger"
          type="button"
          title="用户账户"
          :aria-label="`${app.user!.displayName}的用户账户`"
          :aria-expanded="accountMenuOpen"
          aria-controls="account-menu"
          @click="toggleAccountMenu"
        ><UserAvatar :name="app.user!.displayName" :size="42" :status="voice.ownPresenceStatus" :user="app.user ?? undefined" /></button>
      </div>
    </nav>

    <aside :class="['channel-sidebar', { 'mobile-drawer-open': channelsOpen }]">
      <header class="guild-title">
        <span><strong>{{ app.activeGuild?.name ?? '尚未加入服务器' }}</strong><small v-if="!app.activeGuild">请联系服务器管理员</small></span>
        <button v-if="app.activeGuild" ref="guildActionTrigger" class="icon-button guild-actions-trigger" type="button" title="服务器操作" aria-label="服务器操作" :aria-expanded="guildActionMenu?.trigger === guildActionTrigger" @click="openHeaderGuildActions"><EllipsisVertical :size="20" /></button>
        <button v-if="app.isPlatformAdmin && !app.activeGuild" class="icon-button mobile-only" title="平台服务器管理" @click="openPlatformGuilds(); channelsOpen = false"><ServerCog :size="20" /></button>
        <button class="icon-button mobile-only" title="关闭" @click="channelsOpen = false"><X :size="20" /></button>
      </header>
      <div class="channel-scroll">
        <p v-if="!app.activeGuild" class="guild-empty">尚未加入任何服务器，请联系服务器管理员将你加入服务器。</p>
        <div v-if="app.activeGuild" class="category-heading"><span>语音频道</span></div>
        <VoiceChannel
          v-for="channel in app.voiceChannels"
          :key="channel.id"
          :channel="channel"
          :action-menu-user-id="voiceParticipantActionMenu?.channelId === channel.id ? voiceParticipantActionMenu.userId : null"
          @channel-menu="openChannelActionMenu"
          @participant-menu="openVoiceParticipantActionMenu"
          @participant-card="openVoiceParticipantCard"
        />
        <div v-if="app.activeGuild" class="category-heading"><span>文字频道</span></div>
        <button
          v-for="channel in app.textChannels"
          :key="channel.id"
          :class="['channel-row', { selected: app.activeTextChannelId === channel.id }]"
          @click="selectTextChannel(channel.id)"
          @contextmenu.prevent="openTextChannelContextMenu(channel, $event)"
          @keydown="openTextChannelKeyboardMenu(channel, $event)"
        >
          <Hash :size="18" />
          <span class="channel-label"><strong>{{ channel.name }}</strong><small>最近 {{ channel.messageRetention }} 条</small></span>
          <span v-if="app.channelReadStates[channel.id]?.unreadCount" class="channel-unread">{{ app.channelReadStates[channel.id].unreadCount }}</span>
        </button>
      </div>
      <VoiceConnectionCard
        v-if="voice.joined"
        :status="voice.status"
        :guild-name="voice.connectedGuildName"
        :channel-name="voice.connectedChannelName"
        :audio-bitrate-kbps="voice.connectedAudioBitrateKbps"
        :call-channel-deafened="voice.callChannelDeafened"
        :transmission-mode-error="voice.transmissionModeError"
        @leave="voice.leave({ intent: 'active' })"
      />
      <div v-if="voice.overlaySupported" class="voice-overlay-row">
        <button
          class="icon-button"
          :class="{ active: voice.overlayEnabled }"
          :title="voice.overlayShortcutEnabled ? '游戏内显示语音浮层 (Ctrl+Shift+O)' : '游戏内显示语音浮层'"
          :aria-pressed="voice.overlayEnabled"
          @click="voice.setOverlayEnabled(!voice.overlayEnabled)"
        >
          <Gamepad2 :size="18" />
        </button>
      </div>
      <UserControls @settings="openVoiceSettings" />
    </aside>

    <ChatPane :members-visible="membersVisible" @channels="channelsOpen = true" @members="toggleMembers" @message-menu="openMessageActionMenu" @open-profile="openProfileFromMessage" />
    <MemberList @open-member="openMemberCard" />

    <div v-if="channelsOpen" class="drawer-scrim motion-scrim-static" @click="channelsOpen = false" />
    <div v-if="membersOpen" class="drawer-scrim member-scrim motion-scrim-static motion-drawer-right-static" @click="membersOpen = false">
      <MemberList :drawer="true" @close="membersOpen = false" @open-member="openMemberCard" @click.stop />
    </div>

    <div id="voice-audio-root" aria-hidden="true" />
    <div id="call-audio-root" aria-hidden="true" />
    <!-- 锚定浮层（票 04）：Teleport 提到这里，被包组件退回单一元素根，
         <Transition> 放在 <Teleport> 里面（C 型，与 UserControls 的语音菜单同一形态）。
         DOM 落点没变——仍然挂在 body 下；组件内部的触发点定位逻辑照旧。 -->
    <Teleport to="body">
      <Transition name="motion-popover" appear>
        <GuildActionMenu
          v-if="guildActionMenu"
          :guild="guildActionMenu.guild"
          :is-platform-admin="app.isPlatformAdmin"
          :x="guildActionMenu.x"
          :y="guildActionMenu.y"
          :align="guildActionMenu.align"
          :trigger="guildActionMenu.trigger"
          @close="closeGuildActionMenu"
          @manage="openGuildAdmin"
          @platform="openGuildPlatformManagement"
          @leave="confirmLeaveGuild"
        />
      </Transition>
    </Teleport>
    <Teleport to="body">
      <Transition name="motion-popover" appear>
        <ChannelActionMenu
          v-if="channelActionMenu"
          :channel="channelActionMenu.channel"
          :unread-count="app.channelReadStates[channelActionMenu.channel.id]?.unreadCount ?? 0"
          :can-manage="app.isGuildAdmin"
          :x="channelActionMenu.x"
          :y="channelActionMenu.y"
          :trigger="channelActionMenu.trigger"
          @close="closeChannelActionMenu"
          @copy="copyChannelName"
          @mark-read="markChannelRead"
          @edit="editChannel"
        />
      </Transition>
    </Teleport>
    <Teleport to="body">
      <Transition name="motion-popover" appear>
        <MessageActionMenu
          v-if="messageActionMenu"
          :message="messageActionMenu.message"
          :can-delete="messageMenuCanDelete"
          :x="messageActionMenu.x"
          :y="messageActionMenu.y"
          :trigger="messageActionMenu.trigger"
          @close="closeMessageActionMenu"
          @copy="copyMessageText"
          @delete="deleteMenuMessage"
        />
      </Transition>
    </Teleport>
    <Teleport to="body">
      <Transition name="motion-popover" appear>
        <VoiceParticipantActionMenu
          v-if="voiceParticipantActionMenu && voiceParticipantMenuTarget"
          :participant="voiceParticipantMenuTarget"
          :member="voiceParticipantMenuMember"
          :can-manage="canManageVoiceParticipant"
          :management-pending="participantManagementPending"
          :x="voiceParticipantActionMenu.x"
          :y="voiceParticipantActionMenu.y"
          :trigger="voiceParticipantActionMenu.trigger"
          @close="closeVoiceParticipantActionMenu"
          @server-mute="setParticipantServerMute"
          @disconnect="disconnectVoiceParticipant"
        />
      </Transition>
    </Teleport>
    <Teleport to="body">
      <!-- 共享元素（票 10 / 12）：支持视图转场时由它接管这次开合的动效，Vue 的进出场关掉
           （:css="false"）——否则进场第一帧的 opacity 0 会被拍进新快照。共享元素两侧都是头像
           （触发头像 ↔ 卡片内 56px 头像），卡片根不参与。
           不支持与减少动态效果的路径上 profileCardViewTransition 恒为 false，
           motion-popover 普通过渡原样保留。 -->
      <Transition name="motion-popover" appear :css="!profileCardViewTransition">
        <ProfileCard
          v-if="profileCard"
          :key="profileCard.userId"
          :user-id="profileCard.userId"
          :profile="profileCardData"
          :member="profileCardMember"
          :loading="profileCardLoading"
          :failed="profileCardFailed"
          :x="profileCard.x"
          :y="profileCard.y"
          :trigger="profileCard.trigger"
          :is-self="profileCard.userId === app.user?.id"
          :skip-enter-snap="profileCard.skipEnterSnap"
          @close="closeProfileCard"
        />
      </Transition>
    </Teleport>
    <!-- 两个栈都走 TransitionGroup：进场插到定位点、旧的平滑让位、离场项脱流后再淡出。
         两个栈是同一类「浮在最上层的短命提示」，所以共用 motion.css 里的 motion-toast 一组规则。 -->
    <TransitionGroup name="motion-toast" tag="div" class="action-toast-stack" role="region" aria-live="polite" aria-label="操作反馈" @before-leave="pinLeavingToastTop">
      <div v-for="item in toastsNewestFirst" :key="item.id" :class="['action-toast', item.type]" role="status" @mouseenter="toast.pause(item.id)" @mouseleave="toast.resume(item.id)">
        <span>{{ item.message }}</span>
        <button class="action-toast-close" type="button" title="关闭" aria-label="关闭提示" @click="toast.dismiss(item.id)"><X :size="14" /></button>
      </div>
    </TransitionGroup>
    <TransitionGroup name="motion-toast" tag="div" class="poke-prompt-stack" role="region" aria-live="polite" aria-label="戳一下提示" @before-leave="pinLeavingToastTop">
      <div
        v-for="item in pokePrompts.prompts"
        :key="item.id"
        class="poke-prompt"
        role="status"
        :aria-label="`${item.displayName} 戳了你一下`"
      >
        <span class="poke-prompt-text" aria-hidden="true">
          <span class="poke-prompt-name">{{ item.displayName }}</span>
          <span class="poke-prompt-suffix">戳了你一下</span>
        </span>
      </div>
    </TransitionGroup>
    <Teleport to="body">
      <Transition name="motion-popover" appear>
        <AccountMenu v-if="accountMenuOpen" :trigger="accountTrigger" @close="closeAccountMenu" @settings="openProfile" @logout="openLogoutDialog" />
      </Transition>
    </Teleport>
    <Teleport to="body">
      <Transition name="motion-modal">
        <LeaveGuildDialog v-if="leaveTarget" :guild="leaveTarget" :busy="leavingGuild" @cancel="closeLeaveGuildDialog" @confirm="leaveGuild" />
      </Transition>
    </Teleport>
    <Teleport to="body">
      <Transition name="motion-modal">
        <LogoutDialog v-if="logoutOpen" :busy="loggingOut" :voice-joined="voice.joined" @cancel="closeLogoutDialog" @confirm="logout" />
      </Transition>
    </Teleport>
    <Transition name="motion-modal">
      <ProfilePanel
        v-if="profileOpen"
        :initial-tab="profileInitialTab"
        :initial-audio-sub-nav="profileInitialAudioSubNav"
        @close="closeProfile"
        @changelog="changelogOpen = true"
      />
    </Transition>
    <Transition name="motion-modal">
      <GuildAdminPanel v-if="adminOpen" :initial-tab="adminInitialTab" :initial-channel-id="adminInitialChannelId" @close="closeGuildAdmin" />
    </Transition>
    <Transition name="motion-modal">
      <PlatformAdminPanel v-if="platformAdminOpen" @close="platformAdminOpen = false" />
    </Transition>
    <Transition name="motion-modal">
      <PlatformGuildsPanel v-if="platformOpen" :initial-guild-id="platformInitialGuildId" :create-on-open="platformCreateOnOpen" @accounts="openPlatformAccounts" @close="platformOpen = false" />
    </Transition>
    <Transition name="motion-modal">
      <ChangelogModal v-if="changelogOpen" @close="closeChangelog" />
    </Transition>
    <Teleport to="body">
      <Transition name="motion-modal">
        <CallOverlay v-if="voice.callOverlayOpen" />
      </Transition>
    </Teleport>
  </main>
</template>
