/** Candidates are in display/ID order. History lists one unit per task, newest first. */
export function chooseReviewUnit(candidates: readonly string[], history: readonly string[]): string {
  const age = (unit: string) => {
    const last = history.indexOf(unit);
    return last < 0 ? history.length : last;
  };
  return candidates.reduce((oldest, unit) => age(unit) > age(oldest) ? unit : oldest);
}
