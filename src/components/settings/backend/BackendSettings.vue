<template>
  <div
    v-if="hasVisibleItems"
    class="text-sm"
  >
    <template v-if="isVisibleBackendSwitch">
      <div class="settings-section-label">{{ $t('settingsSectionCurrentBackend') }}</div>
      <div class="settings-grid">
        <SettingItem
          :setting-key="k.backend"
          class="py-3"
        >
          <div class="flex w-full flex-col gap-3">
            <div class="flex items-center gap-2 px-1">
              <div class="flex items-center">
                <a
                  class="flex cursor-pointer items-center gap-2 font-semibold"
                  :href="coreBrand.url"
                  target="_blank"
                >
                  {{ $t('backend') }}
                  <span class="relative inline-flex items-center">
                    <BackendVersion class="text-sm font-normal" />
                    <span
                      v-if="isCoreUpdateAvailable"
                      class="update-dot -top-0.5 -right-2"
                      :title="$t('latestCoreVersion')"
                    ></span>
                  </span>
                </a>
                <span
                  v-if="isCoreUpdateAvailable && latestCoreVersion"
                  class="badge badge-secondary badge-sm ml-2"
                  :title="$t('latestCoreVersion')"
                >
                  {{ $t('latestCoreVersion') }}: {{ latestCoreVersion }}
                </span>
              </div>
            </div>
            <BackendSwitch :show-actions="false" />
          </div>
        </SettingItem>
      </div>
    </template>

    <template v-if="hasVisibleActions">
      <div class="settings-section-label">{{ $t('settingsSectionCoreOperations') }}</div>
      <div class="settings-grid">
        <SettingItem
          v-for="action in backendActions"
          :key="action.key"
          :setting-key="action.key"
        >
          <div class="setting-item-label">{{ $t(action.label) }}</div>
          <button
            class="btn btn-sm relative min-w-11"
            :disabled="action.running"
            :aria-label="$t(action.label)"
            @click="action.run()"
          >
            <span
              v-if="action.key === k.upgradeCore && isCoreUpdateAvailable"
              class="update-dot -top-0.5 -right-0.5"
            ></span>
            <span
              v-if="action.running"
              class="loading loading-spinner h-4 w-4"
            ></span>
            <component
              :is="action.icon"
              v-else
              class="h-4 w-4"
            />
          </button>
        </SettingItem>
      </div>
    </template>

    <template v-if="hasVisibleNetworkSettings">
      <div class="settings-section-label">{{ $t('settingsSectionNetworkListening') }}</div>
      <div class="settings-grid">
        <SettingItem
          :setting-key="k.ports"
          class="py-3"
        >
          <div class="flex w-full flex-col gap-3">
            <div class="setting-item-label">{{ $t('ports') }}</div>
            <BackendPortsGrid />
          </div>
        </SettingItem>
        <SettingItem
          :setting-key="k.tunMode"
          :when="!!configs?.tun && !activeBackend?.disableTunMode"
        >
          <div class="setting-item-label">{{ $t('tunMode') }}</div>
          <input
            v-model="configs!.tun.enable"
            class="toggle"
            type="checkbox"
            @change="hanlderTunModeChange"
          />
        </SettingItem>
        <SettingItem
          :setting-key="k.tunStack"
          :when="canShowTunStack"
          class="settings-dependent-item"
        >
          <div class="setting-item-label">{{ $t('tunStack') }}</div>
          <SelectInput
            v-model="tunStack"
            class="select select-sm min-w-24"
            :options="tunStackOptions"
          />
        </SettingItem>
        <SettingItem
          :setting-key="k.allowLan"
          :when="!!configs"
        >
          <div class="setting-item-label">{{ $t('allowLan') }}</div>
          <input
            v-model="configs!['allow-lan']"
            class="toggle"
            type="checkbox"
            @change="handlerAllowLanChange"
          />
        </SettingItem>
      </div>
    </template>

    <template v-if="hasVisibleUpgradeSettings">
      <div class="settings-section-label">{{ $t('settingsSectionCoreUpdates') }}</div>
      <div class="settings-grid">
        <SettingItem :setting-key="k.checkCoreUpgrade">
          <div class="setting-item-label">{{ $t('checkCoreUpgrade') }}</div>
          <input
            v-model="checkUpgradeCore"
            class="toggle"
            type="checkbox"
            @change="handlerCheckUpgradeCoreChange"
          />
        </SettingItem>
        <SettingItem
          :setting-key="k.autoUpgradeCore"
          :when="checkUpgradeCore && !isDae"
          class="settings-dependent-item"
        >
          <div class="setting-item-label">{{ $t('autoUpgradeCore') }}</div>
          <input
            v-model="autoUpgradeCore"
            class="toggle"
            type="checkbox"
          />
        </SettingItem>
      </div>
    </template>

    <template v-if="showDaeRuntime">
      <div class="settings-section-label">{{ $t('daeRuntime') }}</div>
      <div class="settings-grid">
        <SettingItem
          :setting-key="k.daeRuntime"
          class="py-3"
        >
          <DaeRuntimePanel />
        </SettingItem>
      </div>
    </template>

    <template v-if="showDaeGeoData">
      <div class="settings-section-label">{{ $t('daeGeoData') }}</div>
      <div class="settings-grid">
        <SettingItem
          :setting-key="k.daeGeoData"
          class="py-3"
        >
          <DaeGeoDataPanel />
        </SettingItem>
      </div>
    </template>

    <template v-if="showDnsDiagnostics">
      <div class="settings-section-label">{{ $t('settingsSectionDiagnostics') }}</div>
      <div class="settings-grid">
        <SettingItem
          :setting-key="k.DNSQuery"
          class="py-3"
        >
          <DnsDiagnostics />
        </SettingItem>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { can } from '@/assembly/backend'
import { daeCapabilities } from '@/assembly/capabilities'
import { configs, updateConfigs } from '@/assembly/config'
import { coreBrand, isCoreUpdateAvailable, latestCoreVersion } from '@/assembly/version'
import BackendVersion from '@/components/common/BackendVersion.vue'
import SelectInput, { type SelectOption } from '@/components/common/SelectInput.vue'
import BackendPortsGrid from '@/components/settings/backend/BackendPortsGrid.vue'
import BackendSwitch from '@/components/settings/backend/BackendSwitch.vue'
import DaeGeoDataPanel from '@/components/dae/DaeGeoDataPanel.vue'
import DaeRuntimePanel from '@/components/dae/DaeRuntimePanel.vue'
import DnsDiagnostics from '@/components/settings/backend/DnsDiagnostics.vue'
import SettingItem from '@/components/settings/SettingItem.vue'
import { backendActions } from '@/helper/backend-actions'
import { useIsSettingVisible } from '@/composables/use-setting-visibility'
import { isSettingVisible } from '@/helper/settings'
import { BACKEND_ITEM_KEYS } from '@/config/settings-items'
import { TUN_STACK } from '@/constant'
import { notifyRequestError } from '@/helper/request-error'
import { autoUpgradeCore, checkUpgradeCore } from '@/store/settings'
import { activeBackend } from '@/store/setup'
import { computed } from 'vue'

const k = BACKEND_ITEM_KEYS

const isVisibleBackendSwitch = useIsSettingVisible(k.backend)
const isVisiblePorts = useIsSettingVisible(k.ports)
const isVisibleTunMode = useIsSettingVisible(k.tunMode)
const isVisibleTunStack = useIsSettingVisible(k.tunStack)
const isVisibleAllowLan = useIsSettingVisible(k.allowLan)
const isVisibleCheckUpgrade = useIsSettingVisible(k.checkCoreUpgrade)
const isVisibleAutoUpgrade = useIsSettingVisible(k.autoUpgradeCore)
const isVisibleDnsQuery = useIsSettingVisible(k.DNSQuery)
const isVisibleDaeRuntime = useIsSettingVisible(k.daeRuntime)
const isVisibleDaeGeoData = useIsSettingVisible(k.daeGeoData)
const canShowTunMode = computed(
  () => isVisibleTunMode.value && !activeBackend.value?.disableTunMode,
)
const canShowTunStack = computed(
  () =>
    !!configs.value?.tun?.stack && isVisibleTunStack.value && !activeBackend.value?.disableTunMode,
)

const hasVisibleActions = computed(() =>
  backendActions.value.some((action) => isSettingVisible(action.key)),
)
const showDaeRuntime = computed(
  () =>
    isVisibleDaeRuntime.value &&
    activeBackend.value?.type === 'dae' &&
    (can('runtimeSettings') || can('lifecycleControl') || can('datapath')),
)
const showDaeGeoData = computed(
  () =>
    isVisibleDaeGeoData.value &&
    activeBackend.value?.type === 'dae' &&
    daeCapabilities.value?.resources.geodata?.available === true,
)
const showDnsDiagnostics = computed(
  () =>
    isVisibleDnsQuery.value &&
    (can('dnsQuery') || can('dnsCache') || can('dnsLog') || can('dnsRules')),
)
const hasVisibleNetworkSettings = computed(
  () =>
    can('configPatch') &&
    !!configs.value &&
    (isVisiblePorts.value ||
      (!!configs.value.tun && canShowTunMode.value) ||
      canShowTunStack.value ||
      isVisibleAllowLan.value),
)
const isDae = computed(() => activeBackend.value?.type === 'dae')
// dae has no clash config to patch, but it can report its own updates; the
// auto-upgrade toggle stays clash-only since a dae upgrade restarts the daemon.
const hasVisibleUpgradeSettings = computed(
  () =>
    !activeBackend.value?.disableUpgradeCore &&
    (isDae.value
      ? can('coreUpdateCheck') && isVisibleCheckUpgrade.value
      : can('configPatch') &&
        !!configs.value &&
        (isVisibleCheckUpgrade.value || (checkUpgradeCore.value && isVisibleAutoUpgrade.value))),
)
const hasVisibleItems = computed(
  () =>
    isVisibleBackendSwitch.value ||
    hasVisibleActions.value ||
    hasVisibleNetworkSettings.value ||
    hasVisibleUpgradeSettings.value ||
    showDaeRuntime.value ||
    showDaeGeoData.value ||
    showDnsDiagnostics.value,
)

const handlerCheckUpgradeCoreChange = () => {
  if (!checkUpgradeCore.value) {
    autoUpgradeCore.value = false
    isCoreUpdateAvailable.value = false
  }
}
const hanlderTunModeChange = async () => {
  try {
    await updateConfigs({ tun: { enable: configs.value?.tun.enable } })
  } catch (error) {
    notifyRequestError(error)
  }
}
const tunStackOptions = computed<SelectOption<string>[]>(() => {
  const options: SelectOption<string>[] = Object.values(TUN_STACK).map((value) => ({
    value,
    label: value,
  }))
  const current = configs.value?.tun?.stack

  if (current && !options.some((option) => option.value === current)) {
    options.unshift({ value: current, label: current })
  }

  return options
})
const tunStack = computed<string>({
  get: () => configs.value?.tun?.stack ?? '',
  set: (stack) => {
    if (!configs.value?.tun) return
    configs.value.tun.stack = stack
    handlerTunStackChange(stack)
  },
})
const handlerTunStackChange = async (stack: string) => {
  try {
    await updateConfigs({ tun: { enable: configs.value?.tun.enable, stack } })
  } catch (error) {
    notifyRequestError(error)
  }
}
const handlerAllowLanChange = async () => {
  try {
    await updateConfigs({ ['allow-lan']: configs.value?.['allow-lan'] })
  } catch (error) {
    notifyRequestError(error)
  }
}
</script>
