// Minimal stand-in for the parts of `bun:test` that the upstream (bunizao/ogis)
// tests use, so they run unchanged under `node --test` in this fork.
import assert from 'node:assert/strict';

import { test as nodeTest } from 'node:test';

export { afterEach, beforeEach, describe } from 'node:test';

// bun's test.each([...rows])('name %s', (...row) => {}) on top of node:test.
// A row that is not an array is passed as the single argument, as in bun.
function each<Row>(rows: readonly Row[]) {
  return (name: string, fn: (...args: Row extends readonly any[] ? Row : [Row]) => unknown) => {
    for (const row of rows) {
      const args: unknown[] = Array.isArray(row) ? row : [row];
      let index = 0;
      const title = name.replace(/%[sdp]/g, () => String(args[index++]));
      nodeTest(title, async () => {
        await (fn as (...a: unknown[]) => unknown)(...args);
      });
    }
  };
}

export const test = Object.assign(
  (name: string, fn: () => unknown) =>
    nodeTest(name, async () => {
      await fn();
    }),
  { each }
);

type AnyFn = (...args: any[]) => any;

export type Spy = {
  mockImplementation(fn: AnyFn): Spy;
  mockRestore(): void;
};

const activeSpies = new Set<Spy>();

export function spyOn<T extends object, K extends keyof T>(target: T, key: K): Spy {
  const original = target[key];
  const spy: Spy = {
    mockImplementation(fn) {
      (target as any)[key] = fn;
      return spy;
    },
    mockRestore() {
      (target as any)[key] = original;
      activeSpies.delete(spy);
    },
  };
  activeSpies.add(spy);
  return spy;
}

export const mock = {
  restore() {
    for (const spy of [...activeSpies]) spy.mockRestore();
  },
};

function matchers(actual: unknown, negate: boolean) {
  const check = (pass: boolean, message: string) => {
    if (pass === negate) assert.fail(negate ? `Expected not: ${message}` : message);
  };
  return {
    toBe: (expected: unknown) => check(Object.is(actual, expected), `${String(actual)} to be ${String(expected)}`),
    toEqual: (expected: unknown) => {
      let equal = true;
      try {
        assert.deepStrictEqual(actual, expected);
      } catch {
        equal = false;
      }
      check(equal, `${JSON.stringify(actual)} to equal ${JSON.stringify(expected)}`);
    },
    toBeNull: () => check(actual === null, `${String(actual)} to be null`),
    toBeGreaterThan: (expected: number) =>
      check((actual as number) > expected, `${String(actual)} to be greater than ${expected}`),
    toContain: (part: string) => check(String(actual).includes(part), `value to contain ${part.slice(0, 40)}`),
    toBeTrue: () => check(actual === true, `${String(actual)} to be true`),
    toBeCloseTo: (expected: number, digits = 2) =>
      check(Math.abs((actual as number) - expected) < 10 ** -digits / 2, `${String(actual)} to be close to ${expected}`),
    toStartWith: (prefix: string) =>
      check(String(actual).startsWith(prefix), `${String(actual).slice(0, 40)} to start with ${prefix}`),
  };
}

export function expect(actual: unknown) {
  return {
    ...matchers(actual, false),
    not: matchers(actual, true),
    rejects: {
      toThrow: (message?: string) =>
        assert.rejects(actual as Promise<unknown>, (error: Error) => !message || error.message.includes(message)),
    },
  };
}
