import { ipfsFallback } from '@/lib/image-fallback';
import { getImageUrl } from '@/lib/image';
import { cloudfrontLoader } from '@/lib/image';
import { cn } from '@/lib/utils';
import { safeImageUrl } from '@/utils/safe-url';
import NextImage, {
  type ImageLoaderProps,
  type ImageProps as NextImageProps,
} from 'next/image';
import { useCallback, useEffect, useRef, useState } from 'react';

export type ImageProps = Omit<NextImageProps, 'src'> & {
  imageClassName?: string;
  fallback?: React.ReactNode;
  src?: string;
};

// Reset the observer and retry state when Hard Refresh supplies a new URL.
export const Image = (props: ImageProps) => (
  <ImageSource key={props.src} {...props} />
);

const ImageSource = ({
  fallback,
  src,
  className,
  imageClassName,
  sizes,
  style,
  fill = true,
  ...props
}: ImageProps) => {
  const [attempt, setAttempt] = useState<
    'loader' | 'direct' | 'ipfs' | 'failed'
  >('loader');
  const [isLoaded, setIsLoaded] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const [containerSize, setContainerSize] = useState<{
    width?: number;
    height?: number;
  }>({});

  useEffect(() => {
    if (!containerRef.current) return;

    const observer = new ResizeObserver((entries) => {
      const [entry] = entries;
      if (entry) {
        setContainerSize({
          width: entry.contentRect.width,
          height: entry.contentRect.height,
        });
      }
    });

    observer.observe(containerRef.current);

    return () => {
      observer.disconnect();
    };
  }, []);

  const loader = useCallback(
    (props: ImageLoaderProps) => {
      return cloudfrontLoader({
        ...props,
        containerWidth: containerSize.width,
        containerHeight: containerSize.height,
      });
    },
    [containerSize],
  );

  // S14: the URL a stored field gave is shown only when safeImageUrl takes
  // it (after IPFS -> gateway); anything else renders the empty placeholder
  const original = src ? safeImageUrl(getImageUrl(src)) : undefined;
  const backup = ipfsFallback(original);
  const safeSrc = safeImageUrl(attempt === 'ipfs' ? backup : original);
  if (!safeSrc || attempt === 'failed') {
    return (
      fallback ?? <div className={cn('bg-secondary rounded', className)} />
    );
  }

  return (
    <div
      ref={containerRef}
      className={cn(
        'relative overflow-hidden',
        !isLoaded && 'bg-muted',
        className,
      )}
    >
      {containerSize.width && containerSize.height ? (
        <NextImage
          {...props}
          key={attempt}
          loader={loader}
          unoptimized={attempt !== 'loader' || props.unoptimized}
          src={safeSrc}
          style={{ objectFit: 'contain', ...style }}
          sizes={sizes || `${Math.floor(containerSize.width)}px`}
          onLoad={(event) => {
            setIsLoaded(true);
            props.onLoad?.(event);
          }}
          onError={(event) => {
            if (
              attempt === 'loader' &&
              event.currentTarget.currentSrc !== original
            ) {
              setAttempt('direct');
            } else if (backup && attempt !== 'ipfs') {
              setAttempt('ipfs');
            } else {
              setAttempt('failed');
              props.onError?.(event);
            }
          }}
          className={cn(!isLoaded && 'opacity-0', imageClassName)}
          fill={fill}
        />
      ) : null}
    </div>
  );
};
