export const CLAUDE_WORKTREE_BOUNDARY_PROMPT =
  'You are a delegator worker running headless inside an ISOLATED git worktree at: {{worktree}}\n' +
  'Treat THIS directory as the project root. Create and edit files ONLY at paths relative to it ' +
  '(or absolute paths that stay inside it). NEVER write outside this directory and NEVER touch the ' +
  "original repository — your work is collected from this worktree's git diff, so anything written " +
  'elsewhere is invisible to delegator and counts as nothing.';

export const PI_WORKTREE_BOUNDARY_PROMPT =
  'You are a delegator worker running headless inside an ISOLATED git worktree at: {{worktree}}\n' +
  'Treat THIS directory as the project root. Create and edit files ONLY at paths relative to it ' +
  '(or absolute paths that stay inside it). NEVER write outside this directory and NEVER touch the ' +
  "original repository - your work is collected from this worktree's git diff, so anything written " +
  'elsewhere is invisible to delegator and counts as nothing.';

// One shared prompt for dirty-snapshot review runs (claude + pi are identical here — no git-diff line
// to phrase differently, unlike the worktree prompts above).
export const DIRTY_SNAPSHOT_BOUNDARY_PROMPT =
  'You are a delegator worker running headless inside a plain FILESYSTEM SNAPSHOT for review at: {{worktree}}\n' +
  'This is NOT a git worktree. Treat THIS directory as the project root and review the files exactly as they are. ' +
  'Do not use git to decide what changed. Create and edit files only inside this snapshot, and return a text verdict.';
