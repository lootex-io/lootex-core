import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { OpenOffersIncompleteError } from '@/sdk/exports/marketplace';
import { AlertCircle } from 'lucide-react';

/** True for the SDK's "your open offers could not all be read" refusal (T13, T14). */
export const isOpenOffersIncomplete = (error: unknown): boolean =>
  error instanceof OpenOffersIncompleteError;

/**
 * Shown when the SDK refused to size an ERC-20 approval because the user's
 * open offers could not all be read: the user retries, or explicitly goes on
 * with an approval that covers only the offers that were read.
 */
export const OpenOffersIncompleteAlert = ({
  onContinue,
  isPending,
}: {
  onContinue: () => void;
  isPending?: boolean;
}) => (
  <Alert variant="destructive">
    <AlertCircle className="h-4 w-4" />
    <AlertTitle className="text-base font-semibold">
      Your open offers could not all be read
    </AlertTitle>
    <AlertDescription className="flex flex-col gap-2 text-sm">
      <span>
        The approval is sized to cover your open offers in this currency as
        well. They could not all be read, so the approval may leave some of them
        unfunded. Try again later, or continue anyway.
      </span>
      <Button
        variant="outline"
        size="sm"
        onClick={onContinue}
        isLoading={isPending}
        disabled={isPending}
      >
        Continue anyway
      </Button>
    </AlertDescription>
  </Alert>
);
