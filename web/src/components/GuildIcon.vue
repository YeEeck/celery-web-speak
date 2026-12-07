<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { GuildSummary } from '../types'

const props = withDefaults(defineProps<{
  name: string
  size?: number
  radius?: number | string
  guild?: GuildSummary
}>(), {
  size: undefined,
  // 与 .guild-button / .platform-guild-mark / .guild-icon-trigger 的容器圆角同值。
  // 22% 在 52px 上是 11.44px，spec 要淘汰；52px 容器按「按钮/卡片」档取 6px（lead 定案）。
  radius: 6,
  guild: undefined,
})

const initial = computed(() => Array.from(props.name.trim())[0]?.toUpperCase() || '?')
const radiusStyle = computed(() => typeof props.radius === 'number' ? `${props.radius}px` : props.radius)

const iconUrl = computed(() => {
  if (!props.guild || !props.guild.hasIcon || props.guild.iconVersion < 1) return ''
  return `/api/guilds/${props.guild.id}/icon?v=${props.guild.iconVersion}`
})
const imgFailed = ref(false)
const showImage = computed(() => iconUrl.value !== '' && !imgFailed.value)
watch(() => iconUrl.value, () => { imgFailed.value = false })
</script>

<template>
  <span v-if="size !== undefined" class="guild-icon-wrap" :style="{ width: `${size}px`, height: `${size}px` }">
    <img v-if="showImage" class="guild-icon-img" :src="iconUrl" alt="" :style="{ borderRadius: radiusStyle }" @error="imgFailed = true" />
    <span v-else class="guild-initial" :style="{ borderRadius: radiusStyle }">{{ initial }}</span>
  </span>
  <template v-else>
    <img v-if="showImage" class="guild-icon-img" :src="iconUrl" alt="" :style="{ borderRadius: radiusStyle }" @error="imgFailed = true" />
    <span v-else class="guild-initial" :style="{ borderRadius: radiusStyle }">{{ initial }}</span>
  </template>
</template>

<style scoped>
.guild-icon-wrap { position: relative; flex: 0 0 auto; display: inline-block; overflow: hidden; }
.guild-icon-img { width: 100%; height: 100%; object-fit: cover; display: block; }
</style>