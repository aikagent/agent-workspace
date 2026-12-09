/** omp's judge model (find ranking, judged rules, charts) from `omp config list` output; undefined when not set. */
export function judgeOf(configList: string): string | undefined {
  const roles = configList.match(/^\s*modelRoles = (\{.*\})/m)?.[1];
  try {
    return roles ? JSON.parse(roles).judge : undefined;
  } catch {
    return undefined;
  }
}
