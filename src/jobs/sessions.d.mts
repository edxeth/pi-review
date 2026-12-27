/** A Pi session that has a job open. Only the session itself holds this value. */
export type OpenSession = { readonly directory: string; readonly id: string };

/** Another process waits for the session to close Pi, or to say why it stays open. */
export type CloseRequest = { readonly directory: string; readonly id: string };

/**
 * Record that this process has a job open, until `forgetSession` or the end of the process.
 *
 * @param options.conversation - Whether it shows the conversation of the job, not only another one in its worktree.
 * @throws JobError `job-not-found` or `job-invalid` when there is no such job.
 */
export function recordSession(jobId: string, options: { conversation: boolean }): Promise<OpenSession>;

export function forgetSession(session: OpenSession): Promise<void>;

/** The request to close this session, once, or undefined. A request whose sender has stopped is dropped. */
export function takeCloseRequest(session: OpenSession): Promise<CloseRequest | undefined>;

/** Answer a request. Without a `refusal`, the session has to close Pi right afterwards. */
export function answerCloseRequest(request: CloseRequest, refusal?: string): Promise<void>;
