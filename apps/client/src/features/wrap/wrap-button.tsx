import { Button, type ButtonProps } from '@/components/ui/button';
import { useToast } from '@/hooks/use-toast';
import { type Token, buildWrapTransaction } from '@/sdk/exports/token';
import { useSendTransaction } from '../wallet/use-send-transaction';

/** Wraps native currency with a single `deposit()` on the wrapped token. */
export const WrapButton = ({
  token,
  amount,
  onWrapped,
  children,
  ...restProps
}: {
  /** Wrapped native token of the chain */
  token: Token;
  /** Amount of native currency to wrap, in wei */
  amount: bigint;
  onWrapped?: () => void;
} & ButtonProps) => {
  const { toast } = useToast();
  const { mutate: sendTransaction, isPending } = useSendTransaction();

  return (
    <Button
      variant="secondary"
      type="button"
      disabled={isPending || amount <= 0n}
      onClick={(e) => {
        e.stopPropagation();
        let transaction: ReturnType<typeof buildWrapTransaction>;
        try {
          transaction = buildWrapTransaction(token, amount);
        } catch (error) {
          toast({
            title: 'Error',
            description: (error as Error).message,
            variant: 'destructive',
          });
          return;
        }
        sendTransaction(transaction, {
          onSuccess: () => onWrapped?.(),
          onError: (error) => {
            toast({
              title: 'Error',
              description: error.message,
              variant: 'destructive',
            });
          },
        });
      }}
      {...restProps}
    >
      {children}
    </Button>
  );
};
