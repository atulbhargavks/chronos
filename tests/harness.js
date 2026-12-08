export const cases = [];
export const test = (name, fn) => cases.push({ name, fn });

export function equal(actual, expected, message = "") {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message} expected ${e}, got ${a}`);
}
export function ok(value, message = "expected a truthy value") {
  if (!value) throw new Error(message);
}
export async function rejects(fn, pattern) {
  try {
    await fn();
  } catch (err) {
    ok(pattern.test(err.message), `wrong error: ${err.message}`);
    return;
  }
  throw new Error("expected it to throw");
}
