export function orderedFollowUps(task) {
  const followUps = Array.isArray(task?.followUps) ? task.followUps : [];
  return followUps
    .map((item, index) => ({ item, index }))
    .sort((left, right) => {
      const leftTime = Date.parse(left.item?.timestamp ?? "");
      const rightTime = Date.parse(right.item?.timestamp ?? "");
      const leftValid = Number.isFinite(leftTime);
      const rightValid = Number.isFinite(rightTime);
      if (leftValid && rightValid && leftTime !== rightTime) return leftTime - rightTime;
      return left.index - right.index;
    })
    .map(({ item }) => item);
}

export function sourcePromptFor(task, type, followUpIndex) {
  if (type === "original-prompt") return task?.originalPrompt ?? null;
  if (type === "follow-up") {
    const followUps = orderedFollowUps(task);
    const index = Number(followUpIndex) - 1;
    if (!Number.isInteger(index) || index < 0 || index >= followUps.length) return null;
    return followUps[index];
  }
  return null;
}
