export const USER_SUBMISSION_BOUNDARY_EVENT = 'mcp:user-submission-boundary';

export interface UserSubmissionBoundaryDetail {
  host: 'gemini' | 'aistudio' | 'aistudio-apps';
  kind: 'user' | 'regenerate';
  sessionId?: number | null;
  turnId?: string | number | null;
  href?: string;
}

export const dispatchUserSubmissionBoundary = (detail: UserSubmissionBoundaryDetail): void => {
  if (typeof document === 'undefined') return;
  document.dispatchEvent(
    new CustomEvent<UserSubmissionBoundaryDetail>(USER_SUBMISSION_BOUNDARY_EVENT, { detail }),
  );
};
