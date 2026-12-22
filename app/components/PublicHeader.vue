<!-- Шапка без входа (страница входа, справка снаружи): логотип и название — не ссылка. -->
<script setup lang="ts">
defineProps<{ title: string }>()
</script>

<template>
  <header class="flex h-16 items-center justify-between gap-3 border-b border-(--ui-color-divider-default) bg-(--ui-color-bg-content-primary) px-4">
    <span class="flex min-w-0 items-center gap-3">
      <img src="/algenalight-logo.svg" alt="АльгенаЛайт" class="h-auto w-24 shrink-0 bg-white sm:w-36">
      <span class="truncate font-semibold text-(--ui-color-design-plain-content)">{{ title }}</span>
    </span>
    <slot name="right" />
  </header>
</template>
