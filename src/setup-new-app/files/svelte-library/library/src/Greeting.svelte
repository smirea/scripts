<script lang="ts">
  let { name = "world" }: { name?: string } = $props();
</script>

<p>Hello, {name}!</p>
