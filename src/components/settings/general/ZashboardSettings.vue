<template>
  <div class="relative flex flex-col text-sm">
    <div class="flex items-center gap-2 px-1">
      <div class="flex items-center">
        <a
          :href="ZASHBOARD_REPO_URL"
          target="_blank"
          class="text-lg font-semibold"
        >
          zashboard
          <span class="relative text-sm font-normal">
            <span class="opacity-50">
              {{ zashboardVersion }}
              <span
                v-if="commitId"
                class="text-xs"
              >
                {{ commitId }}
              </span>
            </span>
            <span
              v-if="isUIUpdateAvailable"
              class="update-dot -top-0.5 -right-2"
            ></span>
          </span>
        </a>
      </div>
      <a
        :href="ZASHBOARD_UPSTREAM_REPO_URL"
        target="_blank"
        class="text-xs opacity-50 hover:opacity-80"
      >
        fork of Zephyruso/zashboard
      </a>
    </div>

    <StyleSettings />
    <GeneralSettings />
  </div>
</template>

<script setup lang="ts">
import {
  isUIUpdateAvailable,
  ZASHBOARD_REPO_URL,
  ZASHBOARD_UPSTREAM_REPO_URL,
  zashboardVersion,
} from '@/assembly/version'
import GeneralSettings from './GeneralSettings.vue'
import StyleSettings from './StyleSettings.vue'

const commitId = __COMMIT_ID__
</script>
