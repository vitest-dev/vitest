<template>
  <span class="arrow-loop">
    <span class="arrow-line" />
    <span class="arrow-head" />
  </span>
</template>

<style scoped>
/* the parent must have `position: relative` */
.arrow-loop {
  position: absolute;
  top: 25%;
  bottom: 25%;
  left: 100%;
  width: 2rem;
}

.arrow-line {
  position: absolute;
  inset: 0;
  border: 0.2rem solid var(--vp-c-brand-1);
  border-left: none;
  border-radius: 0 0.8rem 0.8rem 0;
}

.arrow-head {
  position: absolute;
  top: -0.4rem;
  left: 0;
  height: 1rem;
  width: 1rem;
  background-color: var(--vp-c-brand-1);
  clip-path: polygon(100% 0, 100% 100%, 0 50%);
}
</style>
