<script setup lang="ts">
import { Tooltip as VueTooltip } from 'floating-vue'
import logoUrl from '~/assets/favicon.svg?inline'
import { isDark, toggleDark } from '~/composables'
import {
  compactLayout,
  coverageConfigured,
  coverageEnabled,
  coverageVisible,
  dashboardVisible,
  disableCoverage,
  explorerVisible,
  panels,
  showCoverage,
  showDashboard,
  showNavigationPanel,
} from '~/composables/navigation'
import IconButton from './IconButton.vue'

function toggleExplorer() {
  if (panels.navigation <= 15) {
    showNavigationPanel()
  } else {
    explorerVisible.value = !explorerVisible.value
  }
}
</script>

<template>
  <nav
    aria-label="Vitest"
    class="rail flex flex-col items-center gap-1 border-r border-base py-2 text-xl"
  >
    <img class="w-6 h-6 my-1" :src="logoUrl" alt="Vitest logo" />
    <div class="w-6 my-1 border-b border-base" />
    <IconButton
      v-tooltip.right="'Dashboard'"
      title="Show dashboard"
      icon="i-carbon:dashboard"
      :active="dashboardVisible && !(compactLayout && explorerVisible)"
      @click="showDashboard(true)"
    />
    <IconButton
      v-tooltip.right="'Test explorer'"
      title="Toggle test explorer"
      icon="i-carbon:tree-view-alt"
      :aria-expanded="explorerVisible"
      :active="compactLayout ? explorerVisible : !dashboardVisible && !coverageVisible"
      @click="toggleExplorer"
    />
    <VueTooltip
      v-if="coverageConfigured && !coverageEnabled"
      placement="right"
      title="Coverage enabled but missing html reporter"
      class="text-fail p-2 cursor-help"
    >
      <div class="i-carbon:folder-off" />
      <template #popper>
        Coverage enabled but missing html reporter.<br />
        Add html reporter to your configuration to see coverage here.
      </template>
    </VueTooltip>
    <IconButton
      v-if="coverageEnabled"
      v-tooltip.right="'Coverage'"
      :disabled="disableCoverage"
      :active="coverageVisible && !(compactLayout && explorerVisible)"
      title="Show coverage"
      icon="i-carbon:chart-pie"
      @click="showCoverage()"
    />
    <div class="flex-1" />
    <a
      v-tooltip.right="'Vitest UI documentation'"
      href="https://vitest.dev/guide/ui"
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Vitest UI documentation"
      class="flex op70 hover:op100 hover:bg-active"
    >
      <span class="i-carbon:book m-auto" />
    </a>
    <IconButton
      v-tooltip.right="`Toggle to ${isDark ? 'light' : 'dark'} mode`"
      :title="`Toggle to ${isDark ? 'light' : 'dark'} mode`"
      :icon="isDark ? 'i-carbon:moon' : 'i-carbon:sun'"
      data-testid="btn-toggle-dark"
      @click="toggleDark()"
    />
  </nav>
</template>

<style scoped>
.rail {
  flex: 0 0 46px;
  background: var(--rail);
  overflow-y: auto;
  scrollbar-width: none;
}

.rail :is(button, a) {
  flex-shrink: 0;
  width: 34px;
  height: 34px;
  border-radius: 7px;
}
</style>
