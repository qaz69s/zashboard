import DaeLogo from '@/assets/images/dae.jpg'
import HonkLogo from '@/assets/images/honk.svg'
import MetacubexLogo from '@/assets/images/metacubex.jpg'
import { MIHOMO, MIHOMO_CHANNEL } from '@/constant'
import { fetchWithLocalCache } from '@/helper/cache'
import { getRequestErrorMessage } from '@/helper/request-error'
import { autoUpgradeCore, autoUpgradeDashboard, checkUpgradeCore } from '@/store/settings'
import { activeBackend } from '@/store/setup'
import type { Backend } from '@/types'
import { computed, nextTick, ref } from 'vue'
import { can, core, Core, resetCore } from './backend'
import { fetchCapabilities, resetCapabilities } from './capabilities'
import { driver } from './driver'

export const version = ref()
export const isCoreUpdateAvailable = ref(false)
// Newest core version the backend reported, when it reports one (dae).
export const latestCoreVersion = ref('')
export const isUIUpdateAvailable = ref(false)
export const zashboardVersion = ref(__APP_VERSION__)

export type BackendProbe = {
  uuid: string
  status: 'probing' | 'connected' | 'failed'
  latency: number
  message: string
}

export const backendProbe = ref<BackendProbe | undefined>()

const detectCore = (versionString: string): Core => {
  if (/\bhonk\b/i.test(versionString)) return Core.Honk
  if (activeBackend.value?.type === 'dae') return Core.Dae
  if (!versionString) return Core.Unknown
  return Core.Mihomo
}

export const coreBrand = computed(() => {
  switch (core.value) {
    case Core.Honk:
      return { logo: HonkLogo, url: 'https://github.com/Glassyiris/honk' }
    case Core.Dae:
      return { logo: DaeLogo, url: 'https://github.com/daeuniverse/dae' }
    default:
      return {
        logo: MetacubexLogo,
        url: MIHOMO_CHANNEL[mihomo.value?.[0] ?? MIHOMO.Meta].url,
      }
  }
})

export const mihomo = computed<[MIHOMO, string] | undefined>(() => {
  if (core.value !== Core.Mihomo) return undefined

  const match = /(alpha-smart|alpha|beta|meta)-?(\w+)/.exec(version.value)
  switch (match?.[1]) {
    case 'alpha':
      return [MIHOMO.Alpha, match[2] ?? version.value]
    case 'alpha-smart':
      return [MIHOMO.Smart, match[2] ?? version.value]
    case 'meta':
      return [MIHOMO.Meta, match[2] ?? version.value]
    default:
      return [MIHOMO.Meta, version.value]
  }
})

export const restartCore = () => driver().system.restartCore()

export const upgradeCore = (channel: 'release' | 'alpha' | 'auto') =>
  driver().system.upgradeCore(channel)

// One upgrade per page: the silent auto-upgrade and the Settings button share
// the same run instead of racing each other into the backend's upgrade lock.
let uiUpgradeRun: Promise<void> | null = null
export const isUIUpgrading = ref(false)

export const upgradeUI = () => {
  if (uiUpgradeRun) return uiUpgradeRun
  isUIUpgrading.value = true
  uiUpgradeRun = driver()
    .system.upgradeUI()
    .finally(() => {
      uiUpgradeRun = null
      isUIUpgrading.value = false
    })
  return uiUpgradeRun
}

const RESTART_POLL_DELAY = 2000
const RESTART_POLL_INTERVAL = 1500
const RESTART_TIMEOUT = 120000

// After a core upgrade that restarts the backend (dae exits and its service
// manager starts it again), wait until it answers again: either it was seen
// down and is back, or it already reports a different version.
export const waitForCoreRestart = async (previousVersion: string) => {
  const deadline = Date.now() + RESTART_TIMEOUT
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  let sawDown = false

  await sleep(RESTART_POLL_DELAY)

  while (Date.now() < deadline) {
    try {
      const current = await driver().system.fetchVersion()

      if (sawDown || current !== previousVersion) return current
    } catch {
      sawDown = true
    }

    await sleep(RESTART_POLL_INTERVAL)
  }

  throw new Error('core restart timeout')
}

const probeBackendVersion = async (backend: Backend) => {
  const startAt = Date.now()
  let versionString: string

  try {
    versionString = await driver().system.fetchVersion()
  } catch (e) {
    if (activeBackend.value?.uuid === backend.uuid) {
      backendProbe.value = {
        uuid: backend.uuid,
        status: 'failed',
        latency: 0,
        message: getRequestErrorMessage(e),
      }
    }
    throw e
  }

  if (activeBackend.value?.uuid !== backend.uuid) return

  version.value = versionString
  core.value = detectCore(version.value)

  if (backend.type === 'dae') {
    await fetchCapabilities()
  }

  backendProbe.value = {
    uuid: backend.uuid,
    status: 'connected',
    latency: Date.now() - startAt,
    message: '',
  }

  if (!can('coreUpdateCheck') || !checkUpgradeCore.value || backend.disableUpgradeCore) return

  isCoreUpdateAvailable.value = await fetchIsCoreUpdateAvailable()

  // A dae core upgrade restarts the daemon, so it only ever runs on request.
  if (isCoreUpdateAvailable.value && autoUpgradeCore.value && backend.type !== 'dae') {
    upgradeCore('auto').catch(() => {})
  }
}

let probe: Promise<void> = Promise.resolve()

export const coreReady = async () => {
  await nextTick()
  await probe
}

export const probeActiveBackend = () => {
  const backend = activeBackend.value

  resetCore()
  resetCapabilities()
  version.value = ''
  isCoreUpdateAvailable.value = false
  latestCoreVersion.value = ''
  backendProbe.value = backend
    ? { uuid: backend.uuid, status: 'probing', latency: 0, message: '' }
    : undefined

  probe = backend ? probeBackendVersion(backend).catch(() => {}) : Promise.resolve()
  return probe
}

const fetchIsCoreUpdateAvailable = async () => {
  const checkCoreUpdate = driver().system.checkCoreUpdate

  if (checkCoreUpdate) {
    try {
      const { available, latest } = await checkCoreUpdate()

      latestCoreVersion.value = latest

      return available
    } catch {
      return false
    }
  }

  const versionNumber = mihomo.value?.[1] ?? version.value
  const { assets } = await fetchWithLocalCache<{ assets: { name: string }[] }>(
    MIHOMO_CHANNEL[mihomo.value?.[0] ?? MIHOMO.Meta].check_update_url,
    versionNumber,
  )

  return !assets.some(({ name }) => name.includes(versionNumber))
}

// Update checks follow this fork's releases, which is also where dae's
// /api/v1/ui/upgrade downloads dist.zip from.
export const ZASHBOARD_REPO = 'qaz69s/zashboard'
export const ZASHBOARD_REPO_URL = `https://github.com/${ZASHBOARD_REPO}`
export const ZASHBOARD_UPSTREAM_REPO_URL = 'https://github.com/Zephyruso/zashboard'

let autoUpgradeTried = false

export const checkUIUpdate = async () => {
  const { tag_name } = await fetchWithLocalCache<{ tag_name: string }>(
    `https://api.github.com/repos/${ZASHBOARD_REPO}/releases/latest`,
    zashboardVersion.value,
  )

  isUIUpdateAvailable.value = Boolean(tag_name && tag_name !== `v${zashboardVersion.value}`)

  if (!isUIUpdateAvailable.value || !autoUpgradeDashboard.value) return

  // Capabilities (dae's ui_upgrade in particular) are only known once the
  // active backend has been probed.
  await coreReady()

  if (!can('dashboardUpgrade') || autoUpgradeTried) return

  autoUpgradeTried = true
  upgradeUI().catch(() => {})
}
