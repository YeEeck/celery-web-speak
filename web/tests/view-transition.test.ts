import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SHARED_ELEMENT_NAME,
  currentSharedElement,
  nameSharedElement,
  prefersReducedMotion,
  releaseSharedElement,
  runSharedTransition,
  sharedTransitionStart,
  supportsViewTransitions,
} from '../src/utils/view-transition.ts'

// 共享元素转场（票 10）的可测缝隙有三个，全部是纯判定或纯顺序：
//   1. 特性检测：`document.startViewTransition` 得是函数才算支持（属性存在不算）；
//   2. 减少动态效果：命中就直接不启用；
//   3. 运行顺序：标识在两张快照之间不许重叠，任何一条收尾路径都必须摘干净。
// 真正的视觉效果（快照长什么样）由 e2e 钉住，这里只钉数据契约。

function fakeMatchMedia(matches: boolean) {
  const queries: string[] = []
  const fn = (query: string) => {
    queries.push(query)
    return { matches }
  }
  return { fn, queries }
}

function fakeDocument(withApi: boolean): Document {
  const doc = {} as Document & { startViewTransition?: unknown }
  if (withApi) {
    doc.startViewTransition = () => {
      throw new Error('这个假文档不该被真的调用')
    }
  }
  return doc as Document
}

function fakeElement(): HTMLElement {
  return { style: { viewTransitionName: '' } } as unknown as HTMLElement
}

test('特性检测只看 startViewTransition 是不是函数', () => {
  assert.equal(supportsViewTransitions(fakeDocument(true)), true)
  assert.equal(supportsViewTransitions(fakeDocument(false)), false)
  assert.equal(supportsViewTransitions(null), false)
  assert.equal(supportsViewTransitions(undefined), false)
  // 属性存在但不可调用不算支持（有的实现只挂了同名属性）。
  assert.equal(supportsViewTransitions({ startViewTransition: true } as unknown as Document), false)
})

test('减少动态效果命中即跳过，查询串是标准媒体查询', () => {
  const on = fakeMatchMedia(true)
  assert.equal(prefersReducedMotion(on.fn), true)
  assert.deepEqual(on.queries, ['(prefers-reduced-motion: reduce)'])
  assert.equal(prefersReducedMotion(fakeMatchMedia(false).fn), false)
  // 没有 matchMedia（SSR、极老宿主）不能抛，按「没有这个偏好」处理。
  assert.equal(prefersReducedMotion(undefined), false)
  // 抛异常的 matchMedia 也不能把功能带崩。
  assert.equal(prefersReducedMotion(() => { throw new Error('boom') }), false)
})

test('支持但开了减少动态效果时拿不到启动函数', () => {
  const doc = fakeDocument(true)
  assert.equal(typeof sharedTransitionStart(doc, fakeMatchMedia(false).fn), 'function')
  assert.equal(sharedTransitionStart(doc, fakeMatchMedia(true).fn), null, '减少动态效果下必须整条不启用')
  assert.equal(sharedTransitionStart(fakeDocument(false), fakeMatchMedia(false).fn), null)
})

test('不支持时：一步都不碰视图转场 API，更新照常做完', async () => {
  releaseSharedElement()
  let updated = 0
  let marked = 0
  const started = runSharedTransition({
    markOld: () => { marked += 1 },
    update: async () => { updated += 1 },
    markNew: () => { marked += 1 },
  }, { start: sharedTransitionStart(fakeDocument(false), fakeMatchMedia(false).fn) })
  assert.equal(started, false)
  assert.equal(updated, 1, '不支持时更新必须照常发生（而且是同步发生的）')
  assert.equal(marked, 0, '不支持时不该给任何元素挂共享元素标识')
  assert.equal(currentSharedElement(), null)
})

test('支持时：顺序是 markOld → 回调 → update → markNew → settle', async () => {
  const order: string[] = []
  let runCallback: (() => Promise<void>) | null = null
  let resolveReady: () => void = () => {}
  const ready = new Promise<void>((resolve) => { resolveReady = resolve })
  const fakeStart = (callback: () => Promise<void>) => {
    order.push('start')
    runCallback = callback
    return { ready, finished: Promise.resolve(), skipTransition() {} } as unknown as ViewTransition
  }
  const started = runSharedTransition({
    markOld: () => { order.push('markOld') },
    update: async () => { order.push('update') },
    markNew: () => { order.push('markNew') },
    settle: () => { order.push('settle') },
  }, { start: fakeStart })
  assert.equal(started, true)
  assert.deepEqual(order, ['markOld', 'start'], '截旧图之前先挂旧侧')
  assert.ok(runCallback !== null)
  await (runCallback as unknown as () => Promise<void>)()
  assert.deepEqual(order, ['markOld', 'start', 'update', 'markNew'], '截新图之前挂新侧')
  assert.equal(order.includes('settle'), false, '两张图都截完之前不许收尾')
  resolveReady()
  await ready
  await Promise.resolve()
  assert.deepEqual(order, ['markOld', 'start', 'update', 'markNew', 'settle'])
})

test('同一时刻只有一个元素带标识：命名新的会先摘旧的', () => {
  const first = fakeElement()
  const second = fakeElement()
  const releaseFirst = nameSharedElement(first)
  assert.equal(first.style.viewTransitionName, SHARED_ELEMENT_NAME)
  nameSharedElement(second)
  assert.equal(first.style.viewTransitionName, '', '挂新的必须先摘旧的，否则过渡直接作废')
  assert.equal(second.style.viewTransitionName, SHARED_ELEMENT_NAME)
  // 晚到的 settle 不许把后来者身上的标识一起清掉。
  releaseFirst()
  assert.equal(second.style.viewTransitionName, SHARED_ELEMENT_NAME)
  releaseSharedElement()
  assert.equal(second.style.viewTransitionName, '')
})

test('起不来（start 抛错）时退回普通过渡，且不把标识留在页面上', async () => {
  let updated = 0
  const started = runSharedTransition({
    markOld: () => nameSharedElement(fakeElement()),
    update: async () => { updated += 1 },
  }, { start: () => { throw new Error('InvalidStateError') } })
  assert.equal(started, false)
  assert.equal(currentSharedElement(), null, '同步抛错也要把标识收干净')
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(updated, 1, '功能不能因为起不了过渡就丢')
})

test('过渡被跳过（ready 被拒）也收尾，不产生未处理的拒绝', async () => {
  const order: string[] = []
  const started = runSharedTransition({
    markOld: () => { order.push('markOld'); return () => { order.push('releaseOld') } },
    update: async () => { order.push('update') },
    markNew: () => { order.push('markNew'); return () => { order.push('releaseNew') } },
    settle: () => { order.push('settle') },
  }, {
    start: () => ({
      ready: Promise.reject(new Error('skipped')),
      finished: Promise.reject(new Error('skipped')),
      skipTransition() {},
    }) as unknown as ViewTransition,
  })
  assert.equal(started, true)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(order.slice(-1), ['settle'], '被跳过的路径同样要收尾')
  assert.equal(currentSharedElement(), null)
})
