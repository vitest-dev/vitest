<script setup lang="ts">
import { useData, withBase } from 'vitepress'
import { computed } from 'vue'
import { data } from '../recipes.data'

const { theme } = useData()

// the recipes are in the order of the sidebar, and a recipe that the sidebar does not list is last
const recipes = computed(() => {
  const sidebar = theme.value.sidebar?.['/guide/recipes']
  const groups: { items?: { link?: string }[] }[] = Array.isArray(sidebar) ? sidebar : []
  const order = groups.flatMap((group) => group.items ?? []).map((item) => item.link)
  const position = (url: string) => {
    const index = order.indexOf(url)
    return index === -1 ? order.length : index
  }
  return [...data].sort((a, b) => position(a.url) - position(b.url))
})

function format(text: string) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
}
</script>

<template>
  <ul class="recipes">
    <li v-for="recipe of recipes" :key="recipe.url">
      <a :href="withBase(recipe.url)" v-html="format(recipe.title)" />
      <p v-if="recipe.description" v-html="format(recipe.description)" />
    </li>
  </ul>
</template>

<style scoped>
.recipes {
  list-style-type: none;
  padding: 0;
}

.recipes li {
  margin: 0;
  padding: 0.9rem 0;
  border-bottom: 1px solid var(--vp-c-divider);
}

.recipes a {
  font-weight: 600;
  text-decoration: none;
}

.recipes p {
  margin: 0.2rem 0 0;
  color: var(--vp-c-text-2);
}
</style>
