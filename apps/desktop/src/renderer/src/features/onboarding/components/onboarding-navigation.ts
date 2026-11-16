type StepLike = {
  itemIds: string[];
  status?: string;
};

type ItemLike = {
  id: string;
  required: boolean;
  status: string;
};

export function isOnboardingStepUnlocked(
  steps: StepLike[],
  items: ItemLike[],
  targetIndex: number,
): boolean {
  if (targetIndex <= 0) return true;
  const itemById = new Map(items.map((item) => [item.id, item]));

  return steps.slice(0, targetIndex).every((step) =>
    step.itemIds.every((itemId) => {
      const item = itemById.get(itemId);
      return !item?.required || item.status === 'complete';
    }),
  );
}

export function isOnboardingStepDone(step: StepLike): boolean {
  return step.status === 'complete';
}
