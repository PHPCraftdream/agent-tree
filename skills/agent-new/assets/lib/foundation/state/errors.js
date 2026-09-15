export class EngineDie extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

export function die(message, code = 1) {
  throw new EngineDie(message, code);
}
