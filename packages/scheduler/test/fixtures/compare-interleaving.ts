import { vi } from "vitest";
import { schedule, type ScheduleBlock, type ScheduleInput } from "../../src/index";
import * as interleaving from "../../src/interleaving";
import * as rotation from "../../src/review-rotation";

const rotateOne = rotation.chooseReviewUnit;
type ChooseUnit = typeof rotateOne;

// All three receive the same eligible, equally ranked candidates in the same fallback order.
export const variants = {
  adjacent: (candidates, [last]) => candidates.find(unit => unit !== last) ?? candidates[0]!,
  one: rotateOne,
  upToTwo: (candidates, history) => {
    const [last, previous] = history;
    if (last && last !== previous && candidates.includes(last)) return last;
    return rotateOne(candidates, history);
  },
} satisfies Record<string, ChooseUnit>;

export function compareRotation(input: ScheduleInput, choose: ChooseUnit) {
  const decisions: { blocks: ScheduleBlock[]; index: number; id: string }[] = [];
  const select = interleaving.nextReview;
  let distinctUnits = 0;
  const rule = vi.spyOn(rotation, "chooseReviewUnit").mockImplementation((candidates, history) => {
    distinctUnits = candidates.length;
    return choose(candidates, history);
  });
  const trace = vi.spyOn(interleaving, "nextReview").mockImplementation((input, pending, blocks, at, learned) => {
    distinctUnits = 0;
    const choice = select(input, pending, blocks, at, learned);
    if (distinctUnits >= 2) decisions.push({ blocks, index: blocks.length, id: pending[choice]!.task_id });
    return choice;
  });
  try {
    const plan = schedule(input);
    const final = new Set(plan.blocks);
    const retained = new Set<ScheduleBlock>();
    for (const decision of decisions) {
      // Each trial appends to its own array. Count the first placement only if that object survived.
      const block = decision.blocks[decision.index];
      if (block?.task_id === decision.id && block.split_index === 0 && final.has(block)) retained.add(block);
    }
    return { plan, searchTies: decisions.length, retainedTies: retained.size };
  } finally {
    trace.mockRestore();
    rule.mockRestore();
  }
}
