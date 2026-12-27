import type { IWallet } from "@arkade-os/sdk";
import type { AssetPayment, AssetPaymentRequest } from "./assetRfqWorkflow";
import type { assetPaymentJournal, PendingAssetPayment } from "./paymentJournal";
import type { createTaxiSender } from "./send";

type Quoted = { id: string; give: { amount: bigint } };
type Payment = { id: string; fundingTxid?: string | null };
type Client<Q, S> = { accept(quote: Q): Promise<S>; swaps(): Promise<readonly S[]> };

export interface SwapPaymentAdapter<Q extends Quoted, S extends Payment, C extends Client<Q, S>> {
    wallet: IWallet;
    operatorInfo: { network: string; url: string };
    client(): Promise<C>;
    quote(client: C, request: AssetPaymentRequest, payment: AssetPayment): Promise<Q>;
    lookup(id: string): Q | undefined;
    swapId(quoteId: string): string;
    /** Return true only with proof that funding was never submitted. Uncertainty must retain the payment. */
    fundingNotSubmitted(quoteId: string): Promise<boolean>;
    refusedBeforeFunding(error: unknown, quote: Q): boolean;
    funded(swap: S): Promise<void>;
}

interface PaymentCoordinator {
    journal: ReturnType<typeof assetPaymentJournal>;
    lock: ReturnType<typeof createTaxiSender>["withTaxiPaymentLock"];
    pending: (wallet: IWallet, network: string, url: string) => Promise<unknown>;
    onError?: (error: unknown, message: string) => void;
}

const busy = "Check asset payment before starting another";
const unresolved = "Check asset payment: its funding is still unresolved";

export function bindSwapPayments({ journal, lock, pending, onError }: PaymentCoordinator) {
    const issued = new WeakMap<
        object,
        { sender: string; network: string; url: string; record: PendingAssetPayment }
    >();
    return function payments<Q extends Quoted, S extends Payment, C extends Client<Q, S>>(
        adapter: SwapPaymentAdapter<Q, S, C>,
    ) {
        const {
            wallet,
            operatorInfo: { network, url },
        } = adapter;
        const exclusive = <T>(run: (sender: string) => Promise<T>) => lock(wallet, network, run);
        const checkDirect = async () => {
            if (await pending(wallet, network, url))
                throw new Error("Check Taxi payment before starting another");
        };
        const quote = (request: AssetPaymentRequest, payment: AssetPayment) =>
            exclusive(async (sender) => {
                if (journal.readAssetPayment(sender, network)) throw new Error(busy);
                await checkDirect();
                const original = await adapter.quote(await adapter.client(), request, payment);
                issued.set(original, {
                    sender,
                    network,
                    url,
                    record: {
                        quoteId: original.id,
                        arkAddress: request.arkAddress,
                        assetId: request.assetId,
                        amount: request.amount.toString(),
                        payAmountSats: original.give.amount.toString(),
                    },
                });
                return original;
            });
        const finish = async (sender: string, id: string, swap: S) => {
            if (!swap.fundingTxid || swap.id !== adapter.swapId(id)) throw new Error(unresolved);
            await adapter.funded(swap);
            journal.clearAssetPayment(sender, network, id);
            return swap;
        };
        const check = async (
            sender: string,
            id: string,
            record: PendingAssetPayment | undefined,
        ) => {
            if (!record) throw new Error("No asset payment to check");
            if (record.quoteId !== id) throw new Error(busy);
            const client = await adapter.client();
            const swap = (await client.swaps()).find((item) => item.id === adapter.swapId(id));
            if (swap?.fundingTxid) return finish(sender, id, swap);
            if (!(await adapter.fundingNotSubmitted(id))) throw new Error(unresolved);
            journal.clearAssetPayment(sender, network, id);
            throw new Error("The payment was not sent. Please try again.");
        };
        const accept = (id: string) =>
            exclusive(async (sender) => {
                const record = journal.readAssetPayment(sender, network);
                if (record) return check(sender, id, record);
                await checkDirect();
                const client = await adapter.client();
                const original = adapter.lookup(id);
                const bound = original && issued.get(original);
                if (
                    !original ||
                    !bound ||
                    bound.sender !== sender ||
                    bound.network !== network ||
                    bound.url !== url ||
                    bound.record.quoteId !== id ||
                    bound.record.payAmountSats !== original.give.amount.toString()
                )
                    throw new Error("This quote is no longer available — go back and try again");
                journal.storeAssetPayment(sender, network, bound.record);
                issued.delete(original);
                let swap: S;
                try {
                    swap = await client.accept(original);
                } catch (error) {
                    const unsent =
                        adapter.refusedBeforeFunding(error, original) ||
                        (await adapter.fundingNotSubmitted(id).catch((cause) => {
                            onError?.(
                                cause,
                                "could not read the swap record after its acceptance failed",
                            );
                            return false;
                        }));
                    if (unsent) journal.clearAssetPayment(sender, network, id);
                    throw error;
                }
                return finish(sender, id, swap);
            });
        return {
            quote,
            accept,
            check: (id: string) =>
                exclusive((sender) => check(sender, id, journal.readAssetPayment(sender, network))),
        };
    };
}
