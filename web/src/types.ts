export type PlatformRole = 'member' | 'platform_admin'
export type ChannelType = 'text' | 'voice'
export type GuildRole = 'owner' | 'admin' | 'member'
export type ClientType = 'web' | 'electron' | 'android'
export type PresenceStatus = 'online' | 'away' | 'offline'

export interface OnlineClient {
  userId: number
  client: ClientType
  status?: PresenceStatus
}

export interface GuildSummary {
  id: number
  name: string
  ownerUserId: number
  createdBy: number
  createdAt: string
  updatedAt: string
  iconVersion: number
  hasIcon: boolean
  joined: boolean
  role?: GuildRole
  memberCount?: number
  unreadCount?: number
}

export interface User {
  id: number
  username: string
  displayName: string
  bio?: string
  role: PlatformRole | GuildRole
  voiceMuted: boolean
  textMuted: boolean
  permanentlyBanned: boolean
  temporaryBanUntil?: string
  createdAt: string
  onlineSecondsTotal?: number
  fixedAway?: boolean
  isPlatformAdmin?: boolean
  avatarVersion: number
  hasAvatar: boolean
  callReceiving: boolean
}

export type CallBlockKind = 'temporary' | 'permanent'

export interface CallBlock {
  kind: CallBlockKind
  expiresAt?: string
}

export interface CallBlockEntry {
  userId: number
  username: string
  displayName: string
  avatarVersion: number
  hasAvatar: boolean
  kind: CallBlockKind
  expiresAt?: string
}

export interface CallBlockCandidate {
  userId: number
  username: string
  displayName: string
  avatarVersion: number
  hasAvatar: boolean
  block: CallBlock | null
}

export interface VoiceProgress {
  xp: number
  level: number
  levelStartXp: number
  levelEndXp: number
}

export interface UserProfile {
  id: number
  username: string
  displayName: string
  bio: string
  onlineSecondsTotal: number
  voiceSecondsTotal?: number
  voiceXpTotal?: number
  voiceProgress?: VoiceProgress
  createdAt: string
}

export interface MessageMention {
  userId: number
  username: string
}

export interface Message {
	id: number
	channelId: number
  userId: number
  username: string
  displayName: string
  role: GuildRole
  content: string
  mentions?: MessageMention[]
  createdAt: string
  pokeDispatched?: boolean
}

export interface Channel {
	id: number
	guildId?: number
	type: ChannelType
	name: string
	audioBitrateKbps?: number
	backgroundAudioBitrateKbps?: number
	audioRedEnabled?: boolean
	backgroundAudioRedEnabled?: boolean
	messageRetention?: number
	createdAt: string
	updatedAt: string
}

export interface ChannelReadState {
	channelId: number
	lastReadMessageId: number
	latestMessageId: number
	unreadCount: number
}

export interface ChannelMessageStats {
	messageCount: number
	contentBytes: number
}

export interface VoiceRoomParticipant {
	userId: number
	identity: string
	name: string
	joinedAt: number
}

export interface VoiceRoom {
	channelId: number
	participants: VoiceRoomParticipant[]
}

export interface Invite {
  id: number
  code?: string
  maxUses: number
  useCount: number
  expiresAt: string
  revokedAt?: string
  createdAt: string
  createdBy: number
}

export interface BootstrapData {
  user: User
	guilds?: GuildSummary[]
	users?: User[]
	messages?: Message[]
	messagesHasMore?: boolean
	online?: OnlineClient[]
	channels?: Channel[]
	channelReadStates?: ChannelReadState[]
	voiceRooms?: VoiceRoom[]
}

export interface GuildMemberPayload {
  guildId: number
  userId: number
  username: string
  displayName: string
  role: GuildRole
  voiceMuted: boolean
  textMuted: boolean
  permanentlyBanned: boolean
  temporaryBanUntil?: string
  joinedAt: string
  avatarVersion: number
  hasAvatar: boolean
}

export interface GuildBootstrapData {
  guild: GuildSummary
  membership: GuildMemberPayload
  members: GuildMemberPayload[]
  channels: Channel[]
  channelReadStates: ChannelReadState[]
  online: OnlineClient[]
  voiceRooms: VoiceRoom[]
}

export interface VoiceCredentials {
  url: string
  token: string
	roomName: string
	channelId: number
	generation?: string
}

export interface ChangelogEntry {
  version: string
  date: string
  changes: string[]
}

export interface ChangelogResponse {
  entries: ChangelogEntry[]
  total: number
  page: number
  size: number
}

export interface VersionResponse {
  version: string
}
