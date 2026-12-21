<template>
  <div class="h-full flex flex-col">
    <div class="panel-header">
      <div class="i-carbon:chart-pie text-base text-$accent" />
      <span class="flex-1 truncate">Coverage</span>
    </div>
    <iframe
      id="vitest-ui-coverage"
      class="flex-1 min-h-0 w-full"
      title="Coverage"
      src="./coverage/index.html"
    />
  </div>
</template>
