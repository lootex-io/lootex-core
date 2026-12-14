'use client';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Separator } from '@/components/ui/separator';
import { useToast } from '@/hooks/use-toast';
import useWalletBalances from '@/hooks/use-wallet-balances';
import { signOut, withSignIn } from '@/lib/auth';
import { apiClient } from '@/lib/lootex';
import { config } from '@/lib/wagmi';
import { formatAddress } from '@/sdk/exports/utils';
import { safeImageUrl } from '@/utils/safe-url';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, LogOut, UserCheck, UserIcon } from 'lucide-react';
import Image from 'next/image';
import { useEffect, useState } from 'react';
import {
  type Connector,
  type UseConnectReturnType,
  useChainId,
  useConnect,
  useConnection,
  useConnectors,
  useDisconnect,
} from 'wagmi';
import { PriceCell } from './data-cells';

/**
 * API session of the connected wallet. Trading only needs the wallet; the
 * session is for the account routes of the API (profile, collection settings).
 */
const SessionRow = ({ address }: { address?: `0x${string}` }) => {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const queryKey = ['auth', 'me'];

  const { data: session } = useQuery({
    queryKey,
    queryFn: () => apiClient.auth.me().catch(() => null),
    retry: false,
  });
  const isSignedIn =
    !!session && session.address.toLowerCase() === address?.toLowerCase();

  const signInMutation = useMutation({
    // accounts/me is a guarded route: without a session it answers 401,
    // withSignIn then asks the wallet for a signature and retries.
    mutationFn: async () => {
      if (session && !isSignedIn) await signOut();
      return withSignIn(() => apiClient.auth.me());
    },
    onSuccess: (account) => queryClient.setQueryData(queryKey, account),
    onError: (error) =>
      toast({
        title: 'Sign in failed',
        description: error.message,
        variant: 'destructive',
      }),
  });
  const signOutMutation = useMutation({
    mutationFn: signOut,
    onSettled: () => queryClient.setQueryData(queryKey, null),
  });

  const rowClassName =
    'flex w-full items-center justify-start gap-2 rounded-xl p-3 text-left font-semibold transition-all hover:bg-neutral-200';

  return isSignedIn ? (
    <button
      type="button"
      onClick={() => signOutMutation.mutate()}
      disabled={signOutMutation.isPending}
      className={rowClassName}
    >
      <UserCheck className="h-6 w-6" />
      <span className="flex flex-col">
        Signed in as {session.username}
        <span className="text-xs font-normal text-muted-foreground">
          Click to sign out
        </span>
      </span>
    </button>
  ) : (
    <button
      type="button"
      onClick={() => signInMutation.mutate()}
      disabled={signInMutation.isPending}
      className={rowClassName}
    >
      <UserIcon className="h-6 w-6" />
      {signInMutation.isPending ? 'Check your wallet…' : 'Sign in'}
    </button>
  );
};

export const WalletModal = ({
  open,
  onOpenChange,
  onDisconnect,
  connectors,
  connect,
  isConnected,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDisconnect: () => void;
  connectors: readonly Connector[];
  connect: UseConnectReturnType;
  isConnected: boolean;
}) => {
  const { address, connector } = useConnection();

  const chainId = useChainId();
  const chain = config.chains.find((c) => c.id === chainId);

  const { data: balances } = useWalletBalances({
    enabled: isConnected,
  });

  const { toast } = useToast();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md px-0">
        <DialogHeader className="px-6">
          <DialogTitle className="font-body">
            {isConnected ? (
              <div className="flex items-center gap-2">
                <div className="w-9 h-9 md:w-12 md:h-12 rounded-full bg-gradient-to-br from-blue-400 to-purple-500" />
                <div className="flex flex-col  items-start">
                  <div className="flex items-center gap-2">
                    <h1 className="text-lg md:text-xl font-semibold">
                      {formatAddress(address ?? '')}
                    </h1>
                    <Button
                      variant="outline"
                      size="icon-sm"
                      onClick={() => {
                        navigator.clipboard.writeText(address ?? '');
                        toast({
                          title: 'Address copied to clipboard',
                        });
                      }}
                    >
                      <Copy className="w-4 h-4" />
                    </Button>
                  </div>
                  <div className="flex items-center gap-1">
                    <Image
                      alt={connector?.name || 'connector icon'}
                      src={safeImageUrl(connector?.icon) ?? ''}
                      width={14}
                      height={14}
                    />
                    <span className="text-sm font-normal text-muted-foreground">
                      {connector?.name}
                    </span>
                  </div>
                </div>
              </div>
            ) : (
              'Sign in'
            )}
          </DialogTitle>
        </DialogHeader>
        <div className="px-6">
          {isConnected ? (
            <div className="flex flex-col gap-3 items-stretch bg-secondary p-3 rounded-[0.5rem]">
              <span className="font-semibold text-lg">
                {chain?.name || 'Unknown Network'}
              </span>
              <Separator />
              <div className="flex flex-col gap-3 items-stretch self-stretch">
                <span className="font-extrabold text-xs">Tokens</span>
                {balances?.map((balance) => (
                  <div
                    key={balance.token.address}
                    className="flex items-center gap-2"
                  >
                    <Image
                      src={safeImageUrl(balance.token.icon) ?? ''}
                      alt={balance.token.name}
                      width={24}
                      height={24}
                    />
                    <PriceCell
                      price={balance.formatted}
                      symbol={balance.token.symbol}
                      decimals={5}
                      showTooltip={false}
                    />
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              <div className="grid gap-2">
                {connectors.map((connector) => (
                  <button
                    type="button"
                    key={connector.uid}
                    onClick={() => {
                      connect.mutate({ connector });
                      onOpenChange(false);
                    }}
                    className="flex w-full items-center justify-start gap-2 rounded-xl p-2 text-left font-semibold transition-all hover:bg-neutral-200"
                  >
                    <Image
                      alt={connector?.name || 'connector icon'}
                      src={safeImageUrl(connector?.icon) ?? ''}
                      width={48}
                      height={48}
                    />
                    <span>{connector.name}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
        {isConnected && (
          <div className="flex flex-col gap-4 px-6">
            <Separator />
            <DialogFooter className="flex-col sm:flex-col sm:space-x-0">
              <SessionRow address={address} />
              <button
                type="button"
                onClick={onDisconnect}
                className="flex w-full items-center justify-start gap-2 rounded-xl p-3 text-left font-semibold transition-all hover:bg-neutral-200 text-destructive"
              >
                <LogOut className="h-6 w-6" />
                Disconnect Wallet
              </button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
};

export const ConnectButton = ({
  buttonText,
  connectButtonStyle,
}: {
  buttonText?: React.ReactNode;
  connectButtonStyle?: React.CSSProperties;
}) => {
  const { address, isConnected } = useConnection();
  const connectors = useConnectors();
  const connect = useConnect();
  const disconnect = useDisconnect();
  const [open, setOpen] = useState(false);
  const [isMounted, setIsMounted] = useState(false);

  useEffect(() => {
    setIsMounted(true);
  }, []);

  const queryClient = useQueryClient();
  const handleDisconnect = () => {
    // the API session belongs to the wallet, drop it together with the connection
    signOut()
      .catch(() => undefined)
      .finally(() => queryClient.setQueryData(['auth', 'me'], null));
    disconnect.mutate();
    setOpen(false);
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={isMounted && isConnected ? undefined : "Connect Wallet"}
        style={{
          fontWeight: 900,
          fontSize: '12px',
          letterSpacing: '0.065em',
          textTransform: isConnected ? 'none' : 'uppercase',
          borderRadius: '20px',
          height: '40px',
          minWidth: 'auto',
          paddingLeft: '16px',
          paddingRight: '16px',
          paddingBlock: '0px',
          alignItems: 'center',
          backgroundColor: '#181818',
          color: 'white',
          border: 'none',
          cursor: 'pointer',
          ...connectButtonStyle,
        }}
      >
        {isMounted && isConnected
          ? `${address?.slice(0, 6)}...${address?.slice(-4)}`
          : buttonText || 'Connect Wallet'}
      </button>
      <WalletModal
        open={open}
        onOpenChange={setOpen}
        onDisconnect={handleDisconnect}
        connectors={connectors}
        connect={connect}
        isConnected={isConnected}
      />
    </>
  );
};
