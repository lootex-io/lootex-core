/**
 * The server refused a signed order because the fees it pays are not the
 * current ones (order-shape.ts: a fee-policy failure starts with
 * "fee-changed:" — a fee raised, lowered or moved to another recipient
 * between building and posting). The maker has to build and sign again with
 * the fees as they are now.
 */
export const isFeeChanged = (error: unknown): boolean =>
  error instanceof Error && /fee-changed:/.test(error.message);

/** The toast for it: the server's own sentence says which fee and what is due. */
export const feeChangedToast = (error: Error) => ({
  title: 'Fees changed: review and sign again',
  description: error.message,
  variant: 'destructive' as const,
});
