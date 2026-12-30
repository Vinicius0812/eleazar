/** An error whose meaning the local API reports with this HTTP status. The core never answers requests itself. */
export function statusError(message: string, statusCode: number): Error {
  return Object.assign(new Error(message), { statusCode });
}

/** The request is valid, but what is on record or in progress does not allow it now. */
export function conflict(message: string): Error { return statusError(message, 409); }

/** Proof that the prompt never reached the agent, because the provider was refused before. Any other error proves nothing. */
export class NotStartedError extends Error {}
