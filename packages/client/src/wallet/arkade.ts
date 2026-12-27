import { ArkAddress, type IWallet } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { arkadeContextOf, boundedFetch, vetAssetTaxi, type TaxiInfo } from "./context";
import { taxiBaseUrl, type Bip21Taxi, type TaxiParams } from "./requests";
import type { AssetPaymentRequest } from "./assetRfqWorkflow";
import {
    planAssetRequest,
    planAssetSend,
    planBitcoinRequest,
    planSubdustSend,
    probeAssetRequest,
    probeFreeBitcoinTaxi,
    taxiSendRequest,
    vetFreeBitcoinTaxi,
    type AssetSendPlan,
    type SubdustSendPlan,
    type TaxiSendRequest,
} from "./planning";

type Operator = Parameters<typeof arkadeContextOf>[0];
type WalletCoins = Pick<IWallet, "getSpendableVtxos">;

export interface ArkadeTaxiOptions {
    operator: Operator;
    url?: string;
    wallet?: WalletCoins;
    fetch?: typeof fetch;
    pageProtocol?: string;
    onError?: (error: unknown, message: string) => void;
}

export interface TaxiReceiveRequest {
    receiverAddress: string;
    assetId?: string;
    satoshis: number;
}

export interface RequestedTaxi {
    url: string;
    payer: TaxiParams["payer"];
    operatorKey: string;
}

export interface WalletSend {
    receiverAddress?: string;
    request?: Bip21Taxi;
    approvedUrl?: string;
    satoshis: number;
    availableSats: number;
    holdsAssets: boolean;
    asset?: { assetId: string; amount: bigint; balance: bigint };
}

export type WalletSendPlan =
    | Exclude<AssetSendPlan | SubdustSendPlan, { kind: "taxi" }>
    | { kind: "taxi"; payment: TaxiSendRequest };

export interface WalletRoute {
    /** A custom service to approve for this payment before any request is made. */
    approval?: string;
    url?: string;
    swap?: AssetPaymentRequest;
    lacksSats?: boolean;
    resolve(info?: TaxiInfo): WalletSendPlan | undefined;
}

export const TAXI_CHECK_MS = 1_500;

export const taxiSpendableCoins = (wallet: WalletCoins) =>
    wallet.getSpendableVtxos({ withRecoverable: false, genericallySpendableOnly: true });

const termsContext = (operator: Operator) =>
    arkadeContextOf(operator, async () => {
        throw new Error("Cannot read the chain tip while planning");
    });

const routeFor = ({ operator, url }: ArkadeTaxiOptions, send: WalletSend): WalletRoute => {
    const { asset, receiverAddress, satoshis, availableSats, request } = send;
    const { dust, vtxoMinAmount } = operator;
    const skip = () => undefined;
    const subdust =
        !asset &&
        request?.payer === "receiver" &&
        satoshis > 0 &&
        satoshis >= Number(vtxoMinAmount) &&
        satoshis < Number(dust);
    if (asset ? asset.amount <= 0n : !subdust || !receiverAddress) return { resolve: skip };
    const service = receiverAddress ? (request?.url ?? url) : undefined;
    const target = service && taxiBaseUrl(service);
    const approval = target && (!url || target !== taxiBaseUrl(url)) ? target : undefined;
    if (approval && approval !== send.approvedUrl) return { approval, resolve: skip };
    const sats = BigInt(Math.floor(availableSats));
    if (asset && asset.amount > asset.balance) {
        if (!receiverAddress || !request || !target) return { resolve: skip };
        return {
            swap: {
                arkAddress: receiverAddress,
                assetId: asset.assetId,
                amount: asset.amount,
                taxi: { ...request, url: target },
            },
            lacksSats: sats < dust,
            resolve: skip,
        };
    }
    return {
        url: target,
        resolve(info) {
            let ctx;
            if (info && target) {
                try {
                    ctx = termsContext(operator);
                } catch {
                    /* fail closed on missing operator info */
                }
            }
            const plan = asset
                ? planAssetSend({
                      payer: request?.payer,
                      amount: asset.amount,
                      balance: asset.balance,
                      dust,
                      sats: sats + (send.holdsAssets ? dust : 0n),
                      taxi: !target
                          ? undefined
                          : info && ctx && receiverAddress
                            ? vetAssetTaxi(info, ctx, {
                                  receiverAddress,
                                  assetId: asset.assetId,
                                  amount: asset.amount,
                              })
                            : { ok: false, reason: "unreachable" },
                  })
                : subdust && target && receiverAddress
                  ? planSubdustSend(
                        request?.payer,
                        info && ctx
                            ? vetFreeBitcoinTaxi(info, ctx, {
                                  receiverAddress,
                                  amount: BigInt(Math.floor(satoshis)),
                              })
                            : undefined,
                    )
                  : undefined;
            if (plan?.kind !== "taxi") return plan;
            if (!target || !receiverAddress) return;
            return {
                kind: "taxi",
                payment: taxiSendRequest({
                    plan,
                    requestTaxi: request,
                    url: target,
                    receiverAddress,
                    asset,
                    satoshis,
                }),
            };
        },
    };
};

const chooseTaxi = async (
    { operator, wallet, url, fetch, pageProtocol, onError }: ArkadeTaxiOptions,
    { assetId, satoshis, receiverAddress }: TaxiReceiveRequest,
): Promise<RequestedTaxi | undefined> => {
    if (!url) return;
    const ctx = {
        ...termsContext(operator),
        receiverAddress,
        fetch: fetch ?? boundedFetch,
        pageProtocol: pageProtocol ?? globalThis.location?.protocol ?? "",
    };
    const canRepay = async (needed: bigint) => {
        if (!wallet) return false;
        try {
            const script = hex.encode(ArkAddress.decode(receiverAddress).pkScript);
            return (await taxiSpendableCoins(wallet)).some(
                (coin) => coin.script === script && BigInt(coin.value) >= needed,
            );
        } catch (error) {
            onError?.(error, "cannot read the coins a Taxi claim would use");
            return false;
        }
    };
    if (assetId) {
        const offers = await probeAssetRequest(url, { ...ctx, assetId });
        const payer = await planAssetRequest(offers, ctx.dust, canRepay);
        return payer && offers.ok
            ? { payer, url, operatorKey: offers.info.operatorKey }
            : undefined;
    }
    const amount = BigInt(satoshis) > ctx.vtxoMinAmount ? BigInt(satoshis) : ctx.vtxoMinAmount;
    const offer = await probeFreeBitcoinTaxi(url, ctx, receiverAddress, amount);
    if (!offer.ok) return;
    const payer = await planBitcoinRequest(offer, amount, ctx.dust, canRepay);
    return payer && { payer, url, operatorKey: offer.info.operatorKey };
};

export const arkadeTaxi = (options: ArkadeTaxiOptions) => ({
    plan: (send: WalletSend) => routeFor(options, send),
    async request(ask: TaxiReceiveRequest): Promise<RequestedTaxi | undefined> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                chooseTaxi(options, ask),
                new Promise<undefined>((resolve) => {
                    timer = setTimeout(() => resolve(undefined), TAXI_CHECK_MS);
                }),
            ]);
        } catch (error) {
            options.onError?.(error, "error checking the Taxi");
            return undefined;
        } finally {
            clearTimeout(timer);
        }
    },
});
