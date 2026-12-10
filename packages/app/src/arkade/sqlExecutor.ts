import {
    type SQLExecutor,
    SQLiteWalletRepository,
    SQLiteContractRepository,
    SQLiteIntentRepository,
    SQLiteVirtualTxRepository,
    sanitizeTablePrefix,
} from "@arkade-os/sdk/repositories/sqlite";

export function createOperatorStorage(executor: SQLExecutor, prefix = "taxi_sdk_") {
    const options = { prefix: sanitizeTablePrefix(prefix) };
    return {
        walletRepository: new SQLiteWalletRepository(executor, options),
        contractRepository: new SQLiteContractRepository(executor, options),
        intentRepository: new SQLiteIntentRepository(executor, options),
        virtualTxRepository: new SQLiteVirtualTxRepository(executor, options),
    };
}
