export class EngineDie extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

export function die(message, code = 1) {
  throw new EngineDie(message, code);
}

// Marks a refusal whose raise site precedes every write and backend call, so json-v2
// reports `pre_call_refusal`. Never wrap anything that can write or bill.
export function preWork(reason, fn, next = 'correct_request') {
  try { return fn(); }
  catch (error) {
    if (error instanceof EngineDie) error.preWork ??= { reason, next };
    throw error;
  }
}

export function dieBeforeWork(reason, message, code = 1, next) {
  return preWork(reason, () => die(message, code), next);
}
