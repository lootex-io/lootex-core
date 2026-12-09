import { Injectable } from '@nestjs/common';

@Injectable()
export class LogService {
  /**
   * Structured activity log. The hosted log sink it used to feed was removed;
   * the call sites are kept as markers of what is worth logging. Synchronous
   * on purpose: callers never wait for, or lose an error from, logging.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  log(type: string, action: string, args?: { [key: string]: any }): void {}

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  common(action: string, args?: { [key: string]: any }): void {}
}

export enum LOG_TYPE {
  RPC_EVENT_POLLER = 'rpc_event_poller',
  RPC_SERVICE = 'rpc_service',
  MORALIS = 'moralis',
  COVALENT = 'covalent',
  ARCHEMY = 'alchemy',
  NFTSCAN = 'nftscan',
  COMMON = 'common', // default
}
