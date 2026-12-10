export interface RuntimeSafety {
    checkedAt: number;
    chainHeight: bigint | null;
    chainTime: bigint | null;
    walletSynced: boolean;
    providerIdentityOk: boolean;
    blockers: string[];
    provider?: {
        network: string | null;
        identityOk: boolean;
        serverPubkey: string;
        /** arkd's reported version, `""` where it reports none. */
        version: string | null;
    };
    inventory?: {
        usableSats: bigint;
        reservedSats: bigint;
        usableVtxos: number;
        reservedVtxos: number;
    };
}

export interface RuntimeGate {
    safety(): RuntimeSafety;
    pendingCheck?(): Promise<RuntimeSafety> | undefined;
    assertAdmission(): Promise<void>;
    withAdmission<T>(work: (assertCurrent: () => void) => Promise<T>): Promise<T>;
}
