import type { OwnerAccount } from "../../account/types";
import type {
  Account,
  FeaturedAsset,
  FeaturedAssetsSection,
  FollowAccount,
  ReferralHistoryAccount,
} from "../../account/types";
import type { Asset } from "../../asset/types";
import type { LootexCollection } from "../../collection/types";
import { apiPath } from "../path";
import type { createRequest } from "../request";
import type { GetAssetsParams } from "./asset";
import type { Media } from "./entities";
import {
  type PaginatedParams,
  type PaginatedResponse,
  fileToFormData,
} from "./utils";

export type GetMeParams = Record<string, never>;
export type GetMeResponse = Account;

/** The fields `PUT accounts/profile` declares (server UpdateAccountDTO). */
export type UpdateMeParams = {
  /** a stored media URL, or empty for none */
  avatarUrl?: string;
  introduction?: string;
};
export type UpdateMeResponse = Record<string, never>;

export type GetAccountParams = {
  username?: string;
  walletAddress?: string;
};
export type GetAccountResponse = Account;

export type GetAccountsByAssetParams = PaginatedParams<{
  chainId?: number;
  contractAddress?: string;
  tokenId?: string;
}>;
export type GetAccountsByAssetResponse = PaginatedResponse<
  OwnerAccount,
  "accounts"
>;

export const createAccountEndpoints = (
  request: ReturnType<typeof createRequest>
) => ({
  me: () => {
    return request<GetMeResponse>({
      method: "GET",
      path: apiPath("v3", "accounts", "profile"),
    });
  },
  updateMe: (params: UpdateMeParams) => {
    return request<UpdateMeParams>({
      method: "PUT",
      path: apiPath("v3", "accounts", "profile"),
      body: params,
    });
  },
  getAccount: (params: GetAccountParams) => {
    return request<GetAccountResponse>({
      method: "GET",
      path: apiPath("v3", "accounts"),
      query: params,
    });
  },
  getAccountsByAsset: (params: GetAccountsByAssetParams) => {
    return request<GetAccountsByAssetResponse>({
      method: "GET",
      path: apiPath("v3", "accounts", "list", "by-asset"),
      query: params,
    });
  },
});
