export type PanelMotion = {
  duration: number
  points: { offset: number; position: number }[]
  sample: (elapsed: number) => number
}

// Container-transform rhythm (ported from the Clarity app's group popover):
// opening is a slightly under-damped spring that overshoots a touch and
// settles, closing is critically damped so the panel lands back on its card
// with no bounce. Both are physical springs, so a reversal mid-flight keeps
// its pace instead of restarting a fixed-length curve.
export type Spring = { damping: number; stiffness: number }

const OPEN_SPRING: Spring = { damping: 0.84, stiffness: 340 }
const CLOSE_SPRING: Spring = { damping: 1, stiffness: 460 }
// Depth (backdrop dim + page recede) eases in on its own, slightly slower than
// the frame, the way Clarity's popover does.
export const DEPTH_SPRING: Spring = { damping: 1, stiffness: 260 }

const SAMPLE_MS = 1000 / 120
const STEP_S = 1 / 960
const MAX_MS = 900
const REST_DISTANCE = 0.001
const REST_VELOCITY = 0.01

export const animationTime = () => Number(document.timeline.currentTime ?? performance.now())

// Integrates a unit-mass spring from `from` to `target`, returning its
// position every SAMPLE_MS until it rests.
const simulate = (from: number, target: number, { damping, stiffness }: Spring) => {
  const omega = Math.sqrt(stiffness)
  const friction = 2 * damping * omega
  const samples: number[] = [from]
  let x = from - target
  let v = 0
  let elapsed = 0
  let nextSample = SAMPLE_MS

  while (elapsed < MAX_MS) {
    // Semi-implicit Euler at a fine fixed step is stable for these stiffnesses.
    v += (-stiffness * x - friction * v) * STEP_S
    x += v * STEP_S
    elapsed += STEP_S * 1000
    if (elapsed >= nextSample) {
      samples.push(target + x)
      nextSample += SAMPLE_MS
      if (Math.abs(x) < REST_DISTANCE && Math.abs(v) < REST_VELOCITY) break
    }
  }
  samples[samples.length - 1] = target

  return samples
}

export const createPanelMotion = (from: number, target: number): PanelMotion =>
  createSpringMotion(from, target, target > from ? OPEN_SPRING : CLOSE_SPRING)

export const createSpringMotion = (from: number, target: number, spring: Spring): PanelMotion => {
  if (from === target) {
    return { duration: 0, points: [{ offset: 1, position: target }], sample: () => target }
  }

  const samples = simulate(from, target, spring)
  const steps = samples.length - 1
  const duration = steps * SAMPLE_MS
  const sample = (elapsed: number) => {
    if (elapsed <= 0) return samples[0]
    const exact = elapsed / SAMPLE_MS
    if (exact >= steps) return target
    const index = Math.floor(exact)
    const fraction = exact - index
    return samples[index] + (samples[index + 1] - samples[index]) * fraction
  }

  return {
    duration,
    points: samples.map((position, index) => ({ offset: index / steps, position })),
    sample,
  }
}
