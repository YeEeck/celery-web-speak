import assert from 'node:assert/strict'
import test from 'node:test'
import { SNAP_WINDOW_MS, isEnterTransitionClass, isSnappedProperty, isTrackedProperty, motionFace, motionFamily, shouldSnap } from '../src/utils/motion-snap.ts'

// 吸附的判定是纯数据契约。两个可测的缝：
//   1. shouldSnap —— 200ms 窗口（规格原文，不是调参）；
//   2. motionFamily —— 时钟的键。Vue 每次开关都新建 DOM 节点，所以时钟只能按「面」记，
//      键就从元素上的 motion-* 过渡类里取。这条规则错了，吸附要么永不触发，要么全局误触发。
// 真正的副作用（Animation.finish）不在这里测，它由 e2e 的过渡寿命钉住。

test('吸附窗口是 200ms（规格原文）', () => {
  assert.equal(SNAP_WINDOW_MS, 200)
})

test('窗口内二次切换才吸附', () => {
  assert.equal(shouldSnap(1_000, 1_000), true, '同一时刻的二次切换')
  assert.equal(shouldSnap(1_000, 1_050), true, '50ms 后')
  assert.equal(shouldSnap(1_000, 1_199), true, '199ms 后')
  assert.equal(shouldSnap(1_000, 1_200), true, '正好 200ms：规格写的是「200ms 内」，边界算在内')
})

test('窗口外不吸附', () => {
  assert.equal(shouldSnap(1_000, 1_201), false, '201ms 后')
  assert.equal(shouldSnap(1_000, 2_000), false, '1 秒后')
})

test('没有记录过动效时不吸附（第一次打开永远播完整动效）', () => {
  assert.equal(shouldSnap(0, 1_000), false)
  assert.equal(shouldSnap(Number.NaN, 1_000), false)
  assert.equal(shouldSnap(-1, 1_000), false)
})

test('只吸附位移与缩放，透明度不在吸附名单里', () => {
  assert.equal(isSnappedProperty('transform'), true)
  assert.equal(isSnappedProperty('translate'), true)
  assert.equal(isSnappedProperty('scale'), true)
  assert.equal(isSnappedProperty('opacity'), false, '透明度必须继续过渡，频闪是快速切换时正确的反馈')
  assert.equal(isSnappedProperty('background-color'), false)
  assert.equal(isSnappedProperty('width'), false)
})

test('动效家族从 Vue 的过渡类里取，进出场与归位归并到同一个面', () => {
  // 同一个菜单的进场、退场、归位必须是同一个键，否则「开→关」之间的时钟就断了。
  assert.equal(motionFamily('motion-popover-enter-active'), 'motion-popover')
  assert.equal(motionFamily('motion-popover-enter-from'), 'motion-popover')
  assert.equal(motionFamily('motion-popover-leave-active'), 'motion-popover')
  assert.equal(motionFamily('motion-popover-leave-to'), 'motion-popover')
  assert.equal(motionFamily('motion-toast-move'), 'motion-toast')
  assert.equal(motionFamily('account-menu motion-origin-bottom positioned motion-popover-enter-active motion-popover-enter-to'), 'motion-popover')
  assert.equal(motionFamily('motion-modal-enter-active'), 'motion-modal')
  assert.equal(motionFamily('motion-list-move'), 'motion-list')
  assert.equal(motionFamily('motion-roster-enter-active'), 'motion-roster')
})

test('只有进场过渡会被 data-motion-skip-snap 豁免，退场仍按原规则吸附', () => {
  assert.equal(isEnterTransitionClass('profile-card motion-popover-enter-active'), true)
  assert.equal(isEnterTransitionClass('profile-card motion-popover-enter-from motion-popover-enter-active'), true)
  assert.equal(isEnterTransitionClass('profile-card motion-popover-enter-to motion-popover-enter-active'), true)
  assert.equal(isEnterTransitionClass('profile-card motion-popover-leave-active motion-popover-leave-to'), false)
  assert.equal(isEnterTransitionClass('motion-toast-move'), false)
  assert.equal(isEnterTransitionClass('account-trigger'), false)
})

test('同一动效面可以按实例分账：不同资料卡不共享吸附窗口', () => {
  assert.equal(motionFace('motion-popover', null), 'motion-popover', '没有实例键时保持原面键')
  assert.equal(motionFace('motion-popover', undefined), 'motion-popover')
  assert.equal(motionFace('motion-popover', ''), 'motion-popover')
  const first = motionFace('motion-popover', 'profile-card:1')
  const second = motionFace('motion-popover', 'profile-card:2')
  assert.notEqual(first, second, '切换成另一个用户的资料卡不能共用旧卡的时钟')
  assert.equal(first, motionFace('motion-popover', 'profile-card:1'), '同一张卡快速重开仍要共用时钟')
  assert.equal(motionFace('motion-toast', 'profile-card:1'), 'motion-toast:profile-card:1', '实例键不改变动效面本身')
})

test('不带动效过渡类的元素没有家族（按压与悬停因此进不了吸附时钟）', () => {
  assert.equal(motionFamily('account-trigger'), null)
  assert.equal(motionFamily('icon-button danger'), null)
  assert.equal(motionFamily('action-toast'), null)
  assert.equal(motionFamily(''), null)
})
test('收进时钟的属性比吸附名单多一个透明度（它的起止也标志这个面在动）', () => {
  assert.equal(isTrackedProperty('transform'), true)
  assert.equal(isTrackedProperty('opacity'), true, '透明度计入时钟，但不被吸附')
  assert.equal(isTrackedProperty('background-color'), false, '子元素悬停的颜色过渡不应把时钟带热')
  assert.equal(isTrackedProperty('color'), false)
})
