import assert from 'node:assert/strict'
import test from 'node:test'
import { PROFILE_CARD_SWITCH_WINDOW_MS, isProfileCardSwitch } from '../src/utils/profile-card-switch.ts'

// 资料卡「这次打开算不算切换」的纯判定（票 14 / 16）。
// 这个判定改错过两次，两次的观感都是「动画没了」，而原因完全不同：
//   · 算漏了 → 旧卡还在退场就起视图转场，旧卡被冻进旧快照；
//   · 算多了 → 同一张卡换触发点重开也被当成换卡，弹簧被旧时钟吸附成一帧。
// 所以每条用例都写清楚「为什么它必须是这样」，而不是只钉返回值。

const base = {
  userId: 7,
  now: 10_000,
  cardOpen: false,
  cardMounted: false,
  lastClosed: null as { userId: number; at: number } | null,
}

test('窗口是 400ms：pointerdown 送旧卡退场，click 才打开新卡', () => {
  assert.equal(PROFILE_CARD_SWITCH_WINDOW_MS, 400)
})

test('全新展开不是切换：走共享元素', () => {
  assert.equal(isProfileCardSwitch({ ...base }), false, '首屏第一次打开没有旧卡可讲')
})

test('页面上还开着一张卡就是切换（同一个未关闭的卡、换触发点）', () => {
  // 成员栏点开自己 → 再点聊天记录里的自己：pointerdown 只把卡送进退场，
  // click 时 profileCard.value 已被清空，但节点还在文档里。
  assert.equal(isProfileCardSwitch({ ...base, cardOpen: true }), true)
  assert.equal(isProfileCardSwitch({ ...base, cardMounted: true }), true)
})

test('刚关掉的是另一个人：仍按换卡处理（旧卡可能早已离开文档）', () => {
  assert.equal(
    isProfileCardSwitch({ ...base, lastClosed: { userId: 8, at: 9_800 } }),
    true,
    '不同用户之间不是同一张卡，旧时钟必须被跳过',
  )
})

test('刚关掉的是同一个人：不算切换，恢复共享元素', () => {
  // 「关掉 A 再点 A 的新触发点」——同一张卡在原位重新弹出，没有第二张卡要收回。
  assert.equal(isProfileCardSwitch({ ...base, lastClosed: { userId: 7, at: 9_800 } }), false)
})

test('窗口边界：正好 400ms 算窗口内，401ms 不算', () => {
  assert.equal(
    isProfileCardSwitch({ ...base, lastClosed: { userId: 8, at: 10_000 - PROFILE_CARD_SWITCH_WINDOW_MS } }),
    true,
    '规格写的是「400ms 内」，边界算在内',
  )
  assert.equal(
    isProfileCardSwitch({ ...base, lastClosed: { userId: 8, at: 10_000 - PROFILE_CARD_SWITCH_WINDOW_MS - 1 } }),
    false,
    '窗口外的一次关闭与这次打开无关',
  )
})

test('时钟异常不抛错：能算的时刻按窗口内处理，算不了的按没关过处理', () => {
  // now 跑到 at 之前（时钟回拨、跨文档时间基准不同）时无法证明「已经过去很久」，
  // 按窗口内处理——宁可少一次共享元素，也不要弹出一张会被冻进旧快照的卡。
  assert.equal(isProfileCardSwitch({ ...base, lastClosed: { userId: 8, at: 20_000 } }), true)
  // 算不出间隔时退回「没有关闭记录」，走共享元素这条默认路径。
  assert.equal(isProfileCardSwitch({ ...base, lastClosed: { userId: 8, at: Number.NaN } }), false)
})

test('已经开着的卡片优先于「刚关掉同一个人」：仍然不插视图转场', () => {
  // 两条线索同时为真时，卡片还在页面上是更硬的事实——不能让视图转场把
  // 那张正在退场的卡拍进旧快照。
  assert.equal(
    isProfileCardSwitch({ ...base, cardMounted: true, lastClosed: { userId: 7, at: 9_800 } }),
    true,
  )
})
