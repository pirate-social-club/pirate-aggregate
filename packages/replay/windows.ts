import type { Hex, Log } from "./types.ts";
export interface Window { provider: string; height: bigint; address: Hex; logs: Log[] }
export interface Coverage {
  scanned: string; scannedHash: string; served: string | null; servedHash: string | null;
  freeze: string | null;
  headers: {height:string; hash:string; parent:string}[];
  ranges: {height:string; endHeight:string; address:string; hash:string; endHash:string; count:number}[];
  logs: (Log & {parent:string; topic0:string})[];
  jobs: {height:string; kind:string; community:string; target:string; rev:string; hash:string;
    tx:string; index:number; status:string}[];
  feedStatus: number;
}
