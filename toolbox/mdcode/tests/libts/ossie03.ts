// Sets the 0.3 flag, KCMD_OSSIE_0_3, for tests.
import {afterAll} from 'bun:test';

const VARIABLE = 'KCMD_OSSIE_0_3';

// Sets the flag to `value`, or unsets it when `value` is undefined, and
// returns a function that restores the value it had.
function setOssie03(value: string|undefined): () => void {
  const before = process.env[VARIABLE];
  const set = (v: string|undefined) => {
    if (v === undefined) delete process.env[VARIABLE];
    else process.env[VARIABLE] = v;
  };
  set(value);
  return () => set(before);
}

// Pins the flag to `value` for the test file that calls it at its top level.
// It sets the flag at once, so the file's module-level code and describe
// bodies see it too, and restores it after the file's last test. Bun runs one
// test file at a time, so the pin holds for that file only. Call it from a
// test file only: bun evaluates a shared module once, for the first file that
// imports it.
export function pinOssie03(value: '0'|'1'): void {
  afterAll(setOssie03(value));
}

// Runs `fn` with the flag set to `value`, or unset when `value` is undefined,
// and then restores the value the flag had. `fn` may return a promise.
export function withOssie03<T>(value: string|undefined, fn: () => T): T {
  const restore = setOssie03(value);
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
