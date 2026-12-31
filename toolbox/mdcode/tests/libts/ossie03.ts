// Sets KCMD_OSSIE_0_3_KC_METADATA for tests.

const OSSIE_0_3_KC_METADATA_VAR = 'KCMD_OSSIE_0_3_KC_METADATA';

// Sets env var `name` to `value`, or unsets it when `value` is undefined, and
// returns a function that restores the value it had.
function setEnv(name: string, value: string|undefined): () => void {
  const before = process.env[name];
  const set = (v: string|undefined) => {
    if (v === undefined) delete process.env[name];
    else process.env[name] = v;
  };
  set(value);
  return () => set(before);
}

// Runs `fn` with env var `name` set to `value`, or unset when `value` is
// undefined, and restores the prior value afterwards. `fn` may return a
// promise.
function withEnv<T>(name: string, value: string|undefined, fn: () => T): T {
  const restore = setEnv(name, value);
  let result: T;
  try {
    result = fn();
  } catch (err) {
    restore();
    throw err;
  }
  if (result instanceof Promise) return result.finally(restore) as T;
  restore();
  return result;
}

// Runs `fn` with KCMD_OSSIE_0_3_KC_METADATA set to `value`, or unset when
// `value` is undefined, and then restores the value the flag had. `fn` may
// return a promise.
export function withOssie03KcMetadata<T>(
    value: string|undefined, fn: () => T): T {
  return withEnv(OSSIE_0_3_KC_METADATA_VAR, value, fn);
}
