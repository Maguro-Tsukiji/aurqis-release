/** The GitHub pane also shows GitLab; only the names differ. Takes text that is already translated. */
export function forgeText(text: string, gitlab: boolean): string {
  if (!gitlab) return text;
  return text
    .replace(/GitHub/g, "GitLab")
    .replace(/\bgh\b/g, "glab")
    .replace(/Pull Request/g, "Merge Request")
    .replace(/\bPR(s?)\b/g, "MR$1");
}
/** GitLab writes merge requests as !12 and issues as #12. */
export const pullRef = (number: number, gitlab: boolean): string => `${gitlab ? "!" : "#"}${number}`;
export const isGitLabMrUrl = (url: string): boolean => /\/-\/merge_requests\/\d+/.test(url);
