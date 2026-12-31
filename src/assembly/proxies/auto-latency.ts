import { can } from '@/assembly/backend'
import { autoLatencyTestOnOpen } from '@/store/settings'
import { activeBackend } from '@/store/setup'
import pLimit from 'p-limit'
import { watch } from 'vue'
import { proxyGroupLatencyTest } from './latency'
import { isLatencyTestable, proxiesFetchedAt, proxyGroupList, proxyMap } from './state'

// dae only health-checks groups its routing rules reference, so on open many
// groups show no latency until someone tests them by hand. Once per backend
// session, after the first successful proxies fetch, test every group whose
// members all lack history (cached probe results count as history).
const AUTO_TEST_CONCURRENCY = 2

let armedFor: string | undefined

export const armAutoLatencyTest = () => {
  armedFor = activeBackend.value?.type === 'dae' ? activeBackend.value.uuid : undefined
}

export const disarmAutoLatencyTest = () => {
  armedFor = undefined
}

const hasNoHistory = (name: string) => !proxyMap.value[name]?.history?.length

const untestedGroups = () =>
  proxyGroupList.value.filter((groupName) => {
    const members = (proxyMap.value[groupName]?.all ?? []).filter(isLatencyTestable)

    return members.length > 0 && members.every(hasNoHistory)
  })

const runAutoLatencyTest = async () => {
  const uuid = armedFor

  armedFor = undefined

  if (!uuid || activeBackend.value?.uuid !== uuid || activeBackend.value.type !== 'dae') return
  if (!autoLatencyTestOnOpen.value || !can('latencyTest')) return

  const groups = untestedGroups()

  if (!groups.length) return

  const limit = pLimit(AUTO_TEST_CONCURRENCY)

  await Promise.allSettled(
    groups.map((groupName) =>
      limit(async () => {
        // Stop early when the user switched backends meanwhile.
        if (activeBackend.value?.uuid !== uuid) return

        await proxyGroupLatencyTest(groupName, { silent: true })
      }),
    ),
  )
}

watch(proxiesFetchedAt, () => {
  if (!armedFor) return

  runAutoLatencyTest().catch(() => {})
})
