/** An error whose message is written for the learner. Any other error's detail belongs in the logs only. */
export class UserError extends Error {}

/** What to tell the learner about `err`. Log the error itself as well. */
export function userMessage(err: unknown, fallback = "Something went wrong. Try again in a few minutes."): string {
  return err instanceof UserError ? err.message : fallback;
}
