import type { Migration } from "../migrate";
import baseline from "./0001_baseline";

export const MIGRATIONS: readonly Migration[] = [baseline];
