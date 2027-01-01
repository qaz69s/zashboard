<template>
  <Teleport to="body">
    <template v-if="active">
      <div
        class="fixed inset-0 z-40 overflow-hidden bg-black/40"
        :class="!ready && 'invisible'"
        style="opacity: 0"
        ref="backdropRef"
        @click.stop="open = !open"
      />
      <div
        class="panel-reveal-panel fixed z-50 flex flex-col rounded-xl"
        :class="[!ready && 'invisible', animating && 'panel-reveal-moving']"
        :style="panelStyle"
        data-page-swipe-ignore
        ref="panelRef"
        @click.stop="open = !open"
      >
        <div
          class="panel-reveal-shadow pointer-events-none absolute inset-0 origin-top-left rounded-[inherit]"
          ref="shadowRef"
        />
        <RoundedClip>
          <div class="panel-reveal-surface pointer-events-none absolute inset-0" />
          <div
            class="panel-reveal-content relative flex min-h-0 flex-1 flex-col gap-2 p-2"
            ref="contentRef"
          >
            <div
              v-if="$slots.header"
              class="panel-reveal-header relative z-10 shrink-0"
              ref="headerRef"
            >
              <slot name="header" />
            </div>
            <div
              class="panel-reveal-body flex min-h-0 flex-col"
              ref="bodyRef"
            >
              <slot />
            </div>
          </div>
        </RoundedClip>
      </div>
    </template>
  </Teleport>
</template>

<script setup lang="ts">
import { provideCollapseTransition } from '@/composables/use-collapse-transition'
import { useOverlayDimState } from '@/composables/use-dialog-state'
import type { OverlayDimState } from '@/helper/dialog'
import {
  animationTime,
  createPanelMotion,
  createSpringMotion,
  DEPTH_SPRING,
  type PanelMotion,
} from '@/helper/panel-motion'
import {
  h,
  nextTick,
  onBeforeUnmount,
  ref,
  shallowRef,
  watch,
  type CSSProperties,
  type FunctionalComponent,
} from 'vue'

/**
 * Container transform ported from Clarity's GroupPopover:
 * - the card itself grows into the panel (hard hand-off, the card is hidden
 *   while the panel exists, the panel is opaque the whole way);
 * - the content rides on the growing frame's corner and is revealed, the
 *   header is visible from the first frame and its name / latency pill track
 *   the frame's left / right edges;
 * - member cards rise in one after another once the frame is past ~40%, and
 *   fade back toward the header before the frame closes over them;
 * - a separate, slower depth spring dims the backdrop and recedes the page,
 *   and on close depth follows the frame so all three land on the same frame.
 * Everything animated is transform / opacity so it stays on the compositor.
 */

const open = defineModel<boolean>('open', { required: true })
const props = defineProps<{
  source?: HTMLElement
  getPanelStyle: (source: DOMRect) => CSSProperties
  bounds?: () => { top: number; bottom: number }
}>()
const emit = defineEmits<{ 'active-change': [active: boolean] }>()

const active = ref(false)
const ready = ref(false)
const animating = ref(false)
const dimState = shallowRef<OverlayDimState>(0)
const backdropRef = ref<HTMLElement>()
const panelRef = ref<HTMLElement>()
const shadowRef = ref<HTMLElement>()
const contentRef = ref<HTMLElement>()
const headerRef = ref<HTMLElement>()
const bodyRef = ref<HTMLElement>()
const panelStyle = ref<CSSProperties>({})
const clips: (HTMLElement | null)[] = []

const RoundedClip: FunctionalComponent = (_, { slots }) =>
  [0, 1, 2, 3].reduceRight(
    (children, index) => [
      h(
        'div',
        {
          class: 'panel-reveal-clip',
          ref: (element) => {
            clips[index] = element as HTMLElement | null
          },
        },
        children,
      ),
    ],
    slots.default?.() ?? [],
  )

useOverlayDimState(active, dimState)
provideCollapseTransition(animating)
watch(active, (value) => emit('active-change', value), { flush: 'sync' })

// How far the page behind recedes at full depth (Clarity: 3.5%).
const RECEDE = 0.035

let sourceElement: HTMLElement | undefined
let sourceStyle = { opacity: '', pointerEvents: '', zIndex: '' }
let pageElement: HTMLElement | undefined
let pageStyle = { transform: '', transformOrigin: '', willChange: '' }
let geometry = { dx: 0, dy: 0, dw: 0, dh: 0, width: 0, height: 0, fromRight: false }
// Progress at which the growing frame fully covers each member card.
let memberReach: number[] = []
let animations: Animation[] = []
let depthAnimations: Animation[] = []
let memberAnimations: Animation[] = []
let depthState: number | { motion: PanelMotion; start: number } = 0
let compact: HTMLElement | undefined
let operation = 0

const clamp01 = (value: number) => Math.max(0, Math.min(1, value))
const ease = (value: number) => {
  const t = clamp01(value)
  return t * t * (3 - 2 * t)
}
const translate = (x: number, y: number) => `translate3d(${x}px, ${y}px, 0)`

const sampleState = (state: OverlayDimState, now: number) =>
  typeof state === 'number' ? state : state.motion.sample(now - state.start)

const fitIntoBounds = () => {
  const panel = panelRef.value!
  const bounds = props.bounds?.()
  if (!bounds) return
  const rect = panel.getBoundingClientRect()
  let shift = 0
  if (rect.bottom > bounds.bottom) shift = bounds.bottom - rect.bottom
  if (rect.top + shift < bounds.top) shift = bounds.top - rect.top
  if (!shift) return
  const style = panelStyle.value
  if ('top' in style) panel.style.top = `${rect.top + shift}px`
  else panel.style.bottom = `${window.innerHeight - rect.bottom - shift}px`
}

// The card's rect with the page at rest (the page may be receding right now).
const sourceRect = () => {
  if (!pageElement || !pageElement.style.transform) return sourceElement!.getBoundingClientRect()
  const transform = pageElement.style.transform
  pageElement.style.transform = 'none'
  const rect = sourceElement!.getBoundingClientRect()
  pageElement.style.transform = transform
  return rect
}

const measureGeometry = () => {
  const panel = panelRef.value!
  const source = sourceRect()
  const final = panel.getBoundingClientRect()
  panel.style.height = `${final.height}px`
  geometry = {
    dx: source.left - final.left,
    dy: source.top - final.top,
    dw: final.width - source.width,
    dh: final.height - source.height,
    width: final.width,
    height: final.height,
    fromRight: 'right' in panelStyle.value,
  }
  memberReach = memberCards().map((card) => reachOf(card.getBoundingClientRect(), final))
}

/*
 * The frame is the rect [x, x + W - dw*r] x [y, y + H - dh*r] in panel
 * coordinates (r = 1 - progress, x = dx*r, y = dy*r). A member card is only
 * shown once that rect contains it whole, so no card is ever seen cut by the
 * frame's edge, whichever corner the panel grows from.
 */
const reachOf = (card: DOMRect, final: DOMRect) => {
  const { dx, dy, dw, dh, width, height } = geometry
  const left = card.left - final.left
  const right = card.right - final.left
  const top = card.top - final.top
  const bottom = card.bottom - final.top
  let rest = 1
  const limit = (value: number) => {
    rest = Math.min(rest, Math.max(0, value))
  }
  if (dx > 0) limit(left / dx)
  if (dw - dx > 0) limit((width - right) / (dw - dx))
  if (dy > 0) limit(top / dy)
  if (dh - dy > 0) limit((height - bottom) / (dh - dy))
  return 1 - rest
}

/*
 * Header hand-off without reflow: a static snapshot of the card (same width,
 * padding and truncation as on the page) rides on the frame next to the
 * full-width header and the two fade through early in the motion. At progress 0
 * only the snapshot shows, so the panel is pixel-identical to the card at both
 * ends: no text squeeze while growing, no jump when it lands back.
 */
// Fade-through rather than a long cross-fade, so the two headers are never
// both readable at once (no doubled text while the edges are still moving).
const compactOpacity = (progress: number) => 1 - clamp01((progress - 0.03) / 0.12)
const headerOpacity = (progress: number) => clamp01((progress - 0.12) / 0.18)

const ensureCompact = () => {
  if (compact || !sourceElement || !contentRef.value) return
  const rect = sourceRect()
  const clone = sourceElement.cloneNode(true) as HTMLElement
  clone.classList.remove('bounce-in', 'scale-85', 'opacity-0')
  clone.classList.add('panel-reveal-compact')
  clone.removeAttribute('id')
  clone.setAttribute('aria-hidden', 'true')
  Object.assign(clone.style, {
    position: 'absolute',
    inset: 'auto',
    left: '0px',
    top: '0px',
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    margin: '0px',
    opacity: '1',
    transform: '',
    pointerEvents: 'none',
    background: 'transparent',
    boxShadow: 'none',
    backdropFilter: 'none',
    webkitBackdropFilter: 'none',
    zIndex: '11',
  })
  contentRef.value.prepend(clone)
  compact = clone
}

const removeCompact = () => {
  compact?.remove()
  compact = undefined
}

const frameEffects = (progress: number) => {
  const { dx, dy, dw, dh, width, height } = geometry
  // The frame never shrinks below the card; the opening spring's small
  // overshoot is absorbed at the final size.
  const rest = Math.max(0, 1 - progress)
  const x = dx * rest
  const y = dy * rest
  const reveal = clamp01(progress)
  return [
    [clips[0], { transform: translate(x, y) }],
    [clips[1], { transform: translate(-dw * rest, 0) }],
    [clips[2], { transform: translate(0, -dh * rest) }],
    [clips[3], { transform: translate(dw * rest, 0) }],
    // The body stays put at its final position and the frame uncovers it, so
    // the grid never slides sideways under the frame's edge.
    [contentRef.value, { transform: translate(-x, dh * rest - y) }],
    // Header rides on the frame's top-left corner; its end group tracks the
    // right edge (headerEndEffects).
    [
      headerRef.value,
      {
        transform: translate(x, y),
        opacity: String(headerOpacity(progress)),
      },
    ],
    [
      compact,
      {
        transform: translate(x, y),
        opacity: String(compactOpacity(progress)),
      },
    ],
    [
      shadowRef.value,
      {
        transform: `${translate(x, y)} scale(${(width - dw * rest) / width}, ${(height - dh * rest) / height})`,
        opacity: String(ease(reveal)),
      },
    ],
  ] as const
}

const headerEndEffects = (progress: number) => {
  const rest = Math.max(0, 1 - progress)
  return { transform: translate(-geometry.dw * rest, 0) }
}

const headerFadeEffects = (progress: number) => ({
  opacity: String(clamp01((progress - 0.25) / 0.5)),
})

const depthEffects = (depth: number) =>
  [
    [backdropRef.value, { opacity: String(ease(depth)) }],
    [pageElement, { transform: `scale(${1 - RECEDE * clamp01(depth)})` }],
  ] as const

const headerParts = () => ({
  ends: Array.from(headerRef.value?.querySelectorAll<HTMLElement>('.panel-header-end') ?? []),
  fades: Array.from(headerRef.value?.querySelectorAll<HTMLElement>('.panel-header-fade') ?? []),
})

const memberCards = () =>
  Array.from(bodyRef.value?.querySelectorAll<HTMLElement>('.grid > *') ?? []).slice(0, 24)

const memberEffects = (progress: number, index: number, opening: boolean) => {
  const reach = memberReach[index] ?? 0.6
  let k: number
  if (opening) {
    // Rise in as the frame passes the card (a touch before it is fully
    // inside, while still faint), always finishing before the frame lands so
    // nothing pops in at the end.
    const startAt = Math.min(Math.max(reach - 0.08, 0.3) + 0.015 * Math.min(index, 6), 0.84)
    k = ease((progress - startAt) / (0.96 - startAt))
  } else {
    // Closing: be gone before the frame gets back to the card.
    const goneAt = Math.min(reach + 0.02, 0.82)
    k = ease((progress - goneAt) / 0.16)
  }
  return {
    opacity: String(k),
    transform: `${translate(0, (1 - k) * (opening ? 6 : -4))} scale(${0.97 + 0.03 * k})`,
  }
}

const renderAll = (progress: number, depth: number, opening: boolean) => {
  for (const [element, style] of frameEffects(progress)) {
    if (element) Object.assign(element.style, style)
  }
  for (const [element, style] of depthEffects(depth)) {
    if (element) Object.assign(element.style, style)
  }
  const { ends, fades } = headerParts()
  ends.forEach((element) => Object.assign(element.style, headerEndEffects(progress)))
  fades.forEach((element) => Object.assign(element.style, headerFadeEffects(progress)))
  memberCards().forEach((card, index) =>
    Object.assign(card.style, memberEffects(progress, index, opening)),
  )
}

const cancelList = (list: Animation[]) => {
  for (const animation of list) {
    animation.onfinish = null
    animation.cancel()
  }
}

const cancelAnimations = () => {
  cancelList(animations)
  cancelList(depthAnimations)
  cancelList(memberAnimations)
  animations = []
  depthAnimations = []
  memberAnimations = []
}

const clearInline = (elements: (HTMLElement | null | undefined)[], props: string[]) => {
  for (const element of elements) {
    if (!element) continue
    for (const prop of props) element.style.removeProperty(prop)
  }
}

const reset = () => {
  operation++
  cancelAnimations()
  removeCompact()
  if (sourceElement) Object.assign(sourceElement.style, sourceStyle)
  if (pageElement) Object.assign(pageElement.style, pageStyle)
  sourceElement = undefined
  pageElement = undefined
  depthState = 0
  dimState.value = 0
  ready.value = false
  animating.value = false
  active.value = false
}

const settle = (target: number) => {
  if (target === 0) {
    reset()
    return
  }
  cancelAnimations()
  dimState.value = 1
  depthState = 1
  renderAll(1, 1, true)
  animating.value = false
  removeCompact()
  if (headerRef.value) headerRef.value.style.opacity = ''
  panelRef.value!.style.height = ''
  // Leave the settled panel with no per-element transforms so it lays out and
  // scrolls like normal content.
  const { ends, fades } = headerParts()
  clearInline([...memberCards(), ...ends, ...fades], ['opacity', 'transform', 'transform-origin'])
  if (pageElement) pageElement.style.willChange = ''
}

const playKeyframes = (
  element: HTMLElement,
  motion: PanelMotion,
  start: number,
  frame: (position: number) => Record<string, string>,
) => {
  const animation = element.animate(
    motion.points.map(({ offset, position }) => ({ offset, ...frame(position) })),
    { duration: motion.duration, fill: 'both', easing: 'linear' },
  )
  animation.startTime = start
  return animation
}

const animateTo = (target: number) => {
  const start = animationTime()
  const state = sampleState(dimState.value, start)
  const depth = sampleState(depthState as OverlayDimState, start)
  const opening = target === 1
  cancelAnimations()
  if (state === target || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    settle(target)
    return
  }

  const motion = createPanelMotion(state, target)
  dimState.value = { motion, start }
  animating.value = true
  ensureCompact()
  if (pageElement) pageElement.style.willChange = 'transform'
  renderAll(state, depth, opening)

  // Frame
  frameEffects(state).forEach(([element], index) => {
    if (!element) return
    animations.push(
      playKeyframes(element, motion, start, (p) => ({ ...frameEffects(p)[index][1] })),
    )
  })
  const { ends, fades } = headerParts()
  ends.forEach((element) =>
    animations.push(playKeyframes(element, motion, start, headerEndEffects)),
  )
  fades.forEach((element) =>
    animations.push(playKeyframes(element, motion, start, headerFadeEffects)),
  )

  // Members
  const origin = 'center top'
  memberCards().forEach((card, index) => {
    card.style.transformOrigin = origin
    memberAnimations.push(
      playKeyframes(card, motion, start, (p) => memberEffects(p, index, opening)),
    )
  })

  // Depth: its own slower spring on open; on close it follows the frame
  // proportionally so backdrop, page and frame reach zero together.
  let depthMotion: PanelMotion
  if (opening) {
    depthMotion = createSpringMotion(depth, 1, DEPTH_SPRING)
  } else {
    const from = Math.max(state, 0.0001)
    depthMotion = {
      duration: motion.duration,
      points: motion.points.map(({ offset, position }) => ({
        offset,
        position: clamp01(depth * (position / from)),
      })),
      sample: (elapsed) => clamp01(depth * (motion.sample(elapsed) / from)),
    }
  }
  depthState = { motion: depthMotion, start }
  depthEffects(depth).forEach(([element], index) => {
    if (!element || depthMotion.duration === 0) return
    depthAnimations.push(
      playKeyframes(element, depthMotion, start, (p) => ({ ...depthEffects(p)[index][1] })),
    )
  })

  // Settle once both the frame and depth have landed.
  const finishing = [animations[0], depthAnimations[0]].filter(Boolean)
  let pending = finishing.length
  const token = operation
  for (const animation of finishing) {
    animation.onfinish = () => {
      if (token !== operation) return
      pending--
      if (pending === 0) settle(target)
    }
  }
}

const prepare = async (source: HTMLElement) => {
  const token = ++operation
  sourceElement = source
  const { opacity, pointerEvents, zIndex } = source.style
  sourceStyle = { opacity, pointerEvents, zIndex }
  pageElement = source.closest<HTMLElement>('[data-panel-recede]') ?? undefined
  if (pageElement) {
    const { transform, transformOrigin, willChange } = pageElement.style
    pageStyle = { transform, transformOrigin, willChange }
  }
  panelStyle.value = props.getPanelStyle(source.getBoundingClientRect())
  Object.assign(source.style, { pointerEvents: 'none' })
  active.value = true
  animating.value = true
  await nextTick()

  let previousSize = ''
  let stable = 0
  for (let i = 0; i < 10; i++) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    if (token !== operation) return
    // Wait until the body (a virtualised grid that measures its own width
    // and rows) has stopped changing size, so the frame never animates towards
    // a height that then reflows under it.
    const body = bodyRef.value
    const size = `${panelRef.value!.offsetHeight}:${contentRef.value!.scrollHeight}:${body?.offsetWidth}:${body?.querySelectorAll('.grid > *').length}`
    stable = size === previousSize ? stable + 1 : 0
    previousSize = size
    if (stable >= 2) break
  }
  if (!open.value) {
    reset()
    return
  }
  fitIntoBounds()
  measureGeometry()
  if (pageElement) {
    // Recede around the middle of what is on screen, not the scrolled content.
    const rect = pageElement.getBoundingClientRect()
    const cx = window.innerWidth / 2 - rect.left
    const cy = window.innerHeight / 2 - rect.top
    pageElement.style.transformOrigin = `${cx}px ${cy}px`
  }
  // Match the card's own surface when it is opaque, so the hand-off shows no
  // change of shade.
  const surface = panelRef.value!.querySelector<HTMLElement>('.panel-reveal-surface')
  const cardColor = getComputedStyle(source).backgroundColor
  if (surface && /^rgb\(/.test(cardColor)) surface.style.backgroundColor = cardColor
  // Hard hand-off: the panel covers the card pixel for pixel at progress 0,
  // so the card is simply hidden while the panel exists (no cross-fade).
  source.style.opacity = '0'
  ready.value = true
  animateTo(1)
}

watch(
  [open, () => props.source],
  ([opened, source]) => {
    if (sourceElement && sourceElement !== source) reset()
    if (opened && !active.value && source) {
      void prepare(source)
    } else if (ready.value) {
      if (typeof dimState.value === 'number') measureGeometry()
      animateTo(opened ? 1 : 0)
    }
  },
  { immediate: true, flush: 'post' },
)

onBeforeUnmount(reset)
</script>

<style scoped>
.panel-reveal-panel :deep(.panel-reveal-clip) {
  position: relative;
  display: flex;
  flex: 1;
  min-height: 0;
  flex-direction: column;
  overflow: hidden;
  border-radius: inherit;
}

/* Opaque the whole way, like Clarity: a translucent / blurred surface would
   have to be re-sampled every frame and makes the hand-off flicker. */
.panel-reveal-surface {
  background-color: var(--color-base-100);
}

.panel-reveal-shadow {
  box-shadow:
    0 10px 24px rgb(0 0 0 / 0.12),
    0 3px 8px rgb(0 0 0 / 0.1);
}

.panel-reveal-surface {
  box-shadow: inset 0 0 0 1px color-mix(in oklab, var(--color-base-content) 8%, transparent);
}

.panel-reveal-moving :deep(.panel-reveal-clip),
.panel-reveal-moving .panel-reveal-content,
.panel-reveal-moving .panel-reveal-header,
.panel-reveal-moving .panel-reveal-shadow {
  will-change: transform;
}

.panel-reveal-panel :deep(.scrollbar-hidden) {
  scrollbar-width: none;
}

.panel-reveal-panel :deep(.scrollbar-hidden)::-webkit-scrollbar {
  display: none;
}
</style>
