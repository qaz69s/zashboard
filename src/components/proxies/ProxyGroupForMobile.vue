<template>
  <div
    class="group relative h-22 cursor-pointer"
    :data-group-name="proxyGroup.name"
    :data-page-swipe-ignore="panelMounted || undefined"
    @click="open = !open"
    @contextmenu.prevent.stop="handlerLatencyTest"
  >
    <div
      class="base-container absolute inset-0 flex flex-col p-2"
      ref="cardRef"
    >
      <ProxyGroupHeaderForMobile
        :name="name"
        :proxies-count="proxiesCount"
        :is-latency-testing="isLatencyTesting"
        :display-content="false"
        @latency-test="handlerLatencyTest"
      />
    </div>
    <PanelReveal
      v-model:open="open"
      :source="cardRef"
      :get-panel-style="getPanelStyle"
      :bounds="getPanelBounds"
      @active-change="handlerPanelActive"
    >
      <template #header>
        <ProxyGroupHeaderForMobile
          :name="name"
          :proxies-count="proxiesCount"
          :is-latency-testing="isLatencyTesting"
          :display-content="true"
          @latency-test="handlerLatencyTest"
        />
      </template>
      <div
        class="scrollbar-hidden min-h-0 overflow-y-auto overscroll-contain"
        :class="[PROXIES_PARENT_CLASS]"
        style="contain: layout style paint"
      >
        <Component
          :is="groupProxiesByProvider ? ProxiesByProvider : ProxiesContent"
          :name="name"
          :now="proxyGroup.now"
          :render-proxies="renderProxies"
        />
      </div>
    </PanelReveal>
  </div>
</template>

<script setup lang="ts">
import { proxyGroupLatencyTest, proxyMap } from '@/assembly/proxies'
import PanelReveal from '@/components/common/PanelReveal.vue'
import { useBounceOnVisible } from '@/composables/use-bounce-on-visible'
import { useRenderProxyList } from '@/composables/use-render-proxy-list'
import { disableProxiesPageScroll } from '@/helper/proxies'
import { PROXIES_PARENT_CLASS } from '@/helper/utils'
import { groupProxiesByProvider } from '@/store/settings'
import { computed, onBeforeUnmount, ref, type CSSProperties } from 'vue'
import ProxiesByProvider from './ProxiesByProvider.vue'
import ProxiesContent from './ProxiesContent.vue'
import ProxyGroupHeaderForMobile from './ProxyGroupHeaderForMobile.vue'

const props = defineProps<{ name: string }>()
const proxyGroup = computed(() => proxyMap.value[props.name])
const allProxies = computed(() => proxyGroup.value.all ?? [])
const { proxiesCount, renderProxies } = useRenderProxyList(allProxies, props.name)
const isLatencyTesting = ref(false)
const open = ref(false)
const panelMounted = ref(false)
const cardRef = ref<HTMLElement>(null!)

// Clarity's popover geometry: the panel spans the page width minus padding,
// grows down from just above the card (or up from just below it for cards in
// the lower half), and is nudged to stay between the top edge and the tab bar.
const PANEL_EDGE = 6
const getPanelBounds = () => ({ top: 12, bottom: window.innerHeight - 88 })

const getPanelStyle = ({ left, right, top, bottom }: DOMRect): CSSProperties => {
  const { innerHeight, innerWidth } = window
  const bounds = getPanelBounds()
  const growUp = (top + bottom) / 2 > (bounds.top + bounds.bottom) / 2
  const isLeft = left < innerWidth / 3
  const maxHeight = Math.min(innerHeight * 0.72, bounds.bottom - bounds.top)

  return {
    width: 'calc(100vw - 1.5rem)',
    maxHeight: `${maxHeight}px`,
    [growUp ? 'bottom' : 'top']: growUp
      ? `${innerHeight - bottom - PANEL_EDGE}px`
      : `${top - PANEL_EDGE}px`,
    [isLeft ? 'left' : 'right']: `${isLeft ? left : innerWidth - right}px`,
  }
}

const handlerPanelActive = (active: boolean) => {
  panelMounted.value = active
  disableProxiesPageScroll.value = active
}

const handlerLatencyTest = async () => {
  if (isLatencyTesting.value) return

  isLatencyTesting.value = true
  try {
    await proxyGroupLatencyTest(props.name)
    isLatencyTesting.value = false
  } catch {
    isLatencyTesting.value = false
  }
}

onBeforeUnmount(() => {
  if (panelMounted.value) disableProxiesPageScroll.value = false
})

useBounceOnVisible(cardRef)
</script>
