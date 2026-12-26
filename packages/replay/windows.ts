import type { Hex, Log } from "./types.ts";
export interface Window { provider: string; height: bigint; address: Hex; logs: Log[] }
export interface Coverage {
  scanned: string; scannedHash: string; served: string | null; servedHash: string | null;
  freeze: string | null;
  headers: {height:string; hash:string; parent:string}[];
  ranges: {height:string; address:string; hash:string; count:number}[];
  logs: Log[];
  feedStatus: number;
}
