<script setup lang="ts">
import type { Editor, EditorFromTextArea, LineWidget, TextMarker } from 'codemirror'
import type { Experimental, ExternalResult, TransformResultWithSource } from 'vitest'
import type { ModuleType } from '~/composables/module-graph'
import { asyncComputed, onKeyStroke } from '@vueuse/core'
import { extname, join, relative } from 'pathe'
import { computed, defineAsyncComponent, ref } from 'vue'
import { client, config } from '~/composables/client'
import { getDurationClass } from '~/composables/module-graph'
import { currentModule } from '~/composables/navigation'
import { formatPreciseTime, formatTime } from '~/utils/task'
import CodeMirrorContainer from './CodeMirrorContainer.vue'
import CopyButton from './CopyButton.vue'
import IconButton from './IconButton.vue'

const ModuleSourceMap = defineAsyncComponent(() => import('./ModuleSourceMap.vue'))

const props = defineProps<{
  id: string
  projectName: string
  type: ModuleType
  canUndo: boolean
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'select', id: string, type: ModuleType): void
  (e: 'back'): void
}>()

const loading = ref(true)
const result = asyncComputed<TransformResultWithSource | ExternalResult | undefined>(
  () => {
    if (!currentModule.value?.id) {
      return undefined
    }
    if (props.type === 'inline') {
      return client.rpc.getTransformResult(props.projectName, props.id, currentModule.value.id)
    }
    if (props.type === 'external') {
      return client.rpc.getExternalResult(props.id, currentModule.value.id)
    }
  },
  undefined,
  loading,
)

const timings = computed(() => {
  const importDurations = currentModule.value?.importDurations || {}
  const { selfTime, totalTime, external } =
    importDurations[props.id] || importDurations[join('/@fs/', props.id)] || {}
  const timings = []
  if (selfTime != null && !external) {
    timings.push({
      label: 'Self',
      value: selfTime,
      tooltip: `Import time excluding static imports: ${formatPreciseTime(selfTime)}`,
    })
  }
  if (totalTime != null) {
    timings.push({
      label: 'Total',
      value: totalTime,
      tooltip: `Import time including static imports: ${formatPreciseTime(totalTime)}`,
    })
  }
  if (
    result.value &&
    'transformTime' in result.value &&
    result.value.transformTime != null &&
    !loading.value
  ) {
    const { transformTime } = result.value
    timings.push({
      label: 'Transform',
      value: transformTime,
      tooltip: `Vite plugin transform time: ${formatPreciseTime(transformTime)}`,
    })
  }
  return timings
})
const filenameStart = computed(() => props.id.lastIndexOf('/') + 1)
const ext = computed(() => extname(props.id.split(/[?#]/, 1)[0]).slice(1))

const source = computed(() => result.value?.source?.trimEnd() || '')
const isCached = computed(() => {
  if (loading.value || !result.value || !('code' in result.value) || !config.value.fsModuleCache) {
    return undefined
  }
  const index = result.value.code.lastIndexOf('vitestCache=')
  return index !== -1
})

const code = computed(() => {
  if (!result.value || !('code' in result.value)) {
    return null
  }
  return result.value.code
    .replace(/^\/\/# (?:sourceMappingURL|sourceMappingSource|vitestCache)=.*$/gm, '')
    .trimEnd()
})
const showSourceMap = ref(false)
const sourceMap = computed(() => {
  const map = result.value && 'map' in result.value && result.value.map
  return map && map.mappings && 'version' in map && map.sources?.length ? map : undefined
})

const markers: (TextMarker | LineWidget)[] = []

function onMousedown(editor: Editor, e: MouseEvent) {
  const lineCh = editor.coordsChar({ left: e.clientX, top: e.clientY })
  const marker = editor.findMarksAt(lineCh).find((mark) => mark.title)
  if (marker?.title) {
    const type = marker.attributes?.['data-external'] === 'true' ? 'external' : 'inline'
    emit('select', marker.title, type)
  }
}

function buildShadowImportsHtml(imports: Experimental.UntrackedModuleDefinitionDiagnostic[]) {
  const shadowImportsDiv = document.createElement('div')
  shadowImportsDiv.classList.add('mb-5')
  const root = config.value.root
  if (!root) {
    return
  }

  imports.forEach(({ resolvedId, totalTime, external }) => {
    const importDiv = document.createElement('div')
    importDiv.append(document.createTextNode('import '))

    const sourceDiv = document.createElement('span')
    const url = relative(root, resolvedId)
    sourceDiv.textContent = `"/${url}"`
    sourceDiv.className = 'hover:underline decoration-$accent cursor-pointer select-none'
    importDiv.append(sourceDiv)
    sourceDiv.addEventListener('click', () => {
      emit('select', resolvedId, external ? 'external' : 'inline')
    })

    importDiv.append(createDurationBadge(totalTime))

    shadowImportsDiv.append(importDiv)
  })
  return shadowImportsDiv
}

function createDurationBadge(duration: number) {
  const timeElement = document.createElement('span')
  timeElement.className = 'badge ml-2 inline-block align-middle select-none'
  timeElement.textContent = formatTime(duration)
  const durationClass = getDurationClass(duration)
  if (durationClass) {
    timeElement.classList.add(durationClass)
  }
  return timeElement
}

function markImportDurations(codemirror: EditorFromTextArea) {
  markers.forEach((m) => m.clear())
  markers.length = 0

  if (result.value && 'modules' in result.value) {
    codemirror.off('mousedown', onMousedown)
    codemirror.on('mousedown', onMousedown)

    const untrackedModules = result.value.untrackedModules

    if (untrackedModules?.length) {
      const importDiv = buildShadowImportsHtml(untrackedModules)
      if (!importDiv) {
        return
      }
      markers.push(codemirror.addLineWidget(0, importDiv, { above: true }))
    }

    result.value.modules?.forEach((diagnostic) => {
      const start = {
        line: diagnostic.start.line - 1,
        ch: diagnostic.start.column,
      }
      const end = {
        line: diagnostic.end.line - 1,
        ch: diagnostic.end.column,
      }
      const marker = codemirror.markText(start, end, {
        title: diagnostic.resolvedId,
        attributes: {
          'data-external': String(diagnostic.external === true),
        },
        className: 'hover:underline decoration-$accent cursor-pointer select-none',
      })
      markers.push(marker)
      const hasSemicolon = codemirror.getLine(end.line)?.[end.ch] === ';'
      markers.push(
        codemirror.setBookmark(
          { line: end.line, ch: hasSemicolon ? end.ch + 1 : end.ch },
          { widget: createDurationBadge(diagnostic.totalTime + (diagnostic.transformTime || 0)) },
        ),
      )
    })
  }
}

onKeyStroke('Escape', () => {
  emit('close')
})
</script>

<template>
  <div role="dialog" aria-label="Module Info" class="h-full flex flex-col">
    <header class="flex items-center flex-wrap gap-2 border-b border-base bg-header px-3 py-2">
      <IconButton
        v-if="canUndo"
        v-tooltip.bottom="'Go back'"
        title="Go back"
        icon="i-carbon:arrow-left"
        @click="emit('back')"
      />
      <span class="i-carbon:cube text-lg text-$accent" />
      <h2 class="text-sm font-semibold">Module Info</h2>
      <span
        v-tooltip.bottom="
          type === 'external'
            ? 'Imported directly by the environment, without Vite plugins.'
            : 'Processed by Vite plugins.'
        "
        class="badge cursor-help"
        :style="{ color: `var(--color-node-${type})` }"
      >
        {{ type }}
      </span>
      <span
        v-if="isCached != null"
        v-tooltip.bottom="
          isCached
            ? 'Cached on disk under fsModuleCachePath (node_modules/.vitest-cache by default).'
            : 'The disk cache may have been invalidated, or this module may be excluded or ineligible for caching.'
        "
        class="badge cursor-help"
        :class="isCached ? 'text-$blue' : 'text-warn'"
      >
        {{ isCached ? 'cached' : 'not cached' }}
      </span>
      <div v-if="timings.length" class="timings flex items-center gap-2 text-xs text-muted">
        <span class="i-carbon:timer text-base" />
        <div
          v-for="timing in timings"
          :key="timing.label"
          v-tooltip.bottom="timing.tooltip"
          class="timing cursor-help"
        >
          {{ timing.label }}
          <span class="font-mono" :class="getDurationClass(timing.value) || 'text-$color-text'">
            {{ formatTime(timing.value) }}
          </span>
        </div>
      </div>
      <IconButton
        v-tooltip.bottom="'Close (Esc)'"
        title="Close module info"
        icon="i-carbon:close"
        class="ml-auto text-lg"
        :class="{ 'md:ml-1': timings.length }"
        @click="emit('close')"
      />
    </header>
    <div class="flex items-center gap-2 px-3 py-2 border-b border-base">
      <span class="i-carbon:folder text-muted shrink-0" />
      <div class="flex min-w-0 font-mono text-13px" :title="id">
        <span class="text-muted truncate">{{ id.slice(0, filenameStart) }}</span>
        <span class="shrink-0 max-w-full truncate">{{ id.slice(filenameStart) }}</span>
      </div>
      <CopyButton :text="id" label="Copy module path" />
      <button
        v-if="!loading && sourceMap"
        type="button"
        class="map-toggle preview-control ml-auto shrink-0"
        :aria-pressed="showSourceMap"
        @click="showSourceMap = !showSourceMap"
      >
        <span class="i-carbon:map text-base" />
        Source map
      </button>
    </div>
    <div
      v-if="loading || !result"
      class="grid-canvas flex flex-1 flex-col gap-2 justify-center items-center text-muted text-sm"
    >
      <span
        :class="loading ? 'i-carbon:circle-dash animate-spin' : 'i-carbon:document-unknown'"
        class="text-2xl"
      />
      {{ loading ? 'Loading module…' : 'No transform result found for this module.' }}
    </div>
    <ModuleSourceMap
      v-else-if="showSourceMap && sourceMap && code != null"
      :key="id"
      :map="sourceMap"
      :source="source"
      :code="code"
    />
    <div v-else class="flex flex-col md:flex-row flex-1 min-h-0">
      <section class="code-pane">
        <div class="pane-title">
          <span class="i-carbon:document text-base text-$accent" />
          <h3>Source</h3>
          <span v-if="ext" class="badge text-muted">{{ ext }}</span>
          <CopyButton v-if="source" class="ml-auto" :text="source" label="Copy source" />
        </div>
        <CodeMirrorContainer
          :key="id"
          class="flex-1 min-h-0"
          :model-value="source"
          read-only
          :options="{ lineNumbers: true }"
          :mode="ext || 'js'"
          @codemirror="markImportDurations($event)"
        />
      </section>
      <section v-if="code != null" class="code-pane border-base border-t md:border-t-0 md:border-l">
        <div class="pane-title">
          <span class="i-carbon:code text-base text-$blue" />
          <h3>Transformed</h3>
          <span class="badge text-muted">js</span>
          <CopyButton class="ml-auto" :text="code" label="Copy transformed code" />
        </div>
        <CodeMirrorContainer
          class="flex-1 min-h-0"
          :model-value="code"
          read-only
          :options="{ lineNumbers: true }"
          mode="js"
        />
      </section>
    </div>
  </div>
</template>

<style scoped>
.map-toggle[aria-pressed='true'] {
  color: var(--accent);
  border-color: color-mix(in srgb, var(--accent) 30%, transparent);
  background: var(--accent-soft);
}

.timings {
  margin-left: auto;
}

.timing + .timing {
  @apply border-l border-base pl-2;
}

.code-pane {
  @apply min-w-0 min-h-0 flex flex-col flex-1;
  --cm-line-number-gutter: var(--background-color);
  --cm-line-number: var(--muted);
}

.pane-title {
  @apply flex items-center gap-2 px-3 h-9 shrink-0 text-13px font-medium border-b border-base bg-header;
}

.code-pane :deep(.CodeMirror) {
  font-size: 13px;
  line-height: 20px;
}

.code-pane :deep(.CodeMirror-lines) {
  padding-block: 10px;
}

.code-pane :deep(.CodeMirror-linenumber) {
  padding-inline: 10px;
}

@media (max-width: 767px) {
  .timings {
    order: 1;
    width: 100%;
    flex-wrap: wrap;
  }
}
</style>
