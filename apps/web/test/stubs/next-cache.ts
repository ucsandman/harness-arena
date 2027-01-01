/** Stands in for next/cache under vitest: nothing is stored, so every read reaches the test database. */
export function unstable_cache<T extends (...args: never[]) => Promise<unknown>>(fn: T): T {
  return fn;
}

export function revalidateTag(): void {}

export function revalidatePath(): void {}
