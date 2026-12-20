let observer = null;

export function setOutcomeObserver(next) {
  const previous = observer;
  observer = next;
  return () => { observer = previous; };
}

export function observeOutcome(event) {
  observer?.(event);
}
